'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { IPCClient, generateIpcSecret, ipcHeaders, parseSSEFrame, parseSSEStream } = require('../dist/ipc');

function sseResponse(frames, status = 200) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader: () => ({
        read: async () => index < frames.length
          ? { done: false, value: encoder.encode(frames[index++]) }
          : { done: true, value: undefined },
        releaseLock() {},
      }),
      text: async () => frames.join(''),
    },
  };
}

test('IPC helpers generate secrets and credential headers', () => {
  const secret = generateIpcSecret();
  assert.equal(secret.length, 43);
  assert.notEqual(generateIpcSecret(), secret);
  assert.deepEqual(ipcHeaders('s'), { 'x-ipc-secret': 's' });
  assert.deepEqual(ipcHeaders('s', 'credential', 'cross'), {
    'x-ipc-secret': 's',
    'x-llm-api-key': 'credential',
    'x-cross-api-key': 'cross',
  });
});

test('SSE parser handles frames, comments and DONE', () => {
  assert.deepEqual(parseSSEFrame('data: {"type":"text","text":"hi"}\n\n'), { type: 'text', text: 'hi' });
  assert.equal(parseSSEFrame(': keep-alive\n\n'), null);
  assert.deepEqual(parseSSEFrame('data: [DONE]\n\n'), { type: 'done' });
  assert.deepEqual(parseSSEStream('data: {"type":"a"}\n\n: ping\n\ndata: [DONE]\n\n').map(event => event.type), ['a', 'done']);
});

test('IPCClient.chat sends the IPC and credential headers and parses events', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return sseResponse([
      'data: {"type":"router","kind":"model_switch","fallback":"m2"}\n\n',
      'data: {"type":"text","text":"hello","spoken":"hello"}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const client = new IPCClient({ baseUrl: 'http://127.0.0.1:1234', secret: 'secret', fetch: fetchImpl, timeoutMs: 5000 });
  const seen = [];
  const result = await client.chat(
    { question: 'hi', workspacePath: '/w', threadId: 't' },
    { onEvent: event => seen.push(event), credential: 'key' },
  );
  assert.equal(calls[0].url, 'http://127.0.0.1:1234/v1/chat/stream');
  assert.equal(calls[0].init.headers['x-ipc-secret'], 'secret');
  assert.equal(calls[0].init.headers['x-llm-api-key'], 'key');
  assert.equal(JSON.parse(calls[0].init.body).question, 'hi');
  assert.deepEqual(seen.map(event => event.type), ['router', 'text']);
  assert.deepEqual(result.events.map(event => event.type), ['router', 'text']);
  assert.equal(result.text, 'hello');
  assert.equal(result.spoken, 'hello');
});

test('IPCClient.resume uses the resume path and surfaces backend errors', async () => {
  let path = '';
  const fetchImpl = async url => {
    path = new URL(String(url)).pathname;
    return sseResponse(['data: {"type":"error","error":"boom"}\n\n', 'data: [DONE]\n\n']);
  };
  const client = new IPCClient({ baseUrl: 'http://x', secret: 's', fetch: fetchImpl });
  await assert.rejects(
    () => client.resume({ question: 'q', workspacePath: '/w' }, { credential: 'k' }),
    /boom/,
  );
  assert.equal(path, '/v1/chat/resume');
});

test('IPCClient rejects HTTP errors and builds the voice WebSocket URL', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => '{"error":"no"}' });
  const client = new IPCClient({ baseUrl: 'http://x/', secret: 's', fetch: fetchImpl });
  await assert.rejects(() => client.chat({ question: 'q', workspacePath: '/w' }), /401/);
  const voice = new IPCClient({ baseUrl: 'http://x', secret: 's', fetch: fetchImpl }).voiceUrl('/w p', 'ollama', 't1');
  assert.equal(voice, 'http://x/v1/voice/ws?secret=s&workspace=%2Fw+p&provider=ollama&threadId=t1');
});