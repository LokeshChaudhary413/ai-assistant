import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const KEY_NAME = 'codeVoice.llm.apiKey';

export interface SecretsLike { get: (name: string) => Promise<string | undefined>; }
export interface SettingsLike { get: <T>(name: string, fallback?: T) => T; }
export interface WorkspaceLike { workspaceFolders?: Array<{ uri: { scheme: string; fsPath: string } }>; }

export async function readApiKey(secrets: SecretsLike, settings: SettingsLike, workspace?: WorkspaceLike): Promise<string> {
  const provider = settings ? settings.get<string>('llm.provider', 'openrouter') : 'openrouter';
  if (provider === 'copilot') return '';
  const providerSecrets: Record<string, string> = {
    claude: 'codeVoice.auth.claudeApiKey',
    codex: 'codeVoice.auth.codexApiKey',
    openrouter: 'codeVoice.auth.openrouterApiKey',
    groq: 'codeVoice.auth.groqApiKey',
    custom: 'codeVoice.auth.customApiKey',
  };
  const providerKey = providerSecrets[provider] ? await secrets.get(providerSecrets[provider]) : undefined;
  if (providerKey?.trim()) return providerKey.trim();
  const workspacePath = workspace?.workspaceFolders?.[0]?.uri;
  if (workspacePath?.scheme === 'file' && workspacePath.fsPath) {
    try {
      const envContent = await fs.readFile(path.join(workspacePath.fsPath, '.env'), 'utf8');
      const match = envContent.match(/^LLM_API_KEY=(.+)$/m);
      if (match && match[1].trim()) return match[1].trim();
    } catch { /* Ignore if .env doesn't exist or can't be read */ }
  }
  const needsKey = provider !== 'ollama';
  if (settings) {
    const configured = settings.get('llm.apiKey', '');
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  }
  const key = await secrets.get(KEY_NAME);
  if (!key && needsKey) throw new Error('Set LLM_API_KEY in workspace .env, or run Code Voice: Set LLM API Key.');
  return key || '';
}

export interface LanguageConfig { code: string; name: string; instruction: string; }

export function detectLanguage(text: string, fallback = 'en-US'): LanguageConfig {
  if (/[\u0900-\u097f]/u.test(text || '')) return languageConfig('hi-IN');
  if (/\b(ek|ka|ki|ke|hai|hain|karo|kar|krdo|krna|bana|banao|bnao|banana|mujhe|mera|meri|mere|isko|usko|mein|aur|nahi|chahiye|karke|karna|do)\b/i.test(text || '')) return languageConfig('hi-Latn');
  if (/[a-z]/i.test(text || '')) return languageConfig('en-US');
  return languageConfig(fallback === 'auto' ? 'en-US' : fallback);
}

export function languageConfig(code: string): LanguageConfig {
  if (code === 'hi-IN') return { code, name: 'Hindi', instruction: 'Explain in Hindi using Devanagari script. Preserve code identifiers, file references, Markdown structure and code blocks exactly. English technical terms may be retained when clearer.' };
  if (code === 'hi-Latn') return { code, name: 'Hinglish', instruction: 'Explain naturally in Hinglish using Latin script. Keep code identifiers, file paths, technical terms, Markdown, and code blocks unchanged.' };
  if (!code || code === 'en-US') return { code: 'en-US', name: 'English', instruction: 'Explain in English. Preserve code identifiers, file references, Markdown structure and code blocks exactly.' };
  throw new Error('Select Hindi or English.');
}
