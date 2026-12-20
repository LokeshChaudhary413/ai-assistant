'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../dist/auth');
const net = require('node:net');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

function mapStorage(values) {
  return {
    get: async key => values.get(key),
    store: async (key, value) => void values.set(key, value),
    delete: async key => void values.delete(key),
  };
}

function tokenResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('PKCE challenge matches the RFC 7636 test vector', async () => {
  assert.equal(await auth.createCodeChallenge(RFC_VERIFIER), RFC_CHALLENGE);
});

test('verifiers and states are high-entropy and URL-safe', () => {
  const verifier = auth.generateCodeVerifier();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(auth.createOAuthState(), auth.createOAuthState());
  assert.match(auth.createOAuthState(), /^[A-Za-z0-9_-]{20,}$/);
});

test('authorization URL includes S256 PKCE and state parameters', async () => {
  const built = await auth.buildAuthorizationUrl({
    clientId: 'client-id',
    redirectUri: 'https://localhost:1234/callback',
    scope: 'openid email profile',
    offline: false,
  });
  const url = new URL(built.url);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), built.challenge);
  assert.equal(url.searchParams.get('state'), built.state);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://localhost:1234/callback');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.ok(!url.searchParams.has('access_type'));
});

test('exchangeCode posts the authorization code and verifier', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return tokenResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, token_type: 'Bearer' });
  };
  const tokens = await auth.exchangeCode({
    tokenUrl: 'https://token.example/code',
    clientId: 'client-id',
    code: 'auth-code',
    verifier: 'verifier',
    redirectUri: 'https://localhost/callback',
    fetch: fetchImpl,
  });
  assert.equal(tokens.access_token, 'at');
  assert.equal(tokens.refresh_token, 'rt');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://token.example/code');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'auth-code');
  assert.equal(body.get('code_verifier'), 'verifier');
  assert.equal(body.get('redirect_uri'), 'https://localhost/callback');
  assert.equal(body.get('client_id'), 'client-id');
});

test('token failures surface the provider error description', async () => {
  const fetchImpl = async () => tokenResponse({ error: 'invalid_grant', error_description: 'bad code' }, 400);
  await assert.rejects(
    () => auth.exchangeCode({ tokenUrl: 'https://token', clientId: 'id', code: 'x', verifier: 'v', redirectUri: 'r', fetch: fetchImpl }),
    /bad code/,
  );
});

test('token manager refreshes an expired token and preserves the refresh token', async () => {
  const values = new Map();
  const manager = new auth.OAuthTokenManager(mapStorage(values), {
    clientId: 'client-id',
    now: () => 1_000,
    fetch: async () => tokenResponse({ access_token: 'new-token', expires_in: 3600 }),
  });
  await manager.save({ access_token: 'old-token', refresh_token: 'rt', expires_at: 500 });
  assert.equal(await manager.getValidAccessToken(), 'new-token');
  const saved = JSON.parse(values.get('codeVoice.auth.tokens'));
  assert.equal(saved.access_token, 'new-token');
  assert.equal(saved.refresh_token, 'rt');
  assert.ok(saved.expires_at > 1_000);
});

test('token manager requires sign-in and supports clearing', async () => {
  const values = new Map();
  const manager = new auth.OAuthTokenManager(mapStorage(values), { clientId: 'client-id' });
  await assert.rejects(() => manager.getValidAccessToken(), /Not signed in/);
  await manager.save({ access_token: 'token', expires_at: Date.now() + 60_000 });
  assert.equal(await manager.load().then(token => token?.access_token), 'token');
  await manager.clear();
  assert.equal(await manager.load(), null);
});

test('authorization flow validates state, exchanges the code, and stores tokens', async () => {
  const values = new Map();
  let opened = '';
  const fetchImpl = async url => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    return tokenResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
  };
  const tokens = await auth.runAuthorizationCodeFlow({
    clientId: 'client-id',
    redirectUri: 'https://localhost/callback',
    fetch: fetchImpl,
    storage: mapStorage(values),
    now: () => 1_000,
    openExternal: async url => { opened = String(url); },
    waitForCallback: async expectedState => ({ code: 'auth-code', state: expectedState }),
  });
  assert.equal(tokens.access_token, 'at');
  const url = new URL(opened);
  assert.notEqual(url.searchParams.get('state'), '');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const saved = JSON.parse(values.get('codeVoice.auth.tokens'));
  assert.equal(saved.access_token, 'at');
  assert.ok(saved.expires_at > 1_000);
});

test('authorization flow rejects state mismatch and provider errors', async () => {
  await assert.rejects(
    () => auth.runAuthorizationCodeFlow({
      clientId: 'id',
      redirectUri: 'r',
      openExternal: async () => {},
      waitForCallback: async () => ({ code: 'c', state: 'wrong' }),
    }),
    /state mismatch/,
  );
  await assert.rejects(
    () => auth.runAuthorizationCodeFlow({
      clientId: 'id',
      redirectUri: 'r',
      openExternal: async () => {},
      waitForCallback: async () => ({ error: 'access_denied', errorDescription: 'denied by user' }),
    }),
    /denied by user/,
  );
});

test('loopback callback receives the authorization code and state', async () => {
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const callback = await auth.startLoopbackCallback(redirectUri);
  try {
    const state = 'state-loopback-test';
    const waiting = callback.waitForCallback(state);
    const response = await fetch(`${redirectUri}?code=code-loopback&state=${encodeURIComponent(state)}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Sign-in complete/);
    const result = await waiting;
    assert.equal(result.code, 'code-loopback');
    assert.equal(result.state, state);
    assert.equal(result.error, undefined);
  } finally {
    await callback.close();
  }
});

test('loopback callback rejects a mismatched state', async () => {
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const callback = await auth.startLoopbackCallback(redirectUri);
  try {
    const waiting = callback.waitForCallback('expected-state');
    const rejected = assert.rejects(waiting, /state mismatch/i);
    await fetch(`${redirectUri}?code=code&state=wrong-state`);
    await rejected;
  } finally {
    await callback.close();
  }
});

test('loopback callback requires a loopback host', async () => {
  await assert.rejects(auth.startLoopbackCallback('http://example.com/oauth/callback'), /loopback/i);
});