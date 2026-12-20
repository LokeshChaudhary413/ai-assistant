import { execFile } from 'node:child_process';
import * as path from 'node:path';
import type { SettingsLike, WorkspaceLike } from './config';
import { getPythonPath } from './speech';

interface ModelContext {
  extensionPath: string;
  globalStorageUri: { fsPath: string };
}

type Child = import('node:child_process').ChildProcessWithoutNullStreams;

export class ModelManager {
  private readonly context: ModelContext;
  private readonly settings: () => SettingsLike;
  private readonly workspace: WorkspaceLike;
  private child: Child | null = null;
  pending: Promise<Record<string, string>> | null = null;
  paths: Record<string, string> = {};
  status = 'Offline models have not been checked.';

  constructor(context: ModelContext, settings: () => SettingsLike, workspace: WorkspaceLike) {
    this.context = context;
    this.settings = settings;
    this.workspace = workspace;
  }

  ensure(): Promise<Record<string, string>> {
    if (this.pending) return this.pending;
    this.status = 'Preparing Hindi and English offline models (first download ≈82 MB)…';
    this.pending = new Promise<Record<string, string>>((resolve, reject) => {
      const config = this.settings();
      const child = execFile(getPythonPath(config, this.workspace), ['-I', path.join(this.context.extensionPath, 'python/model_setup.py')],
        { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
          this.child = null;
          try {
            const reply = JSON.parse(stdout) as { result?: Record<string, string>; error?: string };
            if (reply.error) throw new Error(reply.error);
            if (error || !reply.result) throw new Error('Model setup failed.');
            this.paths = reply.result;
            this.status = 'Hindi and English offline models ready.';
            resolve(this.paths);
          } catch (failure) {
            this.status = failure instanceof SyntaxError ? 'Model setup could not start. Check Speech Python Path and retry.' : (failure as Error).message;
            reject(new Error(this.status));
          }
        }) as Child;
      this.child = child;
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ root: path.join(this.context.globalStorageUri.fsPath, 'models'),
        'speech.englishModelPath': config.get('speech.englishModelPath', ''),
        'speech.hindiModelPath': config.get('speech.hindiModelPath', ''),
        voskModelSize: config.get('speech.voskModelSize', 'small') }));
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  dispose(): void { this.child?.kill(); }
}
