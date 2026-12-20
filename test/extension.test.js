'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const disposable = { dispose() {} };
const event = () => disposable;
function harness() {
  let provider, handler, opened, foldersChanged, buildCount = 0, openedFile, openedRange;
  const responses = [], calls = [], speechCalls = []; const secrets = new Map([['codeVoice.llm.apiKey', 'test-only-key']]); const commands = new Map();
  const sockets = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(data); }
    close(code = 1000, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = 1; this.onopen?.(); }
    message(data) { this.onmessage?.({ data }); }
    error() { this.onerror?.(); }
  }
  const options = { 'openRouter.model': 'test-model', contextCharacters: 2000 };
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    FileType: { File: 1 },
    Uri: { joinPath: (uri, ...parts) => { const base = typeof uri === 'string' ? uri : (uri.fsPath || uri.path || ''); const joined = path.join(base, ...parts); return { scheme: 'file', fsPath: joined, path: joined }; }, parse: value => value },
    Range: class { constructor(start, a, end, b) { this.start = { line: start }; } },
    Selection: class { constructor(line) { this.anchor = { line }; } },
    TextEditorRevealType: { InCenterIfOutsideViewport: 1 },
    workspace: { isTrusted: true, workspaceFolders: [{ name: 'project', uri: { scheme: 'file', fsPath: '/test-workspace/project', path: '/test-workspace/project' } }],
      getConfiguration: () => ({ get: (name, fallback) => options[name] ?? fallback, update: async (key, value) => { options[key] = value; } }),
      fs: { readFile: async () => { assert.fail('Credentials must not be read from workspace files.'); }, stat: async uri => ({ type: 1, size: 10 }) },
      openTextDocument: async uri => ({ uri, lineCount: 50 }),
      createFileSystemWatcher: () => ({ ...disposable, onDidCreate: event, onDidChange: event, onDidDelete: event }),
      onDidChangeWorkspaceFolders: callback => { foldersChanged = callback; return disposable; }, onDidChangeConfiguration: event },
    window: { showInputBox: async () => 'new-test-key', showInformationMessage: async () => undefined, showErrorMessage: async () => undefined, registerWebviewViewProvider: (id, value) => { assert.ok(['codeVoice.assistant', 'codeVoice.sidebar'].includes(id)); provider = value; return disposable; }, showTextDocument: async (doc) => { openedFile = doc.uri; return { revealRange(range) { openedRange = range; }, selection: null }; } },
    commands: { registerCommand: (id, callback) => { commands.set(id, callback); return disposable; }, executeCommand: async () => {} }, env: { openExternal: async url => { opened = url; return true; }, clipboard: { writeText: async text => { opened = text; } } }
  };
  const loaded = { exports: {} };
  const wrappedRequire = name => {
    if (name === 'vscode') return vscode;
    if (name === './models') return { ModelManager: class { constructor() { this.paths = {}; this.status = 'Ready'; } async ensure() {} dispose() {} } };
    if (name === './speech') return { OfflineSpeech: class { async run(...args) { speechCalls.push(args); return args[0] === 'listen' ? 'स्थानीय प्रश्न' : true; } stop() {} dispose() {} } };
    if (name === './indexer') return { buildIndex: async () => { buildCount++; return { files: [{ name: 'project/login.js', text: 'authenticate' }], skipped: 0, capped: false }; }, retrieve: require('../dist/indexer').retrieve, fallbackExcerpts: require('../dist/indexer').fallbackExcerpts, eligible: require('../dist/indexer').eligible };
    if (name === './llm') return { SYSTEM: require('../dist/llm').SYSTEM, generateStream: async function* (...args) { calls.push(args); yield 'यह प्रमाणीकरण की व्याख्या है।'; }, generateOnce: async (...args) => { calls.push(['once', ...args]); if (args[2] === 'bad-model') throw new Error('refine unavailable'); return String(args[5] || '').includes('search keywords') ? 'authenticate' : 'परिष्कृत स्थानीय प्रश्न'; } };
    if (name === './voice') {
      const module = { exports: {} };
      vm.runInNewContext(fs.readFileSync(path.join(root, 'dist/voice.js'), 'utf8'), { module, exports: module.exports, WebSocket: FakeWebSocket, URLSearchParams });
      return module.exports;
    }
    if (name.startsWith('./')) return require(path.join(root, 'dist', name));
    return require(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'dist/extension.js'), 'utf8'), { require: wrappedRequire, module: loaded, exports: loaded.exports, Buffer, URL, TextEncoder, TextDecoder, AbortController, AbortSignal, fetch, WebSocket: FakeWebSocket, URLSearchParams });
  const context = { extensionPath: root, extensionUri: root, subscriptions: [], secrets: { get: async name => secrets.get(name), store: async (name, value) => secrets.set(name, value), delete: async name => secrets.delete(name) } };
  loaded.exports.activate(context);
  const webview = { cspSource: 'test:', asWebviewUri: uri => (uri && typeof uri === 'object' ? (uri.fsPath || uri.path || String(uri)) : uri), onDidReceiveMessage: value => { handler = value; return disposable; }, postMessage: async response => responses.push(response) };
  return { responses, sockets, foldersChanged: () => foldersChanged(), options, vscode, calls, speechCalls, secrets, commands, webview, context, get opened() { return opened; }, get openedFile() { return openedFile; }, get openedRange() { return openedRange; }, get buildCount() { return buildCount; }, setup: () => provider.resolveWebviewView({ webview }), request: async message => { await handler({ id: 1, ...message }); return responses.at(-1); }, send: async message => { await handler({ id: undefined, ...message }); } };
}
test('listModels returns sorted text chat models from OpenRouter', async () => {
  const originalFetch = global.fetch;
  let h;
  global.fetch = async url => {
    assert.match(String(url), /\/models$/);
    return { ok: true, json: async () => ({ data: [{ id: 'b/model', name: 'B Model' }, { id: 'a/model:free' }, { id: 'x/stt', architecture: { modality: 'audio->text' } }] }) };
  };
  try {
    h = harness(); await h.setup();
    const response = await h.request({ type: 'listModels' });
    assert.deepEqual(response.result.map(model => model.id), ['a/model:free', 'b/model']);
    assert.equal(response.result[1].name, 'B Model');
  } finally {
    global.fetch = originalFetch;
    if (h) for (const subscription of h.context.subscriptions) subscription.dispose();
  }
});

test('sidebar initializes index without a key prompt and Hindi questions get source context', async () => {
  const h = harness(); await h.setup();
  assert.match(h.webview.html, /nonce="[a-f0-9]+" src=".*app.js"/);
  const initial = await h.request({ type: 'initialize' });
  assert.match(initial.result.status, /1 files indexed/); assert.equal(h.buildCount, 1); assert.equal(h.calls.length, 0);
  const answer = await h.request({ type: 'ask', lang: 'hi-IN', question: 'प्रमाणीकरण कैसे काम करता है?' }); console.log(answer);
  assert.equal(answer.result.lang, 'hi-IN'); assert.equal(h.calls.filter(c => c[0] !== 'once').length, 1); assert.equal(h.buildCount, 1);
  assert.equal(h.calls.find(c => c[0] !== 'once')[1], 'test-only-key'); assert.match(h.calls.find(c => c[0] !== 'once')[4], /Devanagari/);
  const streamMessages = h.calls.find(c => c[0] !== 'once')[3];
  assert.ok(streamMessages.some(m => m.role === 'system' && m.content.includes('authenticate')), 'retrieved context is an ephemeral system message');
  assert.ok(!streamMessages.some(m => String(m.content).includes('repositoryExcerpts')), 'history must not embed raw context JSON');

  assert.ok(!JSON.stringify(answer).includes('test-only-key'));
  h.vscode.workspace.isTrusted = false;
  assert.match((await h.request({ type: 'ask', question: 'hello' })).error, /Trust/);
});
test('file references open at their line and traversal or secret paths are rejected', async () => {
  const h = harness(); await h.setup();
  assert.equal((await h.request({ type: 'openFile', file: 'project/login.js', line: 12 })).result, true);
  assert.match(h.openedFile.fsPath, /login\.js$/);
  assert.equal(h.openedRange.start.line, 11);
  assert.match((await h.request({ type: 'openFile', file: '../outside.js', line: 1 })).error, /Invalid file/);
  assert.match((await h.request({ type: 'openFile', file: '.env', line: 1 })).error, /Invalid file/);
  assert.equal((await h.request({ type: 'copyText', text: 'const x = 1;' })).result, true);
  assert.equal(h.opened, 'const x = 1;');
});
test('browser serves speech module but rejects secret paths and foreign origins', async () => {
  const h = harness(); await h.setup();
  try {
    assert.equal((await h.request({ type: 'browser' })).result, true);
    const url = new URL(h.opened);
    assert.equal((await fetch(new URL('app.js', url))).status, 200);
    assert.equal((await fetch(new URL('.env', url))).status, 404);
    const headers = { 'Content-Type': 'application/json', Origin: 'https://untrusted.example' };
    assert.equal((await fetch(new URL('api', url), { method: 'POST', headers, body: '{"type":"initialize"}' })).status, 403);
    headers.Origin = url.origin;
    const response = await fetch(new URL('api', url), { method: 'POST', headers, body: '{"type":"initialize"}' });
    assert.match((await response.json()).result.status, /1 files indexed/);
    const askResponse = await fetch(new URL('api', url), { method: 'POST', headers, body: JSON.stringify({ type: 'ask', question: 'authenticate', lang: 'en-US' }) });
    assert.ok((await askResponse.json()).result.text.length > 0, 'browser panel ask streams through the same handler');
  } finally { for (const item of h.context.subscriptions) item.dispose(); }
});

test('API key is managed in SecretStorage, and offline speech needs no key or API call', async () => {
  const h = harness(); await h.setup(); h.secrets.clear();
  const transcript = await h.request({ type: 'listen', lang: 'hi-IN' });
  assert.equal(transcript.result, 'स्थानीय प्रश्न'); assert.equal(h.calls.length, 0);
  const sc = h.speechCalls[0];
  assert.equal(sc[0], 'listen');
  assert.equal(sc[1], 'hi-IN');
  assert.equal(sc[2].mode, 'vosk');
  assert.equal(sc[2].voskModel, '');
  assert.equal((await h.request({ type: 'speak', lang: 'hi-IN', text: 'नमस्ते' })).result, true);
  assert.match((await h.request({ type: 'ask', question: 'authenticate' })).error, /Set LLM/);
  assert.equal((await h.request({ type: 'setKey' })).result, true);
  assert.equal(h.secrets.get('codeVoice.llm.apiKey'), 'new-test-key');
  await h.commands.get('codeVoice.deleteApiKey')(); assert.equal(h.secrets.size, 0);
});

test('listen transcript is refined when enabled and falls back to raw on failure', async () => {
  const h = harness(); await h.setup();
  h.options['speech.refineTranscript'] = true;
  h.options['llm.model'] = 'main-model';
  const transcript = await h.request({ type: 'listen', lang: 'hi-IN' });
  assert.equal(transcript.result, 'परिष्कृत स्थानीय प्रश्न');
  const once = h.calls.find(call => call[0] === 'once');
  assert.ok(once); assert.equal(once[3], 'main-model');
  assert.equal(once[4][0].content, 'स्थानीय प्रश्न');
  assert.match(once[5], /transcripts/);
  assert.equal(once[7], 15000);
  h.options['speech.refineModel'] = 'bad-model';
  const fallback = await h.request({ type: 'listen', lang: 'hi-IN' });
  assert.equal(fallback.result, 'स्थानीय प्रश्न');
});

test('speak cleans markdown before playback', async () => {
  const h = harness(); await h.setup();
  await h.request({ type: 'speak', lang: 'en-US', text: '## Title\n\nUse **bold** and `my_function` here.\n\n```js\nconst x = 1;\n```\n\n- item one' });
  const call = h.speechCalls.find(entry => entry[0] === 'speak');
  assert.equal(call[2], 'Title Use bold and my_function here. code example omitted item one');
});

test('toggle settings command broadcasts to panels and settings drawer updates configuration', async () => {
  const h = harness(); await h.setup();
  await h.commands.get('codeVoice.toggleSettings')();
  assert.ok(h.responses.some(response => response.type === 'toggleSettings'));
  assert.equal((await h.request({ type: 'setSpeechMode', mode: 'openrouter' })).result, true);
  assert.equal(h.options['speech.mode'], 'openrouter');
  assert.equal((await h.request({ type: 'setRefineTranscript', enabled: false })).result, true);
  assert.equal(h.options['speech.refineTranscript'], false);
  assert.match((await h.request({ type: 'setSpeechMode', mode: 'bogus' })).error, /Offline, Local Whisper, or OpenRouter/);
  const initialized = await h.request({ type: 'initialize' });
  assert.equal(initialized.result.speechMode, 'openrouter');
  assert.equal(initialized.result.refineTranscript, false);
});

test('native settings credentials reach LLM without entering webview responses', async () => {
  const h = harness(); await h.setup(); h.options['llm.apiKey'] = 'native-test-key';
  const response = await h.request({ type: 'ask', question: 'authenticate', lang: 'en-US' });
  assert.equal(h.calls[0][1], 'native-test-key');
  assert.ok(!JSON.stringify(response).includes('native-test-key'));
  assert.ok(!h.webview.html.includes('native-test-key'));
});

test('backend lifecycle commands are registered', async () => {
  const h = harness(); await h.setup();
  for (const id of ['codeVoice.backendStart', 'codeVoice.backendStop', 'codeVoice.backendStatus']) {
    assert.equal(typeof h.commands.get(id), 'function', id);
  }
});

test('voice mode starts a backend websocket, forwards audio and relays events', async () => {
  const h = harness();
  h.options['backend.enabled'] = true;
  h.options['backend.baseUrl'] = 'http://127.0.0.1:8765/';
  h.options['backend.ipcSecret'] = 'test-secret';
  h.options['llm.provider'] = 'ollama';
  h.options['llm.model'] = 'llama3';
  await h.setup();
  const started = await h.request({ type: 'voiceStart' });
  assert.ok(started.result.threadId);
  assert.equal(h.sockets.length, 1);
  const socket = h.sockets[0];
  const url = new URL(socket.url);
  assert.equal(url.pathname, '/v1/voice/ws');
  assert.equal(url.searchParams.get('secret'), 'test-secret');
  assert.equal(url.searchParams.get('workspace'), '/test-workspace/project');
  assert.equal(url.searchParams.get('provider'), 'ollama');
  assert.equal(url.searchParams.get('model'), 'llama3');
  const settings = JSON.parse(url.searchParams.get('settings'));
  assert.equal(settings.sampleRate, 16000);
  assert.equal(settings['voice.stt'], 'auto');
  socket.open();
  socket.message(JSON.stringify({ type: 'transcript', text: 'hello' }));
  assert.ok(h.responses.some(response => response.type === 'voiceEvent' && response.event.type === 'transcript'));
  h.send({ type: 'voiceAudio', data: new Uint8Array([1, 2, 3]).buffer });
  assert.ok(socket.sent.some(data => Array.from(data).join() === '1,2,3'));
  h.send({ type: 'voiceBargeIn' });
  assert.ok(socket.sent.includes('barge-in'));
  await h.request({ type: 'voiceStop' });
  assert.ok(socket.sent.includes('end'));
  assert.ok(h.responses.some(response => response.type === 'voiceStopped'));
});

test('voice mode reports configuration errors without opening a socket', async () => {
  const h = harness();
  await h.setup();
  const response = await h.request({ type: 'voiceStart' });
  assert.match(response.error, /Enable codeVoice\.backend.enabled/);
  assert.equal(h.sockets.length, 0);
});

test('workspace paths are auto-detected and folder changes invalidate the index and notify panels', async () => {
  const h = harness(); await h.setup();
  const initial = (await h.request({ type: 'initialize' })).result;
  assert.equal(initial.workspacePath, '/test-workspace/project');
  h.vscode.workspace.workspaceFolders.push({ name: 'second', uri: { scheme: 'file', fsPath: '/test-workspace/second' } });
  h.foldersChanged();
  assert.equal(h.responses.at(-1).type, 'workspaceChanged');
  const updated = (await h.request({ type: 'initialize' })).result;
  assert.equal(updated.dir, 'project, second'); assert.equal(updated.folders[1].path, '/test-workspace/second');
  assert.equal(h.buildCount, 2);
  h.vscode.workspace.workspaceFolders = undefined; h.foldersChanged();
  const empty = (await h.request({ type: 'initialize' })).result;
  assert.equal(empty.dir, 'No workspace'); assert.equal(empty.workspacePath, ''); assert.equal(empty.folders.length, 0);
  assert.equal(h.buildCount, 2);
});

test('response language follows input even when microphone language differs', async () => {
  const h = harness(); await h.setup();
  const hindi = await h.request({ type: 'ask', question: 'प्रमाणीकरण कैसे काम करता है?', lang: 'en-US' });
  assert.equal(hindi.result.lang, 'hi-IN'); assert.match(h.calls.at(-1)[4], /Devanagari/);
  const english = await h.request({ type: 'ask', question: 'authenticate login', lang: 'hi-IN' });
  assert.equal(english.result.lang, 'en-US'); assert.match(h.calls.at(-1)[4], /Explain in English/);
  assert.equal(require('../package.json').contributes.viewsContainers.panel[0].id, 'codeVoice-panel');
});

test('Activity Bar microphone entry is restored alongside the bottom panel', () => {
  const contributions = require('../package.json').contributes;
  assert.equal(contributions.viewsContainers.activitybar[0].id, 'codeVoice-sidebar');
  assert.equal(contributions.viewsContainers.activitybar[0].icon, 'media/mic.svg');
  assert.equal(contributions.views['codeVoice-sidebar'][0].id, 'codeVoice.sidebar');
  assert.equal(contributions.views['codeVoice-panel'][0].id, 'codeVoice.assistant');
});

test('opt-in backend mode sends the IPC secret and credential headers', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const encoder = new TextEncoder();
  let index = 0;
  const frames = [
    'data: {"type":"router","kind":"model_switch","fallback":"m2"}\n\n',
    'data: {"type":"text","text":"backend answer","spoken":"backend answer"}\n\n',
    'data: [DONE]\n\n',
  ];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => index < frames.length
            ? { done: false, value: encoder.encode(frames[index++]) }
            : { done: true, value: undefined },
          releaseLock() {},
        }),
      },
    };
  };
  let h;
  try {
    h = harness();
    h.options['backend.enabled'] = true;
    h.options['backend.baseUrl'] = 'http://127.0.0.1:8765';
    h.options['backend.ipcSecret'] = 'test-secret';
    h.options['llm.fallbackModels'] = ['m2'];
    await h.setup();
    const response = await h.request({ type: 'ask', question: 'hello', lang: 'en-US' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8765/v1/chat/stream');
    assert.equal(calls[0].headers['x-ipc-secret'], 'test-secret');
    assert.equal(calls[0].headers['x-llm-api-key'], 'test-only-key');
    assert.equal(calls[0].body.workspacePath, '/test-workspace/project');
    assert.deepEqual(calls[0].body.settings['llm.fallbackModels'], ['m2']);
    assert.equal(response.result.text, 'backend answer');
    assert.equal(response.result.lang, 'en-US');
  } finally {
    global.fetch = originalFetch;
    if (h) for (const subscription of h.context.subscriptions) subscription.dispose();
  }
});

test('Google sign-in stores tokens through the loopback flow and sign-out clears them', async () => {
  const realFetch = global.fetch;
  const net = require('node:net');
  const port = await new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(0));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const found = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(found));
    });
  });
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  global.fetch = async url => {
    assert.match(String(url), /oauth2\.googleapis\.com\/token/);
    return { ok: true, json: async () => ({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600, token_type: 'Bearer' }) };
  };
  let h;
  try {
    h = harness();
    h.options['auth.googleClientId'] = 'test-client';
    h.options['auth.oauthRedirectUri'] = redirectUri;
    const commandPromise = h.commands.get('codeVoice.signIn')();
    commandPromise.catch(() => {});
    let opened = '';
    for (let attempt = 0; attempt < 100 && !opened; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      opened = h.opened || '';
    }
    assert.ok(opened, 'expected the authorization URL to open');
    const authorization = new URL(opened);
    assert.equal(authorization.searchParams.get('redirect_uri'), redirectUri);
    const state = authorization.searchParams.get('state');
    assert.ok(state);
    const callbackResponse = await realFetch(`${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`);
    assert.equal(callbackResponse.status, 200);
    await commandPromise;
    const stored = JSON.parse(h.secrets.get('codeVoice.auth.tokens') || '{}');
    assert.equal(stored.access_token, 'test-access');
    assert.equal(stored.refresh_token, 'test-refresh');
    await h.commands.get('codeVoice.signOut')();
    assert.equal(h.secrets.get('codeVoice.auth.tokens'), undefined);
  } finally {
    global.fetch = realFetch;
    if (h) for (const subscription of h.context.subscriptions) subscription.dispose();
  }
});
