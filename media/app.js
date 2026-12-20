'use strict';
const $ = id => document.getElementById(id);
const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
const pending = new Map(); let sequence = 0, busy = false, answerLanguage = 'en-US', playback = 0, latestAnswer = '', recording = 'idle', generating = false, cancelled = false, requestStarted = false, requestGeneration = 0;
let voiceActive = false, voiceSpeaking = false, voiceQueue = [], voiceAssistantText = '', voiceAssistantBody = null, voiceStream = null, voiceContext = null, voiceSource = null, voiceProcessor = null, voiceGain = null, voiceLastBarge = 0;
// VAD auto-stop tracking (init immediately for vm test harness)
const vadState = { wasAutoStop: false, userStopped: false };
if (!vscode) $('browser').hidden = true;
window.addEventListener('message', event => {
  if (event.data?.type === 'workspaceChanged') { void initializeWorkspace(); return; }
  if (event.data?.type === 'status') { status(event.data.text); return; }
  if (event.data?.type === 'toggleSettings') { const panel = $('settings-panel'); panel.hidden = !panel.hidden; return; }
  if (event.data?.type === 'voiceEvent') { handleVoiceEvent(event.data.event); return; }
  if (event.data?.type === 'voiceStopped' || event.data?.type === 'voiceClosed') { stopVoiceMode(false); return; }
  if (event.data?.type === 'voiceError') { status(event.data.error || 'Voice error.'); void stopVoiceMode(false); return; }
  if (event.data?.type === 'authStatus') { updateAuthUI(event.data); return; }
  if (event.data?.type === 'toggleAccount') { const panel = $('account-panel'); panel.hidden = !panel.hidden; return; }
  const { id, result, error, chunk } = event.data || {};
  if (pending.has(id)) {
    const task = pending.get(id);
    clearTimeout(task.timer);
    if (error) { pending.delete(id); return task.reject(new Error(error)); }
    if (chunk) { task.onChunk?.(result); return; }
    pending.delete(id); task.resolve(result);
  }
});
async function request(type, payload = {}, onChunk, { timeoutMs = 0 } = {}) {
  if (vscode) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Request '${type}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      pending.set(id, { resolve, reject, onChunk, timer });
      vscode.postMessage({ id, type, ...payload });
    });
  }
  const response = await fetch('api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...payload }) });
  const data = await response.json(); if (data.error) throw new Error(data.error); return data.result;
}
function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fileRefHtml(file, line) {
  return `<button type="button" class="file-ref" data-file-ref data-file="${escapeHtml(file)}" data-line="${Number(line) || 1}" title="Open ${escapeHtml(file)}:${escapeHtml(line)}"><code>${escapeHtml(file)}:${escapeHtml(line)}</code></button>`;
}
function formatPlain(escaped) {
  return escaped
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer" data-external-link>$1</a>')
    .replace(/\b([\w][\w./-]*\.[a-zA-Z]{1,10}):(\d{1,6})\b/g, (m, file, line) => fileRefHtml(file, line))
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
}
function inlineFormat(escaped) {
  let out = '', last = 0, match;
  const codePattern = /`([^`\n]+)`/g;
  while ((match = codePattern.exec(escaped))) {
    out += formatPlain(escaped.slice(last, match.index));
    const file = match[1].match(/^([\w][\w./-]*\.[a-zA-Z]{1,10}):(\d{1,6})$/);
    out += file ? fileRefHtml(file[1], file[2]) : `<code>${match[1]}</code>`;
    last = match.index + match[0].length;
  }
  return out + formatPlain(escaped.slice(last));
}
function renderMarkdown(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let listType = null, paragraph = [];
  const flushParagraph = () => { if (paragraph.length) { html.push(`<p>${inlineFormat(escapeHtml(paragraph.join('\n')))}</p>`); paragraph = []; } };
  const closeList = () => { if (listType) { html.push(`</${listType}>`); listType = null; } };
  const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```(\S*)\s*$/);
    if (fence) {
      flushParagraph(); closeList();
      const code = [];
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i]);
      const colored = fence[1] === 'diff'
        ? code.map(l => `<span class="${l.startsWith('+') && !l.startsWith('+++') ? 'diff-add' : l.startsWith('-') && !l.startsWith('---') ? 'diff-del' : ''}">${escapeHtml(l)}</span>`).join('\n')
        : escapeHtml(code.join('\n'));
      html.push(`<div class="code-block"><div class="code-header"><span class="code-lang">${escapeHtml(fence[1] || 'code')}</span><button type="button" class="copy-btn" data-copy>Copy</button></div><pre><code>${colored}</code></pre></div>`);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph(); closeList();
      const level = Math.min(5, Math.max(3, heading[1].length + 2));
      html.push(`<h${level}>${inlineFormat(escapeHtml(heading[2]))}</h${level}>`);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flushParagraph(); closeList();
      const head = cells(line);
      html.push(`<table class="md-table"><thead><tr>${head.map(c => `<th>${inlineFormat(escapeHtml(c))}</th>`).join('')}</tr></thead><tbody>`);
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        html.push(`<tr>${cells(lines[i]).map(c => `<td>${inlineFormat(escapeHtml(c))}</td>`).join('')}</tr>`);
        i++;
      }
      i--;
      html.push('</tbody></table>');
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushParagraph(); closeList(); html.push('<hr>'); continue; }
    if (/^\s*&gt;\s?/.test(escapeHtml(line)) || /^>\s?/.test(line)) {
      flushParagraph(); closeList();
      html.push(`<blockquote>${inlineFormat(escapeHtml(line.replace(/^\s*>\s?/, '')))}</blockquote>`);
      continue;
    }
    const unordered = line.match(/^\s*[-*+]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (unordered || ordered) {
      flushParagraph();
      const type = unordered ? 'ul' : 'ol';
      if (listType !== type) { closeList(); html.push(`<${type}>`); listType = type; }
      html.push(`<li>${inlineFormat(escapeHtml((unordered || ordered)[1]))}</li>`);
      continue;
    }
    if (!line.trim()) { flushParagraph(); closeList(); continue; }
    closeList();
    paragraph.push(line);
  }
  flushParagraph(); closeList();
  return html.join('');
}
let renderTimer = null;
function scheduleRender(body, text) {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    body.innerHTML = renderMarkdown(text);
    const chat = $('chat');
    if (chat && chat.scrollHeight - chat.scrollTop - chat.clientHeight < 240) chat.scrollTop = chat.scrollHeight;
  }, 40);
}
function addMessage(role, text) {
  $('welcome')?.remove();
  const article = document.createElement('article'); article.className = 'message ' + role;
  const label = document.createElement('div'); label.className = 'message-label'; label.textContent = role === 'user' ? 'You' : 'Code Voice';
  const body = document.createElement('div'); body.className = 'message-body';
  if (role === 'assistant') body.innerHTML = renderMarkdown(text); else body.textContent = text;
  article.append(label, body); $('chat').append(article); article.scrollIntoView?.({ block: 'nearest' });
  return body;
}
$('chat')?.addEventListener('click', async event => {
  const copyButton = event.target.closest?.('[data-copy]');
  if (copyButton) {
    const code = copyButton.closest?.('.code-block')?.querySelector?.('code')?.textContent || '';
    try {
      if (vscode) await request('copyText', { text: code }); else await navigator.clipboard.writeText(code);
      copyButton.textContent = 'Copied';
      setTimeout(() => { copyButton.textContent = 'Copy'; }, 1200);
    } catch (e) { status(e.message); }
    return;
  }
  const fileRef = event.target.closest?.('[data-file-ref]');
  if (fileRef) {
    try { if (vscode) await request('openFile', { file: fileRef.dataset.file, line: Number(fileRef.dataset.line) || 1 }); }
    catch (e) { status(e.message); }
    return;
  }
  const link = event.target.closest?.('a[data-external-link]');
  if (link && vscode) {
    event.preventDefault();
    try { await request('openLink', { url: link.getAttribute('href') }); } catch (e) { status(e.message); }
  }
});
$('question').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!busy) $('ask').click(); }
});
function status(text) { const el = $('status'); if (el) el.textContent = text; }
async function speak(text = latestAnswer, lang = answerLanguage) {
  if (!text || !String(text).trim()) return;
  const generation = ++playback;
  try { await request('speak', { text, lang }); }
  catch (e) { if (generation === playback) status(e.message); }
}
function setBusy(value) { busy = value; updateControls(); }
function updateControls() {
  const active = recording !== 'idle';
  for (const id of ['language', 'model']) $(id).disabled = busy;
  $('ask').disabled = (busy && !generating) || (generating && cancelled);
  $('ask').classList.toggle('generating', generating);
  $('ask').title = generating ? 'Stop response' : 'Send question';
  $('ask').setAttribute('aria-label', $('ask').title);
  $('question').readOnly = active;
  $('record').disabled = recording === 'processing' || (busy && !active && !generating);
  $('record').classList.toggle('active', active);
  $('record').title = recording === 'idle' ? 'Speak a coding command in Hindi, English, or Hinglish' : recording === 'processing' ? 'Transcribing your command' : 'Finish and send command';
  $('record').setAttribute('aria-label', $('record').title);
  $('record').setAttribute('aria-pressed', String(active));
  $('record').classList.toggle('recording', recording === 'recording');
  $('stop').disabled = !active;
  
  // Show/hide record and record-stop buttons based on recording state
  if (recording === 'recording' || recording === 'starting') {
    $('record').style.display = 'none';
    $('record-stop').style.display = 'flex';
    $('record-stop').disabled = false;
  } else {
    $('record').style.display = 'flex';
    $('record-stop').style.display = 'none';
    $('record-stop').disabled = true;
  }
  
  $('ask').style.display = (generating || active) ? 'none' : 'flex';
  $('stop').style.display = (generating || active) ? 'flex' : 'none';
  $('stop').disabled = !(generating || active);
}

const textarea = $('question');
textarea.addEventListener('input', () => {
  textarea.style.height = 'auto';
  textarea.style.height = Math.min(textarea.scrollHeight, 200) + 'px';
});

$('browser').onclick = async () => { try { await request('browser'); } catch (e) { status(e.message); } };
$('account').onclick = async () => { try { await request('toggleAccount'); } catch (e) { status(e.message); } };
$('settings').onclick = async () => { try { await request('settings'); } catch (e) { status(e.message); } };
$('key').onclick = async () => { try { status('Enter the key in the VS Code password prompt.'); const saved = await request('setKey'); if (saved) $('key-warning').hidden = true; status(saved ? 'OpenRouter key saved securely.' : 'Key entry cancelled.'); } catch (e) { status(e.message); } };
$('open-native-settings').onclick = async () => { try { await request('settings'); } catch (e) { status(e.message); } };
$('speech-mode').onchange = async () => { try { await request('setSpeechMode', { mode: $('speech-mode').value }); await loadSpeechModels(); } catch (e) { status(e.message); } };
$('speech-model').onchange = async () => { try { const size = $('speech-model').value === 'vosk-large' ? 'large' : 'small'; await request('setVoskModelSize', { size }); await loadSpeechModels(); } catch (e) { status(e.message); } };
$('refine').onchange = async () => { try { await request('setRefineTranscript', { enabled: $('refine').checked }); } catch (e) { status(e.message); } };
$('ask').onclick = async () => {
  // If already generating, cancel the in-flight request instead of starting a new one
  if (generating) {
    cancelled = true;
    generating = false;
    busy = false;
    requestStarted = false;
    updateControls();
    status('Stopping response…');
    try { await request('cancelAsk'); } catch (e) { status(e.message); }
    return;
  }

  const question = $('question').value.trim();
  if (!question) return;

  const myGeneration = ++requestGeneration;
  generating = true;
  cancelled = false;
  requestStarted = false;
  busy = true;
  updateControls();
  status('Checking OpenRouter settings…');

  try {
    const hasKey = await checkApiKey();
    if (!hasKey || cancelled || myGeneration !== requestGeneration) return;
    if (cancelled) return;

    addMessage('user', question);
    await request('stopSpeech');
    if (cancelled || myGeneration !== requestGeneration) return;

    status('Thinking…');
    $('thinking-indicator').hidden = false;
    requestStarted = true;

    let currentMessageElement = null;
    let fullText = '';

    const result = await request('ask', {
      question,
      lang: $('language').value,
      model: $('model').value
    }, (chunkStr) => {
      if (cancelled || myGeneration !== requestGeneration) return;
      const thinking = $('thinking-indicator'); if (thinking) thinking.hidden = true;
      if (!currentMessageElement) currentMessageElement = addMessage('assistant', '');
      fullText += chunkStr;
      scheduleRender(currentMessageElement, fullText);
    });

    if (cancelled || myGeneration !== requestGeneration) return;

    answerLanguage = result.lang;
    latestAnswer = result.text;
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    if (currentMessageElement) currentMessageElement.innerHTML = renderMarkdown(result.text || fullText);
    else addMessage('assistant', result.text);
    $('question').value = '';
    $('question').style.height = 'auto';
    status(result.status);
    if ($('autoplay').checked) void speak();
  } catch (e) {
    if (!cancelled && myGeneration === requestGeneration) status(e.message || 'Request failed.');
  } finally {
    if (myGeneration === requestGeneration) {
      $('thinking-indicator').hidden = true;
      generating = false;
      requestStarted = false;
      busy = false;
      cancelled = false;
      updateControls();
    }
  }
};
  $('record').onclick = async () => {
  if (recording === 'starting' || recording === 'recording') {
    vadState.userStopped = true;
    recording = 'processing'; updateControls(); status('Finishing capture and transcribing locally…');
    try { await request('stopRecording'); }
    catch (e) { status(e.message); recording = 'recording'; updateControls(); }
    return;
  }
  if (busy) return;
  recording = 'starting'; setBusy(true); playback++;
  vadState.wasAutoStop = false;
  vadState.userStopped = false;
  vadState.manualStop = false;
  status('Opening microphone…');
  let finished = false, timer, captureConfirmed = false;
  const poll = async () => {
    try {
      const capture = await request('recordingStatus');
      const state = capture.state;
      if (finished) return;
      if (state === 'recording' && recording === 'starting') {
        recording = state; updateControls(); status('Listening. Say what you want changed or built…');
      } else if (state === 'processing' && recording !== 'processing') {
        recording = state; updateControls(); status('Transcribing audio locally…');
        if (!vadState.userStopped) vadState.wasAutoStop = true; // VAD auto-stopped
      }
      if (state === 'recording' && recording === 'recording' && capture.bytes > 0) {
        status(`Audio captured: ${capture.seconds.toFixed(1)} s · ${(capture.bytes / 1024).toFixed(1)} KB. Speak or press Stop.`);
        if (!captureConfirmed) {
          captureConfirmed = true;
          console.info('[Code Voice] Microphone audio capture confirmed.', { bytes: capture.bytes, seconds: capture.seconds });
        }
      }
    } catch { /* The listen request reports worker errors. */ }
    if (!finished) timer = setTimeout(poll, 250);
  };
  const listening = request('listen', { lang: $('language').value, speechModel: $('speech-model').value });
  timer = setTimeout(poll, 100);
  try {
    const result = await listening;
    const transcript = typeof result === 'string' ? result : result.text;
    if (typeof transcript !== 'string' || !transcript.trim()) throw new Error('No speech recognized. Try recording again.');
    $('question').value = transcript;
    console.info('[Code Voice] Audio transcription completed successfully.');
    const langLabel = result.lang ? ' · ' + (result.lang === 'hi-IN' ? 'Hindi' : result.lang === 'hi-Latn' ? 'Hinglish' : 'English') : '';
    const refinedLabel = result.refined ? ' · refined' : '';
    const autoStopLabel = vadState.wasAutoStop ? ' · ✓ Auto-stopped (VAD)' : '';
    status(`Command heard${langLabel}${refinedLabel}${autoStopLabel}. ${($('auto-send').checked || vadState.manualStop) ? 'Sending to the coding assistant…' : 'Review it, then press Send.'}`);
    
    // Auto-send if enabled or manual stop pressed
    if (($('auto-send').checked || vadState.manualStop) && !busy && !generating) {
      setTimeout(() => { if (!busy && !generating) $('ask').click(); }, 300);
    }
  } catch (e) { status(e.message); }
  finally { finished = true; clearTimeout(timer); recording = 'idle'; setBusy(false); vadState.manualStop = false; }
  };
  // Record-stop button: stop recording and auto-send after transcription
  $('record-stop').onclick = async () => {
    if (recording === 'starting' || recording === 'recording') {
      vadState.userStopped = true;
      vadState.manualStop = true; // Flag to auto-send after transcription
      recording = 'processing'; updateControls(); status('Finishing capture and transcribing locally…');
      try { await request('stopRecording'); }
      catch (e) { status(e.message); recording = 'recording'; updateControls(); }
    }
  };
  updateVoiceControls();
$('stop').onclick = async () => {
  if (voiceActive) { void stopVoiceMode(true); return; }
  if (generating) {
    cancelled = true; updateControls(); status('Stopping response…');
    try { if (requestStarted) await request('cancelAsk'); }
    catch (error) { status(error.message); }
  } else if (recording !== 'idle') {
    try { await request('cancelRecording'); } catch (e) { status(e.message); }
  }
};

function updateVoiceControls() {
  const voice = $('voice');
  const barge = $('barge-in');
  if (!voice || !barge) return;
  voice.classList.toggle('active', voiceActive);
  voice.setAttribute('aria-pressed', String(voiceActive));
  voice.title = voiceActive ? 'Stop voice mode' : 'Start voice mode';
  voice.setAttribute('aria-label', voice.title);
  const canBarge = voiceActive && voiceSpeaking;
  barge.disabled = !canBarge;
  barge.style.display = canBarge ? 'flex' : 'none';
  if (voiceActive) {
    $('ask').disabled = true;
    $('ask').style.display = 'none';
    $('record').disabled = true;
    $('stop').disabled = false;
    $('stop').style.display = 'flex';
  }
}

function stopVoiceSpeech() {
  voiceQueue = [];
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  voiceSpeaking = false;
  updateVoiceControls();
}

function enqueueVoice(text, lang) {
  if (!text || !String(text).trim()) return;
  voiceQueue.push({ text, lang: lang === 'hi-IN' ? 'hi-IN' : 'en-US' });
  if (!voiceSpeaking) void drainVoiceQueue();
}

async function drainVoiceQueue() {
  if (voiceSpeaking) return;
  const next = voiceQueue.shift();
  if (!next) return;
  if (!('speechSynthesis' in window)) { voiceSpeaking = false; updateVoiceControls(); return; }
  voiceSpeaking = true;
  updateVoiceControls();
  await new Promise(resolve => {
    const utterance = new SpeechSynthesisUtterance(next.text);
    utterance.lang = next.lang;
    utterance.onend = () => { voiceSpeaking = false; if (voiceQueue.length) void drainVoiceQueue(); else updateVoiceControls(); resolve(); };
    utterance.onerror = () => { voiceSpeaking = false; if (voiceQueue.length) void drainVoiceQueue(); else updateVoiceControls(); resolve(); };
    window.speechSynthesis.speak(utterance);
  });
}

function stopVoiceCapture() {
  if (voiceProcessor) { try { voiceProcessor.onaudioprocess = null; voiceProcessor.disconnect(); } catch { /* Ignore cleanup errors. */ } voiceProcessor = null; }
  if (voiceSource) { try { voiceSource.disconnect(); } catch { /* Ignore cleanup errors. */ } voiceSource = null; }
  if (voiceGain) { try { voiceGain.disconnect(); } catch { /* Ignore cleanup errors. */ } voiceGain = null; }
  if (voiceStream) { voiceStream.getTracks().forEach(track => track.stop()); voiceStream = null; }
  if (voiceContext) { try { void voiceContext.close(); } catch { /* Ignore cleanup errors. */ } voiceContext = null; }
}

async function stopVoiceMode(notify = true) {
  stopVoiceSpeech();
  stopVoiceCapture();
  voiceActive = false;
  updateVoiceControls();
  updateControls();
  if (notify && vscode) { try { await request('voiceStop'); } catch { /* The extension may already be stopped. */ } }
  status('Voice mode stopped.');
}

function handleVoiceEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'transcript') {
    voiceAssistantText = '';
    voiceAssistantBody = null;
    stopVoiceSpeech();
    addMessage('user', String(event.text || ''));
    status('Assistant is thinking…');
    return;
  }
  if (event.type === 'tts') {
    const text = String(event.text || '');
    if (!text.trim()) return;
    if (!voiceAssistantBody) voiceAssistantBody = addMessage('assistant', '');
    voiceAssistantText += text;
    voiceAssistantBody.innerHTML = renderMarkdown(voiceAssistantText);
    enqueueVoice(text, $('language').value);
    status('Listening…');
    return;
  }
  if (event.type === 'error') {
    status(String(event.error || 'Voice error.'));
    void stopVoiceMode(true);
  }
}

async function startVoiceMode() {
  if (voiceActive) return;
  if (!vscode) { status('Voice mode requires the VS Code extension.'); return; }
  if (!navigator.mediaDevices?.getUserMedia) { status('Microphone is not available.'); return; }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) { status('Audio capture is not supported in this webview.'); return; }
  status('Starting voice backend…');
  try { await request('voiceStart'); }
  catch (error) { status(error.message || 'Could not start voice mode.'); return; }
  voiceActive = true;
  voiceAssistantText = '';
  voiceAssistantBody = null;
  voiceQueue = [];
  voiceSpeaking = false;
  updateVoiceControls();
  status('Listening… Speak your question.');
  try {
    voiceContext = new AudioCtx({ sampleRate: 16000 });
    if (voiceContext.state === 'suspended') await voiceContext.resume();
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    voiceSource = voiceContext.createMediaStreamSource(voiceStream);
    voiceGain = voiceContext.createGain();
    voiceGain.gain.value = 0;
    voiceProcessor = voiceContext.createScriptProcessor(4096, 1, 1);
    voiceProcessor.onaudioprocess = event => {
      if (!voiceActive) return;
      const input = event.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / input.length);
      const inputRate = voiceContext.sampleRate || 16000;
      const ratio = inputRate / 16000;
      const pcm = new Int16Array(Math.max(1, Math.round(input.length / ratio)));
      for (let i = 0; i < pcm.length; i++) {
        const source = input[Math.min(input.length - 1, Math.floor(i * ratio))];
        const sample = Math.max(-1, Math.min(1, source));
        pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      }
      for (let offset = 0; offset < pcm.length; offset += 320) {
        const chunk = pcm.slice(offset, offset + 320);
        vscode.postMessage({ type: 'voiceAudio', data: chunk.buffer });
      }
      if (voiceSpeaking && voiceContext && rms > 0.03 && voiceContext.currentTime - voiceLastBarge > 0.4) {
        voiceLastBarge = voiceContext.currentTime;
        stopVoiceSpeech();
        vscode.postMessage({ type: 'voiceBargeIn' });
      }
    };
    voiceSource.connect(voiceProcessor);
    voiceProcessor.connect(voiceGain);
    voiceGain.connect(voiceContext.destination);
  } catch (error) {
    await stopVoiceMode(false);
    status(error.message || 'Could not open the microphone.');
  }
}

async function checkApiKey() {
  try {
    const res = await request('checkKey');
    $('key-warning').hidden = res.configured;
    return res.configured;
  } catch (e) {
    status('Could not check OpenRouter settings: ' + e.message);
    return false;
  }
}

async function loadAuthStatus() {
  try {
    const res = await request('authStatus');
    updateAuthUI(res);
  } catch (e) { /* best-effort */ }
}

function updateAuthUI(data) {
  const provider = $('auth-provider');
  const statusEl = $('auth-status');
  const signIn = $('auth-sign-in');
  const signOut = $('auth-sign-out');
  const keyRow = $('auth-key-row');
  if (!provider || !statusEl || !signIn || !signOut) return;
  if (data.provider) provider.value = data.provider;
  const configured = data.configured === true;
  if (configured) {
    statusEl.textContent = 'Signed in (' + (data.provider || 'unknown') + ')';
    statusEl.className = 'muted';
    signIn.style.display = 'none';
    signOut.style.display = 'inline-flex';
  } else {
    statusEl.textContent = 'Not signed in';
    statusEl.className = 'muted';
    signIn.style.display = 'inline-flex';
    signOut.style.display = 'none';
  }
  const showKey = (provider.value === 'codex' || provider.value === 'openrouter' || provider.value === 'claude' || provider.value === 'groq');
  keyRow.style.display = showKey ? 'flex' : 'none';
  signIn.textContent = provider.value === 'copilot' ? 'Sign in with GitHub' : (provider.value === 'gemini' ? 'Sign in with Google' : 'Save API key');
}

$('auth-provider').onchange = () => { updateAuthUI({ provider: $('auth-provider').value, configured: false }); };
$('auth-sign-in').onclick = async () => {
  const provider = $('auth-provider').value;
  try {
    if (provider === 'copilot') {
      await request('signInCopilot');
    } else if (provider === 'gemini') {
      await request('signInGemini');
    } else {
      const key = $('auth-api-key').value.trim();
      if (!key) { status('Please enter an API key.'); return; }
      await request('saveApiKey', { provider, key });
    }
    await loadAuthStatus();
  } catch (e) { status(e.message || 'Sign in failed.'); }
};
$('auth-sign-out').onclick = async () => {
  try {
    await request('signOut');
    await loadAuthStatus();
  } catch (e) { status(e.message || 'Sign out failed.'); }
};
$('auth-save-key').onclick = async () => {
  const provider = $('auth-provider').value;
  const key = $('auth-api-key').value.trim();
  if (!key) { status('Please enter an API key.'); return; }
  try {
    await request('saveApiKey', { provider, key });
    await loadAuthStatus();
    status('API key saved.');
  } catch (e) { status(e.message || 'Save failed.'); }
};
async function loadProviderKeyStatus() {
  try {
    const values = await request('providerKeyStatus');
    for (const provider of ['claude', 'codex', 'openrouter', 'groq', 'custom']) {
      const label = $('provider-key-status-' + provider);
      if (label) label.textContent = values[provider] ? 'Saved' : 'Not set';
    }
  } catch { /* best-effort */ }
}
document.querySelectorAll('[data-save-provider]').forEach(button => {
  button.onclick = async () => {
    const provider = button.dataset.saveProvider;
    const input = $('provider-key-' + provider);
    const key = input.value.trim();
    if (!key) { status('Enter the ' + provider + ' API key first.'); return; }
    try {
      await request('saveApiKey', { provider, key });
      input.value = '';
      await loadProviderKeyStatus();
      await checkApiKey();
      status(provider + ' API key saved securely.');
    } catch (e) { status(e.message || 'Could not save API key.'); }
  };
});
document.querySelectorAll('[data-clear-provider]').forEach(button => {
  button.onclick = async () => {
    try {
      await request('clearProviderKey', { provider: button.dataset.clearProvider });
      await loadProviderKeyStatus();
      await checkApiKey();
      status('Provider API key cleared.');
    } catch (e) { status(e.message || 'Could not clear API key.'); }
  };
});
$('warning-set-key').onclick = async () => {
  try {
    status('Enter the key in the VS Code password prompt.');
    const saved = await request('setKey');
    if (saved) $('key-warning').hidden = true;
    status(saved ? 'OpenRouter key saved securely.' : 'Key entry cancelled.');
  } catch (e) { status(e.message); }
};

let initialization = 0;
function initializeWorkspace() {
  const current = ++initialization;
  return request('initialize').then(result => {
  if (current !== initialization) return; 
  $('index-status').textContent = result.status;
  if (result.speechMode) $('speech-mode').value = result.speechMode;
  loadSpeechModels();
  if (typeof result.refineTranscript === 'boolean') $('refine').checked = result.refineTranscript; 
  if (result.dir) {
    const dirPath = $('dir-path');
    if (dirPath) {
      dirPath.textContent = result.dir;
      dirPath.title = result.folders?.map(folder => folder.path).join('\n') || result.workspacePath || result.dir;
    }
  }
  checkApiKey();
  loadAuthStatus();
  loadProviderKeyStatus();
}).catch(error => { if (current === initialization) $('index-status').textContent = error.message; });
}
window.addEventListener('focus', () => { void initializeWorkspace(); });
void initializeWorkspace();
async function loadModels() {
  try {
    const models = await request('listModels');
    if (!Array.isArray(models) || !models.length) return;
    const select = $('model');
    const current = select.value;
    select.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = ''; placeholder.textContent = 'Models (default)'; placeholder.title = 'Use codeVoice.llm.model setting';
    select.append(placeholder);
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id; option.textContent = model.name || model.id; option.title = model.id;
      select.append(option);
    }
    if (current) select.value = current;
  } catch (error) { status(error.message); }
}
void loadModels();

async function loadSpeechModels() {
  try {
    const models = await request('listSpeechModels', { mode: $('speech-mode').value });
    if (!Array.isArray(models) || !models.length) return;
    const select = $('speech-model');
    const current = select.value;
    select.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = ''; placeholder.textContent = 'Default for mode'; placeholder.title = 'Use default model for selected mode';
    select.append(placeholder);
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id; option.textContent = model.name || model.id; option.title = model.id;
      select.append(option);
    }
    if (current) select.value = current;
  } catch (error) { status(error.message); }
}
void loadSpeechModels();

let modelTimer;
async function updateModelStatus() {
  clearTimeout(modelTimer);
  try {
    const result = await request('modelStatus');
    $('model-status').textContent = result.status;
    $('retry-models').disabled = result.busy;
    if (result.busy) modelTimer = setTimeout(updateModelStatus, 2000);
  } catch (error) { $('model-status').textContent = error.message; }
}
$('retry-models').onclick = async () => {
  $('retry-models').disabled = true;
  $('model-status').textContent = 'Preparing offline models…';
  try { await request('setupModels'); }
  catch (error) { $('model-status').textContent = error.message; }
  finally { await updateModelStatus(); }
};
void updateModelStatus();
