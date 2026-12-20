import asyncio
import json
import os
import re
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    from fastapi.testclient import TestClient

    from backend import main as backend_main
    from backend import checkpoints as checkpoints_module
    from backend.checkpoints import open_checkpointer, thread_key, workspace_hash
    from backend.graph import build_graph, run_turn
    from backend.models import ModelUnavailable, ProviderUnavailable, RateLimitError, ResilientModelRouter
    from backend.sandbox import SandboxViolation, WorkspaceSandbox
    from backend.tools import run_command as tools_run_command
    from backend.voice import VoiceTurn, create_stt, voice_output_rules

    HAVE_BACKEND = True
except Exception:  # pragma: no cover - depends on the active environment
    HAVE_BACKEND = False


def plan_transport(plan: dict):
    payload = json.dumps(plan)

    async def transport(provider, base_url, credential, model, messages):
        yield payload

    return transport


def edit_plan():
    return {
        "plan": "Edit the workspace file",
        "steps": [],
        "read_files": [],
        "searches": [],
        "edits": [{"path": "a.txt", "old": "hello", "new": "world"}],
        "commands": [],
    }


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class RouterFailoverTests(unittest.IsolatedAsyncioTestCase):
    def test_fallback_models_are_appended_in_order(self):
        from backend.config import get_provider_config

        config = get_provider_config("openrouter", {
            "llm.model": "m1",
            "llm.fallbackModels": ["m2", "m1", "m3"],
        })
        self.assertEqual(config.models, ["m1", "m2", "m3"])

    def test_missing_custom_base_url_is_structured_error(self):
        from backend.config import get_provider_config

        with self.assertRaises(ProviderUnavailable) as ctx:
            get_provider_config("custom", {})
        self.assertTrue(ctx.exception.missing)
        self.assertIn("not available or missing configuration", str(ctx.exception))

    def config(self, models):
        from backend.config import ProviderConfig

        return ProviderConfig(
            provider="openrouter",
            base_url="https://example.invalid/v1",
            kind="openai_compatible",
            auth="api_key",
            models=models,
        )

    async def test_failover_to_next_model_after_429(self):
        async def transport(provider, base_url, credential, model, messages):
            if model == "m1":
                raise RateLimitError("m1", retry_after=0)
            yield "answer from m2"

        router = ResilientModelRouter(self.config(["m1", "m2"]), "key", transport=transport)
        chunks = []
        events = []
        async for chunk in router.stream([], emit=events.append):
            chunks.append(chunk)
        self.assertEqual("".join(chunks), "answer from m2")
        self.assertTrue(any(e.kind == "model_switch" and e.fallback == "m2" for e in events))

    async def test_all_models_rate_limited_raises_provider_unavailable(self):
        async def transport(provider, base_url, credential, model, messages):
            raise RateLimitError(model, retry_after=0)
            yield  # pragma: no cover - keeps this an async generator

        router = ResilientModelRouter(self.config(["m1", "m2"]), "key", transport=transport)
        with self.assertRaises(ProviderUnavailable) as ctx:
            async for _ in router.stream([]):
                pass
        self.assertFalse(ctx.exception.missing)
        self.assertIn("All models", str(ctx.exception))

    async def test_auth_failure_reports_missing_configuration(self):
        async def transport(provider, base_url, credential, model, messages):
            raise ModelUnavailable(model, "HTTP 401 unauthorized")
            yield  # pragma: no cover - keeps this an async generator

        router = ResilientModelRouter(self.config(["m1"]), "key", transport=transport)
        with self.assertRaises(ProviderUnavailable) as ctx:
            async for _ in router.stream([]):
                pass
        self.assertTrue(ctx.exception.missing)
        self.assertIn("not available or missing configuration", str(ctx.exception))

    async def test_cross_provider_disabled_does_not_mask_failure(self):
        async def transport(provider, base_url, credential, model, messages):
            raise RateLimitError(model, retry_after=0)
            yield  # pragma: no cover - keeps this an async generator

        router = ResilientModelRouter(self.config(["m1"]), "key", transport=transport)
        with self.assertRaises(ProviderUnavailable) as ctx:
            async for _ in router.stream([], cross_provider="ollama", cross_enabled=False):
                pass
        self.assertEqual(ctx.exception.provider, "openrouter")


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class SandboxTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.outside = Path(self.tmp.name + "_outside")
        self.outside.mkdir()
        (self.root / "safe.txt").write_text("safe content", encoding="utf-8")
        (self.root / ".env").write_text("SECRET=abc123\n", encoding="utf-8")
        (self.root / "id_rsa").write_text("BEGIN OPENSSH PRIVATE KEY\n", encoding="utf-8")
        (self.root / "credentials.json").write_text("{}", encoding="utf-8")
        (self.root / ".git").mkdir()
        (self.root / ".git" / "config").write_text("[remote]\n", encoding="utf-8")
        (self.root / "sub").mkdir()
        (self.root / "sub" / "nested.txt").write_text("nested", encoding="utf-8")
        os.symlink(self.outside / "secret.txt", self.root / "escape.txt")
        (self.outside / "secret.txt").write_text("outside secret", encoding="utf-8")
        self.sandbox = WorkspaceSandbox(self.root)

    def tearDown(self):
        self.tmp.cleanup()
        shutil.rmtree(self.outside, ignore_errors=True)

    def test_reads_workspace_file(self):
        self.assertEqual(self.sandbox.read_text("safe.txt"), "safe content")

    def test_blocks_secret_files(self):
        for name in (".env", "id_rsa", "credentials.json", ".git/config"):
            with self.subTest(name=name):
                with self.assertRaises(SandboxViolation):
                    self.sandbox.read_text(name)

    def test_blocks_path_traversal_and_absolute_paths(self):
        for name in ("../outside/secret.txt", "/etc/passwd", "sub/../../escape.txt", "sub/../../../etc/passwd"):
            with self.subTest(name=name):
                with self.assertRaises(SandboxViolation):
                    self.sandbox.read_text(name)

    def test_blocks_symlink_escape(self):
        with self.assertRaises(SandboxViolation):
            self.sandbox.read_text("escape.txt")

    def test_search_skips_secret_files(self):
        hits = self.sandbox.search(".", "SECRET=abc123")
        self.assertEqual(hits, [])
        hits = self.sandbox.search(".", "safe content")
        self.assertTrue(any(h["file"] == "safe.txt" for h in hits))

    def test_run_command_blocks_absolute_arguments(self):
        with self.assertRaises(SandboxViolation):
            self.sandbox.run_command(["cat", "/etc/passwd"])
        result = tools_run_command(self.sandbox, ["cat", "/etc/passwd"])
        self.assertFalse(result.get("ok"))

    def test_run_command_blocks_shell_escape(self):
        with self.assertRaises(SandboxViolation):
            self.sandbox.run_command(["bash", "-c", "cat /etc/passwd"])

    def test_run_command_allows_workspace_relative_command(self):
        result = self.sandbox.run_command([sys.executable, "-c", "print('ok')"])
        self.assertEqual(result["code"], 0)
        self.assertIn("ok", result["stdout"])

    def test_write_blocks_secret_and_escape(self):
        with self.assertRaises(SandboxViolation):
            self.sandbox.write_text(".env", "pwned")
        with self.assertRaises(SandboxViolation):
            self.sandbox.write_text("../escaped.txt", "pwned")


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class VoiceTests(unittest.IsolatedAsyncioTestCase):
    class FakeStt:
        async def transcribe_pcm16(self, pcm, sample_rate=16000):
            return "hello world"

    class FakeTts:
        async def speak_sentences(self, text):
            for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
                if sentence:
                    yield sentence

    async def test_respond_returns_sentences(self):
        turn = VoiceTurn(stt=self.FakeStt(), tts=self.FakeTts())
        chunks = [chunk async for chunk in turn.respond("One. Two! Three?")]
        self.assertEqual(chunks, ["One.", "Two!", "Three?"])

    async def test_barge_in_before_respond_aborts(self):
        turn = VoiceTurn(stt=self.FakeStt(), tts=self.FakeTts())
        turn.barge_in()
        chunks = [chunk async for chunk in turn.respond("One. Two.")]
        self.assertEqual(chunks, [])

    async def test_barge_in_during_respond_stops_immediately(self):
        class GatedTts:
            def __init__(self):
                self.stop = asyncio.Event()
                self.gate = asyncio.Event()
                self.first = asyncio.Event()

            async def speak_sentences(self, text):
                for index, sentence in enumerate(re.split(r"(?<=[.!?])\s+", text.strip())):
                    if not sentence:
                        continue
                    if index and self.stop.is_set():
                        return
                    if index == 0:
                        yield sentence
                        self.first.set()
                        await self.gate.wait()
                    else:
                        yield sentence

        tts = GatedTts()
        turn = VoiceTurn(stt=self.FakeStt(), tts=tts)
        chunks = []

        async def consume():
            async for chunk in turn.respond("One. Two. Three."):
                chunks.append(chunk)
                if len(chunks) == 1:
                    turn.barge_in()
                    tts.stop.set()
                    tts.gate.set()

        task = asyncio.create_task(consume())
        await asyncio.wait_for(task, timeout=2)
        self.assertEqual(chunks, ["One."])

    async def test_run_transcribes_and_speaks(self):
        turn = VoiceTurn(stt=self.FakeStt(), tts=self.FakeTts())

        async def audio():
            yield (b"\x00\x00" * 100) + (b"\x27\x10" * 200) + (b"\x00\x00" * 100)

        async def on_end(transcript):
            self.assertEqual(transcript, "hello world")
            async for piece in turn.respond("Done."):
                yield piece

        chunks = [chunk async for chunk in turn.run(audio(), on_end)]
        self.assertEqual(chunks, ["Done."])

    def test_voice_output_rules_strip_markdown_and_limit_sentences(self):
        text = "## Fix\n\n- Do `foo()` first.\n\n```python\nprint(1)\n```\n\nSecond sentence. Third. Fourth."
        spoken = voice_output_rules(text, 3)
        self.assertNotIn("```", spoken)
        self.assertNotIn("##", spoken)
        self.assertLessEqual(len(spoken.split(". ")), 3)
        self.assertIn("foo()", spoken)


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class GraphTests(unittest.IsolatedAsyncioTestCase):
    async def _setup(self, question="edit it"):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "a.txt").write_text("hello", encoding="utf-8")
        from langgraph.checkpoint.memory import InMemorySaver

        self.graph = build_graph(InMemorySaver())
        self.root = root
        self.question = question
        return root

    async def _run(self, plan, decision=None, question=None):
        return await run_turn(
            self.graph,
            workspace_path=self.root,
            question=question or self.question,
            lang="en-US",
            interaction_mode="text",
            provider="openrouter",
            settings={},
            credential="test",
            thread_id="thread-1",
            transport=plan_transport(plan),
            decision=decision,
        )

    async def test_mutating_plan_requires_resume_then_executes(self):
        await self._setup()
        first = await self._run(edit_plan())
        self.assertTrue(first["requires_resume"])
        self.assertEqual(first["final_text"], "")
        self.assertEqual((self.root / "a.txt").read_text(), "hello")
        self.assertTrue(any(e.get("kind") == "interrupt" for e in first["events"]))

        second = await self._run(edit_plan(), decision="approve")
        self.assertFalse(second["requires_resume"])
        self.assertEqual((self.root / "a.txt").read_text(), "world")
        self.assertIn("Updated `a.txt`", second["final_text"])

    async def test_rejected_plan_leaves_workspace_unchanged(self):
        await self._setup()
        first = await self._run(edit_plan())
        self.assertTrue(first["requires_resume"])
        second = await self._run(edit_plan(), decision="reject")
        self.assertFalse(second["requires_resume"])
        self.assertEqual((self.root / "a.txt").read_text(), "hello")
        self.assertIn("No file changes were made", second["final_text"])

    async def test_read_only_plan_does_not_require_approval(self):
        await self._setup()
        result = await self._run({
            "plan": "Read only analysis",
            "steps": [],
            "read_files": ["a.txt"],
            "searches": [],
            "edits": [],
            "commands": [],
        })
        self.assertFalse(result["requires_resume"])
        self.assertIn("Read only analysis", result["final_text"])

    async def test_thread_key_includes_workspace_and_thread(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            self.assertEqual(thread_key(a, "t1"), thread_key(a, "t1"))
            self.assertNotEqual(thread_key(a, "t1"), thread_key(b, "t1"))
            self.assertTrue(thread_key(a, "t1").startswith(workspace_hash(a)))


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class SttTests(unittest.TestCase):
    def test_create_stt_defaults_to_fake(self):
        from backend.voice import _FakeStt, create_stt

        self.assertIsInstance(create_stt({}), _FakeStt)
        self.assertIsInstance(create_stt({"voice.stt": "fake"}), _FakeStt)

    def test_create_stt_vosk_requires_model(self):
        from backend.voice import create_stt

        with self.assertRaisesRegex(ValueError, "not configured"):
            create_stt({"voice.stt": "vosk", "lang": "en-US"})

    def test_vosk_stt_transcribes_with_fake_vosk(self):
        from backend.voice import VoskStt

        class Recognizer:
            def AcceptWaveform(self, pcm):
                return True

            def FinalResult(self):
                return '{"text": "hello from vosk"}'

        fake_vosk = types.SimpleNamespace(
            SetLogLevel=lambda level: None,
            Model=lambda path: object(),
            KaldiRecognizer=lambda model, rate: Recognizer(),
        )
        with patch.dict(sys.modules, {"vosk": fake_vosk}):
            stt = VoskStt("/tmp/model")
            result = asyncio.run(stt.transcribe_pcm16(b"\x00\x00" * 100))
        self.assertEqual(result, "hello from vosk")


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class HuggingFaceProviderTests(unittest.TestCase):
    def test_huggingface_config_defaults(self):
        from backend.config import get_provider_config, HUGGINGFACE_DEFAULT, HUGGINGFACE_BASE_URL

        config = get_provider_config("huggingface", {"huggingface.apiKey": "hf_key"})
        self.assertEqual(config.provider, "huggingface")
        self.assertEqual(config.kind, "openai_compatible")
        self.assertEqual(config.auth, "api_key")
        self.assertEqual(config.base_url, HUGGINGFACE_BASE_URL + "/v1")
        self.assertEqual(config.models[0], HUGGINGFACE_DEFAULT)

    def test_huggingface_custom_base_url(self):
        from backend.config import get_provider_config

        config = get_provider_config("huggingface", {
            "huggingface.apiKey": "hf_key",
            "huggingface.baseUrl": "https://custom.inference.endpoint/v1",
        })
        self.assertEqual(config.base_url, "https://custom.inference.endpoint/v1")

    def test_huggingface_custom_models(self):
        from backend.config import get_provider_config

        config = get_provider_config("huggingface", {
            "huggingface.apiKey": "hf_key",
            "huggingface.models": ["microsoft/Phi-3.5-mini-instruct"],
        })
        self.assertEqual(config.models[0], "microsoft/Phi-3.5-mini-instruct")

    def test_huggingface_credentials_from_hf_key(self):
        from backend.config import provider_has_credentials

        self.assertTrue(provider_has_credentials("huggingface", {}, "hf_key"))
        self.assertTrue(provider_has_credentials("huggingface", {"huggingface.apiKey": "hf_key"}, None))
        self.assertFalse(provider_has_credentials("huggingface", {}, None))
        self.assertFalse(provider_has_credentials("huggingface", {"huggingface.apiKey": ""}, None))


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class VerbaTtsTests(unittest.IsolatedAsyncioTestCase):
    def test_create_tts_defaults_to_fake(self):
        from backend.voice import _FakeTts, create_tts

        self.assertIsInstance(create_tts({}), _FakeTts)
        self.assertIsInstance(create_tts({"voice.tts": "fake"}), _FakeTts)

    def test_create_tts_verba_requires_api_key(self):
        from backend.voice import create_tts

        with self.assertRaisesRegex(ValueError, "requires an API key"):
            create_tts({"voice.tts": "verba"})

    def test_create_tts_verba_creates_instance(self):
        from backend.voice import VerbaTts, create_tts

        tts = create_tts({
            "voice.tts": "verba",
            "verba.apiKey": "vb_key",
            "verba.baseUrl": "https://verbaspeech.com/v1",
            "verba.model": "verba/tts-v1",
            "verba.voice": "verba_agent_concierge",
            "verba.responseFormat": "mp3",
        })
        self.assertIsInstance(tts, VerbaTts)

    async def test_verba_tts_speak_sentences_yields_audio(self):
        from backend.voice import VerbaTts

        class FakeResponse:
            def __init__(self, chunks):
                self._chunks = chunks
                self.status_code = 200

            async def aiter_bytes(self):
                for chunk in self._chunks:
                    yield chunk

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

        class FakeClient:
            def __init__(self, chunks):
                self._chunks = chunks

            def stream(self, method, url, headers, json):
                return FakeResponse(self._chunks)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

        import base64

        audio_chunks = [b"\x00\x01\x02", b"\x03\x04\x05"]
        expected = [
            f"data:audio/mp3;base64,{base64.b64encode(c).decode('ascii')}"
            for c in audio_chunks
        ]

        with patch("httpx.AsyncClient", lambda *args, **kwargs: FakeClient(audio_chunks)):
            tts = VerbaTts(api_key="vb_key")
            results = [chunk async for chunk in tts.speak_sentences("Hello world.")]
        self.assertEqual(results, expected)


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class CheckpointerTests(unittest.TestCase):
    def test_open_checkpointer_creates_sqlite_db(self):
        from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

        from backend.checkpoints import open_checkpointer

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "checkpoints.db"

            async def run():
                async with open_checkpointer(db_path) as saver:
                    self.assertIsInstance(saver, AsyncSqliteSaver)
                    self.assertTrue(db_path.exists())

            asyncio.run(run())

    def test_open_checkpointer_falls_back_to_in_memory(self):
        from langgraph.checkpoint.memory import InMemorySaver

        from backend import checkpoints

        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(checkpoints, "_HAS_ASYNC_SQLITE", False), patch.object(
                checkpoints, "AsyncSqliteSaver", None
            ):
                async def run():
                    async with checkpoints.open_checkpointer(Path(tmp) / "unused.db") as saver:
                        self.assertIsInstance(saver, InMemorySaver)

                asyncio.run(run())

    def test_open_checkpointer_falls_back_when_sqlite_package_missing(self):
        from langgraph.checkpoint.memory import InMemorySaver

        with patch.object(checkpoints_module, "_HAS_ASYNC_SQLITE", False), patch.object(
            checkpoints_module, "AsyncSqliteSaver", None
        ):
            async def run():
                async with open_checkpointer("/tmp/unused.db") as saver:
                    self.assertIsInstance(saver, InMemorySaver)

            asyncio.run(run())

    def test_module_exposes_uvicorn_app(self):
        self.assertEqual(backend_main.app.title, "Code Voice Backend")

    def test_app_health_with_persistent_checkpointer(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "checkpoints.db"
            with patch.dict(os.environ, {"CODE_VOICE_CHECKPOINT_DB": str(db_path)}):
                with TestClient(backend_main.create_app()) as client:
                    response = client.get("/health")
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json()["status"], "ok")
                self.assertTrue(db_path.exists())

    def test_lazy_graph_uses_sqlite_checkpointer_without_lifespan(self):
        from httpx import ASGITransport, AsyncClient

        async def scenario():
            async def fake_run_turn(graph, **kwargs):
                return {
                    "events": [],
                    "final_text": "ok",
                    "spoken_text": "",
                    "requires_resume": False,
                    "interrupt": None,
                }

            original = backend_main.run_turn
            backend_main.run_turn = fake_run_turn
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    db_path = Path(tmp) / "checkpoints.db"
                    with patch.dict(
                        os.environ,
                        {"CODE_VOICE_CHECKPOINT_DB": str(db_path), "CODE_VOICE_IPC_SECRET": "test-secret"},
                    ):
                        app = backend_main.create_app()
                        async with AsyncClient(
                            transport=ASGITransport(app=app), base_url="http://test"
                        ) as client:
                            response = await client.post(
                                "/v1/chat/stream",
                                headers={"x-ipc-secret": "test-secret"},
                                json={
                                    "question": "hi",
                                    "workspacePath": tmp,
                                    "provider": "ollama",
                                    "threadId": "lazy",
                                },
                            )
                            self.assertEqual(response.status_code, 200)
                            self.assertIn('"type": "text"', response.text)
                        self.assertIn('"ok"', response.text)
                        cm = getattr(app.state, "_checkpointer_cm", None)
                        if cm is not None:
                            await cm.__aexit__(None, None, None)
                    self.assertTrue(db_path.exists())
            finally:
                backend_main.run_turn = original

        asyncio.run(scenario())


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class ApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = self.tmp.name
        self._old_secret = os.environ.get("CODE_VOICE_IPC_SECRET")
        os.environ["CODE_VOICE_IPC_SECRET"] = "test-secret"
        self.client = TestClient(backend_main.create_app())

    def tearDown(self):
        self.tmp.cleanup()
        if self._old_secret is None:
            os.environ.pop("CODE_VOICE_IPC_SECRET", None)
        else:
            os.environ["CODE_VOICE_IPC_SECRET"] = self._old_secret

    def _payload(self, **overrides):
        payload = {
            "question": "hello",
            "workspacePath": self.workspace,
            "provider": "openrouter",
            "threadId": "api-thread",
            "settings": {},
        }
        payload.update(overrides)
        return payload

    def _events(self, response):
        events = []
        for line in response.text.splitlines():
            if line.startswith("data: ") and line[6:] != "[DONE]":
                events.append(json.loads(line[6:]))
        return events

    def test_health(self):
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "ok")

    def test_missing_ipc_secret_is_rejected(self):
        response = self.client.post("/v1/chat/stream", json=self._payload())
        self.assertEqual(response.status_code, 401)
        body = response.json()
        self.assertEqual(body["type"], "error")
        self.assertEqual(body["provider"], "__ipc__")
        self.assertTrue(body["missing"])

    def test_stream_emits_router_and_text_events(self):
        async def fake_run_turn(graph, **kwargs):
            return {
                "events": [{"kind": "model_switch", "message": "switched", "model": "m1", "fallback": "m2"}],
                "final_text": "hello answer",
                "spoken_text": "hello answer",
                "requires_resume": False,
                "interrupt": None,
            }

        original = backend_main.run_turn
        backend_main.run_turn = fake_run_turn
        try:
            response = self.client.post(
                "/v1/chat/stream",
                json=self._payload(),
                headers={"x-ipc-secret": "test-secret", "x-llm-api-key": "key"},
            )
        finally:
            backend_main.run_turn = original
        events = self._events(response)
        self.assertTrue(any(e.get("type") == "router" and e.get("fallback") == "m2" for e in events))
        text_events = [e for e in events if e.get("type") == "text"]
        self.assertEqual(len(text_events), 1)
        self.assertEqual(text_events[0]["text"], "hello answer")
        self.assertIn("[DONE]", response.text)

    def test_stream_interrupt_event(self):
        async def fake_run_turn(graph, **kwargs):
            return {
                "events": [],
                "final_text": "",
                "spoken_text": "",
                "requires_resume": True,
                "interrupt": {"edits": [{"path": "a.txt", "old": "a", "new": "b"}], "commands": []},
            }

        original = backend_main.run_turn
        backend_main.run_turn = fake_run_turn
        try:
            response = self.client.post(
                "/v1/chat/stream",
                json=self._payload(),
                headers={"x-ipc-secret": "test-secret"},
            )
        finally:
            backend_main.run_turn = original
        events = self._events(response)
        self.assertTrue(any(e.get("type") == "interrupt" and e.get("payload") for e in events))
        self.assertFalse(any(e.get("type") == "text" for e in events))

    def test_voice_ws_stream(self):
        async def fake_run_turn(graph, **kwargs):
            return {
                "events": [],
                "final_text": "Hello there.",
                "spoken_text": "Hello there.",
                "requires_resume": False,
                "interrupt": None,
            }

        original = backend_main.run_turn
        backend_main.run_turn = fake_run_turn
        try:
            with self.client.websocket_connect(
                "/v1/voice/ws?secret=test-secret&workspace="
                + quote(self.workspace)
                + "&provider=ollama&threadId=voice-test"
            ) as websocket:
                websocket.send_bytes(b"\x00\x00" * 10 + b"\x27\x10" * 100)
                websocket.send_text("end")
                messages = []
                for _ in range(10):
                    try:
                        messages.append(websocket.receive_text())
                    except Exception:
                        break
        finally:
            backend_main.run_turn = original

        events = [json.loads(message) for message in messages if message.startswith("{")]
        self.assertTrue(
            any(event.get("type") == "tts" and "Hello there." in event.get("text", "") for event in events)
        )


@unittest.skipUnless(HAVE_BACKEND, "backend dependencies are required")
class VoiceWebSocketTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = self.tmp.name
        self._old_secret = os.environ.get("CODE_VOICE_IPC_SECRET")
        os.environ["CODE_VOICE_IPC_SECRET"] = "test-secret"

    async def asyncTearDown(self):
        self.tmp.cleanup()
        if self._old_secret is None:
            os.environ.pop("CODE_VOICE_IPC_SECRET", None)
        else:
            os.environ["CODE_VOICE_IPC_SECRET"] = self._old_secret

    async def test_voice_ws_runs_turn_and_finalizes(self):
        workspace = self.workspace

        class FakeWebSocket:
            def __init__(self):
                self.sent = []
                self.closed = False
                self.query_params = {
                    "secret": "test-secret",
                    "workspace": workspace,
                    "provider": "ollama",
                    "threadId": "voice-1",
                    "voice.stt": "vosk",
                    "speech.englishModelPath": "/tmp/vosk-model",
                    "lang": "en-US",
                    "settings": json.dumps({"sampleRate": 16000}),
                }
                self.headers = {"x-ipc-secret": "test-secret"}
                self.app = object()
                self._frames = [
                    b"\x00\x00" * 10 + b"\x27\x10" * 100,
                    "end",
                ]
                self._index = 0

            async def accept(self):
                pass

            async def close(self, code=1000):
                self.closed = True

            async def send_text(self, text):
                self.sent.append(text)

            async def receive(self):
                if self._index < len(self._frames):
                    frame = self._frames[self._index]
                    self._index += 1
                    if isinstance(frame, str):
                        return {"type": "websocket.receive", "text": frame}
                    return {"type": "websocket.receive", "bytes": frame}
                await asyncio.Event().wait()

        captured = {}

        class Recognizer:
            def AcceptWaveform(self, pcm):
                return True

            def FinalResult(self):
                return '{"text": "hello from vosk"}'

        fake_vosk = types.SimpleNamespace(
            SetLogLevel=lambda level: None,
            Model=lambda path: object(),
            KaldiRecognizer=lambda model, rate: Recognizer(),
        )

        async def fake_run_turn(graph, **kwargs):
            captured["question"] = kwargs.get("question")
            captured["lang"] = kwargs.get("lang")
            return {
                "events": [],
                "final_text": "Hello there.",
                "spoken_text": "Hello there.",
                "requires_resume": False,
                "interrupt": None,
            }

        original_graph = backend_main._get_graph
        original_turn = backend_main.run_turn
        async def fake_get_graph(app):
            return object()

        backend_main._get_graph = fake_get_graph
        backend_main.run_turn = fake_run_turn
        try:
            with patch.dict(sys.modules, {"vosk": fake_vosk}):
                websocket = FakeWebSocket()
                await backend_main.voice_ws_handler(websocket)
        finally:
            backend_main._get_graph = original_graph
            backend_main.run_turn = original_turn

        messages = [json.loads(message) for message in websocket.sent if message.startswith("{")]
        self.assertEqual(captured.get("question"), "hello from vosk")
        self.assertEqual(captured.get("lang"), "en-US")
        self.assertTrue(
            any(event.get("type") == "tts" and "Hello there." in event.get("text", "") for event in messages)
        )
        self.assertTrue(websocket.closed)
        self.assertTrue(
            any(event.get("type") == "transcript" and event.get("text") == "hello from vosk" for event in messages)
        )


if __name__ == "__main__":
    unittest.main()