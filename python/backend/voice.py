"""Directory-scoped voice loop: capture -> VAD/STT -> graph -> TTS chunks,
with immediate barge-in cancellation on new user speech onset."""
from __future__ import annotations

import asyncio
import audioop  # type: ignore  # Python 3.14 may not have it; provided via fallback
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Protocol

import httpx


class Stt(Protocol):
    async def transcribe_pcm16(self, pcm: bytes, sample_rate: int = 16000) -> str: ...


class Tts(Protocol):
    async def speak_sentences(self, text: str) -> AsyncIterator[str]: ...


@dataclass
class VoiceConfig:
    sample_rate: int = 16000
    frame_ms: int = 30
    vad_threshold: float = 0.02
    vad_frame_ms: int = 20
    barge_in_energy: float = 0.01


def _rms(pcm: bytes, sample_width: int = 2) -> float:
    if not pcm:
        return 0.0
    try:
        import audioop

        return audioop.rms(pcm, sample_width) / 32767.0
    except Exception:
        # Fallback RMS without audioop.
        samples = len(pcm) // 2
        if samples == 0:
            return 0.0
        total = 0
        for i in range(0, min(len(pcm), 4096), 2):
            val = int.from_bytes(pcm[i:i + 2], "little", signed=True)
            total += val * val
        return (total / min(samples, 2048)) ** 0.5 / 32767.0


@dataclass
class VoiceTurn:
    stt: Stt
    tts: Tts
    config: VoiceConfig = field(default_factory=VoiceConfig)
    cancel: asyncio.Event = field(default_factory=asyncio.Event)
    generation: int = 0

    def barge_in(self) -> None:
        self.cancel.set()
        self.generation += 1

    def _is_cancelled(self, generation: int | None = None) -> bool:
        if self.cancel.is_set():
            return True
        return generation is not None and self.generation != generation

    async def transcribe(self, pcm_chunks: AsyncIterator[bytes]) -> str:
        buf = bytearray()
        async for chunk in pcm_chunks:
            if self._is_cancelled():
                raise asyncio.CancelledError()
            buf.extend(chunk)
        # Simple energy VAD: drop leading/trailing silence, then transcribe.
        thresh = int(self.config.vad_threshold * 32767)
        start = 0
        while start < len(buf) and abs(int.from_bytes(buf[start:start + 2], "little", signed=True)) < thresh:
            start += 2
        end = len(buf)
        while end - start >= 2 and abs(int.from_bytes(buf[end - 2:end], "little", signed=True)) < thresh:
            end -= 2
        audio = bytes(buf[start:end])
        if not audio:
            return ""
        return await self.stt.transcribe_pcm16(audio, self.config.sample_rate)

    async def respond(self, text: str) -> AsyncIterator[str]:
        """Yield sentence chunks for TTS, aborting immediately on barge-in."""
        generation = self.generation
        sentences = [s.strip() for s in _split_sentences(text) if s.strip()]
        for sentence in sentences:
            if self._is_cancelled(generation):
                return
            async for piece in self.tts.speak_sentences(sentence):
                if self._is_cancelled(generation):
                    return
                yield piece

    async def run(self, pcm_chunks: AsyncIterator[bytes], on_speech_end: Callable[[str], AsyncIterator[str]]) -> AsyncIterator[str]:
        self.cancel.clear()
        self.generation += 1
        try:
            transcript = await self.transcribe(pcm_chunks)
        except asyncio.CancelledError:
            return
        if not transcript:
            return
        async for piece in on_speech_end(transcript):
            if self._is_cancelled():
                return
            yield piece


def _split_sentences(text: str) -> list[str]:
    import re

    parts = re.split(r'(?<=[.!?])\s+', text.strip())
    return parts


def voice_output_rules(text: str, max_sentences: int = 3) -> str:
    """Spoken replies: 1-3 natural sentences, no markdown/code/diff syntax."""
    import re

    cleaned = re.sub(r"```[\s\S]*?```", " a code example", text)
    cleaned = re.sub(r"`([^`]*)`", r"\1", cleaned)
    cleaned = re.sub(r"^\s{0,3}[-*]\s+", "", cleaned, flags=re.MULTILINE)
    cleaned = re.sub(r"^\s{0,3}\d+[.)]\s+", "", cleaned, flags=re.MULTILINE)
    cleaned = re.sub(r"^\s{0,3}#{1,6}\s*", "", cleaned, flags=re.MULTILINE)
    cleaned = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", cleaned)
    cleaned = re.sub(r"^\s*---+\s*$", "", cleaned, flags=re.MULTILINE)
    sentences = [s.strip() for s in _split_sentences(cleaned) if s.strip()]
    return " ".join(sentences[:max_sentences])


class _FakeStt:
    async def transcribe_pcm16(self, pcm: bytes, sample_rate: int = 16000) -> str:
        return "hello world"


class _FakeTts:
    async def speak_sentences(self, text: str) -> AsyncIterator[str]:
        import re

        for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
            if sentence:
                yield sentence


class VoskStt:
    def __init__(self, model_path: str, sample_rate: int = 16000):
        try:
            import vosk
        except ImportError as exc:
            raise ValueError("Vosk is not installed; install vosk or set voice.stt=fake.") from exc
        vosk.SetLogLevel(-1)
        self._model = vosk.Model(model_path)
        self._sample_rate = sample_rate

    async def transcribe_pcm16(self, pcm: bytes, sample_rate: int = 16000) -> str:
        import json

        import vosk

        recognizer = vosk.KaldiRecognizer(self._model, sample_rate or self._sample_rate)
        recognizer.AcceptWaveform(pcm)
        result = json.loads(recognizer.FinalResult() or "{}")
        return result.get("text", "").strip()


def create_stt(settings: dict[str, Any]):
    mode = str(settings.get("voice.stt") or "auto").lower()
    if mode == "fake":
        return _FakeStt()
    lang = str(settings.get("lang") or settings.get("voice.lang") or "en-US")
    setting = "speech.hindiModelPath" if lang.lower().startswith("hi") else "speech.englishModelPath"
    model_path = settings.get(setting)
    if not model_path:
        if mode == "vosk":
            raise ValueError(f"{setting} is not configured; set it to an extracted Vosk model directory.")
        return _FakeStt()
    return VoskStt(model_path)


class EnergyVad:
    """Minimal frame energy VAD used by the websocket loop for barge-in detection."""

    def __init__(self, threshold: float = 0.01, frame_ms: int = 20, sample_rate: int = 16000):
        self.threshold = threshold
        self.frame_ms = frame_ms
        self.sample_rate = sample_rate
        self.frame_bytes = max(2, (sample_rate // 1000) * frame_ms * 2)

    def is_speech(self, pcm: bytes) -> bool:
        return _rms(pcm) >= self.threshold


VERBA_DEFAULT_BASE = "https://verbaspeech.com/v1"
VERBA_DEFAULT_MODEL = "verba/tts-v1"
VERBA_DEFAULT_VOICE = "verba_agent_concierge"


class VerbaTts:
    """Server-side Text-to-Speech using the Verba Speech API (OpenAI-compatible).

    Yields base64-encoded MP3 audio chunks prefixed with 'data:audio/mp3;base64,'.
    """

    def __init__(
        self,
        api_key: str,
        base_url: str = VERBA_DEFAULT_BASE,
        model: str = VERBA_DEFAULT_MODEL,
        voice: str = VERBA_DEFAULT_VOICE,
        response_format: str = "mp3",
        timeout: float = 60.0,
    ):
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._model = model
        self._voice = voice
        self._response_format = response_format
        self._timeout = timeout

    async def speak_sentences(self, text: str) -> AsyncIterator[str]:
        url = f"{self._base_url}/audio/speech"
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self._model,
            "input": text,
            "voice": self._voice,
            "response_format": self._response_format,
        }
        try:
            async with httpx.AsyncClient(timeout=self._timeout) as client:
                async with client.stream("POST", url, headers=headers, json=payload) as response:
                    if response.status_code >= 400:
                        detail = ""
                        async for chunk in response.aiter_bytes():
                            detail += chunk.decode("utf-8", errors="ignore")
                            if len(detail) > 2000:
                                break
                        raise RuntimeError(f"Verba TTS HTTP {response.status_code}: {detail[:300]}")
                    async for chunk in response.aiter_bytes():
                        if chunk:
                            import base64

                            encoded = base64.b64encode(chunk).decode("ascii")
                            yield f"data:audio/{self._response_format};base64,{encoded}"
        except httpx.RequestError as exc:
            raise RuntimeError(f"Verba TTS request failed: {exc}") from exc


def create_tts(settings: dict[str, Any]) -> Tts:
    mode = str(settings.get("voice.tts") or "fake").lower()
    if mode == "fake":
        return _FakeTts()
    if mode == "verba":
        api_key = settings.get("verba.apiKey") or settings.get("llm.apiKey") or ""
        if not api_key:
            raise ValueError("Verba TTS requires an API key. Set verba.apiKey in settings.")
        base_url = settings.get("verba.baseUrl") or VERBA_DEFAULT_BASE
        model = settings.get("verba.model") or VERBA_DEFAULT_MODEL
        voice = settings.get("verba.voice") or VERBA_DEFAULT_VOICE
        response_format = settings.get("verba.responseFormat") or "mp3"
        return VerbaTts(
            api_key=api_key,
            base_url=base_url,
            model=model,
            voice=voice,
            response_format=response_format,
        )
    return _FakeTts()
