'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BackendManager } = require('../dist/backend.js');

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.exitCode = null;
    this.signalCode = null;
    this.kills = [];
  }
  kill(signal = 'SIGTERM') {
    this.kills.push(signal);
    this.exitCode = 1;
    this.signalCode = signal;
    setImmediate(() => this.emit('exit', this.exitCode, signal));
    return true;
  }
}

function harness(options = {}) {
  const children = [];
  const spawns = [];
  let health = options.health ?? (async () => false);
  const spawn = (command, args, spawnOptions) => {
    const child = new FakeChild();
    children.push(child);
    spawns.push({ command, args, spawnOptions });
    return child;
  };
  const manager = new BackendManager({
    baseUrl: 'http://127.0.0.1:8765/api',
    secret: 'test-secret',
    extensionPath: '/ext',
    pollMs: 5,
    startupTimeoutMs: 500,
    spawn,
    fetchFn: async () => ({ ok: await health() }),
    ...options,
  });
  return { manager, children, spawns, setHealth: value => { health = async () => value; } };
}

test('BackendManager.start reuses a healthy backend without spawning', async () => {
  const h = harness({ health: async () => true });
  await h.manager.start();
  assert.equal(h.spawns.length, 0);
  assert.equal(h.manager.running, false);
});

test('BackendManager.start spawns uvicorn with the IPC secret and waits for health', async () => {
  let calls = 0;
  const h = harness({ health: async () => ++calls > 1 });
  await h.manager.start();
  assert.equal(h.spawns.length, 1);
  assert.equal(h.spawns[0].command, 'python3');
  assert.deepEqual(h.spawns[0].args.slice(0, 6), ['-m', 'uvicorn', 'backend.main:app', '--app-dir', '/ext/python', '--host']);
  assert.equal(h.spawns[0].spawnOptions.env.CODE_VOICE_IPC_SECRET, 'test-secret');
  assert.equal(h.manager.running, true);
  await h.manager.stop();
  assert.deepEqual(h.children[0].kills, ['SIGTERM']);
});

test('BackendManager.start rejects when the backend never becomes healthy', async () => {
  const h = harness({ health: async () => false, startupTimeoutMs: 40 });
  await assert.rejects(() => h.manager.start(), /Timed out waiting for the backend/);
  assert.equal(h.spawns.length, 1);
});

test('BackendManager.start rejects when the child exits early', async () => {
  const h = harness({ health: async () => false });
  const pending = h.manager.start();
  setImmediate(() => h.children[0].emit('exit', 3, null));
  await assert.rejects(() => pending, /exited before becoming healthy/);
});

test('BackendManager.stop is idempotent', async () => {
  let calls = 0;
  const h = harness({ health: async () => ++calls > 1 });
  await h.manager.start();
  await h.manager.stop();
  await h.manager.stop();
  assert.deepEqual(h.children[0].kills, ['SIGTERM']);
});
