from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from astrbot.core.customer_service_generation import (
    GENERATION_AUDIENCE,
    GENERATION_IDENTITY,
    GENERATION_PATH,
    GENERATION_READY_PATH,
    GENERATION_SCOPE,
    GenerationWorkerSettings,
    _configure_generation_logging,
    create_generation_app,
)
from astrbot.core.provider.entities import LLMResponse, TokenUsage
from astrbot.core.provider.provider import Provider
from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial


class FakeProvider(ProviderOpenAIOfficial):
    def __init__(self, completion: LLMResponse, *, delay: float = 0) -> None:
        Provider.__init__(
            self,
            {"id": "provider-exact", "type": "openai_chat_completion"},
            {},
        )
        self.set_model("model-exact")
        self.completion = completion
        self.delay = delay
        self.calls: list[dict[str, Any]] = []

    def get_current_key(self) -> str:
        return ""

    def set_key(self, key: str) -> None:
        del key

    async def get_models(self) -> list[str]:
        return [self.get_model()]

    async def text_chat(self, **kwargs: Any) -> LLMResponse:
        self.calls.append(kwargs)
        if self.delay:
            await asyncio.sleep(self.delay)
        return self.completion


class FakeProviderManager:
    def __init__(self, provider: Provider | None) -> None:
        self.provider = provider
        self.requested_ids: list[str] = []

    async def get_provider_by_id(self, provider_id: str) -> Provider | None:
        self.requested_ids.append(provider_id)
        return self.provider


def _settings() -> GenerationWorkerSettings:
    return GenerationWorkerSettings(
        token=SecretStr("T" * 43), provider_id="provider-exact"
    )


def _headers() -> dict[str, str]:
    return {
        "Authorization": f"Bearer {'T' * 43}",
        "X-SCS-Service-Identity": GENERATION_IDENTITY,
        "X-SCS-Service-Audience": GENERATION_AUDIENCE,
        "X-SCS-Service-Scope": GENERATION_SCOPE,
    }


def _payload(
    *,
    deadline_seconds: float = 10,
    selected_profile: str = "fast_grounded_v1",
) -> dict[str, Any]:
    thinking_mode = "disabled" if selected_profile == "fast_grounded_v1" else "enabled"
    reasoning_effort = "high" if selected_profile == "deep_grounded_v1" else None
    profile_facts = {
        "application_maximum_attempts": 1,
        "maximum_output_tokens": 8192,
        "model": "deepseek-v4-pro",
        "profile_version": "v1",
        "reasoning_effort": reasoning_effort,
        "repair_call_count": 0,
        "sdk_retry_count": 0,
        "selected_profile": selected_profile,
        "stream": False,
        "structured_output": "json_object",
        "thinking_mode": thinking_mode,
        "tools_enabled": False,
    }
    encoded = json.dumps(
        profile_facts, ensure_ascii=True, separators=(",", ":"), sort_keys=True
    ).encode()
    profile_digest = (
        "sha-256:"
        + base64.urlsafe_b64encode(hashlib.sha256(encoded).digest())
        .rstrip(b"=")
        .decode()
    )
    return {
        "attempt_id": "attempt-1",
        "conversation_id": "conversation-1",
        "expected_authorization_version": 4,
        "system_prompt": "Return strict JSON only.",
        "conversation_context": [
            {"role": "customer", "content": "How long is the warranty?"}
        ],
        "references": [
            {
                "ref_id": "ref-1",
                "source_title": "Warranty",
                "snippet": "The warranty lasts twelve months.",
                "score": 0.92,
                "rank": 1,
            }
        ],
        "allowed_risk_codes": ["POLICY_UNCERTAIN"],
        "maximum_output_tokens": 8192,
        "reserved_input_tokens": 512,
        "prompt_profile_version": "operator-ai-draft-dynamic-v1",
        "selected_profile": selected_profile,
        "profile_version": "v1",
        "thinking_mode": thinking_mode,
        "reasoning_effort": reasoning_effort,
        "expected_profile_digest": profile_digest,
        "generation_input_digest": (
            "sha-256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        ),
        "deadline": (
            datetime.now(UTC) + timedelta(seconds=deadline_seconds)
        ).isoformat(),
    }


def _request_profile(
    *,
    maximum_output_tokens: int = 8192,
    reasoning_content: str | None = None,
    thinking_mode: str = "disabled",
    reasoning_effort: str | None = None,
    **overrides: Any,
) -> dict[str, Any]:
    profile = {
        "request_model_name": "deepseek-v4-pro",
        "response_model_name": "deepseek-v4-pro",
        "maximum_output_tokens": maximum_output_tokens,
        "token_limit_field": "max_tokens",
        "structured_output_mode": "json_object",
        "thinking_mode": thinking_mode,
        "reasoning_effort": reasoning_effort,
        "tools_enabled": False,
        "stream": False,
        "sdk_max_retries": 0,
        "application_maximum_attempts": 1,
        "reasoning_content_present": bool(reasoning_content),
        "reasoning_characters": len(reasoning_content or ""),
        "effective_request_profile_digest": (
            "sha-256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
        ),
    }
    profile.update(overrides)
    return profile


def _attested_profile(
    *,
    selected_profile: str = "fast_grounded_v1",
    reasoning_content: str | None = None,
) -> dict[str, Any]:
    payload = _payload(selected_profile=selected_profile)
    return {
        **_request_profile(
            reasoning_content=reasoning_content,
            thinking_mode=payload["thinking_mode"],
            reasoning_effort=payload["reasoning_effort"],
        ),
        "selected_profile": selected_profile,
        "profile_version": "v1",
        "repair_call_count": 0,
        "expected_profile_digest": payload["expected_profile_digest"],
    }


def _completion(
    content: str = '{"text":"Twelve months.","used_ref_ids":["ref-1"],"risk_flags":[]}',
    *,
    output_tokens: int = 5,
    **kwargs: Any,
) -> LLMResponse:
    role = kwargs.pop("role", "assistant")
    reasoning_content = kwargs.get("reasoning_content")
    kwargs.setdefault(
        "request_profile", _request_profile(reasoning_content=reasoning_content)
    )
    return LLMResponse(
        role=role,
        completion_text=content,
        usage=TokenUsage(input_other=10, input_cached=2, output=output_tokens),
        **kwargs,
    )


def test_generation_only_logging_suppresses_sensitive_debug() -> None:
    logger_names = ("astrbot", "openai", "httpx", "httpcore")
    loggers = {name: logging.getLogger(name) for name in logger_names}
    previous_levels = {name: logger.level for name, logger in loggers.items()}
    root_level = logging.getLogger().level
    try:
        for logger in loggers.values():
            logger.setLevel(logging.DEBUG)

        _configure_generation_logging()

        assert loggers["astrbot"].level == logging.INFO
        assert not loggers["astrbot"].isEnabledFor(logging.DEBUG)
        for name in ("openai", "httpx", "httpcore"):
            assert loggers[name].level == logging.WARNING
            assert not loggers[name].isEnabledFor(logging.INFO)
        assert logging.getLogger().level == root_level
    finally:
        for name, level in previous_levels.items():
            loggers[name].setLevel(level)


def test_authenticated_readiness_is_bounded_and_never_calls_provider() -> None:
    provider = FakeProvider(_completion())
    manager = FakeProviderManager(provider)
    app = create_generation_app(_settings(), manager)  # type: ignore[arg-type]

    with TestClient(app) as client:
        unauthenticated = client.get(GENERATION_READY_PATH)
        response = client.get(GENERATION_READY_PATH, headers=_headers())

    assert unauthenticated.status_code == 401
    assert unauthenticated.json() == {"code": "AUTH_INVALID"}
    assert response.status_code == 200
    body = response.json()
    assert body == {
        "status": "ready",
        "providerId": "provider-exact",
        "providerType": "openai_chat_completion",
        "modelName": "model-exact",
        "maximumOutputTokensEnforceable": True,
    }
    assert manager.requested_ids == ["provider-exact"]
    assert provider.calls == []
    assert "T" * 43 not in response.text
    assert "api_key" not in response.text.casefold()
    assert "base_url" not in response.text.casefold()


def test_readiness_fails_closed_for_missing_or_unverified_provider() -> None:
    missing_manager = FakeProviderManager(None)
    missing_app = create_generation_app(  # type: ignore[arg-type]
        _settings(), missing_manager
    )
    unverified_provider = FakeProvider(_completion())
    unverified_provider.provider_config["type"] = "unknown_chat_completion"
    unverified_app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(unverified_provider)
    )

    with TestClient(missing_app) as client:
        missing = client.get(GENERATION_READY_PATH, headers=_headers())
    with TestClient(unverified_app) as client:
        unverified = client.get(GENERATION_READY_PATH, headers=_headers())

    assert missing.status_code == 422
    assert missing.json() == {"code": "GENERATION_PROVIDER_NOT_CONFIGURED"}
    assert unverified.status_code == 422
    assert unverified.json() == {"code": "GENERATION_BUDGET_UNENFORCEABLE"}
    assert unverified_provider.calls == []


def test_readiness_fails_closed_for_model_mcp_or_process_configuration() -> None:
    model_provider = FakeProvider(_completion())
    model_provider.set_model("")
    model_app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(model_provider)
    )
    mcp_provider = FakeProvider(_completion())
    mcp_app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(mcp_provider)
    )
    mcp_app.state.generation_mcp_enabled = True
    invalid_settings = GenerationWorkerSettings(
        token=SecretStr("T" * 43), provider_id=""
    )
    invalid_app = create_generation_app(  # type: ignore[arg-type]
        invalid_settings, FakeProviderManager(FakeProvider(_completion()))
    )

    with TestClient(model_app) as client:
        model = client.get(GENERATION_READY_PATH, headers=_headers())
    with TestClient(mcp_app) as client:
        mcp = client.get(GENERATION_READY_PATH, headers=_headers())
    with TestClient(invalid_app) as client:
        invalid = client.get(GENERATION_READY_PATH, headers=_headers())

    assert model.status_code == 422
    assert model.json() == {"code": "GENERATION_MODEL_NOT_CONFIGURED"}
    assert mcp.status_code == 503
    assert mcp.json() == {"code": "GENERATION_CONFIGURATION_INVALID"}
    assert invalid.status_code == 503
    assert invalid.json() == {"code": "GENERATION_CONFIGURATION_INVALID"}
    assert model_provider.calls == []
    assert mcp_provider.calls == []


def test_exact_provider_and_side_effect_free_call_contract() -> None:
    provider = FakeProvider(_completion())
    manager = FakeProviderManager(provider)
    app = create_generation_app(_settings(), manager)  # type: ignore[arg-type]
    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 200
    assert manager.requested_ids == ["provider-exact"]
    assert len(provider.calls) == 1
    call = provider.calls[0]
    assert call["func_tool"] is None
    assert call["image_urls"] == []
    assert call["audio_urls"] == []
    assert call["request_max_retries"] == 1
    assert call["max_tokens"] == 8192
    assert call["model"] == "deepseek-v4-pro"
    assert call["response_format"] == {"type": "json_object"}
    assert call["thinking"] == {"type": "disabled"}
    assert call["reasoning_effort"] is None
    assert call["system_prompt"] == "Return strict JSON only."
    assert "How long is the warranty?" in call["prompt"]
    body = response.json()
    assert body == {
        "text": "Twelve months.",
        "used_ref_ids": ["ref-1"],
        "risk_flags": [],
        "provider_id": "provider-exact",
        "model_name": "deepseek-v4-pro",
        "usage": {
            "input_tokens": 10,
            "cached_input_tokens": 2,
            "output_tokens": 5,
            "reasoning_tokens": 0,
            "total_tokens": 17,
        },
        "finish_reason": None,
        "request_profile": _attested_profile(),
        "completed_at": body["completed_at"],
    }
    assert "raw_completion" not in response.text
    assert "private reasoning" not in response.text


def test_worker_preserves_effective_digest_instead_of_overwriting_it() -> None:
    provider = FakeProvider(_completion())
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )
    payload = _payload()

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=payload)

    assert response.status_code == 200
    profile = response.json()["request_profile"]
    assert profile["expected_profile_digest"] == payload["expected_profile_digest"]
    assert profile["effective_request_profile_digest"] == (
        "sha-256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
    )
    assert (
        profile["effective_request_profile_digest"]
        != profile["expected_profile_digest"]
    )


def test_deep_profile_enables_high_effort_without_returning_reasoning() -> None:
    reasoning = "private reasoning"
    provider = FakeProvider(
        _completion(
            reasoning_content=reasoning,
            request_profile=_request_profile(
                reasoning_content=reasoning,
                thinking_mode="enabled",
                reasoning_effort="high",
            ),
        )
    )
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(
            GENERATION_PATH,
            headers=_headers(),
            json=_payload(selected_profile="deep_grounded_v1"),
        )

    assert response.status_code == 200
    assert len(provider.calls) == 1
    assert provider.calls[0]["max_tokens"] == 8192
    assert provider.calls[0]["response_format"] == {"type": "json_object"}
    assert provider.calls[0]["thinking"] == {"type": "enabled"}
    assert provider.calls[0]["reasoning_effort"] == "high"
    assert response.json()["request_profile"] == _attested_profile(
        selected_profile="deep_grounded_v1", reasoning_content=reasoning
    )
    assert reasoning not in response.text


def test_clarify_profile_enables_thinking_without_effort_or_second_call() -> None:
    provider = FakeProvider(
        _completion(
            request_profile=_request_profile(
                thinking_mode="enabled",
                reasoning_effort=None,
            )
        )
    )
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(
            GENERATION_PATH,
            headers=_headers(),
            json=_payload(selected_profile="clarify_safe_v1"),
        )

    assert response.status_code == 200
    assert len(provider.calls) == 1
    assert provider.calls[0]["max_tokens"] == 8192
    assert provider.calls[0]["response_format"] == {"type": "json_object"}
    assert provider.calls[0]["thinking"] == {"type": "enabled"}
    assert provider.calls[0]["reasoning_effort"] is None
    assert response.json()["request_profile"]["selected_profile"] == ("clarify_safe_v1")


def test_auth_and_provider_id_fail_closed_before_generation() -> None:
    provider = FakeProvider(_completion())
    manager = FakeProviderManager(provider)
    app = create_generation_app(_settings(), manager)  # type: ignore[arg-type]
    with TestClient(app) as client:
        assert client.post(GENERATION_PATH, json=_payload()).status_code == 401
        missing = FakeProviderManager(None)
        missing_app = create_generation_app(
            _settings(),
            missing,  # type: ignore[arg-type]
        )
        with TestClient(missing_app) as missing_client:
            response = missing_client.post(
                GENERATION_PATH, headers=_headers(), json=_payload()
            )
    assert response.status_code == 422
    assert response.json() == {"code": "GENERATION_PROVIDER_NOT_CONFIGURED"}
    assert provider.calls == []


def test_provider_without_verified_output_budget_support_fails_closed() -> None:
    provider = FakeProvider(_completion())
    provider.provider_config["type"] = "unknown_chat_completion"
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 422
    assert response.json() == {"code": "GENERATION_BUDGET_UNENFORCEABLE"}
    assert provider.calls == []


@pytest.mark.parametrize(
    ("completion", "reason_code", "validation_stage", "expected_counts"),
    [
        (
            _completion(
                '{"text":"answer","used_ref_ids":[],"risk_flags":[]}',
                role="err",
            ),
            "ROLE_NOT_ASSISTANT",
            "role",
            {},
        ),
        (
            _completion(
                tools_call_name=["network"],
                tools_call_args=[{}],
                tools_call_ids=["call-1"],
            ),
            "TOOL_CALL_PRESENT",
            "tool_call",
            {},
        ),
        (_completion("TOP_SECRET_NOT_JSON"), "JSON_PARSE_FAILED", "json_parse", {}),
        (
            _completion(
                '{"text":"first","text":"second","used_ref_ids":[],"risk_flags":[]}'
            ),
            "JSON_DUPLICATE_KEY",
            "json_parse",
            {},
        ),
        (
            _completion('["not", "an", "object"]'),
            "JSON_TOP_LEVEL_NOT_OBJECT",
            "json_parse",
            {},
        ),
        (
            _completion('{"used_ref_ids":[],"risk_flags":[]}'),
            "SCHEMA_MISSING_FIELD",
            "schema",
            {"missing_field_count": 1, "extra_field_count": 0},
        ),
        (
            _completion(
                '{"text":"answer","used_ref_ids":[],"risk_flags":[],"explanation":"secret"}'
            ),
            "SCHEMA_EXTRA_FIELD",
            "schema",
            {"missing_field_count": 0, "extra_field_count": 1},
        ),
        (
            _completion('{"text":1,"used_ref_ids":[],"risk_flags":[]}'),
            "SCHEMA_FIELD_TYPE_INVALID",
            "schema",
            {},
        ),
        (
            _completion('{"text":"   ","used_ref_ids":[],"risk_flags":[]}'),
            "TEXT_EMPTY",
            "text",
            {},
        ),
        (
            _completion(
                json.dumps(
                    {"text": "x" * 8_193, "used_ref_ids": [], "risk_flags": []},
                    separators=(",", ":"),
                )
            ),
            "TEXT_TOO_LONG",
            "text",
            {},
        ),
        (
            _completion(
                '{"text":"answer","used_ref_ids":["ref-1","ref-1"],"risk_flags":[]}'
            ),
            "REFERENCE_DUPLICATE",
            "reference",
            {},
        ),
        (
            _completion(
                '{"text":"answer","used_ref_ids":["ref-unknown"],"risk_flags":[]}'
            ),
            "REFERENCE_UNKNOWN",
            "reference",
            {"unknown_reference_count": 1},
        ),
        (
            _completion(
                '{"text":"answer","used_ref_ids":[],"risk_flags":["POLICY_UNCERTAIN","POLICY_UNCERTAIN"]}'
            ),
            "RISK_DUPLICATE",
            "risk",
            {},
        ),
        (
            _completion('{"text":"answer","used_ref_ids":[],"risk_flags":["UNKNOWN"]}'),
            "RISK_UNKNOWN",
            "risk",
            {"unknown_risk_count": 1},
        ),
        (
            _completion(normalized_finish_reason="length"),
            "OUTPUT_TRUNCATED",
            "truncation",
            {},
        ),
        (
            _completion("truncated-json", output_tokens=8_192),
            "OUTPUT_POSSIBLY_TRUNCATED",
            "truncation",
            {},
        ),
    ],
    ids=[
        "role",
        "tool-call",
        "json-parse",
        "json-duplicate-key",
        "json-top-level-array",
        "missing-field",
        "extra-field",
        "field-type",
        "empty-text",
        "long-text",
        "duplicate-reference",
        "unknown-reference",
        "duplicate-risk",
        "unknown-risk",
        "definite-truncation",
        "possible-truncation",
    ],
)
def test_output_validation_has_exact_bounded_diagnostics(
    completion: LLMResponse,
    reason_code: str,
    validation_stage: str,
    expected_counts: dict[str, int],
) -> None:
    provider = FakeProvider(completion)
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "GENERATION_OUTPUT_INVALID"
    details = body["details"]
    assert set(details) == {
        "reason_code",
        "validation_stage",
        "finish_reason",
        "output_tokens",
        "maximum_output_tokens",
        "output_characters",
        "output_bytes",
        "output_digest",
        "missing_field_count",
        "extra_field_count",
        "unknown_reference_count",
        "unknown_risk_count",
    }
    assert details["reason_code"] == reason_code
    assert details["validation_stage"] == validation_stage
    assert details["maximum_output_tokens"] == 8_192
    assert details["output_digest"].startswith("sha-256:")
    for name, value in expected_counts.items():
        assert details[name] == value
    assert "TOP_SECRET_NOT_JSON" not in response.text
    assert '"explanation"' not in response.text
    assert "raw_completion" not in response.text
    assert "TOP_SECRET_NOT_JSON" not in body["request_profile"].values()
    assert len(provider.calls) == 1
    assert provider.calls[0]["func_tool"] is None


def test_finish_reason_stop_does_not_override_valid_output() -> None:
    provider = FakeProvider(_completion(normalized_finish_reason="stop"))
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 200
    assert response.json()["finish_reason"] == "stop"
    assert len(provider.calls) == 1


def test_worker_accepts_exact_8192_output_limit() -> None:
    provider = FakeProvider(
        _completion(
            request_profile=_request_profile(maximum_output_tokens=8_192),
        )
    )
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(
            GENERATION_PATH,
            headers=_headers(),
            json=_payload(),
        )

    assert response.status_code == 200
    assert provider.calls[0]["max_tokens"] == 8_192
    assert response.json()["request_profile"]["maximum_output_tokens"] == 8_192


def test_worker_rejects_forged_or_inconsistent_request_profile() -> None:
    forged = _request_profile(
        thinking_mode="disabled",
        tools_enabled=True,
    )
    provider = FakeProvider(_completion(request_profile=forged))
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 422
    assert response.json()["code"] == "PROFILE_ATTESTATION_FAILED"
    assert response.json()["request_profile"]["tools_enabled"] is True
    assert response.json()["request_profile"]["selected_profile"] == (
        "fast_grounded_v1"
    )
    assert len(provider.calls) == 1


def test_configured_model_cannot_override_profile_model() -> None:
    provider = FakeProvider(_completion())
    provider.set_model("invalid\nmodel")
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 200
    assert response.json()["model_name"] == "deepseek-v4-pro"
    assert provider.calls[0]["model"] == "deepseek-v4-pro"
    assert len(provider.calls) == 1


def test_every_output_failure_remains_one_call_without_tool_execution() -> None:
    cases = [
        _completion(
            tools_call_name=["network"],
            tools_call_args=[{}],
            tools_call_ids=["call-1"],
        ),
        _completion("not-json"),
        _completion('{"text":"answer","used_ref_ids":["ref-unknown"],"risk_flags":[]}'),
        _completion('{"text":"answer","used_ref_ids":[],"risk_flags":["UNKNOWN"]}'),
        _completion(
            '{"text":"first","text":"second","used_ref_ids":[],"risk_flags":[]}'
        ),
        _completion(
            '{"text":"answer","used_ref_ids":["ref-1"],"risk_flags":[]}',
            role="err",
        ),
    ]
    for completion in cases:
        provider = FakeProvider(completion)
        app = create_generation_app(  # type: ignore[arg-type]
            _settings(), FakeProviderManager(provider)
        )
        with TestClient(app) as client:
            response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())
        assert response.status_code == 422
        assert response.json()["code"] == "GENERATION_OUTPUT_INVALID"
        assert len(provider.calls) == 1
        assert provider.calls[0]["func_tool"] is None


def test_provider_usage_over_budget_is_not_returned_as_billing_fact() -> None:
    completion = _completion()
    completion.usage = TokenUsage(input_other=10, input_cached=2, output=8_193)
    provider = FakeProvider(completion)
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 422
    assert response.json() == {
        "code": "GENERATION_USAGE_INVALID",
        "provider_call_started": True,
    }
    assert len(provider.calls) == 1


def test_provider_timeout_is_uncertain_and_not_retried() -> None:
    provider = FakeProvider(_completion(), delay=0.2)
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )
    with TestClient(app) as client:
        response = client.post(
            GENERATION_PATH,
            headers=_headers(),
            json=_payload(deadline_seconds=0.05),
        )
    assert response.status_code == 504
    assert response.json() == {
        "code": "GENERATION_PROVIDER_UNCERTAIN",
        "provider_call_started": True,
    }
    assert len(provider.calls) == 1
