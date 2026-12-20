'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const KEY_NAME = 'codeVoice.llm.apiKey';

async function readApiKey(secrets, settings, workspace) {
  const provider = settings?.get('llm.provider', 'openrouter');
  const needsKey = provider !== 'ollama';

  // Check workspace .env file first
  const workspacePath = workspace?.workspaceFolders?.[0]?.uri;
  if (workspacePath?.scheme === 'file' && workspacePath.fsPath) {
    try {
      const envPath = path.join(workspacePath.fsPath, '.env');
      const envContent = await fs.readFile(envPath, 'utf8');
      const match = envContent.match(/^LLM_API_KEY=(.+)$/m);
      if (match && match[1].trim()) return match[1].trim();
    } catch (e) {
      // Ignore if .env doesn't exist or can't be read
    }
  }

  const configured = settings?.get('llm.apiKey');
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  const key = await secrets.get(KEY_NAME);
  if (!key && needsKey) throw new Error('Set LLM_API_KEY in workspace .env, or run Code Voice: Set LLM API Key.');
  return key || '';
}
function detectLanguage(text, fallback = 'en-US') {
  if (/[\u0900-\u097f]/u.test(text || '')) return languageConfig('hi-IN');
  if (/[a-z]/i.test(text || '')) return languageConfig('en-US');
  return languageConfig(fallback === 'auto' ? 'en-US' : fallback);
}
function languageConfig(code) {
  if (code === 'hi-IN') return { code, name: 'Hindi', instruction: 'Explain in Hindi using Devanagari script. Preserve code identifiers, file references, Markdown structure and code blocks exactly. English technical terms may be retained when clearer.' };
  if (!code || code === 'en-US') return { code: 'en-US', name: 'English', instruction: 'Explain in English. Preserve code identifiers, file references, Markdown structure and code blocks exactly.' };
  throw new Error('Select Hindi or English.');
}
module.exports = { readApiKey, languageConfig, detectLanguage, KEY_NAME };
