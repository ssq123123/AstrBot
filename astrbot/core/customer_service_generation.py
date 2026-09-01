"""Side-effect-free internal generation worker for Customer Service Drafts."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import secrets
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from ipaddress import ip_address
from typing import TYPE_CHECKING, Annotated, Any, Literal

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    ValidationError,
    model_validator,
)

from astrbot.core.provider.provider import Provider
from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial

if TYPE_CHECKING:
    from astrbot.core.provider.manager import ProviderManager

GENERATION_PATH = "/internal/customer-service/v1/generate-draft"
GENERATION_READY_PATH = "/internal/customer-service/v1/generation-ready"
GENERATION_IDENTITY = "customer-service"
GENERATION_AUDIENCE = "astrbot-generation-worker"
GENERATION_SCOPE = "customer-service.generate-draft"
MAXIMUM_REQUEST_BYTES = 2_097_152
_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_-]{43,128}$")
_VISIBLE_ID_PATTERN = re.compile(r"^[\x21-\x7e]{1,128}$")
_DIGEST_PATTERN = re.compile(r"^sha-256:[A-Za-z0-9_-]{43}$")

_GENERATION_LOG_LEVELS = {
    "astrbot": logging.INFO,
    "openai": logging.WARNING,
    "httpx": logging.WARNING,
    "httpcore": logging.WARNING,
}

BoundedId = Annotated[str, Field(min_length=1, max_length=128)]
RiskCode = Annotated[str, Field(min_length=1, max_length=128)]
OutputValidationReason = Literal[
    "ROLE_NOT_ASSISTANT",
    "TOOL_CALL_PRESENT",
    "JSON_PARSE_FAILED",
    "JSON_DUPLICATE_KEY",
    "JSON_TOP_LEVEL_NOT_OBJECT",
    "SCHEMA_MISSING_FIELD",
    "SCHEMA_EXTRA_FIELD",
    "SCHEMA_FIELD_TYPE_INVALID",
    "TEXT_EMPTY",
    "TEXT_TOO_LONG",
    "REFERENCE_DUPLICATE",
    "REFERENCE_UNKNOWN",
    "RISK_DUPLICATE",
    "RISK_UNKNOWN",
    "OUTPUT_TRUNCATED",
    "OUTPUT_POSSIBLY_TRUNCATED",
]
OutputValidationStage = Literal[
    "provider_response",
    "role",
    "tool_call",
    "json_parse",
    "schema",
    "text",
    "reference",
    "risk",
    "truncation",
]
NormalizedFinishReason = Literal["stop", "length", "tool_call", "unknown"]
StructuredOutputMode = Literal["none", "json_object", "json_schema", "unknown"]
ThinkingMode = Literal["default", "disabled", "enabled", "unknown"]
SelectedGenerationProfile = Literal[
    "fast_grounded_v1", "deep_grounded_v1", "clarify_safe_v1"
]
ReasoningEffort = Literal["high"]
PROFILE_VERSION = "v1"
PROFILE_MODEL = "deepseek-v4-pro"
PROFILE_OUTPUT_TOKENS = 8_192


def _configure_generation_logging() -> None:
    """Keep model payloads and completions out of generation-only process logs."""
    for logger_name, level in _GENERATION_LOG_LEVELS.items():
        logging.getLogger(logger_name).setLevel(level)


@dataclass(frozen=True, slots=True)
class GenerationWorkerSettings:
    token: SecretStr
    provider_id: str
    bind_host: str = "127.0.0.1"
    bind_port: int = 6190

    @classmethod
    def from_environment(cls) -> GenerationWorkerSettings:
        """Load fail-closed service settings from the process environment.

        Returns:
            Validated worker settings with the token held as a secret.

        Raises:
            ValueError: If any required setting is missing or malformed.
        """
        token = os.environ.get("CUSTOMER_SERVICE_GENERATION_TOKEN", "")
        provider_id = os.environ.get("ASTRBOT_GENERATION_PROVIDER_ID", "")
        bind_host = os.environ.get("ASTRBOT_GENERATION_BIND_HOST", "127.0.0.1")
        raw_port = os.environ.get("ASTRBOT_GENERATION_BIND_PORT", "6190")
        if _TOKEN_PATTERN.fullmatch(token) is None:
            raise ValueError("generation service token is missing or invalid")
        if _VISIBLE_ID_PATTERN.fullmatch(provider_id) is None:
            raise ValueError("generation Provider ID is missing or invalid")
        try:
            ip_address(bind_host)
            bind_port = int(raw_port)
        except ValueError as error:
            raise ValueError("generation bind address is invalid") from error
        if not 1 <= bind_port <= 65_535:
            raise ValueError("generation bind port is invalid")
        return cls(
            token=SecretStr(token),
            provider_id=provider_id,
            bind_host=bind_host,
            bind_port=bind_port,
        )


class GenerationContextItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    role: str = Field(min_length=1, max_length=32)
    content: str = Field(max_length=1_048_576)


class GenerationReferenceInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    ref_id: BoundedId
    source_title: str = Field(max_length=256)
    snippet: str = Field(max_length=1_500)
    score: float
    rank: int = Field(ge=1, le=12)


class GenerateDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    attempt_id: BoundedId
    conversation_id: BoundedId
    expected_authorization_version: int = Field(ge=1, le=9_007_199_254_740_991)
    system_prompt: str = Field(min_length=1, max_length=4_096)
    conversation_context: list[GenerationContextItem] = Field(max_length=513)
    references: list[GenerationReferenceInput] = Field(max_length=12)
    allowed_risk_codes: list[RiskCode] = Field(max_length=20)
    maximum_output_tokens: int = Field(ge=1, le=8_192)
    reserved_input_tokens: int = Field(ge=1, le=1_048_576)
    prompt_profile_version: str = Field(min_length=1, max_length=64)
    selected_profile: SelectedGenerationProfile
    profile_version: str = Field(min_length=1, max_length=16)
    thinking_mode: Literal["disabled", "enabled"]
    reasoning_effort: ReasoningEffort | None
    expected_profile_digest: str = Field(pattern=_DIGEST_PATTERN.pattern)
    generation_input_digest: str = Field(pattern=_DIGEST_PATTERN.pattern)
    deadline: AwareDatetime


class _ModelOutput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    text: str = Field(min_length=1, max_length=8_192)
    used_ref_ids: list[BoundedId] = Field(max_length=12)
    risk_flags: list[RiskCode] = Field(max_length=20)


class GenerationUsageResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    input_tokens: int = Field(ge=0, le=9_007_199_254_740_991)
    cached_input_tokens: int = Field(ge=0, le=9_007_199_254_740_991)
    output_tokens: int = Field(ge=0, le=9_007_199_254_740_991)
    reasoning_tokens: int = Field(ge=0, le=9_007_199_254_740_991)
    total_tokens: int = Field(ge=0, le=9_007_199_254_740_991)


class GenerationRequestProfile(BaseModel):
    """Strict content-free attestation of the effective Provider request."""

    model_config = ConfigDict(extra="forbid", strict=True)

    request_model_name: str | None = Field(default=None, max_length=256)
    response_model_name: str | None = Field(default=None, max_length=256)
    maximum_output_tokens: int | None = Field(default=None, ge=1, le=8_192)
    token_limit_field: Literal["max_tokens", "unknown"]
    structured_output_mode: StructuredOutputMode
    thinking_mode: ThinkingMode
    reasoning_effort: ReasoningEffort | None = None
    selected_profile: SelectedGenerationProfile
    profile_version: str = Field(min_length=1, max_length=16)
    tools_enabled: bool
    stream: bool
    sdk_max_retries: int | None = Field(default=None, ge=0, le=100)
    application_maximum_attempts: int | None = Field(default=None, ge=1, le=100)
    repair_call_count: int = Field(ge=0, le=100)
    reasoning_content_present: bool
    reasoning_characters: int = Field(ge=0, le=9_007_199_254_740_991)
    expected_profile_digest: str = Field(pattern=_DIGEST_PATTERN.pattern)
    effective_request_profile_digest: str = Field(pattern=_DIGEST_PATTERN.pattern)

    @model_validator(mode="after")
    def validate_safe_facts(self) -> GenerationRequestProfile:
        for model_name in (self.request_model_name, self.response_model_name):
            if model_name is not None and (
                not model_name or re.search(r"[\x00-\x1f\x7f]", model_name) is not None
            ):
                raise ValueError("request profile model name is invalid")
        if self.reasoning_content_present != (self.reasoning_characters > 0):
            raise ValueError("reasoning presence and length do not match")
        if self.selected_profile == "deep_grounded_v1":
            if self.thinking_mode != "enabled" or self.reasoning_effort != "high":
                raise ValueError("deep profile requires enabled high-effort reasoning")
        elif self.reasoning_effort is not None:
            raise ValueError("only the deep profile accepts reasoning effort")
        return self


class GenerateDraftResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    text: str
    used_ref_ids: list[str]
    risk_flags: list[str]
    provider_id: str
    model_name: str
    usage: GenerationUsageResponse
    finish_reason: NormalizedFinishReason | None
    request_profile: GenerationRequestProfile
    completed_at: datetime


class _OutputValidationDetails(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    reason_code: OutputValidationReason
    validation_stage: OutputValidationStage
    finish_reason: NormalizedFinishReason | None
    output_tokens: int | None = Field(ge=0, le=9_007_199_254_740_991)
    maximum_output_tokens: int = Field(ge=1, le=8_192)
    output_characters: int | None = Field(ge=0, le=9_007_199_254_740_991)
    output_bytes: int | None = Field(ge=0, le=9_007_199_254_740_991)
    output_digest: str | None = Field(pattern=_DIGEST_PATTERN.pattern)
    missing_field_count: int | None = Field(ge=0, le=3)
    extra_field_count: int | None = Field(ge=0, le=9_007_199_254_740_991)
    unknown_reference_count: int | None = Field(ge=0, le=12)
    unknown_risk_count: int | None = Field(ge=0, le=20)

    @model_validator(mode="after")
    def validate_reason_stage(self) -> _OutputValidationDetails:
        """Reject mismatched finite values before emitting a diagnostic."""
        expected_stages: dict[OutputValidationReason, OutputValidationStage] = {
            "ROLE_NOT_ASSISTANT": "role",
            "TOOL_CALL_PRESENT": "tool_call",
            "JSON_PARSE_FAILED": "json_parse",
            "JSON_DUPLICATE_KEY": "json_parse",
            "JSON_TOP_LEVEL_NOT_OBJECT": "json_parse",
            "SCHEMA_MISSING_FIELD": "schema",
            "SCHEMA_EXTRA_FIELD": "schema",
            "SCHEMA_FIELD_TYPE_INVALID": "schema",
            "TEXT_EMPTY": "text",
            "TEXT_TOO_LONG": "text",
            "REFERENCE_DUPLICATE": "reference",
            "REFERENCE_UNKNOWN": "reference",
            "RISK_DUPLICATE": "risk",
            "RISK_UNKNOWN": "risk",
            "OUTPUT_TRUNCATED": "truncation",
            "OUTPUT_POSSIBLY_TRUNCATED": "truncation",
        }
        if self.validation_stage != expected_stages[self.reason_code]:
            raise ValueError("output validation reason and stage do not match")
        if self.reason_code == "OUTPUT_TRUNCATED" and self.finish_reason != "length":
            raise ValueError("definite truncation requires a length finish reason")
        if (
            self.reason_code == "OUTPUT_POSSIBLY_TRUNCATED"
            and self.finish_reason is not None
        ):
            raise ValueError(
                "possible truncation requires an unavailable finish reason"
            )
        return self


class _StrictOutputError(ValueError):
    """Carry one finite output failure and only content-free safe counts."""

    def __init__(
        self,
        reason_code: OutputValidationReason,
        validation_stage: OutputValidationStage,
        *,
        missing_field_count: int | None = None,
        extra_field_count: int | None = None,
        unknown_reference_count: int | None = None,
        unknown_risk_count: int | None = None,
    ) -> None:
        super().__init__(reason_code)
        self.reason_code = reason_code
        self.validation_stage = validation_stage
        self.missing_field_count = missing_field_count
        self.extra_field_count = extra_field_count
        self.unknown_reference_count = unknown_reference_count
        self.unknown_risk_count = unknown_risk_count


class _DuplicateJsonMember(ValueError):
    pass


class _JsonTopLevelNotObject(ValueError):
    pass


def _strict_json_object(value: str) -> dict[str, Any]:
    """Parse one strict JSON object and reject duplicate/non-finite members.

    Args:
        value: Exact model completion text.

    Returns:
        Parsed JSON object.

    Raises:
        ValueError: If the completion is not a strict JSON object.
    """

    def reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, item in pairs:
            if key in result:
                raise _DuplicateJsonMember(key)
            result[key] = item
        return result

    parsed = json.loads(
        value,
        object_pairs_hook=reject_duplicates,
        parse_constant=lambda constant: (_ for _ in ()).throw(ValueError(constant)),
    )
    if not isinstance(parsed, dict):
        raise _JsonTopLevelNotObject
    return parsed


async def _read_bounded_body(request: Request) -> bytes:
    """Read a request stream without buffering beyond the service limit.

    Args:
        request: Incoming internal HTTP request.

    Returns:
        Complete request bytes.

    Raises:
        OverflowError: If the request exceeds the byte limit.
    """
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAXIMUM_REQUEST_BYTES:
            raise OverflowError
        body.extend(chunk)
    return bytes(body)


def _error(
    code: str,
    status_code: int,
    *,
    details: _OutputValidationDetails | None = None,
    usage: GenerationUsageResponse | None = None,
    request_profile: GenerationRequestProfile | None = None,
    provider_call_started: bool | None = None,
) -> JSONResponse:
    """Build a content-free safe error response.

    Args:
        code: Stable machine-readable error code.
        status_code: HTTP response status.

    Returns:
        Bounded JSON error response.
    """
    body: dict[str, Any] = {"code": code}
    if provider_call_started is not None:
        body["provider_call_started"] = provider_call_started
    if details is not None:
        body["details"] = details.model_dump(mode="json")
    if usage is not None:
        body["usage"] = usage.model_dump(mode="json")
    if request_profile is not None:
        body["request_profile"] = request_profile.model_dump(mode="json")
    return JSONResponse(body, status_code=status_code)


def _header_value(request: Request, name: bytes) -> str | None:
    """Return one ASCII header and reject missing, duplicate, or non-ASCII input.

    Args:
        request: Incoming internal HTTP request.
        name: Lowercase header name.

    Returns:
        Header value, or None if it is not exactly one ASCII value.
    """
    values = [
        value
        for header_name, value in request.scope.get("headers", [])
        if header_name.lower() == name
    ]
    if len(values) != 1:
        return None
    try:
        return values[0].decode("ascii")
    except UnicodeDecodeError:
        return None


def _authenticate(request: Request, settings: GenerationWorkerSettings) -> bool:
    """Validate exact token, identity, audience, and scope coordinates.

    Args:
        request: Incoming internal HTTP request.
        settings: Worker authentication settings.

    Returns:
        True only when every service coordinate matches.
    """
    authorization = _header_value(request, b"authorization")
    if authorization is None or not authorization.startswith("Bearer "):
        return False
    supplied = authorization.removeprefix("Bearer ")
    return (
        _TOKEN_PATTERN.fullmatch(supplied) is not None
        and secrets.compare_digest(supplied, settings.token.get_secret_value())
        and _header_value(request, b"x-scs-service-identity") == GENERATION_IDENTITY
        and _header_value(request, b"x-scs-service-audience") == GENERATION_AUDIENCE
        and _header_value(request, b"x-scs-service-scope") == GENERATION_SCOPE
    )


def create_generation_app(
    settings: GenerationWorkerSettings,
    provider_manager: ProviderManager | None = None,
) -> FastAPI:
    """Create the isolated internal API without opening a socket.

    Args:
        settings: Exact service authentication and Provider configuration.
        provider_manager: Optional initialized manager for tests or embedding.

    Returns:
        FastAPI application exposing only the generation route and liveness.
    """

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        if provider_manager is not None:
            app.state.provider_manager = provider_manager
            yield
            return
        runtime_manager = await _initialize_provider_manager()
        app.state.provider_manager = runtime_manager
        try:
            yield
        finally:
            await runtime_manager.terminate()
            from astrbot.core import db_helper, sp

            if sp.db_helper is db_helper:
                await sp.close()
            await db_helper.engine.dispose()

    app = FastAPI(
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.generation_mcp_enabled = False

    @app.get("/internal/health/live", include_in_schema=False)
    async def liveness() -> JSONResponse:
        return JSONResponse({"status": "ok"})

    @app.get(GENERATION_READY_PATH, include_in_schema=False)
    async def generation_readiness(request: Request) -> JSONResponse:
        if not _authenticate(request, settings):
            return _error("AUTH_INVALID", 401)
        try:
            token = settings.token.get_secret_value()
            ip_address(settings.bind_host)
        except (AttributeError, ValueError):
            return _error("GENERATION_CONFIGURATION_INVALID", 503)
        if (
            _TOKEN_PATTERN.fullmatch(token) is None
            or _VISIBLE_ID_PATTERN.fullmatch(settings.provider_id) is None
            or not 1 <= settings.bind_port <= 65_535
            or request.app.state.generation_mcp_enabled is not False
        ):
            return _error("GENERATION_CONFIGURATION_INVALID", 503)
        manager = getattr(request.app.state, "provider_manager", None)
        if manager is None:
            return _error("GENERATION_PROVIDER_MANAGER_NOT_READY", 503)
        try:
            resolved = await manager.get_provider_by_id(settings.provider_id)
        except Exception:
            return _error("GENERATION_PROVIDER_MANAGER_NOT_READY", 503)
        if not isinstance(resolved, Provider):
            return _error("GENERATION_PROVIDER_NOT_CONFIGURED", 422)
        provider_type = resolved.provider_config.get("type")
        if (
            not isinstance(resolved, ProviderOpenAIOfficial)
            or provider_type != "openai_chat_completion"
        ):
            return _error("GENERATION_BUDGET_UNENFORCEABLE", 422)
        model_name = resolved.get_model()
        if (
            not isinstance(model_name, str)
            or not model_name
            or len(model_name) > 256
            or re.search(r"[\x00-\x1f\x7f]", model_name) is not None
        ):
            return _error("GENERATION_MODEL_NOT_CONFIGURED", 422)
        return JSONResponse(
            {
                "status": "ready",
                "providerId": settings.provider_id,
                "providerType": provider_type,
                "modelName": model_name,
                "maximumOutputTokensEnforceable": True,
            }
        )

    @app.post(GENERATION_PATH, include_in_schema=False)
    async def generate_draft(request: Request) -> JSONResponse:
        if not _authenticate(request, settings):
            return _error("AUTH_INVALID", 401)
        content_type = _header_value(request, b"content-type")
        if (
            content_type is None
            or content_type.split(";", 1)[0].strip().casefold() != "application/json"
        ):
            return _error("CONTENT_TYPE_UNSUPPORTED", 415)
        content_encoding = _header_value(request, b"content-encoding")
        if content_encoding is not None and content_encoding.casefold() != "identity":
            return _error("CONTENT_ENCODING_UNSUPPORTED", 415)
        try:
            body = await _read_bounded_body(request)
        except OverflowError:
            return _error("REQUEST_BODY_TOO_LARGE", 413)
        except Exception:
            return _error("REQUEST_STREAM_INVALID", 400)
        try:
            payload = GenerateDraftRequest.model_validate_json(body)
        except (ValidationError, ValueError):
            return _error("GENERATION_REQUEST_INVALID", 422)
        now = datetime.now(UTC)
        if payload.deadline <= now or payload.deadline > now + timedelta(seconds=120):
            return _error("GENERATION_DEADLINE_INVALID", 409)
        if len(set(payload.allowed_risk_codes)) != len(payload.allowed_risk_codes):
            return _error("GENERATION_REQUEST_INVALID", 422)
        reference_ids = [item.ref_id for item in payload.references]
        if len(set(reference_ids)) != len(reference_ids):
            return _error("GENERATION_REQUEST_INVALID", 422)
        expected_controls = {
            "fast_grounded_v1": ("disabled", None),
            "deep_grounded_v1": ("enabled", "high"),
            "clarify_safe_v1": ("enabled", None),
        }
        expected_thinking, expected_effort = expected_controls[payload.selected_profile]
        profile_facts = {
            "application_maximum_attempts": 1,
            "maximum_output_tokens": PROFILE_OUTPUT_TOKENS,
            "model": PROFILE_MODEL,
            "profile_version": PROFILE_VERSION,
            "reasoning_effort": expected_effort,
            "repair_call_count": 0,
            "sdk_retry_count": 0,
            "selected_profile": payload.selected_profile,
            "stream": False,
            "structured_output": "json_object",
            "thinking_mode": expected_thinking,
            "tools_enabled": False,
        }
        encoded_profile = json.dumps(
            profile_facts,
            ensure_ascii=True,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        expected_profile_digest = "sha-256:" + base64.urlsafe_b64encode(
            hashlib.sha256(encoded_profile).digest()
        ).rstrip(b"=").decode("ascii")
        if (
            payload.profile_version != PROFILE_VERSION
            or payload.thinking_mode != expected_thinking
            or payload.reasoning_effort != expected_effort
            or payload.maximum_output_tokens != PROFILE_OUTPUT_TOKENS
            or payload.expected_profile_digest != expected_profile_digest
        ):
            return _error("GENERATION_PROFILE_INVALID", 422)

        manager: ProviderManager = request.app.state.provider_manager
        resolved = await manager.get_provider_by_id(settings.provider_id)
        if not isinstance(resolved, Provider):
            return _error("GENERATION_PROVIDER_NOT_CONFIGURED", 422)
        if (
            not isinstance(resolved, ProviderOpenAIOfficial)
            or resolved.provider_config.get("type") != "openai_chat_completion"
        ):
            return _error("GENERATION_BUDGET_UNENFORCEABLE", 422)
        prompt = json.dumps(
            {
                "conversation_context": [
                    item.model_dump() for item in payload.conversation_context
                ],
                "references": [item.model_dump() for item in payload.references],
                "allowed_risk_codes": payload.allowed_risk_codes,
                "response_contract": {
                    "text": "string",
                    "used_ref_ids": ["ref-id"],
                    "risk_flags": ["allowed-risk-code"],
                },
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
        remaining = (payload.deadline - now).total_seconds()
        try:
            async with asyncio.timeout(remaining):
                completion = await resolved.text_chat(
                    prompt=prompt,
                    system_prompt=payload.system_prompt,
                    func_tool=None,
                    image_urls=[],
                    audio_urls=[],
                    request_max_retries=1,
                    model=PROFILE_MODEL,
                    max_tokens=PROFILE_OUTPUT_TOKENS,
                    response_format={"type": "json_object"},
                    thinking={"type": payload.thinking_mode},
                    reasoning_effort=payload.reasoning_effort,
                )
        except TimeoutError:
            return _error(
                "GENERATION_PROVIDER_UNCERTAIN",
                504,
                provider_call_started=True,
            )
        except Exception:
            return _error(
                "GENERATION_PROVIDER_UNCERTAIN",
                503,
                provider_call_started=True,
            )
        try:
            raw_request_profile = completion.request_profile
            if not isinstance(raw_request_profile, Mapping):
                raise TypeError
            request_profile = GenerationRequestProfile.model_validate(
                {
                    **raw_request_profile,
                    "selected_profile": payload.selected_profile,
                    "profile_version": payload.profile_version,
                    "repair_call_count": 0,
                    "expected_profile_digest": payload.expected_profile_digest,
                },
                strict=True,
            )
        except (ValidationError, ValueError, TypeError):
            return _error(
                "PROFILE_ATTESTATION_FAILED",
                422,
                provider_call_started=True,
            )
        reasoning_content = (
            completion.reasoning_content
            if isinstance(completion.reasoning_content, str)
            else ""
        )
        if (
            request_profile.request_model_name is None
            or request_profile.request_model_name != PROFILE_MODEL
            or request_profile.response_model_name != PROFILE_MODEL
            or request_profile.maximum_output_tokens != PROFILE_OUTPUT_TOKENS
            or request_profile.token_limit_field != "max_tokens"
            or request_profile.tools_enabled is not False
            or request_profile.stream is not False
            or request_profile.sdk_max_retries != 0
            or request_profile.application_maximum_attempts != 1
            or request_profile.repair_call_count != 0
            or request_profile.structured_output_mode != "json_object"
            or request_profile.thinking_mode != payload.thinking_mode
            or request_profile.reasoning_effort != payload.reasoning_effort
            or request_profile.selected_profile != payload.selected_profile
            or request_profile.profile_version != payload.profile_version
            or request_profile.expected_profile_digest
            != payload.expected_profile_digest
            or request_profile.reasoning_content_present != bool(reasoning_content)
            or request_profile.reasoning_characters != len(reasoning_content)
            or (
                payload.selected_profile == "fast_grounded_v1"
                and bool(reasoning_content)
            )
        ):
            return _error(
                "PROFILE_ATTESTATION_FAILED",
                422,
                request_profile=request_profile,
                provider_call_started=True,
            )
        completion_text = (
            completion.completion_text
            if isinstance(completion.completion_text, str)
            else None
        )
        finish_reason_value = getattr(completion, "normalized_finish_reason", None)
        finish_reason: NormalizedFinishReason | None
        if finish_reason_value in {"stop", "length", "tool_call", "unknown"}:
            finish_reason = finish_reason_value
        elif finish_reason_value is None:
            finish_reason = None
        else:
            finish_reason = "unknown"
        usage = completion.usage
        output_tokens = (
            usage.output
            if usage is not None
            and isinstance(usage.output, int)
            and not isinstance(usage.output, bool)
            and 0 <= usage.output <= 9_007_199_254_740_991
            else None
        )
        raw_usage = getattr(completion.raw_completion, "usage", None)
        completion_details = getattr(raw_usage, "completion_tokens_details", None)
        raw_reasoning_tokens = getattr(completion_details, "reasoning_tokens", 0)
        reasoning_tokens = (
            raw_reasoning_tokens
            if isinstance(raw_reasoning_tokens, int)
            and not isinstance(raw_reasoning_tokens, bool)
            and raw_reasoning_tokens >= 0
            else 0
        )
        output_characters = (
            len(completion_text) if completion_text is not None else None
        )
        output_bytes = None
        output_digest = None
        if completion_text is not None:
            try:
                encoded_output = completion_text.encode("utf-8")
            except UnicodeEncodeError:
                pass
            else:
                output_bytes = len(encoded_output)
                output_digest = "sha-256:" + base64.urlsafe_b64encode(
                    hashlib.sha256(encoded_output).digest()
                ).rstrip(b"=").decode("ascii")
        usage_response = None
        if (
            usage is not None
            and all(
                isinstance(value, int) and not isinstance(value, bool) and value >= 0
                for value in (usage.input_other, usage.input_cached, usage.output)
            )
            and usage.input <= payload.reserved_input_tokens
            and usage.output <= payload.maximum_output_tokens
            and reasoning_tokens <= usage.output
            and usage.total
            <= payload.reserved_input_tokens + payload.maximum_output_tokens
        ):
            usage_response = GenerationUsageResponse(
                input_tokens=usage.input_other,
                cached_input_tokens=usage.input_cached,
                output_tokens=usage.output,
                reasoning_tokens=reasoning_tokens,
                total_tokens=usage.total,
            )
        try:
            if completion.role != "assistant":
                raise _StrictOutputError("ROLE_NOT_ASSISTANT", "role")
            if (
                finish_reason == "tool_call"
                or completion.tools_call_args
                or completion.tools_call_name
                or completion.tools_call_ids
                or completion.tools_call_extra_content
            ):
                raise _StrictOutputError("TOOL_CALL_PRESENT", "tool_call")
            if finish_reason == "length":
                raise _StrictOutputError("OUTPUT_TRUNCATED", "truncation")
            try:
                if completion_text is None:
                    raise TypeError
                parsed_output = _strict_json_object(completion_text)
            except _DuplicateJsonMember as error:
                raise _StrictOutputError("JSON_DUPLICATE_KEY", "json_parse") from error
            except _JsonTopLevelNotObject as error:
                raise _StrictOutputError(
                    "JSON_TOP_LEVEL_NOT_OBJECT", "json_parse"
                ) from error
            except (ValueError, TypeError) as error:
                raise _StrictOutputError("JSON_PARSE_FAILED", "json_parse") from error

            expected_fields = {"text", "used_ref_ids", "risk_flags"}
            actual_fields = set(parsed_output)
            missing_field_count = len(expected_fields - actual_fields)
            extra_field_count = len(actual_fields - expected_fields)
            if missing_field_count:
                raise _StrictOutputError(
                    "SCHEMA_MISSING_FIELD",
                    "schema",
                    missing_field_count=missing_field_count,
                    extra_field_count=extra_field_count,
                )
            if extra_field_count:
                raise _StrictOutputError(
                    "SCHEMA_EXTRA_FIELD",
                    "schema",
                    missing_field_count=missing_field_count,
                    extra_field_count=extra_field_count,
                )
            text = parsed_output["text"]
            used_ref_ids = parsed_output["used_ref_ids"]
            risk_flags = parsed_output["risk_flags"]
            if (
                not isinstance(text, str)
                or not isinstance(used_ref_ids, list)
                or not isinstance(risk_flags, list)
                or any(not isinstance(item, str) for item in used_ref_ids)
                or any(not isinstance(item, str) for item in risk_flags)
                or len(used_ref_ids) > 12
                or len(risk_flags) > 20
                or any(not 1 <= len(item) <= 128 for item in used_ref_ids)
                or any(not 1 <= len(item) <= 128 for item in risk_flags)
            ):
                raise _StrictOutputError("SCHEMA_FIELD_TYPE_INVALID", "schema")
            if not text.strip():
                raise _StrictOutputError("TEXT_EMPTY", "text")
            if len(text) > 8_192:
                raise _StrictOutputError("TEXT_TOO_LONG", "text")
            if len(set(used_ref_ids)) != len(used_ref_ids):
                raise _StrictOutputError("REFERENCE_DUPLICATE", "reference")
            unknown_reference_count = sum(
                ref_id not in reference_ids for ref_id in used_ref_ids
            )
            if unknown_reference_count:
                raise _StrictOutputError(
                    "REFERENCE_UNKNOWN",
                    "reference",
                    unknown_reference_count=unknown_reference_count,
                )
            if len(set(risk_flags)) != len(risk_flags):
                raise _StrictOutputError("RISK_DUPLICATE", "risk")
            unknown_risk_count = sum(
                risk_code not in payload.allowed_risk_codes for risk_code in risk_flags
            )
            if unknown_risk_count:
                raise _StrictOutputError(
                    "RISK_UNKNOWN",
                    "risk",
                    unknown_risk_count=unknown_risk_count,
                )
            try:
                model_output = _ModelOutput.model_validate(parsed_output, strict=True)
            except ValidationError as error:
                raise _StrictOutputError(
                    "SCHEMA_FIELD_TYPE_INVALID", "schema"
                ) from error
        except _StrictOutputError as output_error:
            if (
                output_error.validation_stage in {"json_parse", "schema"}
                and finish_reason is None
                and output_tokens is not None
                and output_tokens
                >= max(1, (payload.maximum_output_tokens * 95 + 99) // 100)
            ):
                output_error = _StrictOutputError(
                    "OUTPUT_POSSIBLY_TRUNCATED",
                    "truncation",
                    missing_field_count=output_error.missing_field_count,
                    extra_field_count=output_error.extra_field_count,
                    unknown_reference_count=output_error.unknown_reference_count,
                    unknown_risk_count=output_error.unknown_risk_count,
                )
            return _error(
                "GENERATION_OUTPUT_INVALID",
                422,
                details=_OutputValidationDetails(
                    reason_code=output_error.reason_code,
                    validation_stage=output_error.validation_stage,
                    finish_reason=finish_reason,
                    output_tokens=output_tokens,
                    maximum_output_tokens=payload.maximum_output_tokens,
                    output_characters=output_characters,
                    output_bytes=output_bytes,
                    output_digest=output_digest,
                    missing_field_count=output_error.missing_field_count,
                    extra_field_count=output_error.extra_field_count,
                    unknown_reference_count=output_error.unknown_reference_count,
                    unknown_risk_count=output_error.unknown_risk_count,
                ),
                usage=usage_response,
                request_profile=request_profile,
                provider_call_started=True,
            )
        model_name = request_profile.response_model_name
        if (
            not isinstance(model_name, str)
            or not model_name
            or len(model_name) > 256
            or re.search(r"[\x00-\x1f\x7f]", model_name) is not None
        ):
            return _error(
                "GENERATION_MODEL_NAME_INVALID",
                422,
                provider_call_started=True,
            )
        if usage_response is None:
            return _error(
                "GENERATION_USAGE_INVALID",
                422,
                provider_call_started=True,
            )
        response = GenerateDraftResponse(
            text=model_output.text,
            used_ref_ids=model_output.used_ref_ids,
            risk_flags=model_output.risk_flags,
            provider_id=settings.provider_id,
            model_name=model_name,
            usage=usage_response,
            finish_reason=finish_reason,
            request_profile=request_profile,
            completed_at=datetime.now(UTC),
        )
        return JSONResponse(response.model_dump(mode="json"))

    if provider_manager is not None:
        app.state.provider_manager = provider_manager
    return app


async def _initialize_provider_manager() -> ProviderManager:
    """Initialize only the AstrBot state needed for configured text Providers.

    Returns:
        Initialized ProviderManager with MCP startup disabled.
    """
    from astrbot.core import astrbot_config, db_helper, sp
    from astrbot.core.astrbot_config_mgr import AstrBotConfigManager
    from astrbot.core.persona_mgr import PersonaManager
    from astrbot.core.provider.manager import ProviderManager
    from astrbot.core.umop_config_router import UmopConfigRouter
    from astrbot.core.utils.migra_helper import migra

    await db_helper.initialize()
    if sp.db_helper is db_helper:
        await sp.initialize()
    router = UmopConfigRouter(sp=sp)
    await router.initialize()
    config_manager = AstrBotConfigManager(
        default_config=astrbot_config,
        ucr=router,
        sp=sp,
    )
    await config_manager.initialize()
    await migra(db_helper, config_manager, router, config_manager)
    persona_manager = PersonaManager(db_helper, config_manager)
    await persona_manager.initialize()
    provider_manager = ProviderManager(config_manager, db_helper, persona_manager)
    await provider_manager.initialize(initialize_mcp=False)
    return provider_manager


def main(argv: Sequence[str] | None = None) -> None:
    """Run the internal generation-only API process.

    Args:
        argv: Optional command-line arguments for tests.
    """
    _configure_generation_logging()
    parser = argparse.ArgumentParser(
        description="Run the AstrBot Customer Service Generation Worker."
    )
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    args = parser.parse_args(argv)
    settings = GenerationWorkerSettings.from_environment()
    host = args.host or settings.bind_host
    port = args.port or settings.bind_port
    ip_address(host)
    if not 1 <= port <= 65_535:
        parser.error("--port must be between 1 and 65535")
    uvicorn.run(
        create_generation_app(settings),
        host=host,
        port=port,
        access_log=False,
        server_header=False,
        date_header=False,
        log_config=None,
    )


if __name__ == "__main__":
    main()
