import * as childProcess from 'node:child_process';
import * as path from 'node:path';

export type SpawnFn = (command: string, args: string[], options: childProcess.SpawnOptions) => childProcess.ChildProcess;

export interface BackendManagerOptions {
  baseUrl: string;
  secret: string;
  extensionPath: string;
  pythonPath?: string;
  startupTimeoutMs?: number;
  pollMs?: number;
  spawn?: SpawnFn;
  fetchFn?: typeof fetch;
}

export class BackendManager {
  private child: childProcess.ChildProcess | undefined;
  private starting: Promise<void> | undefined;

  constructor(private readonly options: BackendManagerOptions) {}

  get running(): boolean {
    return this.child?.exitCode === null && this.child.signalCode === null;
  }

  async health(): Promise<boolean> {
    try {
      const response = await (this.options.fetchFn ?? fetch)(new URL('/health', this.options.baseUrl).toString(), {
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    if (await this.health()) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolve => {
      const force = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    });
  }

  private async startInternal(): Promise<void> {
    const url = new URL(this.options.baseUrl);
    const host = url.hostname || '127.0.0.1';
    const port = url.port ? Number(url.port) : 8765;
    const command = this.options.pythonPath || (process.platform === 'win32' ? 'python' : 'python3');
    const args = ['-m', 'uvicorn', 'backend.main:app', '--app-dir', path.join(this.options.extensionPath, 'python'), '--host', host, '--port', String(port)];
    const spawn = this.options.spawn ?? ((cmd, args, options) => childProcess.spawn(cmd, args, options));
    this.child = spawn(command, args, {
      cwd: this.options.extensionPath,
      env: { ...process.env, CODE_VOICE_IPC_SECRET: this.options.secret },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timeoutMs = this.options.startupTimeoutMs ?? 20000;
    const pollMs = this.options.pollMs ?? 250;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(poll);
        action();
      };
      const deadline = setTimeout(() => finish(() => reject(new Error(`Timed out waiting for the backend at ${this.options.baseUrl}.`))), timeoutMs);
      const poll = setInterval(async () => {
        if (await this.health()) finish(resolve);
      }, pollMs);
      this.child?.once('exit', code => finish(() => reject(new Error(`Local coding backend exited before starting (code ${code}). Install its Python packages with “python -m pip install -r python/backend/requirements.txt” and check codeVoice.backend.pythonPath.`))));
    });
  }
}
