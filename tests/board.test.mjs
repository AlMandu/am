// Run: node --test tests/board.test.mjs
// The am-board server (board/app/server.py) refuses what another web page could send through the browser:
// a wrong Host, a cross-site request, a foreign or null Origin, a non-JSON POST, a body too large or without a length,
// and attachment names or post ids that would reach outside their folders.
// An answer reaches a session in the order of board/app/deliver.py (hc terminal, resumed Claude session, new session),
// tried here with a fake claude and a fake hc first on the server's PATH; the writing tool records the Claude session id.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PARENT_SESSION_VARS } from '../auto/scripts/agent-stage.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(REPO, 'board', 'app');

// The server runs on a real Python: none, or the Windows Store stand-in, skips these tests with the reason.
function findPython() {
  for (const cmd of ['python', 'python3']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
    // The Store stand-in prints nothing and fails; a real Store Python passes.
    if (r.status === 0 && (r.stdout || '').trim()) return cmd;
  }
  return null;
}
const PY = findPython();
const noPython = PY ? false : 'no Python on PATH (or only the Windows Store stand-in)';

const PKG = 'AD_Codex_시험';
const POST_ID = 'pkg-20261208-1200';

// A free port: open 127.0.0.1:0, read the number, close it. The server may lose it to another program before it binds.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// One start: write board.json with the port (plus the extra config keys) and wait for the line the server prints once it is bound.
function startOnce(home, port, waitMs, config = {}, extraEnv = {}) {
  writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ port, roots: [{ path: path.join(path.dirname(home), 'root'), packages: 'AD_Codex_', common: 'Board' }], ...config }),
  );
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('HC_') || k === 'CLAUDE_CODE_SESSION_ID') delete env[k];
  Object.assign(env, withPath(env, extraEnv));
  const proc = spawn(PY, [path.join(home, 'app', 'server.py')], { cwd: path.join(home, 'app'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
  let out = '';
  let err = '';
  return new Promise((resolve) => {
    const done = (ok) => {
      clearTimeout(timer);
      resolve({ ok, proc, exited, port, err: () => err });
    };
    const timer = setTimeout(() => done(false), waitMs);
    proc.stdout.on('data', (b) => {
      out += b;
      if (out.includes(`127.0.0.1:${port}`)) done(true);
    });
    proc.stderr.on('data', (b) => (err += b));
    exited.then(() => done(false));
  });
}

// extraEnv with its PATH (if any) put in front of env's PATH, under the name env already uses (Path on Windows).
function withPath(env, extraEnv) {
  const out = { ...extraEnv };
  if (out.PATH !== undefined) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const front = out.PATH;
    delete out.PATH;
    out[key] = `${front}${path.delimiter}${env[key] ?? ''}`;
  }
  return out;
}

// A board folder in a new temporary folder: <tmp>/board/app (a copy, no __pycache__) and a package holding one post.
function makeBoard() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'am-board-'));
  const home = path.join(base, 'board');
  cpSync(APP, path.join(home, 'app'), { recursive: true, filter: (src) => path.basename(src) !== '__pycache__' });
  const posts = path.join(base, 'root', PKG, '피드백', 'Board', '글');
  mkdirSync(posts, { recursive: true });
  mkdirSync(path.join(base, 'root', 'Board'), { recursive: true });
  const post = { id: POST_ID, kind: '질문', time: '2026-12-08 12:00', author: 'AD', session: { hc: '', cwd: '' }, title: '시험 글', summary: '요약', facts: [], images: [], questions: [] };
  writeFileSync(path.join(posts, `${POST_ID}.json`), JSON.stringify(post));
  return { base, home, root: path.join(base, 'root'), posts };
}

// Copies board/app to <tmp>/board/app with a package holding one post, writes board.json (config: extra keys) and starts
// the server (env: extra environment; its PATH goes in front). A start that fails (port taken, no answer within waitMs)
// is retried once on a new port.
async function startBoard({ config = {}, env = {}, waitMs = 15000 } = {}) {
  const { base, home, root, posts } = makeBoard();
  const stopProc = async (s) => {
    if (s.proc.exitCode === null) s.proc.kill();
    await s.exited;
  };
  let s = await startOnce(home, await freePort(), waitMs, config, env);
  if (!s.ok) {
    await stopProc(s);
    s = await startOnce(home, await freePort(), waitMs, config, env);
  }
  const stop = async () => {
    await stopProc(s);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  if (!s.ok) {
    const why = s.err();
    await stop();
    throw new Error(`the board server did not start twice: ${why}`);
  }
  return { base, home, root, posts, port: s.port, stop };
}

// node:http lets the test set Host, Origin and the Sec-Fetch headers freely.
function request(port, { method = 'GET', path: p = '/', headers = {}, body, hold = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        if (hold) req.destroy();
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (hold) req.flushHeaders(); // send only the headers: the server must answer before reading a body
    else req.end(body);
  });
}

const json = (port, p, obj, headers = {}) => {
  const body = Buffer.from(JSON.stringify(obj));
  return request(port, { method: 'POST', path: p, body, headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length), ...headers } });
};

function listFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(f));
    else out.push(f);
  }
  return out;
}

describe('am-board server', { skip: noPython }, () => {
  let b;
  let fake;
  before(async () => {
    // A saved answer is delivered: the fake claude stands in so no real session starts.
    fake = makeFakes();
    b = await startBoard({ env: { PATH: fake.dir } });
  });
  after(async () => {
    await b?.stop();
    fake?.remove();
  });

  test('a same-origin page gets the board, its posts, and every response says nosniff', async () => {
    const page = await request(b.port, { path: '/', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.ok(page.text.includes('AD 통합 게시판'));
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    const posts = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(posts.status, 200, posts.text);
    assert.deepEqual(posts.json.posts.map((p) => p.id), [POST_ID]);
    assert.equal(posts.headers['x-content-type-options'], 'nosniff');
    const local = await request(b.port, { path: '/api/posts', headers: { Host: `LOCALHOST:${b.port}` } });
    assert.equal(local.status, 200);
    const missing = await request(b.port, { path: '/nothing' });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['x-content-type-options'], 'nosniff');
  });

  test('another Host, another Origin, a null Origin and a text/plain POST are refused with a JSON reason', async () => {
    const host = await request(b.port, { path: '/api/posts', headers: { Host: `evil.example:${b.port}` } });
    assert.equal(host.status, 403);
    assert.ok(host.json.error);
    assert.equal(host.headers['x-content-type-options'], 'nosniff');
    const otherPort = await request(b.port, { path: '/api/posts', headers: { Host: `127.0.0.1:${b.port + 1}` } });
    assert.equal(otherPort.status, 403);
    for (const origin of ['http://evil.example', 'null', `http://127.0.0.1:${b.port + 1}`]) {
      const r = await json(b.port, '/api/answer', { id: POST_ID, text: 'x' }, { Origin: origin });
      assert.equal(r.status, 403, origin);
      assert.ok(r.json.error, origin);
    }
    const body = JSON.stringify({ id: POST_ID, text: 'x' });
    const plain = await request(b.port, { method: 'POST', path: '/api/answer', body, headers: { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(body)) } });
    assert.equal(plain.status, 403);
    assert.ok(plain.json.error);
  });

  test('cross-site requests are refused except the ping script and navigating to the board', async () => {
    const posts = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } });
    assert.equal(posts.status, 403);
    const post = await json(b.port, '/api/answer', { id: POST_ID, text: 'x' }, { 'Sec-Fetch-Site': 'cross-site', Origin: `http://127.0.0.1:${b.port}` });
    assert.equal(post.status, 403);
    const sameSite = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'same-site' } });
    assert.equal(sameSite.status, 403);
    const fetchRoot = await request(b.port, { path: '/', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' } });
    assert.equal(fetchRoot.status, 403);
    const ping = await request(b.port, { path: `/ping.js?${Date.now()}`, headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' } });
    assert.equal(ping.status, 200);
    // Another site can load the ping script and read what it sets, so it holds no path.
    assert.ok(!ping.text.includes(b.base) && !/[A-Za-z]:[\\/]|\/Users\/|\/home\//.test(ping.text), ping.text);
    const nav = await request(b.port, { path: '/?from=file', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } });
    assert.equal(nav.status, 200);
    const top = await request(b.port, { path: '/', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    assert.equal(top.status, 200);
    // Another site may not load the board in a frame and have the user click it.
    const frame = await request(b.port, { path: '/', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } });
    assert.equal(frame.status, 403);
    assert.equal(top.headers['x-frame-options'], 'DENY');
    assert.equal(top.headers['content-security-policy'], "frame-ancestors 'none'");
    const none = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'none' } });
    assert.equal(none.status, 200);
  });

  test('a body over the limit is refused before it is read, and a body without a length gets 411', async () => {
    const big = await request(b.port, {
      method: 'POST',
      path: '/api/answer',
      hold: true,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(200 * 1024 * 1024) },
    });
    assert.equal(big.status, 413);
    assert.ok(big.json.error);
    const chunked = await request(b.port, { method: 'POST', path: '/api/answer', body: '{}', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } });
    assert.equal(chunked.status, 411);
    assert.ok(chunked.json.error);
  });

  test('a same-origin answer is saved, and hostile attachment names land in the attachment folder under distinct names', async () => {
    const data = Buffer.from('x').toString('base64');
    const names = ['..', 'a/../b.png', 'CON.png', 'same.png', 'SAME.png', 'c\\d\\e.png'];
    const r = await json(
      b.port,
      '/api/answer',
      { id: POST_ID, text: '답', attachments: names.map((name) => ({ slot: 'q1', name, data })) },
      { Origin: `http://127.0.0.1:${b.port}`, 'Sec-Fetch-Site': 'same-origin' },
    );
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.saved, r.text);
    const md = readFileSync(path.join(b.root, r.json.saved), 'utf8');
    const saved = [...md.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    assert.equal(saved.length, names.length, md);
    const answers = path.join(b.root, PKG, '피드백', 'Board', '답');
    const attDir = path.join(answers, `${POST_ID}_첨부`);
    for (const rel of saved) {
      const f = path.resolve(b.root, rel);
      assert.equal(path.dirname(f), attDir, rel);
      assert.ok(existsSync(f), rel);
    }
    assert.deepEqual(saved.map((rel) => path.basename(rel)), ['첨부.png', 'b.png', '_CON.png', 'same.png', 'SAME_2.png', 'e.png']);
    assert.deepEqual(readdirSync(attDir).sort(), ['_CON.png', 'b.png', 'e.png', 'same.png', 'SAME_2.png', '첨부.png'].sort());
  });

  test('files outside a root, a reveal outside it and a post id that is a path are refused and write nothing', async () => {
    const before = listFiles(b.base).filter((f) => path.basename(f) !== 'server.log').sort();
    for (const p of ['/files/0/../board/board.json', '/files/0/%2e%2e/board/board.json', '/files/0/..%5Cboard%5Cboard.json']) {
      const r = await request(b.port, { path: p });
      assert.ok([403, 404].includes(r.status), `${p}: ${r.status}`);
      assert.ok(!r.text.includes('"port"'), p);
    }
    const inside = await request(b.port, { path: `/files/0/${encodeURI(`${PKG}/피드백/Board/글/${POST_ID}.json`)}` });
    assert.equal(inside.status, 200);
    const reveal = await json(b.port, '/api/reveal', { root: 0, path: '../board/board.json' }, { Origin: `http://127.0.0.1:${b.port}` });
    assert.ok([403, 404].includes(reveal.status), String(reveal.status));
    for (const id of ['../x', '..\\x', `../${PKG}/피드백/Board/글/${POST_ID}`]) {
      const r = await json(b.port, '/api/answer', { id, text: 'x', attachments: [{ name: 'a.png', data: 'eA==' }] });
      assert.ok(r.status >= 400, `${id}: ${r.status}`);
      assert.ok(r.json.error, id);
    }
    const afterFiles = listFiles(b.base).filter((f) => path.basename(f) !== 'server.log').sort();
    assert.deepEqual(afterFiles, before);
  });
});

// ───────── delivery (board/app/deliver.py) with a fake claude and a fake hc ─────────
const WIN = process.platform === 'win32';
const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const UUID_C = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const LAUNCH_ARGS = ['--permission-mode', 'acceptEdits', 'a&echo x>marker'];
const ENV_NAMES = [...PARENT_SESSION_VARS, 'HC_TERMINAL_ID'];

// A folder with a fake `claude` and `hc` (Node scripts behind claude.cmd/hc.cmd on Windows, sh scripts elsewhere).
// The fake claude logs each call (argv, cwd, which parent-session names its environment holds) to calls.jsonl and keeps
// its background sessions in state.json; `mode` picks what `--bg` does: ok, copy, resumeFail, blocked.
function makeFakes() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'am-board-bin-'));
  const claudeJs = `import fs from 'node:fs';
import crypto from 'node:crypto';
const DIR = ${JSON.stringify(dir)};
const STATE = DIR + '/state.json';
const argv = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(st));
fs.appendFileSync(DIR + '/calls.jsonl', JSON.stringify({ argv, cwd: process.cwd(), env: ${JSON.stringify(ENV_NAMES)}.filter((k) => k in process.env) }) + '\\n');
if (argv[0] === 'agents') {
  process.stdout.write(JSON.stringify(st.rows));
} else if (argv[0] === 'stop') {
  const r = st.rows.find((x) => x.id === argv[1]);
  if (r) Object.assign(r, { status: 'idle', state: 'done' });
  save();
} else if (argv[0] === '--bg') {
  const name = argv[argv.indexOf('-n') + 1];
  const resume = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null;
  if (resume && st.mode === 'resumeFail') {
    process.stderr.write('No conversation found with session ID ' + resume + '\\n');
    process.exit(1);
  }
  st.n += 1;
  const id = 'bg' + st.n;
  const copy = resume && st.mode === 'copy';
  st.rows.push({ id, name, cwd: process.cwd(), status: 'busy', state: st.mode === 'blocked' ? 'blocked' : 'running', sessionId: resume && !copy ? resume : crypto.randomUUID() });
  save();
  if (copy) process.stdout.write('That session is open elsewhere; started a copy of it\\n');
  process.stdout.write('backgrounded · ' + id + ' · ' + name + '\\n');
} else process.exit(2);
`;
  const hcJs = `import fs from 'node:fs';
const DIR = ${JSON.stringify(dir)};
const argv = process.argv.slice(2);
fs.appendFileSync(DIR + '/hc-calls.jsonl', JSON.stringify({ argv }) + '\\n');
if (argv[0] === 'ls') process.stdout.write(JSON.stringify({ terminals: [{ address: 't1', state: 'live', agent: 'claude-code', cwd: DIR, status: 'idle' }] }));
else if (argv[0] === 'get') process.stdout.write(JSON.stringify({ status: { state: 'working' } }));
else if (argv[0] === 'run') process.stdout.write(JSON.stringify({ address: 't9' }));
`;
  writeFileSync(path.join(dir, 'fake-claude.mjs'), claudeJs);
  writeFileSync(path.join(dir, 'fake-hc.mjs'), hcJs);
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'ok', n: 0, rows: [] }));
  const shim = (name, js) => {
    const f = path.join(dir, WIN ? `${name}.cmd` : name);
    writeFileSync(f, WIN ? `@"${process.execPath}" "${path.join(dir, js)}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, js)}" "$@"\n`, { mode: 0o755 });
    return f;
  };
  shim('claude', 'fake-claude.mjs');
  const hc = shim('hc', 'fake-hc.mjs');
  const lines = (f) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const state = () => JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return {
    dir,
    hc,
    calls: () => lines('calls.jsonl'),
    hcCalls: () => lines('hc-calls.jsonl'),
    // --bg calls whose request line names this post
    bgFor: (id) => lines('calls.jsonl').filter((c) => c.argv[0] === '--bg' && c.argv.at(-1).includes(`post ${id}:`)),
    mode: (m) => writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...state(), mode: m })),
    state,
    setRow: (id, patch) => {
      const s = state();
      Object.assign(s.rows.find((r) => r.id === id), patch);
      writeFileSync(path.join(dir, 'state.json'), JSON.stringify(s));
    },
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

function addPost(b, id, session = {}) {
  const post = { id, kind: '결과', time: '2026-12-08 12:00', author: 'AD', session: { hc: '', cwd: '', ...session }, title: `글 ${id}`, summary: '요약', facts: [], images: [], questions: [] };
  writeFileSync(path.join(b.posts, `${id}.json`), JSON.stringify(post));
}

const SAME = (port) => ({ Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' });
let ridN = 0;
const rid = () => `req-${Date.now().toString(36)}-${++ridN}`;
const send = (b, id, request = rid()) => json(b.port, '/api/answer', { id, text: '답', request }, SAME(b.port));
const header = (b, r, key) => (readFileSync(path.join(b.root, r.json.saved), 'utf8').match(new RegExp(`^- ${key}: ?(.*)$`, 'm')) ?? [])[1];
const answersOf = (b, id) => {
  const d = path.join(b.root, PKG, '피드백', 'Board', '답');
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith(`${id}_답`)) : [];
};
const real = (p) => {
  const r = realpathSync.native(p);
  return WIN ? r.toLowerCase() : r;
};

describe('am-board delivery without hc', { skip: noPython }, () => {
  let b;
  let fake;
  before(async () => {
    fake = makeFakes();
    const env = Object.fromEntries(ENV_NAMES.map((k) => [k, k === 'CLAUDE_CODE_SESSION_ID' ? UUID_C : 'parent']));
    b = await startBoard({ config: { launchArgs: LAUNCH_ARGS, ascii: { 시험: 'test' } }, env: { ...env, PATH: fake.dir } });
  });
  after(async () => {
    await b?.stop();
    fake?.remove();
  });

  test('a post with a Claude session id resumes it in the package folder, with the settings, launchArgs and no parent-session variable', async () => {
    addPost(b, 'p-resume', { claude: UUID_A });
    const request = rid();
    const r = await send(b, 'p-resume', request);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true, r.text);
    assert.equal(r.json.how, '이어 띄운 세션');
    assert.match(r.json.to, /^board-test-\d{6}$/);
    const [c] = fake.bgFor('p-resume');
    assert.ok(c, JSON.stringify(fake.calls()));
    assert.deepEqual(c.argv.slice(0, 5), ['--bg', '-n', r.json.to, '--resume', UUID_A]);
    assert.equal(c.argv[5], '--settings');
    assert.equal(path.basename(c.argv[6]), 'bg-settings.json');
    assert.deepEqual(c.argv.slice(7, 10), LAUNCH_ARGS);
    assert.equal(real(c.cwd), real(path.join(b.root, PKG)));
    assert.deepEqual(c.env, []);
    for (const call of fake.calls()) assert.deepEqual(call.env, [], JSON.stringify(call));
    // `&` stayed inside its argument: no command ran after it
    assert.ok(!listFiles(b.base).some((f) => path.basename(f) === 'marker'));
    assert.ok(!existsSync(path.join(fake.dir, 'marker')));
    assert.match(header(b, r, '보낸 곳'), /^완료 · board-test-\d{6} \(이어 띄운 세션\) /);
    assert.equal(header(b, r, '요청'), request);
    // the request line names the answer file and the read command, not the answer text
    assert.match(c.argv.at(-1), /board_post\.py read p-resume/);
    assert.ok(!c.argv.at(-1).includes('"') && !c.argv.at(-1).includes('%'));
    // the session is recorded for the next answer
    assert.equal(readdirSync(path.join(b.home, 'sessions')).length, 1);
  });

  test('a resume that starts a copy says the conversation forked', async () => {
    fake.mode('copy');
    addPost(b, 'p-copy', { claude: UUID_B });
    const r = await send(b, 'p-copy');
    fake.mode('ok');
    assert.equal(r.json.ok, true, r.text);
    assert.ok(r.json.steps.some((s) => s.includes('사본')), r.text);
    assert.match(r.json.steps.at(-1), /사본/);
  });

  test('a resume that fails falls back to a new session', async () => {
    fake.mode('resumeFail');
    addPost(b, 'p-fail', { claude: UUID_A });
    const r = await send(b, 'p-fail');
    fake.mode('ok');
    assert.equal(r.json.ok, true, r.text);
    assert.equal(r.json.how, '새로 띄운 세션');
    const calls = fake.bgFor('p-fail');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].argv.includes('--resume'));
    assert.ok(!calls[1].argv.includes('--resume'));
  });

  test('no session id, or one that is not a UUID, starts a new session without --resume', async () => {
    addPost(b, 'p-none');
    addPost(b, 'p-bad', { claude: 'x&calc' });
    for (const id of ['p-none', 'p-bad']) {
      const r = await send(b, id);
      assert.equal(r.json.ok, true, r.text);
      assert.equal(r.json.how, '새로 띄운 세션', id);
      const calls = fake.bgFor(id);
      assert.equal(calls.length, 1, id);
      assert.ok(!calls[0].argv.includes('--resume'), id);
      assert.ok(!calls[0].argv.includes('x&calc'), id);
    }
  });

  test('a session that stops at a permission prompt is reported and the answer header says it failed', async () => {
    fake.mode('blocked');
    addPost(b, 'p-blocked');
    const r = await send(b, 'p-blocked');
    fake.mode('ok');
    assert.equal(r.json.ok, false, r.text);
    assert.match(r.json.steps.at(-1), /권한 확인에서 멈춤/);
    assert.match(header(b, r, '보낸 곳'), /^실패 · .*권한 확인에서 멈춤/);
  });

  test('two answers at once to one post start one session; the second finds it busy', async () => {
    addPost(b, 'p-twice');
    const [r1, r2] = await Promise.all([send(b, 'p-twice'), send(b, 'p-twice')]);
    assert.equal(fake.bgFor('p-twice').length, 1);
    const hows = [r1.json.how, r2.json.how].sort();
    assert.deepEqual(hows, ['새로 띄운 세션', '이미 처리 중인 세션'].sort(), `${r1.text}\n${r2.text}`);
    assert.ok(r1.json.ok && r2.json.ok);
    assert.equal(answersOf(b, 'p-twice').length, 2);
  });

  test('a recorded session that went idle is stopped and its conversation resumed', async () => {
    addPost(b, 'p-idle');
    const r1 = await send(b, 'p-idle');
    assert.equal(r1.json.ok, true, r1.text);
    // names carry only the second, so an earlier test's session may share it: the newest row is this post's
    const row = fake.state().rows.filter((x) => x.name === r1.json.to).at(-1);
    fake.setRow(row.id, { status: 'idle', state: 'idle' });
    const r2 = await send(b, 'p-idle');
    assert.equal(r2.json.ok, true, r2.text);
    assert.equal(r2.json.how, '이어 띄운 세션');
    const calls = fake.calls();
    const stop = calls.findIndex((c) => c.argv[0] === 'stop' && c.argv[1] === row.id);
    assert.ok(stop >= 0, JSON.stringify(calls));
    const again = fake.bgFor('p-idle')[1];
    assert.ok(again, JSON.stringify(calls));
    assert.deepEqual(again.argv.slice(3, 5), ['--resume', row.sessionId]);
    assert.ok(calls.findIndex((c) => JSON.stringify(c) === JSON.stringify(again)) > stop);
  });

  test('the same request id twice saves one answer and launches once', async () => {
    addPost(b, 'p-same');
    const request = rid();
    const r1 = await send(b, 'p-same', request);
    const r2 = await send(b, 'p-same', request);
    assert.equal(r1.json.ok, true, r1.text);
    assert.equal(r2.json.ok, true, r2.text);
    assert.equal(r2.json.saved, r1.json.saved);
    assert.equal(answersOf(b, 'p-same').length, 1);
    assert.equal(fake.bgFor('p-same').length, 1);
  });

  test('a request id outside [A-Za-z0-9-]{8,64} is refused with 400 and saves nothing', async () => {
    addPost(b, 'p-rid');
    for (const request of ['short', 'has space 12345', 'line\nbreak-12345', 'x'.repeat(65), 12345678]) {
      const r = await json(b.port, '/api/answer', { id: 'p-rid', text: '답', request }, SAME(b.port));
      assert.equal(r.status, 400, String(request));
      assert.ok(r.json.error);
    }
    assert.equal(answersOf(b, 'p-rid').length, 0);
  });

  test('an argument holding % is not passed through cmd.exe: no claude call, a failure note and a failed header', { skip: WIN ? false : 'cmd.exe runs only on Windows' }, async () => {
    addPost(b, 'p-pct%x');
    const before = fake.calls().length;
    const r = await send(b, 'p-pct%x');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, false, r.text);
    assert.equal(fake.calls().length, before);
    assert.ok(r.json.steps.some((s) => s.includes('cmd.exe')), r.text);
    assert.match(header(b, r, '보낸 곳'), /^실패 · /);
  });
});

describe('am-board delivery with hc', { skip: noPython }, () => {
  let b;
  let fake;
  before(async () => {
    fake = makeFakes();
    b = await startBoard({ config: { hc: fake.hc }, env: { PATH: fake.dir } });
  });
  after(async () => {
    await b?.stop();
    fake?.remove();
  });

  test('the writer terminal gets the answer through hc and claude is not called', async () => {
    addPost(b, 'p-hc', { hc: 't1', claude: UUID_A });
    const r = await send(b, 'p-hc');
    assert.equal(r.json.ok, true, r.text);
    assert.equal(r.json.to, 't1');
    assert.equal(r.json.how, '글 쓴 세션');
    const sent = fake.hcCalls().find((c) => c.argv[0] === 'send');
    assert.ok(sent && sent.argv[1] === 't1', JSON.stringify(fake.hcCalls()));
    assert.ok(!/["'%`]/.test(sent.argv[2]));
    assert.deepEqual(fake.calls(), []);
    assert.match(header(b, r, '보낸 곳'), /^완료 · t1 \(글 쓴 세션\) /);
  });
});

describe('am-board writing tool', { skip: noPython }, () => {
  test('new records the Claude session id, and read marks the answer leaving only the lock folder behind', () => {
    const bd = makeBoard();
    try {
      writeFileSync(path.join(bd.home, 'board.json'), JSON.stringify({ port: 8770, roots: [{ path: bd.root, packages: 'AD_Codex_', common: 'Board' }], ascii: { 시험: 'test' } }));
      const draft = path.join(bd.base, 'draft.json');
      writeFileSync(draft, JSON.stringify({ kind: '결과', title: '제목', summary: '요약' }));
      const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', CLAUDE_CODE_SESSION_ID: UUID_A };
      delete env.HC_TERMINAL_ID;
      const tool = path.join(bd.home, 'app', 'board_post.py');
      const made = spawnSync(PY, [tool, 'new', draft, '--pkg', '시험'], { cwd: bd.base, env, encoding: 'utf8' });
      assert.equal(made.status, 0, made.stderr);
      const file = readdirSync(bd.posts).find((f) => f.startsWith('test-'));
      assert.ok(file, readdirSync(bd.posts).join(','));
      const post = JSON.parse(readFileSync(path.join(bd.posts, file), 'utf8'));
      assert.equal(post.session.claude, UUID_A);
      const id = post.id;
      const answers = path.join(bd.root, PKG, '피드백', 'Board', '답');
      mkdirSync(answers, { recursive: true });
      writeFileSync(path.join(answers, `${id}_답.md`), `# 게시판 답\n\n- 글번호: ${id}\n- 보낸 곳: (보내는 중)\n- 읽음:\n\n## 답\n\n- 읽음: 본문의 같은 글자\n`);
      const before = listFiles(bd.base).sort();
      const read = spawnSync(PY, [tool, 'read', id], { cwd: bd.base, env, encoding: 'utf8' });
      assert.equal(read.status, 0, read.stderr);
      const md = readFileSync(path.join(answers, `${id}_답.md`), 'utf8');
      assert.match(md, /^- 읽음: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
      assert.match(md, /^- 읽음: 본문의 같은 글자$/m);
      const locks = path.join(bd.home, 'locks');
      const left = listFiles(bd.base).filter((f) => path.dirname(f) !== locks).sort();
      assert.deepEqual(left, before);
      assert.ok(existsSync(locks));
    } finally {
      rmSync(bd.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  test('deliver.PARENT_SESSION_VARS is the list of auto/scripts/agent-stage.mjs, in the same order', () => {
    const bd = makeBoard();
    try {
      writeFileSync(path.join(bd.home, 'board.json'), JSON.stringify({ port: 8770, roots: [{ path: bd.root }] }));
      const app = path.join(bd.home, 'app');
      const r = spawnSync(PY, ['-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); import deliver; print(json.dumps(deliver.PARENT_SESSION_VARS))', app], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), PARENT_SESSION_VARS);
    } finally {
      rmSync(bd.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
