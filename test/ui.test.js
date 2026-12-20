'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function harness() {
  const elements = new Map(), requests = [], logs = [], timers = [], spoken = [];
  class FakeAudioContext {
    constructor(options) { this.sampleRate = options?.sampleRate; this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    async resume() { this.state = 'running'; }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {}, _handler: null, set onaudioprocess(handler) { this._handler = handler; }, get onaudioprocess() { return this._handler; } };
      return node;
    }
    close() { return Promise.resolve(); }
  }
  function element() { return { value: '', textContent: '', innerHTML: '', disabled: false, checked: false, attrs: {}, style: {}, dataset: {}, children: [], classList: { values: new Set(), toggle(name, enabled) { enabled ? this.values.add(name) : this.values.delete(name); } }, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, append(...kids) { this.children.push(...kids); }, remove() {}, scrollIntoView() {}, querySelector() { return element(); } }; }
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  get('language').value = 'hi-IN';
  get('settings-panel').hidden = true;
  let receive;
  vm.runInNewContext(fs.readFileSync(require.resolve('../media/app.js'), 'utf8'), {
    document: { getElementById: get, createElement: element },
    window: { addEventListener: (type, cb) => { if (type === 'message') receive = cb; }, AudioContext: FakeAudioContext, speechSynthesis: { speak: utterance => spoken.push(utterance.text), cancel() {} } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    acquireVsCodeApi: () => ({ postMessage: message => {
      requests.push(message);
      if (!['listen', 'ask', 'recordingStatus'].includes(message.type)) queueMicrotask(() => receive({ data: { id: message.id, result: message.type === 'listModels' ? [{ id: 'test/model', name: 'Test Model' }] : { status: 'ready', configured: true } } }));
    } }), console: { info: (...args) => logs.push(args) }, setTimeout: cb => { timers.push(cb); return timers.length; }, clearTimeout() {}
  });
  return { get, requests, logs, timers, spoken, push: data => receive(data), reply(type, result, error) { const message = requests.findLast(m => m.type === type); receive({ data: { id: message.id, result, error } }); } };
}
test('model dropdown requests the OpenRouter model list on load', async () => {
  const h = harness();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.requests.some(message => message.type === 'listModels'));
});

test('toggleSettings message shows and hides the settings panel', () => {
  const h = harness();
  assert.equal(h.get('settings-panel').hidden, true);
  h.push({ data: { type: 'toggleSettings' } });
  assert.equal(h.get('settings-panel').hidden, false);
  h.push({ data: { type: 'toggleSettings' } });
  assert.equal(h.get('settings-panel').hidden, true);
});

test('mic toggles, stops without cancelling, and sends the recognized Hindi transcript', async () => {
  const h = harness();
  const listening = h.get('record').onclick();
  assert.match(h.get('record').title, /Stop/); assert.equal(h.get('record').disabled, false);
  assert.equal(h.get('record').attrs['aria-pressed'], 'true'); assert.equal(h.get('ask').disabled, true);
  await h.get('record').onclick();
  assert.ok(h.requests.some(message => message.type === 'stopRecording')); assert.match(h.get('record').title, /Transcribing/);
  h.reply('listen', 'प्रमाणीकरण कैसे होता है?'); await listening;
  assert.equal(h.get('record').attrs['aria-pressed'], 'false'); assert.equal(h.get('ask').disabled, false);
  const sending = h.get('ask').onclick(); await new Promise(resolve => setImmediate(resolve));
  const ask = h.requests.find(m => m.type === 'ask'); assert.equal(ask.question, 'प्रमाणीकरण कैसे होता है?'); assert.equal(ask.lang, 'hi-IN');
  h.reply('ask', { text: 'उत्तर', lang: 'hi-IN', status: 'Done' }); await sending;
});
test('voice mode renders transcript and speaks TTS chunks with barge-in', async () => {
  const h = harness();
  h.get('voice').onclick();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  h.push({ data: { type: 'voiceEvent', event: { type: 'transcript', text: 'hello there' } } });
  h.push({ data: { type: 'voiceEvent', event: { type: 'tts', text: 'Hello there.' } } });
  const bodies = h.get('chat').children.map(article => article.children?.[1]).filter(Boolean).map(body => body.innerHTML || body.textContent);
  assert.ok(bodies.some(html => html.includes('hello there')));
  assert.ok(bodies.some(html => html.includes('Hello there.')));
  assert.ok(h.spoken.includes('Hello there.'));
  assert.equal(h.get('barge-in').disabled, false);
  h.get('barge-in').onclick();
  assert.equal(h.get('barge-in').disabled, true);
  h.get('voice').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.requests.some(message => message.type === 'voiceStop'));
});

test('assistant output renders escaped markdown, code blocks and clickable file references, then speaks', async () => {
  const h = harness();
  h.get('question').value = 'explain authenticate';
  h.get('autoplay').checked = true;
  const sending = h.get('ask').onclick(); await new Promise(resolve => setImmediate(resolve));
  const markdown = '## Answer\n\nUse **authenticate** in `src/auth.js:12`:\n\n```js\n<script>alert(1)</script>\n```';
  h.reply('ask', { text: markdown, lang: 'en-US', status: 'Done' }); await sending;
  const chat = h.get('chat');
  const bodies = chat.children.map(article => article.children?.[1]).filter(Boolean).map(body => body.innerHTML || body.textContent);
  const html = bodies.join('\n');
  assert.match(html, /<h4>Answer<\/h4>/);
  assert.match(html, /<strong>authenticate<\/strong>/);
  assert.match(html, /data-file="src\/auth\.js" data-line="12"/);
  assert.match(html, /class="code-block"/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes('<script>alert'));
  assert.ok(h.requests.some(m => m.type === 'speak' && m.text === markdown), 'autoplay uses the defined speak() helper');
  assert.match(fs.readFileSync(require.resolve('../media/index.html'), 'utf8'), /id="status"/);
});
test('capture errors and cancellation restore controls and preserve typed input', async () => {
  for (const error of ['Microphone permission denied', 'Speech cancelled.']) {
    const h = harness(); h.get('question').value = 'draft';
    const listening = h.get('record').onclick();
    await new Promise(resolve => setImmediate(resolve));
    if (error.includes('cancelled')) { await h.get('stop').onclick(); assert.ok(h.requests.some(message => message.type === 'cancelRecording')); }
    await new Promise(resolve => setImmediate(resolve));
    h.reply('listen', undefined, error); await listening;
    assert.equal(h.get('question').value, 'draft'); assert.equal(h.get('record').disabled, false);
    assert.equal(h.get('record').attrs['aria-pressed'], 'false'); assert.equal(h.get('status').textContent, error);
  }
});

test('pulse and capture confirmation follow worker feedback and stop during processing', async () => {
  const h = harness(); const listening = h.get('record').onclick();
  assert.equal(h.get('record').classList.values.has('recording'), false);
  await new Promise(resolve => setImmediate(resolve));
  h.timers.shift()();
  const poll = h.timers.shift()();
  h.reply('recordingStatus', { state: 'recording', bytes: 32000, seconds: 1 }); await poll;
  assert.equal(h.get('record').classList.values.has('recording'), true);
  assert.match(h.get('status').textContent, /Audio captured: 1.0 s/);
  assert.equal(h.logs.length, 1);
  const next = h.timers.shift()();
  h.reply('recordingStatus', { state: 'recording', bytes: 64000, seconds: 2 }); await next;
  assert.equal(h.logs.length, 1);
  await h.get('record').onclick();
  assert.equal(h.get('record').classList.values.has('recording'), false);
  h.reply('listen', 'private transcript'); await listening;
  assert.equal(h.logs.length, 2);
  assert.ok(!JSON.stringify(h.logs).includes('private transcript'));
});
