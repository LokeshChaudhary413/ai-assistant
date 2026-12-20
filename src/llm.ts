export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string; }

export const SYSTEM = `You are a senior coding agent inside VS Code (like Copilot Chat / Cursor), answering about the user's open workspace. The workspace context supplied in the conversation is your source of truth.

Output rules:
- Answer in GitHub-flavored Markdown, structured for a developer reading on screen (a separate spoken version is derived automatically, so do not write spoken narration).
- Start with a one-line direct answer, then evidence. Use short headings only when they help, bullet lists for steps/causes, and tables for comparisons.
- Show relevant code in fenced blocks with a language tag (copy/adapt from the supplied excerpts; never invent APIs). For proposed changes use a \`\`\`diff block.
- Cite every factual claim about this repo as \`path/to/file.ext:line\` (e.g. \`src/llm.js:12\`) using only files/lines present in the context. If the context is insufficient, say what is missing instead of guessing.
- Explain in prose what code does, not only by showing code, and end with concrete next steps when the user asks how to change something.
- When workspace tools are available, use them for requested code changes. Without edit tools, give a concrete patch and never claim that files were changed.
- Be concise and specific; preserve identifiers, file names and line numbers exactly.`;

type FetchImpl = typeof fetch;

export async function* generateClaudeStream(
  accessToken: string, model: string, messages: ChatMessage[], system: string,
  fetchImpl: FetchImpl = fetch, signal?: AbortSignal
): AsyncGenerator<string> {
  if (!/^[a-zA-Z0-9/._:-]+$/.test(model)) throw new Error('Select a valid Claude model in Code Voice settings.');
  const fullSystem = [system, ...messages.filter(m => m.role === 'system').map(m => m.content)].filter(Boolean).join('\n\n');
  const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': accessToken, 'anthropic-version': '2023-06-01' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    body: JSON.stringify({ model, max_tokens: 4096, system: fullSystem, messages: messages.filter(m => m.role !== 'system'), stream: true })
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: { message?: string } };
    throw new Error(data.error?.message || `Claude API request failed (${response.status}).`);
  }
  if (!response.body) throw new Error('Claude response body is missing.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data: ')) continue;
        try {
          const event = JSON.parse(line.slice(6)) as { type?: string; delta?: { type?: string; text?: string }; error?: { message?: string } };
          if (event.type === 'error') throw new Error(event.error?.message || 'Claude stream failed.');
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) yield event.delta.text;
        } catch (error) { if (error instanceof Error && error.message !== 'Unexpected end of JSON input') throw error; }
      }
    }
  } finally { reader.releaseLock(); }
}

export async function* generateStream(
  baseUrl: string,
  key: string,
  model: string,
  messages: ChatMessage[],
  system: string = SYSTEM,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal
): AsyncGenerator<string> {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9/._:-]+$/.test(model)) throw new Error('Select a valid LLM model in Code Voice settings.');

  const payload = {
    model,
    messages: [{ role: 'system', content: system }, ...messages],
    stream: true,
    temperature: 0.2,
    max_tokens: 4096
  };

  let response: Awaited<ReturnType<FetchImpl>>;
  try {
    response = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Title': 'Code Voice Explainer' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
      body: JSON.stringify(payload)
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('Response stopped or timed out.');
    }
    throw new Error(`Network error: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!response.ok) {
    if (response.status === 429) throw new Error('Rate limit exceeded (429). Please wait a moment and try again.');
    let msg = `LLM API request failed (${response.status}).`;
    try { const errData = await response.json(); if ((errData as { error?: { message?: string } })?.error?.message) msg += ` ${(errData as { error: { message: string } }).error.message}`; } catch { /* ignore */ }
    throw new Error(msg);
  }

  if (!response.body) throw new Error('Response body is missing.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line || line.startsWith(':')) continue;
        if (line === 'data: [DONE]') return;
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6)) as { error?: { message?: string }; choices?: Array<{ delta?: { content?: string } }> };
            if (data.error) throw new Error(data.error.message || 'LLM error during stream.');
            const chunk = data.choices?.[0]?.delta?.content;
            if (chunk) yield chunk;
          } catch (e) {
            if (e instanceof Error && e.message.includes('LLM error')) throw e;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function generateOnce(
  baseUrl: string,
  key: string,
  model: string,
  messages: ChatMessage[],
  system: string = SYSTEM,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 60000
): Promise<string> {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9/._:-]+$/.test(model)) throw new Error('Select a valid LLM model in Code Voice settings.');
  let response: Awaited<ReturnType<FetchImpl>>;
  try {
    response = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Title': 'Code Voice Explainer' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...messages], stream: false, temperature: 0.2, max_tokens: 1024 })
    });
  } catch (error) {
    throw new Error(`Network error: ${error instanceof Error ? error.message : String(error)}`);
  }
  const data = await response.json().catch(() => ({})) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
  if (!response.ok) throw new Error(data?.error?.message || `LLM API request failed (${response.status}).`);
  return data.choices?.[0]?.message?.content || '';
}
