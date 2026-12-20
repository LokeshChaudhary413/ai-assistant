import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  id_token?: string;
}

export interface TokenStorage {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface OAuthCallback {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  clientId?: string;
}

export function base64UrlEncode(value: Uint8Array | string): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return buffer.toString('base64url');
}

export function generateCodeVerifier(byteLength = 64): string {
  const safeLength = Math.min(64, Math.max(32, byteLength));
  return base64UrlEncode(randomBytes(safeLength));
}

export function sha256Base64Url(value: string): string {
  return base64UrlEncode(createHash('sha256').update(value, 'utf8').digest());
}

export async function createCodeChallenge(verifier: string): Promise<string> {
  return sha256Base64Url(verifier);
}

export function createOAuthState(): string {
  return base64UrlEncode(randomBytes(24));
}

export interface AuthorizationUrlParams {
  clientId: string;
  redirectUri: string;
  scope?: string;
  state?: string;
  verifier?: string;
  authorizeUrl?: string;
  offline?: boolean;
  extra?: Record<string, string>;
}

export interface AuthorizationUrl {
  url: string;
  state: string;
  verifier: string;
  challenge: string;
}

export async function buildAuthorizationUrl(params: AuthorizationUrlParams): Promise<AuthorizationUrl> {
  const verifier = params.verifier ?? generateCodeVerifier();
  const state = params.state ?? createOAuthState();
  const challenge = await createCodeChallenge(verifier);
  const url = new URL(params.authorizeUrl ?? GOOGLE_AUTHORIZE_URL);
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', params.scope ?? 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (params.offline ?? true) {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'select_account');
  }
  for (const [key, value] of Object.entries(params.extra ?? {})) {
    if (value) url.searchParams.set(key, value);
  }
  return { url: url.toString(), state, verifier, challenge };
}

export interface TokenRequestParams {
  tokenUrl?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
  fetch?: typeof fetch;
  extra?: Record<string, string>;
}

function tokenHeaders(params: TokenRequestParams): Record<string, string> {
  return { 'Content-Type': 'application/x-www-form-urlencoded' };
}

function tokenBody(params: TokenRequestParams, extra: Record<string, string>): URLSearchParams {
  const body = new URLSearchParams();
  body.set('client_id', params.clientId);
  if (params.clientSecret) body.set('client_secret', params.clientSecret);
  for (const [key, value] of Object.entries(extra)) body.set(key, value);
  for (const [key, value] of Object.entries(params.extra ?? {})) body.set(key, value);
  return body;
}

async function parseTokenResponse(response: Response): Promise<TokenSet> {
  const payload = (await response.json().catch(() => ({}))) as Partial<TokenSet> & { error?: string; error_description?: string };
  if (!response.ok || payload.error) {
    const message = payload.error_description || payload.error || `Token request failed (${response.status})`;
    throw new Error(message);
  }
  if (!payload.access_token) throw new Error('Token response did not include an access_token.');
  return payload as TokenSet;
}

export async function exchangeCode(params: TokenRequestParams & { code: string; verifier: string }): Promise<TokenSet> {
  const body = tokenBody(params, {
    grant_type: 'authorization_code',
    code: params.code,
    code_verifier: params.verifier,
    ...(params.redirectUri ? { redirect_uri: params.redirectUri } : {}),
  });
  const response = await (params.fetch ?? fetch)(params.tokenUrl ?? GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: tokenHeaders(params),
    body: body.toString(),
  });
  return parseTokenResponse(response);
}

export async function refreshAccessToken(params: TokenRequestParams & { refreshToken: string }): Promise<TokenSet> {
  const body = tokenBody(params, {
    grant_type: 'refresh_token',
    refresh_token: params.refreshToken,
  });
  const response = await (params.fetch ?? fetch)(params.tokenUrl ?? GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: tokenHeaders(params),
    body: body.toString(),
  });
  return parseTokenResponse(response);
}

export function isExpiring(expiresAt: number | undefined, skewMs = 60_000, now = Date.now()): boolean {
  return expiresAt !== undefined && expiresAt - now <= skewMs;
}

export class OAuthTokenManager {
  private readonly storageKey: string;

  constructor(
    private readonly storage: TokenStorage,
    private readonly options: {
      tokenUrl?: string;
      clientId: string;
      clientSecret?: string;
      prefix?: string;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {
    this.storageKey = `${options.prefix ?? 'codeVoice.auth.'}tokens`;
  }

  async load(): Promise<TokenSet | null> {
    const raw = await this.storage.get(this.storageKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as TokenSet;
      return parsed && typeof parsed.access_token === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(tokens: TokenSet): Promise<TokenSet> {
    const next: TokenSet = { ...tokens };
    if (next.expires_at === undefined && typeof next.expires_in === 'number') {
      next.expires_at = (this.options.now?.() ?? Date.now()) + next.expires_in * 1000;
    }
    await this.storage.store(this.storageKey, JSON.stringify(next));
    return next;
  }

  async getValidAccessToken(): Promise<string> {
    const tokens = await this.load();
    if (!tokens) throw new Error('Not signed in. Use Code Voice: Sign in with Google to connect the assistant.');
    const now = this.options.now?.() ?? Date.now();
    if (!isExpiring(tokens.expires_at, 60_000, now)) return tokens.access_token;
    if (!tokens.refresh_token) {
      throw new Error('The Google access token expired and no refresh token is available. Sign in again.');
    }
    const refreshed = await refreshAccessToken({
      tokenUrl: this.options.tokenUrl ?? GOOGLE_TOKEN_URL,
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
      refreshToken: tokens.refresh_token,
      fetch: this.options.fetch,
    });
    const merged: TokenSet = { ...refreshed, refresh_token: refreshed.refresh_token ?? tokens.refresh_token };
    const saved = await this.save(merged);
    return saved.access_token;
  }

  async clear(): Promise<void> {
    await this.storage.delete(this.storageKey);
  }
}

export interface AuthorizationFlowParams {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scope?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  offline?: boolean;
  extra?: Record<string, string>;
  prefix?: string;
  openExternal: (url: string) => Promise<unknown> | unknown;
  waitForCallback: (expectedState: string) => Promise<OAuthCallback>;
  storage?: TokenStorage;
  fetch?: typeof fetch;
  now?: () => number;
}

export async function runAuthorizationCodeFlow(params: AuthorizationFlowParams): Promise<TokenSet> {
  const authorization = await buildAuthorizationUrl({
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scope: params.scope,
    authorizeUrl: params.authorizeUrl,
    offline: params.offline,
    extra: params.extra,
  });
  await params.openExternal(authorization.url);
  const callback = await params.waitForCallback(authorization.state);
  if (callback.error) throw new Error(callback.errorDescription || callback.error);
  if (callback.state !== authorization.state) {
    throw new Error('OAuth state mismatch. The sign-in request may have been tampered with; try again.');
  }
  if (!callback.code) throw new Error('OAuth callback did not include an authorization code.');
  const tokens = await exchangeCode({
    tokenUrl: params.tokenUrl ?? GOOGLE_TOKEN_URL,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    code: callback.code,
    verifier: authorization.verifier,
    redirectUri: params.redirectUri,
    fetch: params.fetch,
  });
  if (!params.storage) return tokens;
  const manager = new OAuthTokenManager(params.storage, {
    tokenUrl: params.tokenUrl ?? GOOGLE_TOKEN_URL,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    prefix: params.prefix,
    fetch: params.fetch,
    now: params.now,
  });
  return await manager.save(tokens);
}

export interface LoopbackCallback {
  waitForCallback(expectedState: string): Promise<OAuthCallback>;
  close(): Promise<void>;
}

export async function startLoopbackCallback(redirectUri: string, timeoutMs = 300_000): Promise<LoopbackCallback> {
  const uri = new URL(redirectUri);
  const host = uri.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('OAuth redirect URI must use a loopback host such as 127.0.0.1 or localhost.');
  }
  const pathname = uri.pathname || '/';
  const port = uri.port ? Number(uri.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('OAuth redirect URI has an invalid port.');
  let resolveCallback!: (callback: OAuthCallback) => void;
  let rejectCallback!: (error: Error) => void;
  const callbackPromise = new Promise<OAuthCallback>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', uri.origin);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    if (url.pathname !== pathname) {
      res.writeHead(404).end('Not found');
      return;
    }
    resolveCallback({
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
      errorDescription: url.searchParams.get('error_description') ?? undefined,
      clientId: url.searchParams.get('client_id') ?? undefined,
    });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Sign-in complete. You can close this tab.');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const timeout = setTimeout(() => {
    rejectCallback(new Error('Timed out waiting for the Google sign-in callback.'));
    void server.close();
  }, timeoutMs);
  timeout.unref?.();
  let closed = false;
  return {
    waitForCallback: (expectedState: string) => callbackPromise.then((callback) => {
      if (callback.state !== expectedState) {
        throw new Error('OAuth state mismatch. The sign-in request may have been tampered with; try again.');
      }
      return callback;
    }),
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
