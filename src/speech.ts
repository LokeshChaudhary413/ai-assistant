import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { SettingsLike, WorkspaceLike } from './config';

export function getPythonPath(config: SettingsLike, workspace?: WorkspaceLike): string {
  const configured = config.get('speech.pythonPath', '');
  if (configured) return configured;

  const isWin = process.platform === 'win32';
  const venvExe = (root: string) => path.join(root, isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');
  const candidates: string[] = [];
  if (workspace?.workspaceFolders?.length) {
    const root = workspace.workspaceFolders[0].uri.fsPath;
    candidates.push(venvExe(path.join(root, '.venv')), venvExe(path.join(root, 'venv')), venvExe(path.join(root, 'env')));
  }
  const extensionRoot = path.join(__dirname, '..');
  candidates.push(venvExe(path.join(extensionRoot, '.venv')), venvExe(path.join(extensionRoot, 'venv')), venvExe(path.join(extensionRoot, 'env')));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

interface Job { state: string; bytes: number; seconds: number; finish: () => void; cancel: () => void; }

type SpawnImpl = typeof spawn;

export interface SpeechExtra {
  whisperModelSize?: string;
  whisperDevice?: string;
  whisperComputeType?: string;
  mode?: string;
  voskModel?: string;
}

export class OfflineSpeech {
  private readonly workspace?: WorkspaceLike;
  private readonly extensionPath: string;
  private readonly getSettings: () => SettingsLike;
  private readonly spawn: SpawnImpl;
  private readonly jobs = new Map<string, Job>();

  constructor(extensionPath: string, getSettings: () => SettingsLike, spawnImpl: SpawnImpl = spawn, workspace?: WorkspaceLike) {
    this.extensionPath = extensionPath;
    this.getSettings = getSettings;
    this.spawn = spawnImpl;
    this.workspace = workspace;
  }

  run(action: string, language: string, textOrExtra: string | SpeechExtra = {}, maybeText?: string | SpeechExtra): Promise<unknown> {
    if (!['listen', 'capture', 'speak', 'voices'].includes(action)) return Promise.reject(new Error('Unknown speech action.'));
    if (this.jobs.has(action)) return Promise.reject(new Error('This speech action is already running.'));
    let text = ''; let extra: SpeechExtra = {};
    if (typeof textOrExtra === 'string') { text = textOrExtra; extra = (maybeText as SpeechExtra | undefined) || {}; }
    else { text = typeof maybeText === 'string' ? maybeText : ''; extra = textOrExtra; }
    const config = this.getSettings();
    const hindi = language === 'hi-IN';
    const request = {
      action, language, text,
      englishModelPath: config.get('speech.englishModelPath', ''),
      hindiModelPath: config.get('speech.hindiModelPath', ''),
      modelPath: config.get(hindi ? 'speech.hindiModelPath' : 'speech.englishModelPath', ''),
      voiceId: config.get(hindi ? 'speech.hindiVoiceId' : 'speech.englishVoiceId', ''),
      rate: config.get('speech.rate', 165),
      microphoneIndex: config.get('speech.microphoneIndex', -1),
      phraseSeconds: config.get('speech.recordingSeconds', 30),
      vadEnabled: config.get('speech.vadEnabled', true),
      vadGraceMs: config.get('speech.vadGraceMs', 800),
      vadMinSpeechMs: config.get('speech.vadMinSpeechMs', 300),
      vadMaxSilenceMs: config.get('speech.vadMaxSilenceMs', 1500),
      whisperModelSize: extra.whisperModelSize,
      whisperDevice: extra.whisperDevice,
      whisperComputeType: extra.whisperComputeType,
      voskModel: extra.voskModel,
      mode: extra.mode
    };
    const python = getPythonPath(config, this.workspace);
    return new Promise<unknown>((resolve, reject) => {
      let output = '';
      let settled = false;
      let reply: unknown;
      const child = this.spawn(python, ['-I', '-u', path.join(this.extensionPath, 'python', 'speech_worker.py')], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (error: Error | null, result?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.jobs.delete(action);
        if (error) reject(error); else resolve(result);
      };
      const timeout = setTimeout(() => { child.kill(); finish(new Error('Local speech timed out. Check microphone, model paths and installed voices.')); }, action === 'speak' ? 15 * 60 * 1000 : 120000);
      this.jobs.set(action, { state: 'starting', bytes: 0, seconds: 0, finish: () => child.stdin.write(JSON.stringify({ action: 'stop' }) + '\n'), cancel: () => { child.kill(); finish(new Error('Speech cancelled.')); } });
      child.on('error', () => finish(new Error('Unable to start Python. Set Code Voice: Speech Python Path to your Python environment executable.')));
      child.stdin.on('error', () => {});
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', (bytes: Buffer | string) => {
        output += bytes.toString();
        if (output.length > 8000000) { child.kill(); finish(new Error('Invalid speech worker output.')); return; }
        let newline: number;
        while ((newline = output.indexOf('\n')) !== -1) {
          const line = output.slice(0, newline);
          output = output.slice(newline + 1);
          try {
            const item = JSON.parse(line) as Record<string, unknown>;
            if (['recording', 'processing'].includes(item.event as string)) {
              const job = this.jobs.get(action);
              if (job) job.state = item.event as string;
            } else if (item.event === 'capture') {
              const job = this.jobs.get(action);
              if (job && typeof item.bytes === 'number' && item.bytes > 0 && typeof item.seconds === 'number' && item.seconds >= 0) {
                job.bytes = item.bytes;
                job.seconds = item.seconds;
              }
            } else reply = item;
          } catch { child.kill(); finish(new Error('Invalid speech worker output.')); }
        }
      });
      child.stderr.on('data', () => { /* Drain diagnostic output without exposing paths/logs. */ });
      child.on('close', (code: number | null) => {
        if (settled) return;
        try {
          if (output.trim()) reply = JSON.parse(output.trim());
          if (!reply) throw new Error('Missing worker response');
          if ((reply as { error?: string }).error) finish(new Error((reply as { error: string }).error));
          else if (code !== 0) finish(new Error('Local speech worker failed. Check Python speech dependencies.'));
          else finish(null, (reply as { result?: unknown }).result);
        } catch { finish(new Error('Local speech worker failed. Install python/requirements.txt and check your audio setup.')); }
      });
      if (action === 'listen') child.stdin.write(JSON.stringify(request) + '\n');
      else child.stdin.end(JSON.stringify(request) + '\n');
    });
  }

  recordingJob(): Job | undefined { return this.jobs.get('listen') || this.jobs.get('capture'); }
  finishRecording(): void { this.recordingJob()?.finish(); }
  recordingState(): string { return this.recordingJob()?.state || 'idle'; }
  recordingStatus(): { state: string; bytes: number; seconds: number } {
    const job = this.recordingJob();
    return { state: job?.state || 'idle', bytes: job?.bytes || 0, seconds: job?.seconds || 0 };
  }
  stop(action: string): void { (action === 'listen' || action === 'capture' ? this.recordingJob()?.cancel() : this.jobs.get(action)?.cancel()); }
  dispose(): void { for (const job of [...this.jobs.values()]) job.cancel(); }
}
