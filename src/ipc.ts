import { randomBytes } from 'node:crypto';

export const IPC_SECRET_HEADER = 'x-ipc-secret';
export const LLM_CREDENTIAL_HEADER = 'x-llm-api-key';
export const CROSS_CREDENTIAL_HEADER = 'x-cross-api-key';

export interface ChatRequest {
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  activeContext?: string;
  lang?: string;
  provider?: string;
  model?: string | null;
  threadId?: string | null;
  workspacePath: string;
  interactionMode?: 'text' | 'voice';
  settings?: Record<string, unknown>;
  crossProvider?: string | null;
  crossEnabled?: boolean;
  decision?: string | null;
}

export interface SseEvent {
  type: string;
  [key: string]: unknown;
}

export interface IPCClientOptions {
  baseUrl: string;
  secret: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface StreamOptions {
  path?: '/v1/chat/stream' | '/v1/chat/resume';
  signal?: AbortSignal;
  onEvent?: (event: SseEvent) => void;
  credential?: string;
  crossCredential?: string;
}

export interface StreamResult {
  events: SseEvent[];
  text: string;
  spoken: string;
  interrupt?: unknown;
}

export function generateIpcSecret(byteLength = 32): string {
  return randomBytes(Math.max(16, byteLength)).toString('base64url');
}

export function ipcHeaders(secret: string, credential?: string, crossCredential?: string): Record<string, string> {
  const headers: Record<string, string> = { [IPC_SECRET_HEADER]: secret };
  if (credential) headers[LLM_CREDENTIAL_HEADER] = credential;
  if (crossCredential) headers[CROSS_CREDENTIAL_HEADER] = crossCredential;
  return headers;
}

export function parseSSEFrame(frame: string): SseEvent | null {
  const normalized = frame.replace(/\r\n/g, '\n');
  const dataLines = normalized
    .split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).replace(/^ /, ''));
  if (dataLines.length === 0) return null;
  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') return data === '[DONE]' ? { type: 'done' } : null;
  try {
    return JSON.parse(data) as SseEvent;
  } catch {
    return null;
  }
}

export function parseSSEStream(text: string): SseEvent[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n\n')
    .map(parseSSEFrame)
    .filter((event): event is SseEvent => event !== null);
}

function combinedSignal(signal: AbortSignal | undefined, timeout: AbortSignal): AbortSignal {
  const any = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (signal && any) return any([signal, timeout]);
  return signal ?? timeout;
}

export class IPCClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: IPCClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  async health(): Promise<any> {
    const response = await this.fetchImpl(this.url('/health'), {
      headers: ipcHeaders(this.options.secret),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Backend health check failed (${response.status}).`);
    return response.json();
  }

  async stream(request: ChatRequest, options: StreamOptions = {}): Promise<StreamResult> {
    const path = options.path ?? '/v1/chat/stream';
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(this.url(path), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...ipcHeaders(this.options.secret, options.credential, options.crossCredential),
      },
      body: JSON.stringify(request),
      signal: combinedSignal(options.signal, timeout),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = await response.text(); } catch { /* ignore */ }
      throw new Error(`Backend request failed (${response.status})${detail ? `: ${detail}` : ''}`);
    }
    if (!response.body) throw new Error('Backend response did not include a stream body.');

    const events: SseEvent[] = [];
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let spoken = '';
    let interrupt: unknown;
    let errorEvent: SseEvent | undefined;
    const reader = response.body.getReader();

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = parseSSEFrame(frame);
          if (!event || event.type === 'done') continue;
          events.push(event);
          if (event.type === 'text') {
            text = String(event.text ?? '');
            spoken = String(event.spoken ?? text);
          } else if (event.type === 'interrupt') {
            interrupt = event.payload;
          } else if (event.type === 'error') {
            errorEvent = event;
          }
          options.onEvent?.(event);
        }
      }
    } finally {
      reader.releaseLock?.();
    }

    if (errorEvent) throw new Error(String(errorEvent.error ?? 'Backend returned an error.'));
    return { events, text, spoken, interrupt };
  }

  chat(request: ChatRequest, options?: StreamOptions): Promise<StreamResult> {
    return this.stream(request, { ...options, path: '/v1/chat/stream' });
  }

  resume(request: ChatRequest, options?: StreamOptions): Promise<StreamResult> {
    return this.stream(request, { ...options, path: '/v1/chat/resume' });
  }

  voiceUrl(workspacePath: string, provider = 'openrouter', threadId = 'voice', extra: Record<string, string> = {}): string {
    const url = new URL(this.url('/v1/voice/ws'));
    url.searchParams.set('secret', this.options.secret);
    url.searchParams.set('workspace', workspacePath);
    url.searchParams.set('provider', provider);
    url.searchParams.set('threadId', threadId);
    for (const [key, value] of Object.entries(extra)) {
      if (value) url.searchParams.set(key, value);
    }
    return url.toString();
  }
}
