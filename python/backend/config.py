"""Provider configuration and ordered model fallback chains."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

MISSING_PROVIDER_MSG = (
    "Selected provider '{provider}' is not available or missing configuration. "
    "Please check your extension settings and configuration."
)

GEMINI_MODELS = ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]
OPENROUTER_DEFAULT = "openrouter/auto"
OLLAMA_DEFAULT = "llama3.2:3b"
HUGGINGFACE_DEFAULT = "meta-llama/Meta-Llama-3.1-8B-Instruct"
HUGGINGFACE_BASE_URL = "https://api-inference.huggingface.co"


@dataclass
class ProviderConfig:
    provider: str
    base_url: str
    kind: str  # 'openai_compatible' | 'gemini'
    auth: str  # 'api_key' | 'bearer' | 'none'
    models: list[str] = field(default_factory=list)


def _split_models(value: Any, fallback: list[str]) -> list[str]:
    if value is None:
        return list(fallback)
    if isinstance(value, (list, tuple)):
        parts = [str(p).strip() for p in value if str(p).strip()]
        return parts or list(fallback)
    text = str(value).strip()
    if not text:
        return list(fallback)
    parts = [p.strip() for p in text.replace(",", "\n").split("\n") if p.strip()]
    return parts or list(fallback)


def _model_chain(models: list[str], fallbacks: Any) -> list[str]:
    result = list(models)
    for model in _split_models(fallbacks, []):
        if model not in result:
            result.append(model)
    return result


def _strip_chat_completions(base: str) -> str:
    base = (base or "").strip().rstrip("/")
    if base.endswith("/chat/completions"):
        base = base[: -len("/chat/completions")]
    return base


def _ensure_v1(base: str) -> str:
    if "/v1" in base:
        return base
    return base + "/v1"


def get_provider_config(provider: str | None, settings: dict[str, Any]) -> ProviderConfig:
    provider = (provider or settings.get("llm.provider") or "openrouter").strip().lower()
    if provider == "claude":
        models = _model_chain(_split_models(settings.get("llm.model"), ["claude-sonnet-5"]), settings.get("llm.fallbackModels"))
        return ProviderConfig("claude", "https://api.anthropic.com/v1", "anthropic", "api_key", models)
    if provider == "gemini":
        base = (settings.get("gemini.baseUrl") or "https://generativelanguage.googleapis.com").rstrip("/")
        models = _model_chain(_split_models(settings.get("gemini.models"), GEMINI_MODELS), settings.get("llm.fallbackModels"))
        return ProviderConfig("gemini", base, "gemini", "api_key", models)
    if provider == "ollama":
        base = _strip_chat_completions(settings.get("llm.baseUrl") or "http://localhost:11434/api/chat")
        if not base.endswith("/v1"):
            base = _ensure_v1(base)
        models = _model_chain(
            _split_models(settings.get("ollama.models") or settings.get("llm.model"), [OLLAMA_DEFAULT]),
            settings.get("llm.fallbackModels"),
        )
        return ProviderConfig("ollama", base, "openai_compatible", "none", models)
    if provider == "custom":
        base = _strip_chat_completions(settings.get("llm.baseUrl") or "")
        if not base:
            raise ProviderUnavailable("custom", MISSING_PROVIDER_MSG.format(provider="custom"), missing=True)
        if not base.endswith("/v1"):
            base = _ensure_v1(base)
        models = _model_chain(_split_models(settings.get("llm.model"), [str(settings.get("llm.model") or "gpt-4o-mini")]), settings.get("llm.fallbackModels"))
        return ProviderConfig("custom", base, "openai_compatible", "api_key", models)
    if provider == "huggingface":
        base = _strip_chat_completions(settings.get("huggingface.baseUrl") or HUGGINGFACE_BASE_URL)
        if not base.endswith("/v1"):
            base = _ensure_v1(base)
        models = _model_chain(_split_models(settings.get("huggingface.models") or settings.get("llm.model"), [HUGGINGFACE_DEFAULT]), settings.get("llm.fallbackModels"))
        return ProviderConfig("huggingface", base, "openai_compatible", "api_key", models)
    if provider == "groq":
        base = _strip_chat_completions(settings.get("llm.baseUrl") or "https://api.groq.com/openai/v1")
        if not base.endswith("/v1"):
            base = _ensure_v1(base)
        models = _model_chain(_split_models(settings.get("llm.model"), ["openai/gpt-oss-120b"]), settings.get("llm.fallbackModels"))
        return ProviderConfig("groq", base, "openai_compatible", "api_key", models)
    base = _strip_chat_completions(settings.get("llm.baseUrl") or "https://openrouter.ai/api/v1")
    if not base.endswith("/v1"):
        base = _ensure_v1(base)
    models = _model_chain(_split_models(settings.get("llm.model"), [OPENROUTER_DEFAULT]), settings.get("llm.fallbackModels"))
    return ProviderConfig("openrouter", base, "openai_compatible", "api_key", models)


def provider_has_credentials(provider: str, settings: dict[str, Any], credential: str | None) -> bool:
    if provider == "ollama":
        return True
    if provider == "gemini":
        return bool(credential or settings.get("gemini.apiKey"))
    if provider == "custom":
        return bool(credential or settings.get("llm.apiKey"))
    if provider == "huggingface":
        return bool(credential or settings.get("huggingface.apiKey") or settings.get("llm.apiKey"))
    return bool(credential or settings.get("llm.apiKey"))


class ProviderUnavailable(RuntimeError):
    def __init__(self, provider: str, message: str, missing: bool = False):
        self.provider = provider
        self.missing = missing
        super().__init__(message)
