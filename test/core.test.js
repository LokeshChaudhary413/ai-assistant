const test = require('node:test');
const assert = require('node:assert/strict');
const ignore = require('ignore');
const { eligible, isIgnored, retrieve, fallbackExcerpts, buildIndex } = require('../dist/indexer');
const { generateStream } = require('../dist/llm');
test('excludes secrets, dependencies and unsupported files', () => {
  for (const name of ['.env', '.env.local', 'secret.key', 'credentials/config.json', 'node_modules/a.js', 'dist/main.js', 'photo.png']) assert.equal(eligible(name), false, name);
  assert.equal(eligible('src/main.ts'), true);
});
test('root and nested gitignore patterns apply within their scope', () => {
  const rules = [{ base: '', matcher: ignore().add('private/') }, { base: 'src', matcher: ignore().add(['*.js', '!keep.js']) }];
  assert.equal(isIgnored('private/a.py', rules), true);
  assert.equal(isIgnored('src/a.js', rules), true);
  assert.equal(isIgnored('src/keep.js', rules), false);
  assert.equal(isIgnored('other/a.js', rules), false);
});
test('retrieval ranks relevant code, cites lines and bounds context', () => {
  const files = [{ name: 'app/login.ts', text: 'function authenticate() {}\n'.repeat(100) }, { name: 'app/style.css', text: 'body { color: red; }' }];
  const result = retrieve(files, 'authenticate login', 600);
  assert.ok(result.startsWith('app/login.ts:1\n1:'));
  assert.ok(result.length <= 600);
  assert.equal(retrieve(files, 'zzzzzz'), '');
});
test('retrieval boosts definitions and filename matches, fallback bounds excerpts', () => {
  const files = [
    { name: 'src/auth.ts', text: 'function authenticateUser() {}\n'.repeat(20) },
    { name: 'src/style.css', text: 'body { color: red; }' }
  ];
  const result = retrieve(files, 'authenticateUser', 4000);
  assert.ok(result.startsWith('src/auth.ts:1'));
  assert.equal(retrieve(files, 'zzzzzz'), '');
  const fallback = fallbackExcerpts(files, 300);
  assert.ok(fallback.startsWith('src/auth.ts:1'));
  assert.ok(fallback.length <= 300);
});
test('index honors gitignore, size limits, binary detection and multiple roots', async () => {
  const entries = { '/one/.gitignore': 'private.py', '/one/private.py': 'secret', '/one/main.py': 'print(1)', '/one/big.py': 'a'.repeat(101), '/two/app.js': 'hello', '/two/binary.js': '\0' };
  const vscode = { FileType: { File: 1 }, RelativePattern: class { constructor(folder) { this.folder = folder; } }, workspace: {
    workspaceFolders: [{ name: 'one', uri: { path: '/one' } }, { name: 'two', uri: { path: '/two' } }],
    findFiles: async pattern => Object.keys(entries).filter(p => p.startsWith(pattern.folder.uri.path + '/')).map(path => ({ path })),
    fs: { readFile: async uri => Buffer.from(entries[uri.path]), stat: async uri => ({ type: 1, size: entries[uri.path].length }) }
  } };
  const result = await buildIndex(vscode, { maxFiles: 10, maxFileBytes: 100 });
  assert.deepEqual(result.files.map(f => f.name), ['one/main.py', 'two/app.js']);
  assert.equal(result.skipped, 2);
  assert.equal((await buildIndex(vscode, { maxFiles: 1, maxFileBytes: 100 })).capped, true);
});
test('LLM requests use system instructions and keep keys out of URLs', async () => {
  const fetchMock = async (url, init) => {
    assert.ok(!url.includes('test-key')); assert.equal(init.headers.Authorization, 'Bearer test-key');
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.match(JSON.parse(init.body).messages[0].content, /coding agent/);
    assert.match(JSON.parse(init.body).messages[0].content, /Markdown/);
    assert.equal(JSON.parse(init.body).temperature, 0.2);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Explanation"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      }
    });
    return { ok: true, body: stream };
  };
  let result = '';
  for await (const chunk of generateStream('https://openrouter.ai/api/v1/chat/completions', 'test-key', 'test-model', [{ role: 'user', content: 'question' }], undefined, fetchMock)) {
    result += chunk;
  }
  assert.equal(result, 'Explanation');
});
test('API failures and empty responses are actionable', async () => {
  const stream1 = generateStream('url', 'key', 'model', [], undefined, async () => ({ ok: false, status: 429 }));
  await assert.rejects(stream1.next(), /429/);
  
  const stream2 = generateStream('url', 'key', 'model', [], undefined, async () => ({ ok: true, body: null }));
  await assert.rejects(stream2.next(), /Response body is missing/);
});
