export interface VoiceEvent {
  type: 'transcript' | 'tts' | 'error' | 'router' | string;
  text?: string;
  error?: string;
  provider?: string;
  missing?: boolean;
  [key: string]: unknown;
}

export interface VoiceSessionOptions {
  url: string;
  secret: string;
  workspace: string;
  provider: string;
  threadId: string;
  lang?: string;
  model?: string;
  credential?: string;
  crossCredential?: string;
  settings?: Record<string, unknown>;
  websocket?: new (url: string) => VoiceSocket;
  onEvent: (event: VoiceEvent) => void;
  onClose: (code?: number, reason?: string) => void;
  onError?: (error: Error) => void;
}

interface VoiceSocket {
  readyState: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
}

const OPEN = 1;
const WebSocketCtor = (globalThis as unknown as { WebSocket?: new (url: string) => VoiceSocket }).WebSocket;

export class VoiceSession {
  private readonly options: VoiceSessionOptions;
  private socket: VoiceSocket | undefined;
  private closed = false;

  constructor(options: VoiceSessionOptions) {
    this.options = options;
  }

  get isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }

  start(): void {
    if (this.closed || this.socket) return;
    const Ctor = this.options.websocket ?? WebSocketCtor;
    if (!Ctor) throw new Error('WebSockets are not available in this runtime.');
    const base = this.options.url.replace(/\/+$/, '');
    const params = new URLSearchParams();
    params.set('secret', this.options.secret);
    params.set('workspace', this.options.workspace);
    params.set('provider', this.options.provider);
    params.set('threadId', this.options.threadId);
    params.set('lang', this.options.lang || 'en-US');
    if (this.options.model) params.set('model', this.options.model);
    if (this.options.credential) params.set('credential', this.options.credential);
    if (this.options.crossCredential) params.set('crossCredential', this.options.crossCredential);
    if (this.options.settings) params.set('settings', JSON.stringify(this.options.settings));
    const socket = new Ctor(`${base}/v1/voice/ws?${params.toString()}`);
    this.socket = socket;
    socket.onopen = () => undefined;
    socket.onmessage = event => {
      if (typeof event.data !== 'string') return;
      try {
        this.options.onEvent(JSON.parse(event.data) as VoiceEvent);
      } catch {
        this.options.onError?.(new Error('Received an invalid event from the voice backend.'));
      }
    };
    socket.onerror = () => {
      if (this.closed) return;
      this.options.onError?.(new Error('Could not connect to the voice backend.'));
    };
    socket.onclose = event => {
      if (this.closed) return;
      this.closed = true;
      this.socket = undefined;
      this.options.onClose(event.code, event.reason);
    };
  }

  sendAudio(chunk: Uint8Array | ArrayBuffer): void {
    if (!this.socket || this.socket.readyState !== OPEN) return;
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.socket.send(bytes);
  }

  bargeIn(): void {
    this.sendText('barge-in');
  }

  end(): void {
    this.sendText('end');
  }

  dispose(): void {
    this.closed = true;
    try { this.socket?.close(); } catch { /* Ignore close failures. */ }
    this.socket = undefined;
  }

  private sendText(text: string): void {
    if (!this.socket || this.socket.readyState !== OPEN || this.closed) return;
    this.socket.send(text);
  }
}
