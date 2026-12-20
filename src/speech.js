'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');


function getPythonPath(config, workspace) {
  const configured = config.get('speech.pythonPath');
  if (configured) return configured;

  const isWin = process.platform === 'win32';
  const venvExe = root => path.join(root, isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');
  const candidates = [];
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

class OfflineSpeech {
  constructor(extensionPath, getSettings, spawnImpl = spawn, workspace) {
    this.workspace = workspace; this.extensionPath = extensionPath; this.getSettings = getSettings; this.spawn = spawnImpl; this.jobs = new Map();
  }
  run(action, language, text = '', extra = {}) {
    if (!['listen', 'capture', 'speak', 'voices'].includes(action)) return Promise.reject(new Error('Unknown speech action.'));
    if (this.jobs.has(action)) return Promise.reject(new Error('This speech action is already running.'));
    const config = this.getSettings();
    const hindi = language === 'hi-IN';
    const request = { action, language, text, englishModelPath: config.get('speech.englishModelPath'), hindiModelPath: config.get('speech.hindiModelPath'), modelPath: config.get(hindi ? 'speech.hindiModelPath' : 'speech.englishModelPath'),
      voiceId: config.get(hindi ? 'speech.hindiVoiceId' : 'speech.englishVoiceId'), rate: config.get('speech.rate', 165),
      microphoneIndex: config.get('speech.microphoneIndex', -1), phraseSeconds: config.get('speech.recordingSeconds', 30),
      vadEnabled: config.get('speech.vadEnabled', true), vadGraceMs: config.get('speech.vadGraceMs', 800),
      vadMinSpeechMs: config.get('speech.vadMinSpeechMs', 300), vadMaxSilenceMs: config.get('speech.vadMaxSilenceMs', 1500),
      // Whisper settings
      whisperModelSize: extra.whisperModelSize, whisperDevice: extra.whisperDevice, whisperComputeType: extra.whisperComputeType,
      mode: extra.mode };
    const python = getPythonPath(config, this.workspace);
    return new Promise((resolve, reject) => {
      let output = '', settled = false, reply;
      const child = this.spawn(python, ['-I', '-u', path.join(this.extensionPath, 'python', 'speech_worker.py')], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (error, result) => {
        if (settled) return; settled = true; clearTimeout(timeout); this.jobs.delete(action);
        error ? reject(error) : resolve(result);
      };
      const timeout = setTimeout(() => { child.kill(); finish(new Error('Local speech timed out. Check microphone, model paths and installed voices.')); }, action === 'speak' ? 15 * 60 * 1000 : 120000);
      this.jobs.set(action, { state: 'starting', bytes: 0, seconds: 0, finish: () => child.stdin.write(JSON.stringify({ action: 'stop' }) + '\n'), cancel: () => { child.kill(); finish(new Error('Speech cancelled.')); } });
      child.on('error', () => finish(new Error('Unable to start Python. Set Code Voice: Speech Python Path to your Python environment executable.')));
      child.stdin.on('error', () => {});
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', bytes => {
        output += bytes.toString();
        if (output.length > 8000000) { child.kill(); finish(new Error('Invalid speech worker output.')); return; }
        let newline;
        while ((newline = output.indexOf('\n')) !== -1) {
          const line = output.slice(0, newline); output = output.slice(newline + 1);
          try {
            const item = JSON.parse(line);
            if (['recording', 'processing'].includes(item.event)) {
              const job = this.jobs.get(action); if (job) job.state = item.event;
            } else if (item.event === 'capture') {
              const job = this.jobs.get(action);
              if (job && Number.isFinite(item.bytes) && item.bytes > 0 && Number.isFinite(item.seconds) && item.seconds >= 0) {
                job.bytes = item.bytes; job.seconds = item.seconds;
              }
            } else reply = item;
          } catch { child.kill(); finish(new Error('Invalid speech worker output.')); }
        }
      });
      // Drain diagnostic output, but do not expose local paths or incidental library logs.
      child.stderr.on('data', () => {});
      child.on('close', code => {
        if (settled) return;
        try {
          if (output.trim()) reply = JSON.parse(output.trim());
          if (!reply) throw new Error('Missing worker response');
          if (reply.error) finish(new Error(reply.error));
          else if (code !== 0) finish(new Error('Local speech worker failed. Check Python speech dependencies.'));
          else finish(null, reply.result);
        } catch { finish(new Error('Local speech worker failed. Install python/requirements.txt and check your audio setup.')); }
      });
      if (action === 'listen') child.stdin.write(JSON.stringify(request) + '\n');
      else child.stdin.end(JSON.stringify(request) + '\n');
    });
  }
  recordingJob() { return this.jobs.get('listen') || this.jobs.get('capture'); }
  finishRecording() { this.recordingJob()?.finish(); }
  recordingState() { return this.recordingJob()?.state || 'idle'; }
  recordingStatus() {
    const job = this.recordingJob();
    return { state: job?.state || 'idle', bytes: job?.bytes || 0, seconds: job?.seconds || 0 };
  }
  stop(action) { (action === 'listen' || action === 'capture' ? this.recordingJob()?.cancel() : this.jobs.get(action)?.cancel()); }
  dispose() { for (const job of [...this.jobs.values()]) job.cancel(); }
}
module.exports = { OfflineSpeech, getPythonPath };
