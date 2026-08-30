from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any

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


def _payload(*, deadline_seconds: float = 10) -> dict[str, Any]:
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
        "maximum_output_tokens": 64,
        "reserved_input_tokens": 512,
        "prompt_profile_version": "operator-ai-draft-v1",
        "generation_input_digest": (
            "sha-256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        ),
        "deadline": (
            datetime.now(UTC) + timedelta(seconds=deadline_seconds)
        ).isoformat(),
    }


def _completion(
    content: str = '{"text":"Twelve months.","used_ref_ids":["ref-1"],"risk_flags":[]}',
    **kwargs: Any,
) -> LLMResponse:
    role = kwargs.pop("role", "assistant")
    return LLMResponse(
        role=role,
        completion_text=content,
        usage=TokenUsage(input_other=10, input_cached=2, output=5),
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
    assert response.json() == {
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
    provider = FakeProvider(_completion(reasoning_content="private reasoning"))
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
    assert call["max_tokens"] == 64
    assert call["system_prompt"] == "Return strict JSON only."
    assert "How long is the warranty?" in call["prompt"]
    assert response.json() == {
        "text": "Twelve months.",
        "used_ref_ids": ["ref-1"],
        "risk_flags": [],
        "provider_id": "provider-exact",
        "model_name": "model-exact",
        "usage": {
            "input_tokens": 10,
            "cached_input_tokens": 2,
            "output_tokens": 5,
            "total_tokens": 17,
        },
        "completed_at": response.json()["completed_at"],
    }
    assert "raw_completion" not in response.text
    assert "reasoning" not in response.text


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


def test_tool_call_and_invalid_json_are_deterministically_rejected() -> None:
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
        assert response.json() == {"code": "GENERATION_OUTPUT_INVALID"}
        assert len(provider.calls) == 1


def test_empty_and_oversized_output_are_rejected_without_repair_call() -> None:
    for content in (
        '{"text":"   ","used_ref_ids":[],"risk_flags":[]}',
        json.dumps(
            {"text": "x" * 8_193, "used_ref_ids": [], "risk_flags": []},
            separators=(",", ":"),
        ),
    ):
        provider = FakeProvider(_completion(content))
        app = create_generation_app(  # type: ignore[arg-type]
            _settings(), FakeProviderManager(provider)
        )
        with TestClient(app) as client:
            response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())
        assert response.status_code == 422
        assert response.json()["code"] == "GENERATION_OUTPUT_INVALID"
        assert len(provider.calls) == 1


def test_provider_usage_over_budget_is_not_returned_as_billing_fact() -> None:
    completion = _completion()
    completion.usage = TokenUsage(input_other=10, input_cached=2, output=65)
    provider = FakeProvider(completion)
    app = create_generation_app(  # type: ignore[arg-type]
        _settings(), FakeProviderManager(provider)
    )

    with TestClient(app) as client:
        response = client.post(GENERATION_PATH, headers=_headers(), json=_payload())

    assert response.status_code == 422
    assert response.json() == {"code": "GENERATION_PROVIDER_CONTRACT_VIOLATION"}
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
    assert response.json() == {"code": "GENERATION_PROVIDER_UNCERTAIN"}
    assert len(provider.calls) == 1
