"""Managed FastAPI backend: /health, /v1/chat/stream (SSE), /v1/chat/resume,
/v1/voice/ws. Runs on ephemeral 127.0.0.1 with per-request credentials and a
per-session IPC secret header (never logs tokens)."""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, Header, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from .checkpoints import open_checkpointer
from .graph import build_graph, run_turn
from .models import ProviderUnavailable
from .voice import VoiceTurn, create_stt, create_tts


class ChatRequest(BaseModel):
    question: str
    history: list[dict[str, str]] = []
    activeContext: str | None = None
    lang: str = "en-US"
    provider: str = "openrouter"
    model: str | None = None
    threadId: str | None = None
    workspacePath: str
    interactionMode: str = "text"
    settings: dict[str, Any] = {}
    crossProvider: str | None = None
    crossEnabled: bool = False
    decision: str | None = None
    # Deprecated convenience fields. Production clients should send the active
    # credential in the x-llm-api-key / x-cross-api-key headers so tokens never
    # sit in request bodies or logs. They are accepted for local/tests only.
    credential: str | None = None
    crossCredential: str | None = None


class _State:
    def __init__(self) -> None:
        self.ipc_secret = os.environ.get("CODE_VOICE_IPC_SECRET") or secrets.token_hex(32)
        self.graph = None


state = _State()


def _ipc_secret() -> str:
    return os.environ.get("CODE_VOICE_IPC_SECRET") or state.ipc_secret


def verify_ipc(secret: str | None) -> bool:
    if not secret:
        return False
    return secrets.compare_digest(secret, _ipc_secret())


async def _get_graph(app: Any) -> Any:
    graph = getattr(app.state, "graph", None)
    if graph is not None:
        return graph
    # Lazily build when the ASGI app was used without its lifespan (e.g. a
    # bare ASGI transport). The saver is kept open on the app for the process.
    db_path = os.environ.get("CODE_VOICE_CHECKPOINT_DB")
    cm = open_checkpointer(db_path)
    saver = await cm.__aenter__()
    app.state.graph = build_graph(saver)
    app.state._checkpointer_cm = cm
    return app.state.graph


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    async with open_checkpointer(os.environ.get("CODE_VOICE_CHECKPOINT_DB")) as saver:
        app.state.graph = build_graph(saver)
        yield


def create_app() -> FastAPI:
    app = FastAPI(title="Code Voice Backend", version="1.0.0", lifespan=_lifespan)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "ipc_configured": bool(_ipc_secret())}

    async def _guard(secret: str | None) -> None:
        if not verify_ipc(secret):
            raise ProviderUnavailable("__ipc__", "Unsafe or missing IPC secret.", missing=True)

    def _credential(req: ChatRequest, header: str | None, cross_header: str | None) -> tuple[str | None, str | None]:
        return header or req.credential, cross_header or req.crossCredential

    async def _stream(req: ChatRequest, request: Request, x_ipc_secret: str | None, x_llm_api_key: str | None, x_cross_api_key: str | None) -> Response:
        if not verify_ipc(x_ipc_secret):
            return JSONResponse(
                {"type": "error", "error": "Unsafe or missing IPC secret.", "provider": "__ipc__", "missing": True},
                status_code=401,
            )
        credential, cross_credential = _credential(req, x_llm_api_key, x_cross_api_key)
        thread_id = req.threadId or f"t-{secrets.token_hex(8)}"
        graph = await _get_graph(request.app)

        async def event_source() -> AsyncIterator[str]:
            try:
                result = await run_turn(
                    graph,
                    workspace_path=req.workspacePath,
                    question=req.question,
                    history=req.history,
                    active_context=req.activeContext,
                    lang=req.lang,
                    interaction_mode=req.interactionMode,
                    provider=req.provider,
                    settings=req.settings,
                    credential=credential,
                    thread_id=thread_id,
                    model=req.model,
                    decision=req.decision,
                    cross_provider=req.crossProvider,
                    cross_enabled=req.crossEnabled,
                    cross_credential=cross_credential,
                )
                events = result.get("events") or []
                for ev in events:
                    yield _sse({"type": "router", **ev})
                if result.get("requires_resume"):
                    yield _sse({"type": "interrupt", "payload": result.get("interrupt")})
                    yield "data: [DONE]\n\n"
                    return
                if result.get("error"):
                    yield _sse({"type": "error", "error": result["error"]})
                    yield "data: [DONE]\n\n"
                    return
                yield _sse({
                    "type": "text",
                    "text": result.get("final_text", ""),
                    "spoken": result.get("spoken_text", ""),
                    "lang": req.lang,
                })
                yield "data: [DONE]\n\n"
            except ProviderUnavailable as exc:
                yield _sse({"type": "error", "error": str(exc), "provider": exc.provider, "missing": exc.missing})
                yield "data: [DONE]\n\n"
            except Exception as exc:  # noqa: BLE001
                yield _sse({"type": "error", "error": str(exc)})
                yield "data: [DONE]\n\n"

        return StreamingResponse(event_source(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.post("/v1/chat/stream")
    async def chat_stream(
        req: ChatRequest,
        request: Request,
        x_ipc_secret: str | None = Header(default=None, alias="x-ipc-secret"),
        x_llm_api_key: str | None = Header(default=None, alias="x-llm-api-key"),
        x_cross_api_key: str | None = Header(default=None, alias="x-cross-api-key"),
    ) -> StreamingResponse:
        return await _stream(req, request, x_ipc_secret, x_llm_api_key, x_cross_api_key)

    @app.post("/v1/chat/resume")
    async def chat_resume(
        req: ChatRequest,
        request: Request,
        x_ipc_secret: str | None = Header(default=None, alias="x-ipc-secret"),
        x_llm_api_key: str | None = Header(default=None, alias="x-llm-api-key"),
        x_cross_api_key: str | None = Header(default=None, alias="x-cross-api-key"),
    ) -> StreamingResponse:
        return await _stream(req, request, x_ipc_secret, x_llm_api_key, x_cross_api_key)

    @app.websocket("/v1/voice/ws")
    async def voice_ws(ws: WebSocket) -> None:
        await voice_ws_handler(ws)

    return app


class _VoiceHub:
    def __init__(self, turn: VoiceTurn, idle_timeout: float) -> None:
        self.turn = turn
        self.idle_timeout = idle_timeout
        self.queue: asyncio.Queue = asyncio.Queue()
        self.turn_active = False
        self.closed = False
        self.finalize = False

    async def collect(self) -> list[bytes]:
        if self.closed:
            return []
        items: list[bytes] = []
        try:
            first = await self.queue.get()
        except Exception:  # noqa: BLE001
            return items
        if first is None:
            return items
        items.append(first)
        last = time.monotonic()
        while True:
            remaining = max(0.0, self.idle_timeout - (time.monotonic() - last))
            try:
                item = await asyncio.wait_for(self.queue.get(), timeout=remaining)
            except asyncio.TimeoutError:
                break
            if item is None:
                break
            items.append(item)
            last = time.monotonic()
        return items


def _json_safe(params) -> dict[str, Any]:
    if hasattr(params, "multi_items"):
        return dict(params.multi_items())
    if hasattr(params, "items"):
        return dict(params.items())
    return dict(params)


def _sse(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, default=str)}\n\n"


def _chunks(text: str):
    import re

    for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
        if sentence:
            yield sentence


def voice_config(settings: dict[str, Any]):
    from .voice import VoiceConfig

    try:
        sample_rate = int(settings.get("sampleRate", 16000))
    except (TypeError, ValueError):
        sample_rate = 16000
    return VoiceConfig(sample_rate=sample_rate)


class _FakeTts:
    async def speak_sentences(self, text: str):
        for sentence in _chunks(text):
            yield sentence


async def _iter_ws_frames(ws: WebSocket):
    while True:
        message = await ws.receive()
        if message["type"] == "websocket.disconnect":
            return
        if "bytes" in message:
            yield message["bytes"]
        else:
            yield message["text"]


async def voice_ws_handler(ws: WebSocket) -> None:
    secret = ws.query_params.get("secret") or ws.headers.get("x-ipc-secret")
    await ws.accept()
    if not verify_ipc(secret):
        await ws.close(code=1008)
        return
    workspace_path = ws.query_params.get("workspace") or ""
    provider = ws.query_params.get("provider") or "openrouter"
    settings = _json_safe(ws.query_params)
    raw_settings = ws.query_params.get("settings")
    if raw_settings:
        try:
            parsed = json.loads(raw_settings)
            if isinstance(parsed, dict):
                settings.update(parsed)
        except (TypeError, ValueError):
            pass
    lang = ws.query_params.get("lang") or "en-US"
    settings["lang"] = lang
    credential = ws.headers.get("x-llm-api-key") or ws.query_params.get("credential")
    cross_credential = ws.headers.get("x-cross-api-key") or ws.query_params.get("crossCredential")
    thread_id = ws.query_params.get("threadId") or "voice"
    graph = await _get_graph(ws.app)
    try:
        stt = create_stt(settings)
    except Exception as exc:  # noqa: BLE001
        await ws.send_text(json.dumps({"type": "error", "error": str(exc)}))
        await ws.close(code=1008)
        return
    turn = VoiceTurn(stt=stt, tts=create_tts(settings), config=voice_config(settings))
    idle_ms = int(settings.get("vadMaxSilenceMs") or settings.get("voiceIdleMs") or 1500)
    hub = _VoiceHub(turn, idle_ms / 1000.0)

    async def reader() -> None:
        try:
            async for message in _iter_ws_frames(ws):
                if message == "barge-in":
                    if hub.turn_active:
                        turn.barge_in()
                    continue
                if message == "end":
                    hub.finalize = True
                    await hub.queue.put(None)
                    continue
                if isinstance(message, bytes):
                    await hub.queue.put(message)
        except WebSocketDisconnect:
            pass
        finally:
            hub.closed = True
            await hub.queue.put(None)

    async def on_speech_end(transcript: str) -> AsyncIterator[str]:
        try:
            result = await run_turn(
                graph,
                workspace_path=workspace_path,
                question=transcript,
                lang=lang,
                interaction_mode="voice",
                provider=provider,
                settings=settings,
                credential=credential,
                thread_id=thread_id,
                cross_provider=settings.get("crossProvider"),
                cross_enabled=bool(settings.get("crossEnabled")),
                cross_credential=cross_credential,
            )
        except ProviderUnavailable as exc:
            yield json.dumps({"type": "error", "error": str(exc), "provider": exc.provider, "missing": exc.missing})
            return
        except Exception as exc:  # noqa: BLE001
            yield json.dumps({"type": "error", "error": str(exc)})
            return
        yield json.dumps({"type": "transcript", "text": transcript})
        spoken = result.get("spoken_text") or ""
        async for chunk in turn.respond(spoken):
            if turn.cancel.is_set():
                return
            if chunk.startswith("data:"):
                yield json.dumps({"type": "tts_audio", "audio": chunk})
            else:
                yield json.dumps({"type": "tts", "text": chunk})

    async def coordinator() -> None:
        while not hub.closed:
            items = await hub.collect()
            if not items:
                return
            hub.turn_active = True
            try:
                async def audio_gen():
                    for chunk in items:
                        yield chunk

                async for piece in turn.run(audio_gen(), on_speech_end):
                    await ws.send_text(piece)
                if hub.finalize or hub.closed:
                    return
            except WebSocketDisconnect:
                return
            finally:
                hub.turn_active = False

    reader_task = asyncio.create_task(reader())
    coordinator_task = asyncio.create_task(coordinator())
    try:
        await coordinator_task
    except Exception as exc:  # noqa: BLE001
        try:
            await ws.send_text(json.dumps({"type": "error", "error": str(exc)}))
        except Exception:  # noqa: BLE001
            pass
    finally:
        if hub.finalize and not asyncio.current_task().cancelling():
            try:
                await ws.close(code=1000)
            except Exception:  # noqa: BLE001
                pass
        reader_task.cancel()
        coordinator_task.cancel()
        for task in (reader_task, coordinator_task):
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

app = create_app()
