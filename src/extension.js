'use strict';
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { buildIndex, retrieve, fallbackExcerpts, eligible } = require('./indexer');
const { generateStream, generateOnce, SYSTEM } = require('./llm');
const { readApiKey, languageConfig, detectLanguage, KEY_NAME } = require('./config');
const { ModelManager } = require('./models');
const { OfflineSpeech } = require('./speech');
function cleanSpeechText(text) {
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
function activate(context) {
  let server, browserUrl, revision = 0, indexedRevision = -1, index, indexing, busy = false, recordingRequest = 0, activeRequest;
  let conversationHistory = [];
  const webviews = new Set();
  const workspaceInfo = () => {
    const folders = (vscode.workspace.workspaceFolders || []).map(folder => ({
      name: folder.name, path: folder.uri.scheme === 'file' ? folder.uri.fsPath : folder.uri.toString()
    }));
    return { folders, dir: folders.map(folder => folder.name).join(', ') || 'No workspace', workspacePath: folders[0]?.path || '' };
  };
  const settings = () => vscode.workspace.getConfiguration('codeVoice');
  const models = new ModelManager(context, settings, vscode.workspace);
  const speechSettings = () => ({ get: (name, fallback) => models.paths[name] || settings().get(name, fallback) });
  const speech = new OfflineSpeech(context.extensionPath, speechSettings, undefined, vscode.workspace);
  if (vscode.workspace.isTrusted) void models.ensure().catch(() => {});
  async function transcribeCloud(key, wavBase64, code) {
    const model = settings().get('speech.cloudModel', 'openai/whisper-large-v3-turbo');
    const endpoint = settings().get('speech.cloudBaseUrl', 'https://openrouter.ai/api/v1/audio/transcriptions');
    const body = { model, input_audio: { data: wavBase64, format: 'wav' } };
    if (code === 'hi-IN') body.language = 'hi';
    else if (code === 'en-US') body.language = 'en';
    let response;
    try {
      response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(95000) });
    } catch {
      throw new Error('Cloud speech-to-text request failed. Check internet connection and OpenRouter settings.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || `OpenRouter transcription failed (${response.status}). Check codeVoice.speech.cloudModel and API key.`);
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text) throw new Error('No recognizable speech. Check microphone input level or select the correct language, then try again.');
    return text;
  }
  const REFINE_SYSTEM = 'You clean up speech-to-text transcripts. Rewrite the transcript with correct punctuation and capitalization, and remove filler words (um, uh, hmm, you know) and false starts. Preserve every meaningful word, and keep code identifiers, file names, function and variable names, numbers and URLs exactly as spoken. Keep the original language and script: Hindi in Devanagari stays Devanagari, Hinglish stays Hinglish, English stays English. Do NOT answer the question, do NOT add explanations, do NOT add or remove content words. Return ONLY the cleaned transcript.';
  async function refineResult(result) {
    const rawText = typeof result === 'string' ? result : result?.text;
    if (typeof rawText !== 'string' || !rawText.trim()) return result;
    const provider = settings().get('llm.provider', 'openrouter');
    if (provider === 'ollama') return result; // Skip refinement for Ollama (no API key)
    const key = await readApiKey(context.secrets, settings(), vscode.workspace);
    const model = settings().get('speech.refineModel') || settings().get('llm.model');
    const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions');
    broadcastStatus('Refining transcript…');
    const cleaned = (await generateOnce(baseUrl, key, model, [{ role: 'user', content: rawText }], REFINE_SYSTEM, fetch, 15000)).trim();
    if (!cleaned) return result;
    return typeof result === 'string' ? cleaned : { ...result, text: cleaned, refined: true };
  }
  function activeEditorContext() {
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
  async function englishSearchTerms(key, baseUrl, model, question, signal) {
    const provider = settings().get('llm.provider', 'openrouter');
    if (provider === 'ollama' || !key) return ''; // Skip for local providers without key
    const text = await generateOnce(baseUrl, key, model, [{ role: 'user', content: question }], 'Rewrite this question as English code search keywords only (identifiers, file and function names likely in source code). Return at most 12 space-separated keywords, nothing else.', fetch, 15000);
    return [...new Set((text.match(/[a-zA-Z0-9_]{2,}/g) || []).map(w => w.toLowerCase()))].slice(0, 12).join(' ');
  }
  function broadcastStatus(text) {
    for (const webview of webviews) Promise.resolve(webview.postMessage({ type: 'status', text })).catch(() => webviews.delete(webview));
  }
  async function setApiKey() {
    const provider = settings().get('llm.provider', 'openrouter');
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
  const openSettings = () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local-dev.code-voice-explainer');
  async function refresh() {
    if (index && indexedRevision === revision) return index;
    if (indexing) { await indexing; return refresh(); }
    const currentRevision = revision;
    indexing = buildIndex(vscode, settings()).then(value => { index = value; indexedRevision = currentRevision; return value; });
    try { await indexing; } finally { indexing = null; }
    return indexedRevision === revision ? index : refresh();
  }
  async function handle(message) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using Code Voice.');
    if (!message || typeof message !== 'object') throw new Error('Invalid request.');
    if (message.type === 'initialize') {
      const speechMode = settings().get('speech.mode', 'offline') || 'offline';
      const refineTranscript = settings().get('speech.refineTranscript', true) !== false;
      if (!vscode.workspace.workspaceFolders?.length) return { status: 'Open a workspace folder to index its code.', speechMode, refineTranscript, ...workspaceInfo() };
      const indexed = await refresh();
      return { status: `${indexed.files.length} files indexed; ${indexed.skipped} skipped.${indexed.capped ? ' Configured index limit reached.' : ''} Ready for Hindi or English questions.`, speechMode, refineTranscript, ...workspaceInfo() };
    }
    if (message.type === 'modelStatus') return { status: models.status, busy: !!models.pending };
    if (message.type === 'setupModels') { await models.ensure(); return { status: models.status }; }
    if (message.type === 'checkKey') {
      const provider = settings().get('llm.provider', 'openrouter');
      if (provider === 'ollama') return { configured: true };
      try { await readApiKey(context.secrets, settings(), vscode.workspace); return { configured: true }; }
      catch (e) { return { configured: false, error: e.message }; }
    }
    if (message.type === 'listModels') {
      const provider = settings().get('llm.provider', 'openrouter');
      const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions') || 'https://openrouter.ai/api/v1/chat/completions';
      
      if (provider === 'ollama') {
        // Ollama uses /api/tags endpoint
        const ollamaUrl = baseUrl.replace(/\/v1\/chat\/completions\/?$/, '/api/tags');
        let response;
        try { response = await fetch(ollamaUrl, { signal: AbortSignal.timeout(30000) }); }
        catch { throw new Error('Could not load Ollama models. Check if Ollama is running at the configured URL.'); }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(`Ollama model list request failed (${response.status}).`);
        const list = (Array.isArray(data.models) ? data.models : [])
          .map(model => ({ id: model.name, name: model.name }))
          .filter(model => typeof model.id === 'string' && model.id);
        list.sort((a, b) => a.id.localeCompare(b.id));
        return list;
      }
      
      // OpenRouter / OpenAI-compatible endpoint
      const url = /\/chat\/completions\/?$/.test(baseUrl) ? baseUrl.replace(/\/chat\/completions\/?$/, '/models') : baseUrl;
      let key = '';
      try { key = await readApiKey(context.secrets, settings(), vscode.workspace); } catch { /* The models endpoint also works without a key. */ }
      let response;
      try { response = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) }); }
      catch { throw new Error('Could not load the model list. Check internet connection.'); }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`Model list request failed (${response.status}).`);
      const list = (Array.isArray(data.data) ? data.data : [])
        .filter(model => !model.architecture?.modality || model.architecture.modality === 'text->text')
        .map(model => ({ id: model.id, name: model.name || model.id }))
        .filter(model => typeof model.id === 'string' && model.id);
      list.sort((a, b) => a.id.localeCompare(b.id));
      return list;
    }
    if (message.type === 'listSpeechModels') {
      const mode = message.mode || settings().get('speech.mode', 'offline');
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
        try { key = await readApiKey(context.secrets, settings(), vscode.workspace); } catch { /* The models endpoint also works without a key. */ }
        let response;
        try { response = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) }); }
        catch { throw new Error('Could not load the model list. Check internet connection.'); }
        const data = await response.json().catch(() => ({}));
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
    if (message.type === 'browser') { await openBrowser(); return true; }
    if (message.type === 'setSpeechMode') {
      if (!['offline', 'local-whisper', 'openrouter'].includes(message.mode)) throw new Error('Select Offline, Local Whisper, or OpenRouter speech mode.');
      await settings().update('speech.mode', message.mode, vscode.ConfigurationTarget.Global);
      if (message.mode === 'offline') await models.ensure();
      return true;
    }
    if (message.type === 'setRefineTranscript') {
      await settings().update('speech.refineTranscript', !!message.enabled, vscode.ConfigurationTarget.Global);
      return true;
    }
    if (message.type === 'setVoskModelSize') {
      if (!['small', 'large'].includes(message.size)) throw new Error('Select small or large Vosk model size.');
      await settings().update('speech.voskModelSize', message.size, vscode.ConfigurationTarget.Global);
      await models.ensure();
      return { status: models.status };
    }
    if (message.type === 'setKey') return await setApiKey();
    if (message.type === 'settings') { await openSettings(); return true; }
    if (message.type === 'stopRecording') { speech.finishRecording(); return true; }
    if (message.type === 'cancelRecording') { recordingRequest++; speech.stop('listen'); return true; }
    if (message.type === 'recordingState') return speech.recordingState();
    if (message.type === 'recordingStatus') return speech.recordingStatus();
    if (message.type === 'stopSpeech') { speech.stop('speak'); return true; }
    if (message.type === 'listen') {
      const code = message.lang === 'auto' ? 'auto' : languageConfig(message.lang).code;
      const current = ++recordingRequest;
      speech.stop('speak');
      let result;
      const speechMode = settings().get('speech.mode', 'offline');
      const speechModel = message.speechModel || ''; // Model ID from UI dropdown
      if (speechMode === 'openrouter') {
        const key = await readApiKey(context.secrets, settings(), vscode.workspace);
        if (current !== recordingRequest) throw new Error('Speech cancelled before capture started.');
        const wavBase64 = await speech.run('capture', code);
        if (current !== recordingRequest) throw new Error('Speech cancelled.');
        result = await transcribeCloud(key, wavBase64, code);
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
        result = await speech.run('listen', code, {
          mode: 'vosk',
          voskModel: speechModel || '' // 'vosk-small' or 'vosk-large'
        });
      }
      if (settings().get('speech.refineTranscript')) {
        try { result = await refineResult(result); } catch { /* Keep the raw transcript if refinement fails. */ }
      }
      return result;
    }
    if (message.type === 'speak') {
      const language = languageConfig(message.lang);
      if (typeof message.text !== 'string' || !message.text.trim() || message.text.length > 60000) throw new Error('Invalid speech text.');
      speech.stop('speak');
      return await speech.run('speak', language.code, cleanSpeechText(message.text));
    }
    if (message.type === 'openFile') {
      const file = String(message.file || '').replace(/\\/g, '/');
      const line = Number.isInteger(message.line) && message.line >= 1 ? message.line : 1;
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
          const stat = await vscode.workspace.fs.stat(candidateUri).catch(() => null);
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
    if (message.type === 'openLink') {
      let url;
      try { url = new URL(String(message.url || '')); } catch { throw new Error('Invalid link.'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid link.');
      return await vscode.env.openExternal(vscode.Uri.parse(url.href));
    }
    if (message.type === 'copyText') {
      if (typeof message.text !== 'string' || message.text.length > 200000) throw new Error('Invalid text to copy.');
      if (!vscode.env.clipboard?.writeText) throw new Error('Clipboard is unavailable.');
      await vscode.env.clipboard.writeText(message.text);
      return true;
    }
    if (message.type === 'cancelAsk') { activeRequest?.abort(); return true; }
    throw new Error('Unknown request.');
  }

  async function* handleAskStream(message) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using Code Voice.');
    if (busy) throw new Error('A request is already running. Please wait.');
    busy = true;
    const controller = new AbortController(); activeRequest = controller;
    const signal = controller.signal;
    let fullText = '';
    const language = detectLanguage(message.question, message.lang);
    try {
      const key = await readApiKey(context.secrets, settings(), vscode.workspace);
      const model = message.model || settings().get('llm.model');
      const baseUrl = settings().get('llm.baseUrl', 'https://openrouter.ai/api/v1/chat/completions');
      if (typeof message.question !== 'string' || !message.question.trim() || message.question.length > 8000) throw new Error('Enter a question of up to 8,000 characters.');
      if (!vscode.workspace.workspaceFolders?.length) throw new Error('Open a workspace folder first.');
      const indexed = await refresh();
      signal.throwIfAborted();
      if (!indexed.files.length) throw new Error('No supported code files found. Check workspace exclusions.');
      const budget = settings().get('contextCharacters') || 40000;
      let excerpts = retrieve(indexed.files, message.question, budget);
      if (!excerpts && /[\u0900-\u097f]/.test(message.question)) {
        try {
          signal.throwIfAborted();
          const terms = await englishSearchTerms(key, baseUrl, model, message.question, signal);
          if (terms) excerpts = retrieve(indexed.files, terms, budget);
        } catch { /* Fall through to active-file/fallback context below. */ }
      }
      const contextText = [activeEditorContext(), excerpts || fallbackExcerpts(indexed.files, budget)]
        .filter(Boolean).join('\n\n').slice(0, budget + 10000);

      const messages = [...conversationHistory];
      if (contextText) messages.push({ role: 'system', content: `Workspace context (source of truth for claims and citations):\n${contextText}` });
      messages.push({ role: 'user', content: message.question });

      const systemPrompt = SYSTEM + '\n' + language.instruction;

      const stream = generateStream(baseUrl, key, model, messages, systemPrompt, fetch, signal);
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

  async function openBrowser() {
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
            let size = 0; const chunks = [];
            for await (const chunk of req) { size += chunk.length; if (size > 12500000) { res.writeHead(413).end(); req.destroy(); return; } chunks.push(chunk); }
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            let result;
            if (parsed.type === 'ask') {
              let final;
              for await (const chunk of handleAskStream(parsed)) if (typeof chunk !== 'string') final = chunk;
              result = final;
            } else result = await handle(parsed);
            res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result })); return;
          }
          const name = req.url.slice(base.length) || 'index.html';
          if (req.method !== 'GET' || !['index.html', 'app.js', 'style.css'].includes(name)) { res.writeHead(404).end(); return; }
          res.setHeader('Content-Type', { 'index.html': 'text/html', 'app.js': 'text/javascript', 'style.css': 'text/css' }[name]);
          res.end(await fs.readFile(path.join(context.extensionPath, 'media', name)));
        } catch (error) { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: error.message })); }
      });
      server.requestTimeout = 100000;
      try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); }
      catch (error) { server.close(); server = null; throw error; }
      browserUrl = `http://127.0.0.1:${server.address().port}/${token}/`;
    }
    await vscode.env.openExternal(vscode.Uri.parse(browserUrl));
  }
  const open = () => vscode.commands.executeCommand('codeVoice.assistant.focus');
  async function setupWebview(webview, owner) {
    webviews.add(webview);
    if (owner?.onDidDispose) context.subscriptions.push(owner.onDidDispose(() => webviews.delete(webview)));
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
    webview.onDidReceiveMessage(async message => {
      try {
        if (message?.type === 'ask') {
          try {
            let finalResult;
            for await (const chunk of handleAskStream(message)) {
              if (typeof chunk === 'string') {
                await webview.postMessage({ id: message.id, result: chunk, chunk: true });
              } else {
                finalResult = chunk;
              }
            }
            await webview.postMessage({ id: message.id, result: finalResult });
          } catch (err) {
            await webview.postMessage({ id: message.id, error: err.message });
          }
        } else {
          await webview.postMessage({ id: message?.id, result: await handle(message) });
        }
      } catch (error) { await webview.postMessage({ id: message?.id, error: error.message }); }
    }, undefined, context.subscriptions);
    let html = await fs.readFile(path.join(context.extensionPath, 'media/index.html'), 'utf8');
    const nonce = crypto.randomBytes(16).toString('hex');
    html = html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">`);
    for (const name of ['app.js']) html = html.replace(`src="${name}"`, `nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', name))}"`);
    html = html.replace('href="style.css"', `href="${webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media/style.css'))}"`);
    webview.html = html;
  }
  class SidebarProvider {
    async resolveWebviewView(view) {
      await setupWebview(view.webview, view);
    }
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
      } catch (error) { vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('codeVoice.reindex', async () => { invalidate(); const result = await refresh(); vscode.window.showInformationMessage(`Code Voice indexed ${result.files.length} files.${result.capped ? ' Index limit reached.' : ''}`); }),
    { dispose() { activeRequest?.abort(); speech.dispose(); models.dispose(); server?.closeAllConnections(); server?.close(); } });
}
module.exports = { activate };
