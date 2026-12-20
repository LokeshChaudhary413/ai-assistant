"""ModelFactory + ResilientModelRouter with intra-provider failover.

The router wraps every model invocation. On rate-limit/quota/overload signals
(HTTP 429/503, ResourceExhausted, quota exceeded) it applies a cooldown and
fails over to the next model in the SAME provider's ordered chain, emitting a
UI event. Cross-provider fallback happens only when explicitly enabled and the
fallback provider is configured and healthy. If every model in the provider is
exhausted, a structured ProviderUnavailable error is raised.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Iterable

import httpx
from langchain_core.messages import BaseMessage, HumanMessage

from .config import (
    MISSING_PROVIDER_MSG,
    ProviderConfig,
    ProviderUnavailable,
    provider_has_credentials,
)

StreamTransport = Callable[..., AsyncIterator[str]]


class RateLimitError(RuntimeError):
    def __init__(self, model: str, retry_after: float | None = None, status: int | None = None):
        self.model = model
        self.retry_after = retry_after
        self.status = status
        super().__init__(f"Rate limit/overload on {model}" + (f" (HTTP {status})" if status else ""))


class ModelUnavailable(RuntimeError):
    def __init__(self, model: str, reason: str):
        self.model = model
        self.reason = reason
        super().__init__(f"{model}: {reason}")


@dataclass
class RouterEvent:
    kind: str  # 'model_switch' | 'cooldown' | 'error'
    message: str
    model: str | None = None
    fallback: str | None = None


def _parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except ValueError:
        return None


def _looks_like_auth_error(detail: str) -> bool:
    text = detail.lower()
    markers = (
        "401", "403", "unauthorized", "forbidden", "authentication", "invalid api",
        "api key", "not signed in", "oauth", "permission", "missing configuration",
    )
    return any(marker in text for marker in markers)


def _msg_to_dict(message: BaseMessage) -> dict[str, str]:
    role = "system" if isinstance(message, BaseMessage) and message.__class__.__name__ == "SystemMessage" else (
        "assistant" if message.__class__.__name__ == "AIMessage" else "user"
    )
    return {"role": role, "content": str(message.content)}


def _messages_to_dicts(messages: Iterable[BaseMessage]) -> list[dict[str, str]]:
    return [_msg_to_dict(m) for m in messages]


async def _http_stream_openai_compatible(
    base_url: str, credential: str | None, model: str, messages: list[BaseMessage], timeout: float = 120.0
) -> AsyncIterator[str]:
    url = base_url if base_url.endswith("/chat/completions") else base_url + "/chat/completions"
    headers = {"Content-Type": "application/json"}
    if credential:
        headers["Authorization"] = f"Bearer {credential}"
    payload = {
        "model": model,
        "messages": _messages_to_dicts(messages),
        "stream": True,
        "temperature": 0.2,
        "max_tokens": 4096,
    }
    async with httpx.AsyncClient(timeout=timeout) as client:
        async with client.stream("POST", url, headers=headers, json=payload) as response:
            if response.status_code in (429, 503):
                raise RateLimitError(model, _parse_retry_after(response.headers.get("retry-after")), response.status_code)
            if response.status_code >= 400:
                detail = ""
                async for chunk in response.aiter_bytes():
                    detail += chunk.decode("utf-8", errors="ignore")
                    if len(detail) > 2000:
                        break
                raise ModelUnavailable(model, f"HTTP {response.status_code} {detail[:300]}")
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                payload_line = line[len("data:"):].strip()
                if not payload_line or payload_line == "[DONE]":
                    continue
                try:
                    data = json.loads(payload_line)
                except json.JSONDecodeError:
                    continue
                if isinstance(data, dict) and data.get("error"):
                    raise ModelUnavailable(model, str(data["error"].get("message", "api error")))
                delta = (data.get("choices") or [{}])[0].get("delta", {}).get("content")
                if delta:
                    yield delta


async def _gemini_stream(
    base_url: str, credential: str | None, model: str, messages: list[BaseMessage], key_based: bool, timeout: float = 120.0
) -> AsyncIterator[str]:
    url = f"{base_url}/models/{model}:streamGenerateContent?alt=sse"
    headers = {"Content-Type": "application/json"}
    if key_based and credential:
        sep = "&" if "?" in url else "?"
        url = f"{url}{sep}key={credential}"
    elif credential:
        headers["Authorization"] = f"Bearer {credential}"
    payload = {
        "contents": [
            {"role": "user" if not message_is_ai(m) else "model", "parts": [{"text": str(m.content)}]}
            for m in messages
        ],
        "generationConfig": {"temperature": 0.2, "maxOutputTokens": 4096},
    }
    async with httpx.AsyncClient(timeout=timeout) as client:
        async with client.stream("POST", url, headers=headers, json=payload) as response:
            if response.status_code in (429, 503):
                raise RateLimitError(model, _parse_retry_after(response.headers.get("retry-after")), response.status_code)
            if response.status_code in (401, 403):
                raise ModelUnavailable(model, "authentication error (check API key or OAuth token)")
            if response.status_code >= 400:
                raise ModelUnavailable(model, f"HTTP {response.status_code}")
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                payload_line = line[len("data:"):].strip()
                if not payload_line:
                    continue
                try:
                    data = json.loads(payload_line)
                except json.JSONDecodeError:
                    continue
                if isinstance(data, dict) and data.get("error"):
                    raise ModelUnavailable(model, str(data["error"].get("message", "api error")))
                for candidate in data.get("candidates") or []:
                    for part in candidate.get("content", {}).get("parts") or []:
                        if part.get("text"):
                            yield part["text"]


async def _anthropic_stream(
    base_url: str, credential: str | None, model: str, messages: list[BaseMessage], timeout: float = 120.0
) -> AsyncIterator[str]:
    system = "\n\n".join(str(message.content) for message in messages if message.__class__.__name__ == "SystemMessage")
    payload = {
        "model": model,
        "max_tokens": 4096,
        "system": system,
        "messages": [item for item in _messages_to_dicts(messages) if item["role"] != "system"],
        "stream": True,
    }
    headers = {"Content-Type": "application/json", "anthropic-version": "2023-06-01"}
    if credential:
        headers["x-api-key"] = credential
    async with httpx.AsyncClient(timeout=timeout) as client:
        async with client.stream("POST", base_url.rstrip("/") + "/messages", headers=headers, json=payload) as response:
            if response.status_code in (429, 503):
                raise RateLimitError(model, _parse_retry_after(response.headers.get("retry-after")), response.status_code)
            if response.status_code >= 400:
                detail = ""
                async for chunk in response.aiter_bytes():
                    detail += chunk.decode("utf-8", errors="ignore")
                    if len(detail) > 2000:
                        break
                raise ModelUnavailable(model, f"HTTP {response.status_code} {detail[:300]}")
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                try:
                    data = json.loads(line[len("data:"):].strip())
                except json.JSONDecodeError:
                    continue
                if data.get("type") == "content_block_delta":
                    text = (data.get("delta") or {}).get("text")
                    if text:
                        yield text
                elif data.get("type") == "error":
                    raise ModelUnavailable(model, str((data.get("error") or {}).get("message", "Claude API error")))


def message_is_ai(message: BaseMessage) -> bool:
    return message.__class__.__name__ == "AIMessage"


def make_transport(config: ProviderConfig) -> StreamTransport:
    async def transport(provider: str, base_url: str, credential: str | None, model: str, messages: list[BaseMessage]) -> AsyncIterator[str]:
        if config.kind == "gemini":
            key_based = config.auth == "api_key"
            async for chunk in _gemini_stream(base_url, credential, model, messages, key_based):
                yield chunk
        elif config.kind == "anthropic":
            async for chunk in _anthropic_stream(base_url, credential, model, messages):
                yield chunk
        else:
            async for chunk in _http_stream_openai_compatible(base_url, credential, model, messages):
                yield chunk

    return transport


@dataclass
class ResilientModelRouter:
    config: ProviderConfig
    credential: str | None = None
    transport: StreamTransport | None = None
    cooldowns: dict[str, float] = field(default_factory=dict)
    _transport: StreamTransport = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._transport = self.transport or make_transport(self.config)

    def _available(self, model: str, now: float) -> bool:
        return self.cooldowns.get(model, 0.0) <= now

    def _cooldown(self, model: str, retry_after: float | None) -> float:
        seconds = retry_after if retry_after is not None else min(60.0, 2.0 ** len(self.cooldowns))
        self.cooldowns[model] = time.monotonic() + seconds
        return seconds

    async def stream(
        self,
        messages: list[BaseMessage],
        emit: Callable[[RouterEvent], None] | None = None,
        cross_provider: str | None = None,
        cross_enabled: bool = False,
        cross_credential: str | None = None,
        cross_settings: dict[str, Any] | None = None,
    ) -> AsyncIterator[str]:
        errors: list[str] = []
        attempted = 0
        for index, model in enumerate(self.config.models):
            now = time.monotonic()
            if not self._available(model, now):
                if emit:
                    emit(RouterEvent("cooldown", f"{model} is cooling down after a rate limit.", model=model))
                continue
            attempted += 1
            try:
                async for chunk in self._transport(
                    self.config.provider, self.config.base_url, self.credential, model, list(messages)
                ):
                    if chunk:
                        yield chunk
                return
            except RateLimitError as exc:
                self._cooldown(exc.model, exc.retry_after)
                nxt = next((m for m in self.config.models[index + 1:] if self._available(m, time.monotonic())), None)
                if emit:
                    emit(RouterEvent(
                        "model_switch",
                        f"Rate limit reached on {exc.model}; switched to {nxt}." if nxt
                        else f"Rate limit reached on {exc.model}; trying next model.",
                        exc.model, nxt,
                    ))
                errors.append(f"{exc.model}: rate limited")
            except ModelUnavailable as exc:
                errors.append(f"{exc.model}: {exc.reason}")
                if emit:
                    emit(RouterEvent("error", f"{exc.model} unavailable: {exc.reason}", exc.model))

        # Cross-provider fallback only when explicitly enabled and configured/healthy.
        if cross_enabled and cross_provider and provider_has_credentials(cross_provider, cross_settings or {}, cross_credential):
            try:
                from .config import get_provider_config as _get_cfg

                cross_cfg = _get_cfg(cross_provider, cross_settings or {})
                cross_router = ResilientModelRouter(cross_cfg, cross_credential, transport=make_transport(cross_cfg))
                async for chunk in cross_router.stream(messages, emit=emit):
                    yield chunk
                return
            except Exception as exc:  # noqa: BLE001 - surfaced as exhaustion
                errors.append(f"cross-provider {cross_provider}: {exc}")

        detail = "; ".join(errors) or "no models configured"
        if not self.config.models:
            raise ProviderUnavailable(
                self.config.provider,
                MISSING_PROVIDER_MSG.format(provider=self.config.provider),
                missing=True,
            )
        if errors and all(_looks_like_auth_error(error) for error in errors):
            raise ProviderUnavailable(
                self.config.provider,
                MISSING_PROVIDER_MSG.format(provider=self.config.provider),
                missing=True,
            )
        if attempted == 0:
            raise ProviderUnavailable(
                self.config.provider,
                f"All models in provider '{self.config.provider}' are cooling down after rate limits.",
            )
        raise ProviderUnavailable(
            self.config.provider,
            f"All models in provider '{self.config.provider}' are unavailable ({detail}).",
        )
