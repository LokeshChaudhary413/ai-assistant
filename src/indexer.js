'use strict';
const ignore = require('ignore');
const path = require('node:path').posix;
const extensions = new Set('js jsx ts tsx mjs cjs py java c h cpp hpp cs go rs rb php swift kt scala sh bash sql html css scss vue svelte dart r lua ex exs yaml yml toml json md'.split(' '));
const blocked = /(^|\/)(node_modules|vendor|dist|build|coverage|\.git|\.venv|venv|__pycache__|\.next|secrets?|credentials)(\/|$)|(^|\/)\.env(?:\.|$)|\.(pem|key|p12|pfx|crt)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
function eligible(name) { return !blocked.test(name) && extensions.has(name.split('.').pop().toLowerCase()); }
function isIgnored(name, rules) {
  return rules.some(({ base, matcher }) => (!base || name.startsWith(base + '/')) && matcher.ignores(base ? name.slice(base.length + 1) : name));
}
function expandTerms(question) {
  const terms = new Set();
  for (const raw of question.toLowerCase().match(/[\p{L}\p{M}\p{N}_]{2,}/gu) || []) {
    terms.add(raw);
    for (const part of raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[_$]+/)) {
      const p = part.toLowerCase();
      if (p.length >= 3) terms.add(p);
    }
  }
  return [...terms];
}
function countOccurrences(haystack, needle) {
  let count = 0, at = 0;
  while ((at = haystack.indexOf(needle, at)) !== -1) { count++; at += needle.length; if (count >= 5) break; }
  return count;
}
function retrieve(files, question, budget = 40000) {
  const terms = expandTerms(question);
  const chunks = [];
  const seen = new Set();
  for (const file of files) {
    const lines = file.text.split('\n');
    const nameLower = file.name.toLowerCase();
    for (let start = 0; start < lines.length; start += 60) {
      const body = lines.slice(start, start + 70).map((line, i) => `${start + i + 1}: ${line}`).join('\n');
      const lower = body.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (nameLower.includes(t)) score += 10;
        score += countOccurrences(lower, t);
        if (new RegExp(`\\b(?:function|class|const|let|var|def|type|interface|enum)\\s+${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(body)) score += 6;
      }
      if (!score) continue;
      const key = `${file.name}:${body.slice(0, 240)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chunks.push({ score, text: `${file.name}:${start + 1}\n${body}` });
    }
  }
  chunks.sort((a, b) => b.score - a.score);
  let result = '';
  for (const chunk of chunks) {
    const remaining = budget - result.length;
    if (remaining < 200) break;
    result += (chunk.text + '\n\n').slice(0, remaining);
  }
  return result;
}
function fallbackExcerpts(files, budget = 40000) {
  let result = '';
  for (const file of files) {
    const body = file.text.split('\n').slice(0, 120).map((line, i) => `${i + 1}: ${line}`).join('\n');
    const remaining = budget - result.length;
    if (remaining < 200) break;
    result += (`${file.name}:1\n${body}\n\n`).slice(0, remaining);
  }
  return result;
}
async function buildIndex(vscode, settings) {
  const files = []; let skipped = 0; let capped = false;
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const all = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), '**/{node_modules,vendor,dist,build,.git,.venv,venv,__pycache__,.next}/**');
    const relative = uri => path.relative(folder.uri.path, uri.path);
    const rules = [{ base: '', matcher: ignore().add(settings.exclude || []) }];
    for (const uri of all.filter(uri => path.basename(uri.path) === '.gitignore')) {
      try {
        const base = path.dirname(relative(uri));
        rules.push({ base: base === '.' ? '' : base, matcher: ignore().add(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')) });
      } catch { skipped++; }
    }
    for (const uri of all) {
      const name = relative(uri);
      if (!eligible(name) || isIgnored(name, rules)) continue;
      if (settings.maxFiles > 0 && files.length >= settings.maxFiles) { capped = true; break; }
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type !== vscode.FileType.File || (settings.maxFileBytes > 0 && stat.size > settings.maxFileBytes)) { skipped++; continue; }
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.includes(0)) { skipped++; continue; }
        files.push({ name: `${folder.name}/${name}`, text: Buffer.from(bytes).toString('utf8') });
      } catch { skipped++; }
    }
  }
  return { files, skipped, capped };
}
module.exports = { eligible, isIgnored, retrieve, fallbackExcerpts, buildIndex };
