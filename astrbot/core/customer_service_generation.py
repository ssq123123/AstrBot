"""Side-effect-free internal generation worker for Customer Service Drafts."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import secrets
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from ipaddress import ip_address
from typing import TYPE_CHECKING, Annotated, Any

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
MAXIMUM_REQUEST_BYTES = 131_072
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
    content: str = Field(max_length=2_000)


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
    conversation_context: list[GenerationContextItem] = Field(max_length=24)
    references: list[GenerationReferenceInput] = Field(max_length=12)
    allowed_risk_codes: list[RiskCode] = Field(max_length=20)
    maximum_output_tokens: int = Field(ge=1, le=8_192)
    reserved_input_tokens: int = Field(ge=1, le=1_048_576)
    prompt_profile_version: str = Field(min_length=1, max_length=64)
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
    total_tokens: int = Field(ge=0, le=9_007_199_254_740_991)


class GenerateDraftResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    text: str
    used_ref_ids: list[str]
    risk_flags: list[str]
    provider_id: str
    model_name: str
    usage: GenerationUsageResponse
    completed_at: datetime


class _DuplicateJsonMember(ValueError):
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
        raise ValueError("model output must be an object")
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


def _error(code: str, status_code: int) -> JSONResponse:
    """Build a content-free safe error response.

    Args:
        code: Stable machine-readable error code.
        status_code: HTTP response status.

    Returns:
        Bounded JSON error response.
    """
    return JSONResponse({"code": code}, status_code=status_code)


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
                    max_tokens=payload.maximum_output_tokens,
                )
        except TimeoutError:
            return _error("GENERATION_PROVIDER_UNCERTAIN", 504)
        except Exception:
            return _error("GENERATION_PROVIDER_UNCERTAIN", 503)
        if (
            completion.role != "assistant"
            or completion.tools_call_args
            or completion.tools_call_name
            or completion.tools_call_ids
            or completion.tools_call_extra_content
        ):
            return _error("GENERATION_OUTPUT_INVALID", 422)
        try:
            model_output = _ModelOutput.model_validate(
                _strict_json_object(completion.completion_text), strict=True
            )
        except (ValidationError, ValueError, TypeError):
            return _error("GENERATION_OUTPUT_INVALID", 422)
        if (
            not model_output.text.strip()
            or len(set(model_output.used_ref_ids)) != len(model_output.used_ref_ids)
            or len(set(model_output.risk_flags)) != len(model_output.risk_flags)
            or not set(model_output.used_ref_ids).issubset(reference_ids)
            or not set(model_output.risk_flags).issubset(payload.allowed_risk_codes)
        ):
            return _error("GENERATION_OUTPUT_INVALID", 422)
        model_name = resolved.get_model()
        if not model_name or len(model_name) > 256:
            return _error("GENERATION_OUTPUT_INVALID", 422)
        usage = completion.usage
        if (
            usage is None
            or any(
                not isinstance(value, int) or isinstance(value, bool) or value < 0
                for value in (usage.input_other, usage.input_cached, usage.output)
            )
            or usage.input > payload.reserved_input_tokens
            or usage.output > payload.maximum_output_tokens
            or usage.total
            > payload.reserved_input_tokens + payload.maximum_output_tokens
        ):
            return _error("GENERATION_PROVIDER_CONTRACT_VIOLATION", 422)
        usage_response = GenerationUsageResponse(
            input_tokens=usage.input_other,
            cached_input_tokens=usage.input_cached,
            output_tokens=usage.output,
            total_tokens=usage.total,
        )
        response = GenerateDraftResponse(
            text=model_output.text,
            used_ref_ids=model_output.used_ref_ids,
            risk_flags=model_output.risk_flags,
            provider_id=settings.provider_id,
            model_name=model_name,
            usage=usage_response,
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
