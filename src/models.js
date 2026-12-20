'use strict';
const { execFile } = require('node:child_process');
const path = require('node:path');
const { getPythonPath } = require('./speech');
class ModelManager {
  constructor(context, settings, workspace) {
    this.context = context; this.settings = settings; this.workspace = workspace;
    this.paths = {}; this.status = 'Offline models have not been checked.';
  }
  ensure() {
    if (this.pending) return this.pending;
    this.status = 'Preparing Hindi and English offline models (first download ≈82 MB)…';
    this.pending = new Promise((resolve, reject) => {
      const config = this.settings();
      this.child = execFile(getPythonPath(config, this.workspace), ['-I', path.join(this.context.extensionPath, 'python/model_setup.py')],
        { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
          this.child = null;
          try {
            const reply = JSON.parse(stdout);
            if (reply.error) throw new Error(reply.error);
            if (error || !reply.result) throw new Error('Model setup failed.');
            this.paths = reply.result; this.status = 'Hindi and English offline models ready.'; resolve(this.paths);
          } catch (failure) {
            this.status = failure instanceof SyntaxError ? 'Model setup could not start. Check Speech Python Path and retry.' : failure.message;
            reject(new Error(this.status));
          }
        });
      this.child.stdin.on('error', () => {});
      this.child.stdin.end(JSON.stringify({ root: path.join(this.context.globalStorageUri.fsPath, 'models'),
        'speech.englishModelPath': config.get('speech.englishModelPath'), 'speech.hindiModelPath': config.get('speech.hindiModelPath'),
        voskModelSize: config.get('speech.voskModelSize', 'small') }));
    }).finally(() => { this.pending = null; });
    return this.pending;
  }
  dispose() { this.child?.kill(); }
}
module.exports = { ModelManager };
