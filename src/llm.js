'use strict';
const SYSTEM = `You are a senior coding agent inside VS Code (like Copilot Chat / Cursor), answering about the user's open workspace. The workspace context supplied in the conversation is your source of truth.

Output rules:
- Answer in GitHub-flavored Markdown, structured for a developer reading on screen (a separate spoken version is derived automatically, so do not write spoken narration).
- Start with a one-line direct answer, then evidence. Use short headings only when they help, bullet lists for steps/causes, and tables for comparisons.
- Show relevant code in fenced blocks with a language tag (copy/adapt from the supplied excerpts; never invent APIs). For proposed changes use a \`\`\`diff block.
- Cite every factual claim about this repo as \`path/to/file.ext:line\` (e.g. \`src/llm.js:12\`) using only files/lines present in the context. If the context is insufficient, say what is missing instead of guessing.
- Explain in prose what code does, not only by showing code, and end with concrete next steps when the user asks how to change something.
- This extension cannot edit files: propose changes as code/diff blocks for the user to apply, do not claim you applied them.
- Be concise and specific; preserve identifiers, file names and line numbers exactly.`;

async function* generateStream(baseUrl, key, model, messages, system = SYSTEM, fetchImpl = fetch, signal) {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9/._:-]+$/.test(model)) throw new Error('Select a valid LLM model in Code Voice settings.');
  
  const payload = {
    model,
    messages: [{ role: 'system', content: system }, ...messages],
    stream: true,
    temperature: 0.2,
    max_tokens: 4096
  };

  let response;
  try {
    response = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Title': 'Code Voice Explainer' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
      body: JSON.stringify(payload)
    });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      throw new Error('Response stopped or timed out.');
    }
    throw new Error(`Network error: ${error.message}`);
  }

  if (!response.ok) {
    if (response.status === 429) throw new Error('Rate limit exceeded (429). Please wait a moment and try again.');
    let msg = `LLM API request failed (${response.status}).`;
    try { const errData = await response.json(); if (errData.error?.message) msg += ` ${errData.error.message}`; } catch (e) {}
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
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line || line.startsWith(':')) continue;
        if (line === 'data: [DONE]') return;
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6));
            if (data.error) throw new Error(data.error.message || 'LLM error during stream.');
            const chunk = data.choices?.[0]?.delta?.content;
            if (chunk) yield chunk;
          } catch (e) {
            if (e.message.includes('LLM error')) throw e;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function generateOnce(baseUrl, key, model, messages, system = SYSTEM, fetchImpl = fetch, timeoutMs = 60000) {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9/._:-]+$/.test(model)) throw new Error('Select a valid LLM model in Code Voice settings.');
  let response;
  try {
    response = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Title': 'Code Voice Explainer' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...messages], stream: false, temperature: 0.2, max_tokens: 1024 })
    });
  } catch (error) {
    throw new Error(`Network error: ${error.message}`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `LLM API request failed (${response.status}).`);
  return data.choices?.[0]?.message?.content || '';
}

module.exports = { generateStream, generateOnce, SYSTEM };
