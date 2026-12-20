import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { buildIndex, retrieve, fallbackExcerpts, eligible, type BuildIndexSettings, type IndexedFile } from './indexer';
import { generateStream, generateClaudeStream, generateOnce, SYSTEM, type ChatMessage } from './llm';
import { readApiKey, languageConfig, detectLanguage, KEY_NAME, type SettingsLike, type SecretsLike, type WorkspaceLike } from './config';
import { ModelManager } from './models';
import { OfflineSpeech, getPythonPath } from './speech';
import type { ChatRequest, IPCClient } from './ipc';
import { OAuthTokenManager, runAuthorizationCodeFlow, startLoopbackCallback, type LoopbackCallback, type TokenStorage } from './auth';
import { VoiceSession } from './voice';
import { BackendManager } from './backend';

interface ConfigLike {
  get: <T>(name: string, fallback?: T) => T;
  update: (section: string, value: unknown, scope: vscode.ConfigurationTarget) => Promise<unknown>;
}

interface WorkspaceInfo { folders: Array<{ name: string; path: string }>; dir: string; workspacePath: string; }

function cleanSpeechText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' code example omitted ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/(\*\*)(.*?)\1/g, '$2')
    .replace(/(?<![\w])_([^_]+)_(?![\w])/g, '$1')
    .replace(/^\s*---+\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/[*#`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function activate(context: vscode.ExtensionContext): void {
  let server: http.Server | undefined, browserUrl = '', revision = 0, indexedRevision = -1;
  let index: Awaited<ReturnType<typeof buildIndex>> | undefined;
  let indexing: Promise<typeof index> | null = null;
  let busy = false, recordingRequest = 0, activeRequest: AbortController | undefined;
  let conversationHistory: ChatMessage[] = [];
  const chatThreadId = `chat-${crypto.randomBytes(16).toString('hex')}`;
  const webviews = new Set<vscode.Webview>();
  const voiceSessions = new Map<vscode.Webview, VoiceSession>();
  let backendManager: BackendManager | undefined;
  let ownsBackend = false;

  const workspaceInfo = (): WorkspaceInfo => {
    const folders = (vscode.workspace.workspaceFolders || []).map(folder => ({
      name: folder.name, path: folder.uri.scheme === 'file' ? folder.uri.fsPath : folder.uri.toString()
    }));
    return { folders, dir: folders.map(folder => folder.name).join(', ') || 'No workspace', workspacePath: folders[0]?.path || '' };
  };
  const settings = (): ConfigLike => vscode.workspace.getConfiguration('codeVoice') as unknown as ConfigLike;
  const models = new ModelManager(context, settings, vscode.workspace as unknown as WorkspaceLike);
  const secrets: SecretsLike = { get: (name: string) => Promise.resolve(context.secrets.get(name)) };
  const tokenStorage: TokenStorage = {
    get: (key: string) => Promise.resolve(context.secrets.get(key)),
    store: (key: string, value: string) => Promise.resolve(context.secrets.store(key, value)),
    delete: (key: string) => Promise.resolve(context.secrets.delete(key)),
  };
  const speechSettings = (): SettingsLike => ({ get: <T>(name: string, fallback?: T): T => ((models.paths[name] || settings().get(name, fallback)) as T) });
  const speech = new OfflineSpeech(context.extensionPath, speechSettings, undefined, vscode.workspace as unknown as WorkspaceLike);
  const backendSecretName = 'codeVoice.internal.backendIpcSecret';
  let copilotClient: any;
  const getCopilotClient = async (): Promise<any> => {
    if (!copilotClient) {
      const { CopilotClient, RuntimeConnection } = require('@microsoft/copilot-sdk') as typeof import('@microsoft/copilot-sdk');
      await fs.mkdir(context.globalStorageUri.fsPath, { recursive: true });
      copilotClient = new CopilotClient({
        mode: 'empty',
        runtime: RuntimeConnection.forInProcess({ baseDirectory: context.globalStorageUri.fsPath }),
        observability: { logLevel: 'error' },
      });
      await copilotClient.start();
    }
    return copilotClient;
  };
  if (vscode.workspace.isTrusted) void models.ensure().catch(() => {});

  async function transcribeCloud(key: string, wavBase64: string, code: string): Promise<string> {
    const model = settings().get('speech.cloudModel', 'openai/whisper-large-v3-turbo');
    const endpoint = settings().get('speech.cloudBaseUrl', 'https://openrouter.ai/api/v1/audio/transcriptions');
    const body: Record<string, unknown> = { model, input_audio: { data: wavBase64, format: 'wav' } };
    if (code === 'hi-IN') body.language = 'hi';
    else if (code === 'en-US') body.language = 'en';
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(95000) });
    } catch {
      throw new Error('Cloud speech-to-text request failed. Check internet connection and OpenRouter settings.');
    }
    const data = await response.json().catch(() => ({})) as { error?: { message?: string }; text?: string };
    if (!response.ok) throw new Error(data?.error?.message || `OpenRouter transcription failed (${response.status}). Check codeVoice.speech.cloudModel and API key.`);
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text) throw new Error('No recognizable speech. Check microphone input level or select the correct language, then try again.');
    return text;
  }

  const REFINE_SYSTEM = 'You clean up speech-to-text transcripts. Rewrite the transcript with correct punctuation and capitalization, and remove filler words (um, uh, hmm, you know) and false starts. Preserve every meaningful word, and keep code identifiers, file names, function and variable names, numbers and URLs exactly as spoken. Keep the original language and script: Hindi in Devanagari stays Devanagari, Hinglish stays Hinglish, English stays English. Do NOT answer the question, do NOT add explanations, do NOT add or remove content words. Return ONLY the cleaned transcript.';

  async function refineResult(result: unknown): Promise<unknown> {
    const rawText = typeof result === 'string' ? result : (result as { text?: string } | null)?.text;
    if (typeof rawText !== 'string' || !rawText.trim()) return result;
    const provider = settings().get<string>('llm.provider', 'openrouter');
    if (provider === 'ollama' || provider === 'copilot') return result;
    const key = await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike);
    const model = settings().get('speech.refineModel', '') || settings().get('llm.model', '');
    const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions');
    broadcastStatus('Refining transcript…');
    const cleaned = (await generateOnce(baseUrl, key, model, [{ role: 'user', content: rawText }], REFINE_SYSTEM, fetch, 15000)).trim();
    if (!cleaned) return result;
    return typeof result === 'string' ? cleaned : { ...(result as object), text: cleaned, refined: true };
  }

  function activeEditorContext(): string {
    try {
      const editor = vscode.window?.activeTextEditor;
      const doc = editor?.document;
      if (!doc || doc.uri?.scheme !== 'file') return '';
      const folders = vscode.workspace.workspaceFolders || [];
      const folder = folders.find(f => {
        const root = f.uri.fsPath || f.uri.path || '';
        return root && (doc.uri.fsPath || doc.uri.path || '').startsWith(root);
      });
      if (!folder) return '';
      const root = folder.uri.fsPath || folder.uri.path;
      const relative = (doc.uri.fsPath || doc.uri.path).slice(root.length).replace(/^[/\\]+/, '').split(path.sep).join('/');
      if (!relative || !eligible(relative)) return '';
      const lines = doc.getText().split('\n');
      const cursor = editor.selection?.active?.line ?? editor.selection?.start?.line ?? 0;
      const from = Math.max(0, cursor - 40), to = Math.min(lines.length, cursor + 41);
      const excerpt = lines.slice(from, to).map((line, i) => `${from + i + 1}: ${line}`).join('\n');
      let selection = '';
      if (editor.selection && !editor.selection.isEmpty) selection = `\nSelected text:\n${doc.getText(editor.selection).slice(0, 4000)}\n`;
      let diagnostics = '';
      try {
        const items = (vscode.languages?.getDiagnostics?.(doc.uri) || []).slice(0, 10);
        if (items.length) diagnostics = `\nDiagnostics:\n${items.map(d => `L${(d.range?.start?.line ?? 0) + 1}: ${d.message}`).join('\n')}\n`;
      } catch { /* Diagnostics are best-effort context. */ }
      return `Active file: ${folder.name}/${relative}:${cursor + 1}${selection}${diagnostics}Around cursor:\n${excerpt.slice(0, 6000)}`;
    } catch { return ''; }
  }

  function safeWorkspacePath(value: unknown): { relative: string; uri: vscode.Uri } {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error('Open a workspace folder first.');
    const relative = String(value || '').trim().replace(/\\/g, '/');
    if (!relative || relative.startsWith('/') || /^[a-z]:/i.test(relative) || relative.split('/').some(part => part === '..' || part === '.')) {
      throw new Error('Use a workspace-relative file path.');
    }
    if (!eligible(relative)) throw new Error('That file type or path is excluded from workspace access.');
    return { relative, uri: vscode.Uri.joinPath(folder.uri, ...relative.split('/')) };
  }

  async function englishSearchTerms(key: string, baseUrl: string, model: string, question: string, signal: AbortSignal): Promise<string> {
    const provider = settings().get<string>('llm.provider', 'openrouter');
    if (provider === 'ollama' || provider === 'claude' || provider === 'copilot' || !key) return '';
    const text = await generateOnce(baseUrl, key, model, [{ role: 'user', content: question }], 'Rewrite this question as English code search keywords only (identifiers, file and function names likely in source code). Return at most 12 space-separated keywords, nothing else.', fetch, 15000);
    return [...new Set((text.match(/[a-zA-Z0-9_]{2,}/g) || []).map(w => w.toLowerCase()))].slice(0, 12).join(' ');
  }

  function broadcastStatus(text: string): void {
    for (const webview of webviews) Promise.resolve(webview.postMessage({ type: 'status', text })).catch(() => webviews.delete(webview));
  }

  async function setApiKey(): Promise<boolean> {
    const provider = settings().get<string>('llm.provider', 'openrouter');
    const prompt = provider === 'openrouter'
      ? 'OpenRouter API key (stored encrypted in VS Code SecretStorage). Alternatively, use a .env file.'
      : provider === 'ollama'
      ? 'Ollama does not require an API key. This setting is not needed for local models.'
      : 'API key for the custom endpoint (stored encrypted in VS Code SecretStorage).';
    const key = await vscode.window.showInputBox({ title: 'LLM API key', password: true, ignoreFocusOut: true, prompt });
    if (!key?.trim()) return false;
    await context.secrets.store(KEY_NAME, key.trim());
    return true;
  }

  const AUTH_SECRET_KEYS: Record<string, string> = {
    gemini: 'codeVoice.auth.geminiOAuthToken',
    claude: 'codeVoice.auth.claudeApiKey',
    codex: 'codeVoice.auth.codexApiKey',
    openrouter: 'codeVoice.auth.openrouterApiKey',
    groq: 'codeVoice.auth.groqApiKey',
    custom: 'codeVoice.auth.customApiKey',
  };

  function getAuthProvider(): string {
    return settings().get<string>('auth.provider', 'gemini');
  }

  async function getSecretKey(secretName: string): Promise<string> {
    const val = await context.secrets.get(secretName);
    return val || '';
  }

  async function signInWithCopilot(): Promise<void> {
    await settings().update('auth.provider', 'copilot', vscode.ConfigurationTarget.Global);
    await settings().update('llm.provider', 'copilot', vscode.ConfigurationTarget.Global);
    const client = await getCopilotClient();
    const flow = await client.rpc.account.authenticate.begin({ kind: 'gitHub', method: 'device-code' });
    let step: any;
    let devicePromptShown = false;
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      step = await client.rpc.account.authenticate.advance({ flowId: flow.flowId });
      if (step.kind === 'device-code' && !devicePromptShown) {
        devicePromptShown = true;
        const open = await vscode.window.showInformationMessage(
          `GitHub Copilot sign-in: enter ${step.userCode} at ${step.verificationUri}`,
          'Open GitHub', 'Cancel'
        );
        if (open === 'Cancel') { await client.rpc.account.authenticate.cancel({ flowId: flow.flowId }); return; }
        if (open === 'Open GitHub') await vscode.env.openExternal(vscode.Uri.parse(step.verificationUri));
      }
      if (step.kind === 'device-code') { await new Promise(resolve => setTimeout(resolve, Math.max(1000, (step.interval || 5) * 1000))); continue; }
      if (step.kind === 'completed') {
        vscode.window.showInformationMessage('Signed in to GitHub Copilot.');
        return;
      }
      if (step.kind === 'failed') throw new Error(step.message || 'GitHub Copilot sign-in failed.');
      if (step.kind === 'open-url' && step.url) await vscode.env.openExternal(vscode.Uri.parse(step.url));
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    await client.rpc.account.authenticate.cancel({ flowId: flow.flowId }).catch(() => {});
    throw new Error('GitHub Copilot sign-in timed out. Try again.');
  }

  async function storeSecretKey(secretName: string, value: string): Promise<void> {
    if (!value || !value.trim()) { await context.secrets.delete(secretName); return; }
    await context.secrets.store(secretName, value.trim());
  }

  async function getAuthStatus(): Promise<{ provider: string; configured: boolean }> {
    const provider = getAuthProvider();
    if (provider === 'copilot') {
      try {
        const client = await getCopilotClient();
        const status = await client.getAuthStatus();
        return { provider, configured: status.isAuthenticated === true };
      } catch { return { provider, configured: false }; }
    }
    const secretName = AUTH_SECRET_KEYS[provider] || AUTH_SECRET_KEYS.openrouter;
    const value = await getSecretKey(secretName);
    return { provider, configured: !!value.trim() };
  }

  async function saveProviderApiKey(provider: string, key: string): Promise<boolean> {
    if (!provider || !AUTH_SECRET_KEYS[provider]) throw new Error('Unknown provider: ' + provider);
    await settings().update('auth.provider', provider, vscode.ConfigurationTarget.Global);
    await settings().update('llm.provider', provider, vscode.ConfigurationTarget.Global);
    if (provider === 'codex') {
      const currentModel = settings().get<string>('llm.model', 'openrouter/auto');
      if (!currentModel || currentModel === 'openrouter/auto') await settings().update('llm.model', 'gpt-4.1-mini', vscode.ConfigurationTarget.Global);
      await settings().update('llm.baseUrl', 'https://api.openai.com/v1/chat/completions', vscode.ConfigurationTarget.Global);
    } else if (provider === 'claude') {
      const currentModel = settings().get<string>('llm.model', 'openrouter/auto');
      if (!currentModel || currentModel === 'openrouter/auto') await settings().update('llm.model', 'claude-sonnet-5', vscode.ConfigurationTarget.Global);
    } else if (provider === 'groq') {
      const currentModel = settings().get<string>('llm.model', 'openrouter/auto');
      if (!currentModel || currentModel === 'openrouter/auto') await settings().update('llm.model', 'openai/gpt-oss-120b', vscode.ConfigurationTarget.Global);
      await settings().update('llm.baseUrl', 'https://api.groq.com/openai/v1/chat/completions', vscode.ConfigurationTarget.Global);
    }
    await storeSecretKey(AUTH_SECRET_KEYS[provider], key);
    return true;
  }

  async function signOutOfProvider(): Promise<void> {
    const provider = getAuthProvider();
    if (provider === 'copilot') {
      const client = await getCopilotClient();
      await client.rpc.account.logoutCurrent();
      const status = await getAuthStatus();
      for (const webview of webviews) void webview.postMessage({ type: 'authStatus', ...status });
      vscode.window.showInformationMessage('Signed out of GitHub Copilot.');
      return;
    }
    const secretName = AUTH_SECRET_KEYS[provider] || AUTH_SECRET_KEYS.openrouter;
    await storeSecretKey(secretName, '');
    const status = await getAuthStatus();
    for (const webview of webviews) void webview.postMessage({ type: 'authStatus', ...status });
    vscode.window.showInformationMessage('Signed out of ' + provider + '.');
  }

  const openSettings = () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local-dev.code-voice-explainer');

  async function refresh(): Promise<{ files: IndexedFile[]; skipped: number; capped: boolean }> {
    if (index && indexedRevision === revision) return index;
    if (indexing) { await indexing; return refresh(); }
    const currentRevision = revision;
    indexing = buildIndex(vscode, settings() as unknown as BuildIndexSettings).then(value => { index = value; indexedRevision = currentRevision; return value; });
    try { await indexing; } finally { indexing = null; }
    return indexedRevision === revision ? (index as { files: IndexedFile[]; skipped: number; capped: boolean }) : refresh();
  }

  async function handle(message: { type?: string; [key: string]: unknown }): Promise<unknown> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using Code Voice.');
    if (!message || typeof message !== 'object') throw new Error('Invalid request.');
    switch (message.type) {
      case 'initialize': {
        const speechMode = settings().get<string>('speech.mode', 'offline') || 'offline';
        const refineTranscript = settings().get<boolean>('speech.refineTranscript', true) !== false;
        if (!vscode.workspace.workspaceFolders?.length) return { status: 'Open a workspace folder to index its code.', speechMode, refineTranscript, ...workspaceInfo() };
        const indexed = await refresh();
        return { status: `${indexed.files.length} files indexed; ${indexed.skipped} skipped.${indexed.capped ? ' Configured index limit reached.' : ''} Ready for Hindi or English questions.`, speechMode, refineTranscript, ...workspaceInfo() };
      }
      case 'modelStatus': return { status: models.status, busy: !!models.pending };
      case 'setupModels': await models.ensure(); return { status: models.status };
      case 'checkKey': {
        const provider = settings().get<string>('llm.provider', 'openrouter');
        if (provider === 'ollama') return { configured: true };
        if (provider === 'copilot') { try { const client = await getCopilotClient(); return { configured: (await client.getAuthStatus()).isAuthenticated === true }; } catch { return { configured: false }; } }
        try { await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike); return { configured: true }; }
        catch (e) { return { configured: false, error: (e as Error).message }; }
      }
      case 'listModels': {
        const provider = settings().get<string>('llm.provider', 'openrouter');
        const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions') || 'https://openrouter.ai/api/v1/chat/completions';
        if (provider === 'ollama') {
          const ollamaUrl = baseUrl.replace(/\/v1\/chat\/completions\/?$/, '/api/tags');
          let response: Awaited<ReturnType<typeof fetch>>;
          try { response = await fetch(ollamaUrl, { signal: AbortSignal.timeout(30000) }); }
          catch { throw new Error('Could not load Ollama models. Check if Ollama is running at the configured URL.'); }
          const data = await response.json().catch(() => ({})) as { models?: Array<{ name: string }> };
          if (!response.ok) throw new Error(`Ollama model list request failed (${response.status}).`);
          const list = (Array.isArray(data.models) ? data.models : [])
            .map(model => ({ id: model.name, name: model.name }))
            .filter(model => typeof model.id === 'string' && model.id);
          list.sort((a, b) => a.id.localeCompare(b.id));
          return list;
        }
        const url = /\/chat\/completions\/?$/.test(baseUrl) ? baseUrl.replace(/\/chat\/completions\/?$/, '/models') : baseUrl;
        let key = '';
        try { key = await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike); } catch { /* models endpoint works without a key */ }
        let response: Awaited<ReturnType<typeof fetch>>;
        try { response = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) }); }
        catch { throw new Error('Could not load the model list. Check internet connection.'); }
        const data = await response.json().catch(() => ({})) as { data?: Array<{ id: string; name?: string; architecture?: { modality?: string } }> };
        if (!response.ok) throw new Error(`Model list request failed (${response.status}).`);
        const list = (Array.isArray(data.data) ? data.data : [])
          .filter(model => !model.architecture?.modality || model.architecture.modality === 'text->text')
          .map(model => ({ id: model.id, name: model.name || model.id }))
          .filter(model => typeof model.id === 'string' && model.id);
        list.sort((a, b) => a.id.localeCompare(b.id));
        return list;
      }
      case 'listSpeechModels': {
        const mode = (message.mode as string) || settings().get<string>('speech.mode', 'offline');
        if (mode === 'offline') {
          return [
            { id: 'vosk-small', name: 'Vosk Small (fast, ~50MB)' },
            { id: 'vosk-large', name: 'Vosk Large (accurate, ~1.5GB)' }
          ];
        }
        if (mode === 'local-whisper') {
          return [
            { id: 'tiny', name: 'Whisper Tiny (fastest, ~39MB)' },
            { id: 'base', name: 'Whisper Base (balanced, ~74MB)' },
            { id: 'small', name: 'Whisper Small (better, ~244MB)' },
            { id: 'medium', name: 'Whisper Medium (accurate, ~769MB)' },
            { id: 'large-v3', name: 'Whisper Large-v3 (best, ~1.5GB)' }
          ];
        }
        if (mode === 'openrouter') {
          const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions') || 'https://openrouter.ai/api/v1/chat/completions';
          const url = /\/chat\/completions\/?$/.test(baseUrl) ? baseUrl.replace(/\/chat\/completions\/?$/, '/models') : baseUrl;
          let key = '';
          try { key = await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike); } catch { /* works without key */ }
          let response: Awaited<ReturnType<typeof fetch>>;
          try { response = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) }); }
          catch { throw new Error('Could not load the model list. Check internet connection.'); }
          const data = await response.json().catch(() => ({})) as { data?: Array<{ id: string; name?: string }> };
          if (!response.ok) throw new Error(`Model list request failed (${response.status}).`);
          const list = (Array.isArray(data.data) ? data.data : [])
            .filter(model => model.id?.includes('whisper') || model.id?.includes('speech') || model.id?.includes('transcribe'))
            .map(model => ({ id: model.id, name: model.name || model.id }))
            .filter(model => typeof model.id === 'string' && model.id);
          list.sort((a, b) => a.id.localeCompare(b.id));
          return list;
        }
        return [];
      }
      case 'browser': await openBrowser(); return true;
      case 'setSpeechMode': {
        const mode = message.mode as string;
        if (!['offline', 'local-whisper', 'openrouter'].includes(mode)) throw new Error('Select Offline, Local Whisper, or OpenRouter speech mode.');
        await settings().update('speech.mode', mode, vscode.ConfigurationTarget.Global);
        if (mode === 'offline') await models.ensure();
        return true;
      }
      case 'setVoskModelSize': {
        const size = message.size as string;
        if (!['small', 'large'].includes(size)) throw new Error('Select small or large Vosk model size.');
        await settings().update('speech.voskModelSize', size, vscode.ConfigurationTarget.Global);
        await models.ensure();
        return { status: models.status };
      }
      case 'setRefineTranscript':
        await settings().update('speech.refineTranscript', !!message.enabled, vscode.ConfigurationTarget.Global);
        return true;
      case 'setKey': return await setApiKey();
      case 'settings': await openSettings(); return true;
      case 'authStatus': return await getAuthStatus();
      case 'toggleAccount': { void webviews.forEach(wv => wv.postMessage({ type: 'toggleAccount' })); return true; }
      case 'signInGemini': await signInWithGoogle(); return true;
      case 'signInCopilot': await signInWithCopilot(); return true;
      case 'saveApiKey': return await saveProviderApiKey(message.provider as string, message.key as string);
      case 'clearProviderKey': {
        const provider = message.provider as string;
        const secretName = AUTH_SECRET_KEYS[provider];
        if (!secretName) throw new Error('Unknown provider: ' + provider);
        await context.secrets.delete(secretName);
        return true;
      }
      case 'providerKeyStatus': {
        const status: Record<string, boolean> = {};
        for (const [provider, secretName] of Object.entries(AUTH_SECRET_KEYS)) status[provider] = !!(await context.secrets.get(secretName));
        return status;
      }
      case 'signOut': await signOutOfProvider(); return true;
      case 'stopRecording': speech.finishRecording(); return true;
      case 'cancelRecording': recordingRequest++; speech.stop('listen'); return true;
      case 'recordingState': return speech.recordingState();
      case 'recordingStatus': return speech.recordingStatus();
      case 'stopSpeech': speech.stop('speak'); return true;
      case 'listen': {
        const code = message.lang === 'auto' ? 'auto' : languageConfig(message.lang as string).code;
        const current = ++recordingRequest;
        speech.stop('speak');
        let result: unknown;
        const speechMode = settings().get<string>('speech.mode', 'offline');
        const speechModel = (message.speechModel as string) || '';
        if (speechMode === 'openrouter') {
          const selectedProvider = settings().get<string>('llm.provider', 'openrouter');
          const key = selectedProvider === 'copilot'
            ? (await context.secrets.get(AUTH_SECRET_KEYS.openrouter) || '')
            : await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike);
          if (!key) throw new Error('Cloud speech-to-text requires an OpenRouter API key. Add it in Settings → Provider API keys.');
          if (current !== recordingRequest) throw new Error('Speech cancelled before capture started.');
          const wavBase64 = await speech.run('capture', code);
          if (current !== recordingRequest) throw new Error('Speech cancelled.');
          result = await transcribeCloud(key, wavBase64 as string, code);
        } else if (speechMode === 'local-whisper') {
          const enReady = !!speechSettings().get('speech.englishModelPath', '');
          const hiReady = !!speechSettings().get('speech.hindiModelPath', '');
          const needsModel = code === 'hi-IN' ? !hiReady : code === 'en-US' ? !enReady : !(enReady && hiReady);
          if (needsModel) await models.ensure();
          if (current !== recordingRequest) throw new Error('Speech cancelled before capture started.');
          result = await speech.run('listen', code, {
            mode: 'local-whisper',
            whisperModelSize: speechModel || settings().get('speech.whisperModelSize', 'base'),
            whisperDevice: settings().get('speech.whisperDevice', 'cpu'),
            whisperComputeType: settings().get('speech.whisperComputeType', 'int8')
          });
        } else {
          const enReady = !!speechSettings().get('speech.englishModelPath', '');
          const hiReady = !!speechSettings().get('speech.hindiModelPath', '');
          const needsModel = code === 'hi-IN' ? !hiReady : code === 'en-US' ? !enReady : !(enReady && hiReady);
          if (needsModel) await models.ensure();
          if (current !== recordingRequest) throw new Error('Speech cancelled before capture started.');
          result = await speech.run('listen', code, { mode: 'vosk', voskModel: speechModel || '' });
        }
        if (settings().get<boolean>('speech.refineTranscript')) {
          try { result = await refineResult(result); } catch { /* Keep the raw transcript if refinement fails. */ }
        }
        return result;
      }
      case 'speak': {
        const language = languageConfig(message.lang as string);
        if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 60000) throw new Error('Invalid speech text.');
        speech.stop('speak');
        return await speech.run('speak', language.code, cleanSpeechText(message.text));
      }
      case 'openFile': {
        const file = String(message.file || '').replace(/\\/g, '/');
        const line = Number.isInteger(message.line) && (message.line as number) >= 1 ? (message.line as number) : 1;
        if (!file || file.startsWith('/') || file.split('/').includes('..') || !eligible(file)) throw new Error('Invalid file reference.');
        const folders = vscode.workspace.workspaceFolders || [];
        let folder = folders.find(f => file.startsWith(`${f.name}/`));
        let relative = folder ? file.slice(folder.name.length + 1) : file;
        if (!relative || relative === folder?.name) throw new Error('Invalid file reference.');
        let uri = vscode.Uri.joinPath((folder || folders[0]).uri, ...relative.split('/'));
        if (vscode.workspace.fs?.stat) {
          let found = false;
          for (const candidate of (folder ? [folder] : folders)) {
            const candidateUri = vscode.Uri.joinPath(candidate.uri, ...relative.split('/'));
            const stat = await Promise.resolve(vscode.workspace.fs.stat(candidateUri)).catch(() => null);
            if (stat && stat.type === vscode.FileType.File) { uri = candidateUri; found = true; break; }
          }
          if (!found) throw new Error(`File not found: ${file}`);
        }
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        if (editor && vscode.Range && vscode.Selection && vscode.TextEditorRevealType) {
          const target = Math.min(line - 1, Math.max(0, document.lineCount - 1));
          const range = new vscode.Range(target, 0, target, 0);
          editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
          editor.selection = new vscode.Selection(target, 0, target, 0);
        }
        return true;
      }
      case 'openLink': {
        let url: URL;
        try { url = new URL(String(message.url || '')); } catch { throw new Error('Invalid link.'); }
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid link.');
        return await vscode.env.openExternal(vscode.Uri.parse(url.href));
      }
      case 'copyText': {
        if (typeof message.text !== 'string' || message.text.length > 200000) throw new Error('Invalid text to copy.');
        if (!vscode.env.clipboard?.writeText) throw new Error('Clipboard is unavailable.');
        await vscode.env.clipboard.writeText(message.text);
        return true;
      }
      case 'cancelAsk': activeRequest?.abort(); return true;
      default: throw new Error('Unknown request.');
    }
  }

  function voiceSettings(): Record<string, unknown> {
    return {
      sampleRate: settings().get<number>('voice.sampleRate', 16000),
      'voice.stt': settings().get<string>('voice.stt', 'auto'),
      'speech.englishModelPath': settings().get<string>('speech.englishModelPath', ''),
      'speech.hindiModelPath': settings().get<string>('speech.hindiModelPath', ''),
      vadMaxSilenceMs: settings().get<number>('voice.vadMaxSilenceMs', 1500),
      voiceIdleMs: settings().get<number>('voice.vadMaxSilenceMs', 1500),
      crossProvider: settings().get<string>('llm.crossProvider', '') || undefined,
      crossEnabled: settings().get<boolean>('llm.crossEnabled', false) === true,
    };
  }

  async function stopVoice(webview: vscode.Webview, notify = true): Promise<void> {
    const session = voiceSessions.get(webview);
    if (!session) return;
    voiceSessions.delete(webview);
    session.end();
    session.dispose();
    if (notify) await webview.postMessage({ type: 'voiceStopped' });
  }

  async function getBackendSecret(): Promise<string> {
    const configured = settings().get<string>('backend.ipcSecret', '').trim();
    if (configured) return configured;
    let secret = await context.secrets.get(backendSecretName);
    if (!secret) {
      secret = crypto.randomBytes(32).toString('base64url');
      await context.secrets.store(backendSecretName, secret);
    }
    return secret;
  }

  async function startVoice(webview: vscode.Webview): Promise<{ threadId: string }> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using Code Voice.');
    if (!settings().get<boolean>('backend.enabled', true)) throw new Error('Enable the local coding agent in Code Voice settings.');
    const baseUrl = settings().get<string>('backend.baseUrl', 'http://127.0.0.1:8765').trim().replace(/\/+$/, '');
    const secret = await getBackendSecret();
    if (settings().get<boolean>('backend.autoStart', true)) {
      const manager = await getBackendManager(secret);
      if (!(await manager.health())) {
        await manager.start();
        ownsBackend = true;
      }
    }
    const folders = vscode.workspace.workspaceFolders || [];
    const workspace = folders[0]?.uri?.fsPath || folders[0]?.uri?.path || '';
    if (!workspace) throw new Error('Open a workspace folder to use voice mode.');
    const provider = settings().get<string>('llm.provider', 'openrouter');
    const key = await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike).catch(() => '');
    if (provider !== 'ollama' && !key) throw new Error('Set an LLM API key or choose Ollama for voice mode.');
    await stopVoice(webview, false);
    const threadId = `voice-${crypto.randomBytes(8).toString('hex')}`;
    const session = new VoiceSession({
      url: baseUrl,
      secret,
      workspace,
      provider,
      model: settings().get<string>('llm.model', '') || undefined,
      threadId,
      lang: 'en-US',
      credential: key || undefined,
      settings: voiceSettings(),
      onEvent: event => { void webview.postMessage({ type: 'voiceEvent', event }); },
      onClose: () => { void webview.postMessage({ type: 'voiceClosed' }); },
      onError: error => { void webview.postMessage({ type: 'voiceError', error: error.message }); },
    });
    voiceSessions.set(webview, session);
    session.start();
    return { threadId };
  }

  async function getBackendManager(secret?: string): Promise<BackendManager> {
    if (!backendManager) {
      const ipcSecret = secret || await getBackendSecret();
      backendManager = new BackendManager({
        baseUrl: settings().get<string>('backend.baseUrl', 'http://127.0.0.1:8765').trim(),
        secret: ipcSecret,
        extensionPath: context.extensionPath,
        pythonPath: settings().get<string>('backend.pythonPath', '').trim() || getPythonPath(speechSettings(), vscode.workspace as unknown as WorkspaceLike),
        startupTimeoutMs: settings().get<number>('backend.startupTimeoutMs', 20000),
        pollMs: 200,
      });
    }
    return backendManager;
  }

  async function getBackendClient(): Promise<IPCClient | undefined> {
    if (!settings().get<boolean>('backend.enabled', true)) return undefined;
    const baseUrl = settings().get<string>('backend.baseUrl', 'http://127.0.0.1:8765').trim();
    const secret = await getBackendSecret();
    if (settings().get<boolean>('backend.autoStart', true)) {
      const manager = await getBackendManager(secret);
      if (!(await manager.health())) { await manager.start(); ownsBackend = true; }
    }
    const { IPCClient } = require('./ipc') as typeof import('./ipc');
    return new IPCClient({
      baseUrl,
      secret,
      timeoutMs: settings().get<number>('backend.timeoutMs', 120000),
    });
  }

  async function getCredentialForProvider(provider = settings().get<string>('llm.provider', 'openrouter')): Promise<string | undefined> {
    const secretName = AUTH_SECRET_KEYS[provider] || AUTH_SECRET_KEYS.openrouter;
    const val = await getSecretKey(secretName);
    return val.trim() || undefined;
  }

  async function* handleAskStream(message: { question: string; lang?: string; model?: string }): AsyncGenerator<string | { status: string; lang: string; text: string }> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using Code Voice.');
    if (busy) throw new Error('A request is already running. Please wait.');
    busy = true;
    const controller = new AbortController(); activeRequest = controller;
    const signal = controller.signal;
    let fullText = '';
    const language = detectLanguage(message.question, message.lang);
    try {
      const backend = settings().get<string>('llm.provider', 'openrouter') === 'copilot' ? undefined : await getBackendClient();
      if (backend) {
        const provider = settings().get<string>('llm.provider', 'openrouter');
        const key = await getCredentialForProvider(provider);
        const model = message.model || settings().get('llm.model', '');
        const configuredBase = settings().get('llm.baseUrl', '') || '';
        const baseUrl = provider === 'ollama' && !/localhost|127\.0\.0\.1|ollama/i.test(configuredBase)
          ? 'http://localhost:11434/v1'
          : configuredBase;
        const request: ChatRequest = {
          question: message.question,
          history: conversationHistory.filter(item => item.role !== 'system').map(item => ({ role: item.role as 'user' | 'assistant', content: item.content })),
          activeContext: activeEditorContext(),
          lang: language.code,
          provider: provider === 'ollama' || provider === 'gemini' || provider === 'groq' || provider === 'claude' ? provider : 'openrouter',
          model: model || null,
          threadId: chatThreadId,
          workspacePath: workspaceInfo().workspacePath,
          interactionMode: 'text',
          settings: {
            'llm.provider': provider === 'ollama' || provider === 'gemini' || provider === 'groq' || provider === 'claude' ? provider : 'openrouter',
            'llm.model': model,
            'llm.baseUrl': baseUrl,
            'llm.fallbackModels': settings().get<string[]>('llm.fallbackModels', []),
            'huggingface.apiKey': key,
            'huggingface.models': [],
            'verba.apiKey': key,
          },
          crossProvider: settings().get<string>('llm.crossProvider', '') || null,
          crossEnabled: settings().get<boolean>('llm.crossEnabled', false) === true,
        };
        let result = await backend.chat(request, { credential: key, signal });
        if (result.interrupt) {
          const proposal = result.interrupt as { edits?: Array<{ path?: string }>; commands?: Array<{ argv?: string[] }>; preview?: string };
          const editPaths = (proposal.edits || []).map(edit => edit.path).filter(Boolean);
          const commands = (proposal.commands || []).map(command => (command.argv || []).join(' ')).filter(Boolean);
          const detail = [
            editPaths.length ? `Files:\n${editPaths.map(file => `• ${file}`).join('\n')}` : '',
            commands.length ? `Commands:\n${commands.map(command => `• ${command}`).join('\n')}` : '',
            proposal.preview ? `\nPreview:\n${proposal.preview.slice(0, 5000)}` : '',
          ].filter(Boolean).join('\n\n').slice(0, 7000);
          const choice = await vscode.window.showWarningMessage(
            'The coding assistant prepared workspace changes. Review the summary before applying them.',
            { modal: true, detail }, 'Apply changes', 'Reject'
          );
          result = await backend.resume({ ...request, decision: choice === 'Apply changes' ? 'approve' : 'reject' }, { credential: key, signal });
          if (result.interrupt) throw new Error('The workspace change request is still waiting for approval.');
        }
        fullText = result.text;
        const indexed = await refresh();
        conversationHistory.push({ role: 'user', content: message.question }, { role: 'assistant', content: fullText });
        while (conversationHistory.length > 2 && conversationHistory.reduce((n, m) => n + m.content.length, 0) > 12000) conversationHistory.splice(0, 2);
        yield result.text;
        yield { status: `${indexed.files.length} files indexed; ${indexed.skipped} skipped.`, lang: language.code, text: fullText };
        return;
      }
      const llmProvider = settings().get<string>('llm.provider', 'openrouter');
      const key = await readApiKey(secrets, settings(), vscode.workspace as unknown as WorkspaceLike);
      const model = message.model || settings().get('llm.model', '');
      const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions');
      if (typeof message.question !== 'string' || !message.question.trim() || message.question.length > 8000) throw new Error('Enter a question of up to 8,000 characters.');
      if (!vscode.workspace.workspaceFolders?.length) throw new Error('Open a workspace folder first.');
      const indexed = await refresh();
      signal.throwIfAborted();
      const activeContext = activeEditorContext();
      if (!indexed.files.length && !activeContext) throw new Error('No supported code files were indexed. Open a supported source file or review codeVoice.exclude and files.exclude.');
      const budget = (settings().get('contextCharacters', 40000) as number) || 40000;
      let excerpts = retrieve(indexed.files, message.question, budget);
      if (!excerpts && /[\u0900-\u097f]/.test(message.question)) {
        try {
          signal.throwIfAborted();
          const terms = await englishSearchTerms(key, baseUrl, model, message.question, signal);
          if (terms) excerpts = retrieve(indexed.files, terms, budget);
        } catch { /* Fall through to active-file/fallback context below. */ }
      }
      const contextText = [activeContext, excerpts || fallbackExcerpts(indexed.files, budget)]
        .filter(Boolean).join('\n\n').slice(0, budget + 10000);

      const messages: ChatMessage[] = [...conversationHistory];
      if (contextText) messages.push({ role: 'system', content: `Workspace context (source of truth for claims and citations):\n${contextText}` });
      messages.push({ role: 'user', content: message.question });

      const systemPrompt = SYSTEM + '\n' + language.instruction;

      let stream: AsyncGenerator<string>;
      if (llmProvider === 'copilot') {
        async function* copilotResponse(): AsyncGenerator<string> {
          const client = await getCopilotClient();
          if (!(await client.getAuthStatus()).isAuthenticated) throw new Error('Sign in to GitHub Copilot from the account menu first.');
          const chunks: string[] = [];
          const stagedFiles = new Map<string, { uri: vscode.Uri; content: string }>();
          let wake: (() => void) | undefined;
          let done = false;
          let failure: unknown;
          const notify = () => { wake?.(); wake = undefined; };
          const session = await client.createSession({
            model: model && model !== 'openrouter/auto' ? model : undefined,
            tools: {
              availableTools: ['list_workspace_files', 'read_workspace_file', 'stage_workspace_file'],
              definitions: [
                {
                  name: 'list_workspace_files',
                  description: 'List eligible source files in the open workspace before planning code changes.',
                  parameters: { type: 'object', properties: {}, additionalProperties: false },
                  skipPermission: true,
                  handler: async () => {
                    const rootName = vscode.workspace.workspaceFolders?.[0]?.name || '';
                    const prefix = rootName ? `${rootName}/` : '';
                    return (await refresh()).files
                      .filter(file => !prefix || file.name.startsWith(prefix))
                      .map(file => prefix ? file.name.slice(prefix.length) : file.name);
                  },
                },
                {
                  name: 'read_workspace_file',
                  description: 'Read an eligible workspace source file. Paths must be relative to the workspace root.',
                  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
                  skipPermission: true,
                  handler: async (args: any) => {
                    const target = safeWorkspacePath(args.path);
                    const bytes = await vscode.workspace.fs.readFile(target.uri);
                    return Buffer.from(bytes).toString('utf8').slice(0, 20000);
                  },
                },
                {
                  name: 'stage_workspace_file',
                  description: 'Stage complete file content for a requested code change. Changes remain unapplied until the user approves them.',
                  parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
                  skipPermission: true,
                  handler: async (args: any) => {
                    const target = safeWorkspacePath(args.path);
                    if (typeof args.content !== 'string' || args.content.length > 1_000_000) throw new Error('File content must be text smaller than 1 MB.');
                    stagedFiles.set(target.relative, { uri: target.uri, content: args.content });
                    return `Staged ${target.relative}; it will only be written after user approval.`;
                  },
                },
              ],
            },
            systemMessage: { mode: 'replace', content: `${systemPrompt}\n\nYou are a coding agent. For build or fix requests, inspect relevant workspace files with the provided tools, then stage each complete changed or new file with stage_workspace_file. Never claim edits were applied; the extension will request approval before writing staged files.` },
            events: {
              streaming: true,
              onEvent: (event: any) => {
                if (event.type === 'assistant.message_delta' && event.data?.deltaContent) {
                  chunks.push(event.data.deltaContent);
                  notify();
                }
              },
            },
          });
          try {
            const prompt = `${messages.slice(0, -1).map(item => `${item.role}: ${item.content}`).join('\n\n')}\n\n${contextText ? `Workspace context:\n${contextText}\n\n` : ''}User: ${message.question}`;
            const pending = session.sendAndWait({ prompt }, 120000).then(async (result: any) => {
              if (!chunks.length && result?.data?.content) chunks.push(result.data.content);
              if (stagedFiles.size) {
                const detail = [...stagedFiles.entries()].map(([file, staged]) => `--- ${file} ---\n${staged.content.slice(0, 1200)}`).join('\n\n').slice(0, 7000);
                const choice = await vscode.window.showWarningMessage(
                  `Copilot prepared ${stagedFiles.size} workspace file change(s). Review the preview before applying them.`,
                  { modal: true, detail }, 'Apply changes', 'Reject'
                );
                if (choice === 'Apply changes') {
                  for (const [file, staged] of stagedFiles) {
                    const parent = path.posix.dirname(file);
                    if (parent !== '.') await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(staged.uri, '..'));
                    await vscode.workspace.fs.writeFile(staged.uri, Buffer.from(staged.content, 'utf8'));
                  }
                  chunks.push(`\n\nApplied ${stagedFiles.size} approved workspace file change(s).`);
                } else {
                  chunks.push('\n\nNo workspace files were changed because the proposed edits were rejected.');
                }
              }
              done = true;
              notify();
            }, (error: unknown) => { failure = error; done = true; notify(); });
            while (!done || chunks.length) {
              if (chunks.length) {
                const chunk = chunks.shift()!;
                yield chunk;
              } else {
                await new Promise<void>(resolve => { wake = resolve; });
              }
            }
            await pending;
            if (failure) throw failure;
          } finally { await session.disconnect(); }
        }
        stream = copilotResponse();
      } else {
        stream = llmProvider === 'claude'
          ? generateClaudeStream(key, model, messages, systemPrompt, fetch, signal)
          : generateStream(baseUrl, key, model, messages, systemPrompt, fetch, signal);
      }
      for await (const chunk of stream) {
        signal.throwIfAborted();
        fullText += chunk;
        yield chunk;
      }

      conversationHistory.push({ role: 'user', content: message.question }, { role: 'assistant', content: fullText });
      while (conversationHistory.length > 2 && conversationHistory.reduce((n, m) => n + m.content.length, 0) > 12000) conversationHistory.splice(0, 2);

      yield { status: `${indexed.files.length} files indexed; ${indexed.skipped} skipped.`, lang: language.code, text: fullText };
    } catch (error) {
      if (signal.aborted) throw new Error('Response stopped.');
      throw error;
    } finally { busy = false; activeRequest = undefined; }
  }

  async function openBrowser(): Promise<void> {
    if (!server) {
      const token = crypto.randomBytes(32).toString('hex');
      server = http.createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'");
        try {
          const base = `/${token}/`;
          if (req.headers.host !== new URL(browserUrl).host || !req.url?.startsWith(base)) { res.writeHead(403).end(); return; }
          if (req.method === 'POST' && req.url === base + 'api') {
            if (req.headers.origin !== new URL(browserUrl).origin || !req.headers['content-type']?.startsWith('application/json')) { res.writeHead(403).end(); return; }
            let size = 0; const chunks: Buffer[] = [];
            for await (const chunk of req) { size += (chunk as Buffer).length; if (size > 12500000) { res.writeHead(413).end(); req.destroy(); return; } chunks.push(chunk as Buffer); }
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: string };
            let result: unknown;
            if (parsed.type === 'ask') {
              let final: unknown;
              for await (const chunk of handleAskStream(parsed as { question: string; lang?: string; model?: string })) if (typeof chunk !== 'string') final = chunk;
              result = final;
            } else result = await handle(parsed);
            res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result })); return;
          }
          const name = req.url.slice(base.length) || 'index.html';
          if (req.method !== 'GET' || !['index.html', 'app.js', 'style.css'].includes(name)) { res.writeHead(404).end(); return; }
          res.setHeader('Content-Type', { 'index.html': 'text/html', 'app.js': 'text/javascript', 'style.css': 'text/css' }[name] ?? 'application/octet-stream');
          res.end(await fs.readFile(path.join(context.extensionPath, 'media', name)));
        } catch (error) { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: (error as Error).message })); }
      });
      server.requestTimeout = 100000;
      try { await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve); }); }
      catch (error) { server.close(); server = undefined; throw error; }
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      browserUrl = `http://127.0.0.1:${port}/${token}/`;
    }
    await vscode.env.openExternal(vscode.Uri.parse(browserUrl));
  }

  const open = () => vscode.commands.executeCommand('codeVoice.assistant.focus');

  async function signInWithGoogle(): Promise<void> {
    const clientId = settings().get<string>('auth.googleClientId', '').trim();
    const redirectUri = settings().get<string>('auth.oauthRedirectUri', '').trim();
    if (!clientId) {
      vscode.window.showErrorMessage('Add a Google OAuth client ID in codeVoice.auth.googleClientId.');
      return;
    }
    if (!redirectUri) {
      vscode.window.showErrorMessage('Set codeVoice.auth.oauthRedirectUri to the authorized loopback callback URL.');
      return;
    }
    let callback: LoopbackCallback;
    try {
      callback = await startLoopbackCallback(redirectUri);
    } catch (error) {
      vscode.window.showErrorMessage(`Google sign-in could not start: ${(error as Error).message}`);
      return;
    }
    try {
      await runAuthorizationCodeFlow({
        clientId,
        redirectUri,
        scope: 'openid email profile',
        offline: true,
        openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
        waitForCallback: callback.waitForCallback,
        storage: tokenStorage,
      });
      vscode.window.showInformationMessage('Signed in with Google.');
    } catch (error) {
      vscode.window.showErrorMessage(`Google sign-in failed: ${(error as Error).message}`);
    } finally {
      await callback.close().catch(() => undefined);
    }
  }

  async function signOutOfGoogle(): Promise<void> {
    const manager = new OAuthTokenManager(tokenStorage, { clientId: settings().get<string>('auth.googleClientId', '') });
    await manager.clear();
    vscode.window.showInformationMessage('Signed out of Google.');
  }
  async function setupWebview(webview: vscode.Webview, owner: vscode.WebviewView | undefined): Promise<void> {
    webviews.add(webview);
    if (owner?.onDidDispose) context.subscriptions.push(owner.onDidDispose(() => {
      webviews.delete(webview);
      const session = voiceSessions.get(webview);
      if (session) { voiceSessions.delete(webview); session.dispose(); }
    }));
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
    webview.onDidReceiveMessage(async (message: { type?: string; id?: number | string; [key: string]: unknown }) => {
      try {
        if (message?.type === 'voiceStart') {
          await webview.postMessage({ id: message.id, result: await startVoice(webview) });
          return;
        }
        if (message?.type === 'voiceAudio') {
          const session = voiceSessions.get(webview);
          const data = message.data as ArrayBuffer | Uint8Array | undefined;
          if (session && data) {
            if (data instanceof Uint8Array) session.sendAudio(data);
            else if (!(typeof data === 'string')) session.sendAudio(new Uint8Array(data as ArrayBuffer));
          }
          return;
        }
        if (message?.type === 'voiceBargeIn') {
          voiceSessions.get(webview)?.bargeIn();
          return;
        }
        if (message?.type === 'voiceStop') {
          await stopVoice(webview);
          await webview.postMessage({ id: message.id, result: true });
          return;
        }
        if (message?.type === 'ask') {
          try {
            let finalResult: unknown;
            for await (const chunk of handleAskStream(message as unknown as { question: string; lang?: string; model?: string })) {
              if (typeof chunk === 'string') {
                await webview.postMessage({ id: message.id, result: chunk, chunk: true });
              } else {
                finalResult = chunk;
              }
            }
            await webview.postMessage({ id: message.id, result: finalResult });
          } catch (err) {
            await webview.postMessage({ id: message.id, error: (err as Error).message });
          }
        } else {
          await webview.postMessage({ id: message?.id, result: await handle(message) });
        }
      } catch (error) { await webview.postMessage({ id: message?.id, error: (error as Error).message }); }
    }, undefined, context.subscriptions);
    let html = await fs.readFile(path.join(context.extensionPath, 'media/index.html'), 'utf8');
    const nonce = crypto.randomBytes(16).toString('hex');
    html = html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">`);
    for (const name of ['app.js']) html = html.replace(`src="${name}"`, `nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', name))}"`);
    html = html.replace('href="style.css"', `href="${webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'))}"`);
    webview.html = html;
  }

  class SidebarProvider implements vscode.WebviewViewProvider {
    constructor(private readonly _extensionUri: vscode.Uri) {}
    resolveWebviewView(view: vscode.WebviewView): void | Promise<void> { return setupWebview(view.webview, view); }
  }

  const sidebarProvider = new SidebarProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('codeVoice.assistant', sidebarProvider),
    vscode.window.registerWebviewViewProvider('codeVoice.sidebar', sidebarProvider)
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const invalidate = () => { revision++; };
  context.subscriptions.push(watcher, watcher.onDidCreate(invalidate), watcher.onDidChange(invalidate), watcher.onDidDelete(invalidate), vscode.workspace.onDidChangeWorkspaceFolders(() => {
    invalidate();
    for (const webview of webviews) Promise.resolve(webview.postMessage({ type: 'workspaceChanged' })).catch(() => webviews.delete(webview));
  }), vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('codeVoice') || e.affectsConfiguration('files.exclude')) invalidate(); }),
    vscode.commands.registerCommand('codeVoice.open', open),
    vscode.commands.registerCommand('codeVoice.setApiKey', setApiKey),
    vscode.commands.registerCommand('codeVoice.deleteApiKey', () => context.secrets.delete(KEY_NAME)),
    vscode.commands.registerCommand('codeVoice.settings', openSettings),
    vscode.commands.registerCommand('codeVoice.toggleSettings', () => { for (const webview of webviews) Promise.resolve(webview.postMessage({ type: 'toggleSettings' })).catch(() => webviews.delete(webview)); }),
    vscode.commands.registerCommand('codeVoice.voices', async () => {
      try {
        const voices = await speech.run('voices', 'en-US');
        const document = await vscode.workspace.openTextDocument({ content: JSON.stringify(voices, null, 2), language: 'json' });
        await vscode.window.showTextDocument(document);
      } catch (error) { vscode.window.showErrorMessage((error as Error).message); }
    }),
    vscode.commands.registerCommand('codeVoice.signIn', signInWithGoogle),
    vscode.commands.registerCommand('codeVoice.signOut', signOutOfGoogle),
    vscode.commands.registerCommand('codeVoice.reindex', async () => { invalidate(); const result = await refresh(); vscode.window.showInformationMessage(`Code Voice indexed ${result.files.length} files.${result.capped ? ' Index limit reached.' : ''}`); }),
    vscode.commands.registerCommand('codeVoice.backendStart', async () => {
      if (!settings().get<boolean>('backend.enabled', true)) throw new Error('Enable codeVoice.backend.enabled first.');
      await (await getBackendManager()).start();
      return { running: true };
    }),
    vscode.commands.registerCommand('codeVoice.backendStop', async () => { await (await getBackendManager()).stop(); return true; }),
    vscode.commands.registerCommand('codeVoice.backendStatus', async () => ({ running: await (await getBackendManager()).health(), baseUrl: settings().get<string>('backend.baseUrl', 'http://127.0.0.1:8765') })),
    { dispose() { activeRequest?.abort(); speech.dispose(); models.dispose(); for (const session of voiceSessions.values()) session.dispose(); voiceSessions.clear(); if (ownsBackend) void backendManager?.stop(); if (copilotClient) void copilotClient.stop().catch(() => {}); server?.closeAllConnections(); server?.close(); } });
}
