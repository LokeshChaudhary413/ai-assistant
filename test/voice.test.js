'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { VoiceSession } = require('../dist/voice.js');

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  open() { this.readyState = 1; this.onopen?.(); }
  message(data) { this.onmessage?.({ data }); }
  error() { this.onerror?.(); }
}

test('VoiceSession connects with the full voice configuration', () => {
  FakeWebSocket.instances = [];
  const events = [];
  const session = new VoiceSession({
    url: 'http://127.0.0.1:8765/',
    secret: 'test-secret',
    workspace: '/workspace/project',
    provider: 'ollama',
    model: 'llama3',
    threadId: 'voice-1',
    lang: 'hi-IN',
    credential: 'key',
    crossCredential: 'cross-key',
    settings: { sampleRate: 16000, 'voice.stt': 'vosk' },
    websocket: FakeWebSocket,
    onEvent: event => events.push(event),
    onClose: () => {},
  });
  session.start();
  const socket = FakeWebSocket.instances[0];
  const url = new URL(socket.url);
  assert.equal(url.pathname, '/v1/voice/ws');
  assert.equal(url.searchParams.get('secret'), 'test-secret');
  assert.equal(url.searchParams.get('workspace'), '/workspace/project');
  assert.equal(url.searchParams.get('provider'), 'ollama');
  assert.equal(url.searchParams.get('model'), 'llama3');
  assert.equal(url.searchParams.get('threadId'), 'voice-1');
  assert.equal(url.searchParams.get('lang'), 'hi-IN');
  assert.equal(url.searchParams.get('credential'), 'key');
  assert.equal(url.searchParams.get('crossCredential'), 'cross-key');
  assert.deepEqual(JSON.parse(url.searchParams.get('settings')), { sampleRate: 16000, 'voice.stt': 'vosk' });
  socket.open();

  session.sendAudio(new Uint8Array([1, 2, 3]));
  assert.ok(socket.sent[0] instanceof Uint8Array);
  assert.deepEqual(Array.from(socket.sent[0]), [1, 2, 3]);
  session.bargeIn();
  session.end();
  assert.deepEqual(socket.sent.slice(1), ['barge-in', 'end']);
  session.dispose();
});

test('VoiceSession relays events, reports invalid JSON and closes once', () => {
  FakeWebSocket.instances = [];
  const events = [];
  const errors = [];
  let closes = 0;
  const session = new VoiceSession({
    url: 'http://127.0.0.1:8765',
    secret: 's',
    workspace: '/w',
    provider: 'ollama',
    threadId: 't',
    onEvent: event => events.push(event),
    onClose: () => { closes++; },
    websocket: FakeWebSocket,
    onError: error => errors.push(error.message),
  });
  session.start();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.message(JSON.stringify({ type: 'tts', text: 'hello' }));
  socket.message('not-json');
  assert.deepEqual(events, [{ type: 'tts', text: 'hello' }]);
  assert.deepEqual(errors, ['Received an invalid event from the voice backend.']);
  socket.close(1000, 'done');
  assert.equal(closes, 1);
  session.dispose();
  assert.equal(closes, 1);
});

test('VoiceSession ignores audio before the socket opens', () => {
  FakeWebSocket.instances = [];
  const session = new VoiceSession({
    url: 'http://127.0.0.1:8765',
    secret: 's',
    workspace: '/w',
    provider: 'ollama',
    threadId: 't',
    onEvent: () => {},
    onClose: () => {},
    websocket: FakeWebSocket,
  });
  session.start();
  const socket = FakeWebSocket.instances[0];
  session.sendAudio(new Uint8Array([9]));
  assert.equal(socket.sent.length, 0);
  session.dispose();
});
