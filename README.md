# Code Voice Explainer

A VS Code desktop extension with a bottom-panel coding agent: workspace indexing, offline Hindi/English speech input and playback, and Markdown code answers through **OpenRouter, local Ollama, or any OpenAI-compatible endpoint**. Answers render like a coding agent — structured Markdown, fenced code blocks with a Copy button, `diff` highlighting, and clickable `file:line` references that open the source at that line. It proposes changes as code/`diff` blocks but has no file-editing tools and never applies changes. Spoken playback is derived from the same answer with code blocks summarised, so the on-screen and spoken outputs no longer fight over one format.

Speech is local: Python SpeechRecognition captures the microphone, Vosk recognizes speech using an installed model, and pyttsx3 reads the answer through your operating system's speech engine. The initial model download and explanation requests require internet access. Cached speech recognition and playback work offline.

## Install or develop

Install the generated `code-voice-explainer-0.5.0.vsix` using **Extensions: Install from VSIX**, or run `npm install`, open this directory in VS Code, and press **F5** to launch an Extension Development Host. Use VS Code 1.95 or newer and Node.js 22 or newer for development.

This version targets a local desktop workspace. Remote SSH, WSL, containers, Codespaces, and browser-hosted VS Code are not supported for the audio workflow. The microphone and speakers must be accessible to the local Python process.

## Set up offline speech once

Use a Python 3.10–3.12 virtual environment with the packages in `python/requirements.txt`:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r python/requirements.txt
```

On Windows use `python -m venv .venv`, then `.venv\Scripts\python.exe -m pip install -r python/requirements.txt`.

PyAudio requires PortAudio. On Debian/Ubuntu, install `python3-venv`, `python3-dev`, `portaudio19-dev`, `espeak-ng`, and `libespeak1` using your package manager before installing the requirements. On macOS install PortAudio first if PyAudio compilation requires it. Windows normally uses a PyAudio wheel and the installed SAPI5 speech engine. pyttsx3 uses installed system voices; Hindi is not automatically available on every OS.

On activation, the extension downloads the official small English (`vosk-model-small-en-us-0.15`) and Hindi (`vosk-model-small-hi-0.22`) models (about 82 MB combined) into VS Code extension global storage. Existing valid models are reused without network access. Downloads are extracted in temporary directories, checked for unsafe paths, and installed after validation. Model progress and failures appear in the panel; use **Retry model setup** after fixing connectivity or Python settings. Explicit model paths are respected; clear an invalid path to use automatic setup. Python packages and system TTS voices still need to be installed once.

Models: [official Vosk model list](https://alphacephei.com/vosk/models).

Run **Code Voice: Open Settings** and configure:

| Setting | Value |
| --- | --- |
| `codeVoice.speech.pythonPath` | Absolute path to your virtual environment's Python executable |
| `codeVoice.speech.mode` | `offline` (Vosk), `local-whisper` (faster-Whisper), or `openrouter` (cloud) |
| `codeVoice.speech.whisperModelSize` | For local-whisper: `tiny`, `base`, `small`, `medium`, `large-v3` (default `base`) |
| `codeVoice.speech.whisperDevice` | For local-whisper: `cpu` or `cuda` (default `cpu`) |
| `codeVoice.speech.whisperComputeType` | For local-whisper: `int8`, `float16`, `float32` (default `int8`) |
| `codeVoice.speech.englishModelPath` | Optional override; empty uses automatically downloaded English model (Vosk) |
| `codeVoice.speech.hindiModelPath` | Optional override; empty uses automatically downloaded Hindi model (Vosk) |
| `codeVoice.speech.englishVoiceId` | Optional pyttsx3 voice ID; otherwise select by language |
| `codeVoice.speech.hindiVoiceId` | Optional pyttsx3 voice ID; otherwise select by language |
| `codeVoice.speech.microphoneIndex` | `-1` for the default microphone, or a PyAudio device index |
| `codeVoice.speech.rate` | Speech rate, default 165 words per minute |
| `codeVoice.speech.recordingSeconds` | Maximum recording duration, default 30 seconds |
| `codeVoice.speech.vadEnabled` | `true` to auto-stop when speech ends (Voice Activity Detection); `false` records for full duration or until manually stopped |
| `codeVoice.speech.vadGraceMs` | Grace period after speech ends before stopping, default 800 ms |
| `codeVoice.speech.vadMinSpeechMs` | Minimum speech before VAD can trigger, default 300 ms |
| `codeVoice.speech.vadMaxSilenceMs` | Maximum silence after speech before stopping, default 1500 ms |

Run **Code Voice: List Offline Voices** to inspect available voice IDs and language tags. If Hindi is missing, install an offline Hindi voice supported by your OS speech engine. An explicit voice ID can be used when the OS provides incomplete language metadata; choose an ID for the correct language. A missing voice is reported instead of silently speaking Hindi with an English voice.

## Configure LLM Provider

The extension supports multiple LLM providers:

| Provider | Description | API Key Required |
|----------|-------------|------------------|
| `openrouter` | OpenRouter cloud API (default) | Yes |
| `ollama` | Local Ollama server (http://localhost:11434) | No |
| `custom` | Any OpenAI-compatible endpoint | Optional |

Run **Code Voice: Open Settings** and configure:

| Setting | Value |
| --- | --- |
| `codeVoice.llm.provider` | `openrouter` (default), `ollama`, or `custom` |
| `codeVoice.llm.model` | Model ID (e.g., `llama3.2:3b` for Ollama, `openrouter/auto` for OpenRouter) |
| `codeVoice.llm.baseUrl` | For Ollama: `http://localhost:11434/v1/chat/completions`. For custom endpoints, use your OpenAI-compatible chat completions URL. |
| `codeVoice.llm.apiKey` | Required for OpenRouter. Optional for custom endpoints. Not used for Ollama. |

For **Ollama**: Install Ollama, pull a model (`ollama pull llama3.2:3b`), and set `codeVoice.llm.provider` to `ollama` and `codeVoice.llm.model` to the model name (e.g., `llama3.2:3b`). The default `baseUrl` works for standard Ollama installations.

The key setting is user-only, stored as plain text in settings.json, and excluded from Settings Sync. It is never sent to the webview or Python worker. Alternatively, leave that setting empty and use **Code Voice: Set LLM API Key** or **Save encrypted key** in the panel to store a key in encrypted SecretStorage. A workspace `.env` key takes precedence, followed by a nonempty native setting and then SecretStorage. **Code Voice: Delete LLM API Key** deletes the encrypted fallback; clear the native setting separately to remove that credential.

This replaces the previous Gemini `.env` integration. Existing `.env` files are left untouched; `LLM_API_KEY` is read from the first local workspace folder. Existing saved keys are not used.

## Use it

1. Open a trusted project folder and run **Code Voice: Open Explainer** to focus the **Code Voice** bottom panel. Indexing starts and reports eligible file counts.
2. Choose **Auto · Hindi / English** (default), or select **EN mic** / **HI mic** to constrain recognition.
3. Click **Mic · Record offline**. Wait for **Recording. Speak now**, then speak. The mic turns red and shows **Stop recording**. Click it again to finish capture and transcribe the buffered audio. Recording also stops at the configured duration limit. **Cancel recording** discards the recording. During transcription the mic shows **Transcribing…**, then returns to its ready state.
4. Review and edit the transcript. Hindi and English models can misrecognize code identifiers or mixed-language speech; correct these before submission.
5. Click **Send**. The detected input language controls the explanation and its playback voice, while code identifiers and file references are preserved.
6. pyttsx3 reads the answer when **Read answers aloud** is enabled. Use **Read answer offline** or **Stop playback** to control it.

The optional browser panel uses the same local Python worker, microphone, and speakers as the bottom panel. Browser answers currently arrive complete instead of streaming. Browser microphone permission is not used. OS permission for Python/VS Code may be required. Both panels support typed input without Python dependencies. Enter sends a question; Shift+Enter adds a newline. The chat displays the current session; each question independently retrieves workspace context plus the active file, selection and diagnostics. Changing language does not translate an existing answer; submit again to regenerate it.

## Indexing and data

The extension indexes eligible saved code files in all current workspace folders. Dependencies, generated directories, binaries, symlinks, `.env` files, standard secret filenames, `.gitignore` patterns, and `codeVoice.exclude` patterns are excluded. Common code, markup, JSON, YAML, TOML and Markdown files are supported. Parent/global Git ignore files and unsaved editor buffers are not included.

`codeVoice.maxFiles` and `codeVoice.maxFileBytes` default to `0` (unlimited). Set limits for very large repositories. File changes invalidate the index; the next question rebuilds it. **Code Voice: Reindex Workspace** forces a rebuild. Ranking combines filename matches, definition matches and capped term frequency over line-numbered excerpts; when nothing matches (common for Hindi questions), English search terms are derived with one extra model request, then bounded fallback excerpts and the active editor context are used instead of an empty prompt. Retrieved context is sent ephemerally per turn and is not stored in conversation history. Only selected line-numbered excerpts are sent per question; `codeVoice.contextCharacters` defaults to 40,000 characters.

Audio remains in local process memory. Questions and selected code excerpts go to the selected model provider. Exclusions are not a secret scanner. The API key is never included in source context. The local coding backend receives it only in a per-request `x-llm-api-key` header protected by an IPC secret held in VS Code SecretStorage. Workspace edits and shell commands are shown for approval before they run.

The optional browser panel is served on a random-token loopback URL with host/origin checks. Keep that URL private. Local speech jobs are stopped when the extension deactivates; closing a panel alone does not deactivate the extension. Use Cancel recording or Stop playback before closing a panel.

## Managed FastAPI/LangGraph backend and authentication

Chat uses a local FastAPI/LangGraph coding agent by default. It can inspect workspace context, propose file changes and commands, and asks before applying or running them. The extension starts the local backend when needed and creates its IPC secret in VS Code SecretStorage. Disable `codeVoice.backend.enabled` to use the read-only direct-LLM chat path.

Install and run the backend from the repository root:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r python/backend/requirements.txt
CODE_VOICE_IPC_SECRET=replace-with-a-long-random-secret \
  .venv/bin/python -m uvicorn backend.main:app --app-dir python --host 127.0.0.1 --port 8765
```

Endpoints:

- `GET /health` — liveness and IPC configuration status.
- `POST /v1/chat/stream` — SSE chat. Send `x-ipc-secret`, the optional `x-llm-api-key`/`x-cross-api-key` credential headers, and a JSON body with `question`, `workspacePath`, `provider`, optional `model`, `threadId`, `settings`, `interactionMode`, and optional `crossProvider`/`crossEnabled`.
- `POST /v1/chat/resume` — resume an interrupted graph with the same `threadId` and `decision` (`approve`, `edit`, or `reject`).
- `GET/WS /v1/voice/ws` — voice turn loop. Send binary PCM16 frames, `barge-in` to cancel playback immediately, and `end` (or close) to finalize the current utterance. An optional JSON `settings` query parameter overrides individual settings; the server emits `transcript`, `tts`, `router`, and `error` events. The server collects with VAD/idle timing, runs STT, executes the graph in voice mode, and returns sentence-chunked TTS JSON frames.

Credentials are passed per request in headers, not written to logs or plain-text files by the backend. The LangGraph graph runs `context_loader → planner_agent → approval_gate → tool_executor → synthesizer`. Mutating edits and commands call `langgraph.types.interrupt()`; read-only plans continue without approval. Resume uses `Command(resume={"decision": ...})`. Checkpoints are keyed `{workspace_hash}:{thread_id}`; `AsyncSqliteSaver` is used when the installed LangGraph distribution provides it, otherwise an in-memory saver keeps resume working within a process. Set `CODE_VOICE_CHECKPOINT_DB` when a persistent SQLite checkpoint backend is available. The backend dependency set includes `langgraph-checkpoint-sqlite`, so that setting gives durable checkpoints across restarts; the extension does not enable it by default. When the variable is unset (or the optional package is unavailable), checkpoints stay in memory for the process lifetime and resume still works for interruptions handled within one process.

The extension uses `codeVoice.backend.pythonPath` and `codeVoice.backend.startupTimeoutMs` when it launches the backend. The selected Python environment must have `python/backend/requirements.txt` installed. You can also run **Code Voice: Start Backend**, **Code Voice: Stop Backend**, or **Code Voice: Backend Status** from the Command Palette. An auto-started backend is stopped when the extension deactivates.

`ResilientModelRouter` fails over within the provider's ordered chain (primary plus `codeVoice.llm.fallbackModels`) on HTTP 429/503, quota, and overload signals, emits model-switch events, and only crosses providers when `codeVoice.llm.crossEnabled` is true and the fallback provider has credentials. Missing configuration returns the structured `Selected provider '<provider>' is not available or missing configuration...` error. `WorkspaceSandbox` confines reads, writes, searches and command working directories to the workspace, blocks `..`/absolute/symlink escapes and secret files (`.env*`, private keys, `.git`, `.aws`, `.ssh`, credentials, etc.), and rejects command arguments or shell strings that escape the workspace.

### Voice mode

The composer has one microphone control for voice commands. It transcribes Hindi, English, and Hinglish, then sends the command through the same coding-agent flow as typed requests. You can turn off automatic sending in Settings to review a transcript first.

The voice loop uses the `VoiceTurn`/STT/TTS protocols in `python/backend/voice.py`; the WebSocket defaults to fake adapters for smoke tests. Set `voice.stt=vosk` and pass `speech.englishModelPath` or `speech.hindiModelPath` (plus `lang`, e.g. `en-US` or `hi-IN`) as WS query parameters to use Vosk STT; set `voice.stt=fake` to force the fake adapter. Barge-in sets a generation counter and cancels the active TTS immediately; spoken replies are limited to three sentences and stripped of Markdown/code syntax by `voice_output_rules`.

The TypeScript side includes `src/ipc.ts` (`IPCClient`, SSE parsing, per-request credential headers, resume and voice URL helpers) and `src/auth.ts` (RFC 7636 PKCE, authorization-code exchange, refresh, a `SecretStorage`-style token manager, and a state-validated authorization-code flow). `codeVoice.auth.googleClientId` and `codeVoice.auth.oauthRedirectUri` expose the OAuth settings. The built-in providers currently use API keys; the OAuth manager is implemented and covered by tests for provider integrations.

`codeVoice.signIn` runs the Google PKCE authorization-code flow through a loopback callback (default `http://127.0.0.1/oauth/callback`); the redirect URI must be registered in Google Cloud and its port must be bindable. Claude sign-in uses Anthropic's official `ant` CLI (`ant auth login`); install that CLI, choose Claude in the account panel, then complete its browser sign-in. The command selects Claude and defaults the model to `claude-sonnet-5-5`; choose a model enabled for your Claude Console workspace. Code Voice asks the CLI for a short-lived access token for each Claude API request; it does not persist that token. This is Claude Platform workspace authentication, not Claude Free/Pro/Max subscription OAuth. Claude requests use the direct API path and bypass the optional local backend.

## Build and test

```sh
npm install
npm test
npm run check
npm run test:python
bash build.sh
```

JS tests cover indexing, context selection, Hindi language instructions, SecretStorage, OpenRouter requests, the local worker process, cancellation, recognition segment assembly, pyttsx3 voice selection, loopback protections, the IPC client/SSE parser, and PKCE/refresh token flow. Python tests mock audio libraries and require no microphone or models; they also cover backend model failover, sandbox enforcement, HITL interrupt/resume, voice barge-in, the FastAPI endpoints, and the optional backend handoff. Backend tests require the `.venv` dependencies; `npm run test:python` prefers `.venv/bin/python` when present and falls back to `python3`. The build checks syntax and tests before packaging, and does not install global npm tools.

Manual verification still requires a real microphone, installed Vosk models, installed system voices, and an LLM provider configured (OpenRouter key for cloud, or local Ollama server). Test both languages, transcript correction, missing model/voice errors, microphone permission, recording cancellation and speech stop. Test recording and playback with the network disconnected to verify the offline setup; code explanations still need an LLM provider.

References: [SpeechRecognition](https://pypi.org/project/SpeechRecognition/), [Vosk models](https://alphacephei.com/vosk/models), [pyttsx3](https://pyttsx3.readthedocs.io/en/latest/engine.html), [OpenRouter API](https://openrouter.ai/docs/quickstart).

### Recording feedback

The mic pulses red only while the worker reports recording; reduced-motion preferences disable the animation while preserving the color change. The live status shows **Audio captured**, duration, and captured kilobytes after microphone data arrives. This confirms audio buffers are arriving, including possible silence; transcription confirms recognizable speech separately.

The panel console logs `[Code Voice] Microphone audio capture confirmed.` once per recording and logs successful transcription. Logs contain capture counts, never audio, transcripts, or API keys. Use the webview developer console (or the browser panel's developer console) to inspect these messages. Opening, transcription, cancellation, and errors remain visible in the panel status.

### Automatic workspace detection

Open a folder or `.code-workspace` file in VS Code. Code Voice reads `vscode.workspace.workspaceFolders` automatically; no project-path setting is required. All open roots are indexed. The toolbar lists their names and shows their full paths on hover. Adding or removing roots refreshes the panel and invalidates the index; an empty window displays **No workspace**. The browser panel refreshes when it regains focus.

The existing `OPENROUTER_API_KEY` lookup uses `.env` in the first detected local workspace folder, before native settings and SecretStorage. It never uses the extension installation directory or process working directory. In multi-root workspaces, folder order determines the `.env` source.

### Input language and API settings

Auto speech recognition decodes the recording locally with both Vosk models and chooses the transcript with higher mean word confidence. This is a heuristic, not a calibrated language classifier: short phrases, names, and mixed-language speech can be ambiguous. Use the microphone language override and review the transcript when needed. Replies use Hindi for Devanagari input and English for Latin-script input; romanized Hindi is treated as English. Playback uses the same reply language.

The panel checks whether an LLM provider is configured on opening, regaining focus, and before sending. For OpenRouter this checks key presence (not remote validity); for Ollama it checks server reachability. OpenRouter authentication or credit errors are reported when a request is sent. The model selector uses the model in native VS Code settings rather than hard-coded provider model names.

The **Code Voice microphone icon** is also available in the Activity Bar to open the sidebar assistant. **Code Voice: Open Explainer** continues to open the bottom-panel assistant.
