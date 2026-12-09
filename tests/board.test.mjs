// Run: node --test tests/board.test.mjs
// The am-board server (board/app/server.py) refuses what another web page could send through the browser:
// a wrong Host, a cross-site request, a foreign or null Origin, a non-JSON POST, a body too large or without a length,
// and attachment names or post ids that would reach outside their folders.
// An answer reaches a session in the order of board/app/deliver.py (hc terminal, resumed Claude session, new session),
// tried here with a fake claude and a fake hc first on the server's PATH; the writing tool records the Claude session id.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PARENT_SESSION_VARS } from '../auto/scripts/agent-stage.mjs';
import { defaultFindHc, main as setup, NO_HERDR_NOTES, PARENT_SESSION_VARS as SETUP_VARS, renameWithRetry } from '../board/scripts/board-setup.mjs';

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

// The test runner: server.main with a fake opener that appends each URL to the file named first, and the main options
// given as JSON second (short waits), so no test opens a real browser.
const RUNNER = [
  'import json, sys, server',
  'def opened(url):',
  "    with open(sys.argv[1], 'a', encoding='utf-8') as f:",
  "        f.write(url + '\\n')",
  'server.main(open_url=opened, **json.loads(sys.argv[2]))',
].join('\n');
const MAIN_DEFAULTS = { scan_s: 0.2, heartbeat_s: 1, cooldown_s: 2, grace_s: 0.5 };
const openedFile = (home) => path.join(path.dirname(home), 'opened.txt');

// One start: write board.json with the port (plus the extra config keys) and wait for the line the server prints once it is bound.
function startOnce(home, port, waitMs, config = {}, extraEnv = {}, mainArgs = MAIN_DEFAULTS) {
  writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ port, roots: [{ path: path.join(path.dirname(home), 'root'), packages: 'AD_Codex_', common: 'Board' }], ...config }),
  );
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('HC_') || k === 'CLAUDE_CODE_SESSION_ID') delete env[k];
  Object.assign(env, withPath(env, extraEnv));
  const proc = spawn(PY, ['-c', RUNNER, openedFile(home), JSON.stringify(mainArgs)], { cwd: path.join(home, 'app'), env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const posts = path.join(base, 'root', PKG, 'Board', 'post');
  mkdirSync(posts, { recursive: true });
  mkdirSync(path.join(base, 'root', 'Board'), { recursive: true });
  const post = { id: POST_ID, kind: '질문', time: '2026-12-08 12:00', author: 'AD', session: { hc: '', cwd: '' }, title: '시험 글', summary: '요약', facts: [], images: [], questions: [] };
  writeFileSync(path.join(posts, `${POST_ID}.json`), JSON.stringify(post));
  return { base, home, root: path.join(base, 'root'), posts };
}

// Copies board/app to <tmp>/board/app with a package holding one post, writes board.json (config: extra keys) and starts
// the server (env: extra environment; its PATH goes in front). A start that fails (port taken, no answer within waitMs)
// is retried once on a new port. main: options of server.main over MAIN_DEFAULTS; opened() lists the URLs the fake opener got.
async function startBoard({ config = {}, env = {}, waitMs = 15000, main = {} } = {}) {
  const { base, home, root, posts } = makeBoard();
  const mainArgs = { ...MAIN_DEFAULTS, ...main };
  const stopProc = async (s) => {
    if (s.proc.exitCode === null) s.proc.kill();
    await s.exited;
  };
  let s = await startOnce(home, await freePort(), waitMs, config, env, mainArgs);
  if (!s.ok) {
    await stopProc(s);
    s = await startOnce(home, await freePort(), waitMs, config, env, mainArgs);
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
  const opened = () => (existsSync(openedFile(home)) ? readFileSync(openedFile(home), 'utf8').split(/\r?\n/).filter(Boolean) : []);
  return { base, home, root, posts, port: s.port, stop, opened };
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until fn() is true, checking every 50 ms; false when ms pass first.
async function waitUntil(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}

// Opens /api/events and keeps it open: { status, headers, text(), waitFor(re, ms), ended, close() }.
function events(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false });
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('error', () => {});
      const ended = new Promise((done) => {
        res.on('end', done);
        res.on('close', done);
      });
      resolve({
        status: res.statusCode,
        headers: res.headers,
        text: () => text,
        waitFor: (re, ms = 5000) => waitUntil(() => re.test(text), ms),
        ended,
        close: () => {
          req.destroy();
          return ended;
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// A post file the server sees as changed: its size differs with each n (the same mtime and size would not show).
function writePost(b, id, n = 0) {
  const post = { id, kind: '결과', time: '2026-12-09 09:00', author: 'AD', session: { hc: '', cwd: '' }, title: `글 ${id}`, summary: `요약${'+'.repeat(n)}`, facts: [], images: [], questions: [] };
  writeFileSync(path.join(b.posts, `${id}.json`), JSON.stringify(post));
}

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

  test('/api/info answers only the same origin, and /api/stop refuses another Origin and a text/plain body', async () => {
    const info = await request(b.port, { path: '/api/info', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(info.status, 200, info.text);
    assert.equal(real(info.json.app), real(path.join(b.home, 'app')));
    assert.equal(info.json.port, b.port);
    assert.ok(Number.isInteger(info.json.pid));
    for (const headers of [{ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' }, { Host: `evil.example:${b.port}` }, { 'Sec-Fetch-Site': 'same-site' }]) {
      const r = await request(b.port, { path: '/api/info', headers });
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.ok(!r.text.includes(b.base), JSON.stringify(headers));
    }
    const other = await json(b.port, '/api/stop', {}, { Origin: 'http://evil.example' });
    assert.equal(other.status, 403);
    const plain = await request(b.port, { method: 'POST', path: '/api/stop', body: '{}', headers: { 'Content-Type': 'text/plain', 'Content-Length': '2' } });
    assert.equal(plain.status, 403);
    // still serving after the refused stops
    const again = await request(b.port, { path: '/api/posts' });
    assert.equal(again.status, 200);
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
    const answers = path.join(b.root, PKG, 'Board', 'answer');
    const attDir = path.join(answers, `${POST_ID}_attachments`);
    for (const rel of saved) {
      const f = path.resolve(b.root, rel);
      assert.equal(path.dirname(f), attDir, rel);
      assert.ok(existsSync(f), rel);
    }
    assert.deepEqual(saved.map((rel) => path.basename(rel)), ['attachment.png', 'b.png', '_CON.png', 'same.png', 'SAME_2.png', 'e.png']);
    assert.deepEqual(readdirSync(attDir).sort(), ['_CON.png', 'b.png', 'e.png', 'same.png', 'SAME_2.png', 'attachment.png'].sort());
  });

  test('files outside a root, a reveal outside it and a post id that is a path are refused and write nothing', async () => {
    const before = listFiles(b.base).filter((f) => path.basename(f) !== 'server.log').sort();
    for (const p of ['/files/0/../board/board.json', '/files/0/%2e%2e/board/board.json', '/files/0/..%5Cboard%5Cboard.json']) {
      const r = await request(b.port, { path: p });
      assert.ok([403, 404].includes(r.status), `${p}: ${r.status}`);
      assert.ok(!r.text.includes('"port"'), p);
    }
    const inside = await request(b.port, { path: `/files/0/${encodeURI(`${PKG}/Board/post/${POST_ID}.json`)}` });
    assert.equal(inside.status, 200);
    const reveal = await json(b.port, '/api/reveal', { root: 0, path: '../board/board.json' }, { Origin: `http://127.0.0.1:${b.port}` });
    assert.ok([403, 404].includes(reveal.status), String(reveal.status));
    for (const id of ['../x', '..\\x', `../${PKG}/Board/post/${POST_ID}`]) {
      const r = await json(b.port, '/api/answer', { id, text: 'x', attachments: [{ name: 'a.png', data: 'eA==' }] });
      assert.ok(r.status >= 400, `${id}: ${r.status}`);
      assert.ok(r.json.error, id);
    }
    const afterFiles = listFiles(b.base).filter((f) => path.basename(f) !== 'server.log').sort();
    assert.deepEqual(afterFiles, before);
  });

  test('a post in the old Korean folders shows with its old answer, and a new answer goes to the new folder naming the old post file', async () => {
    const oldId = 'old-20261101-0900';
    const oldDir = path.join(b.root, PKG, '피드백', 'Board');
    mkdirSync(path.join(oldDir, '글'), { recursive: true });
    mkdirSync(path.join(oldDir, '답'), { recursive: true });
    writeFileSync(path.join(oldDir, '글', `${oldId}.json`), JSON.stringify({ id: oldId, kind: '질문', time: '2026-11-01 09:00', author: 'AD', session: { hc: '', cwd: '' }, title: '옛 글', summary: '요약', facts: [], images: [], questions: [] }));
    const oldAnswer = path.join(oldDir, '답', `${oldId}_답.md`);
    const oldText = `# 게시판 답 — 옛 글\n\n- 글번호: ${oldId}\n- 답한 시각: 2026-11-01 10:00 오너\n- 보낸 곳: 완료 · t1 (글 쓴 세션)\n- 읽음:\n\n## 답\n\n옛 답\n`;
    writeFileSync(oldAnswer, oldText);
    const shown = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(shown.status, 200, shown.text);
    const before = shown.json.posts.find((p) => p.id === oldId);
    assert.ok(before, shown.text);
    assert.equal(before.answers.length, 1);
    const r = await json(b.port, '/api/answer', { id: oldId, text: '새 답' }, SAME(b.port));
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.saved, `${PKG}/Board/answer/${oldId}_answer_2.md`);
    assert.equal(header(b, r, '글'), `${PKG}/피드백/Board/글/${oldId}.json`);
    assert.equal(readFileSync(oldAnswer, 'utf8'), oldText);
    const later = await request(b.port, { path: '/api/posts', headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(later.json.posts.find((p) => p.id === oldId).answers.length, 2);
  });

  test('Korean attachment names are saved under ASCII names, and every new file path past the package name is ASCII', async () => {
    const id = 'pkg-20261208-1300';
    addPost(b, id);
    const before = new Set(listFiles(b.base));
    const data = Buffer.from('x').toString('base64');
    const r = await json(
      b.port,
      '/api/answer',
      { id, text: '답', attachments: ['스샷.png', '첨부_공통_x_메모_01.png'].map((name) => ({ slot: 'memo', name, data })) },
      SAME(b.port),
    );
    assert.equal(r.status, 200, r.text);
    const md = readFileSync(path.join(b.root, r.json.saved), 'utf8');
    const saved = [...md.matchAll(/`([^`]+)`/g)].map((m) => path.basename(m[1]));
    assert.equal(saved.length, 2, md);
    assert.equal(saved[0], 'attachment.png');
    assert.match(saved[1], /^[0-9A-Za-z._-]+$/);
    const made = listFiles(b.base).filter((f) => !before.has(f));
    assert.ok(made.length >= 3, made.join('\n'));
    for (const f of made) {
      const rel = path.relative(b.base, f).split(PKG).join('');
      assert.match(rel, /^[\x20-\x7e]+$/, rel);
    }
  });
});

// ───────── post folder watch, /api/events and opening the board (each test runs its own server) ─────────
describe('am-board auto open', { skip: noPython }, () => {
  const NEW_ID = 'pkg-20261209-0900';
  const URL_OF = (b) => `http://127.0.0.1:${b.port}/`;

  test('starting opens nothing; a new, changed or deleted post opens the board once per cooldown when no page is open', async () => {
    const b = await startBoard({ main: { cooldown_s: 3 } });
    try {
      await sleep(1000);
      assert.deepEqual(b.opened(), []);
      writePost(b, NEW_ID);
      assert.ok(await waitUntil(() => b.opened().length >= 1), 'the new post opened nothing');
      assert.deepEqual(b.opened(), [URL_OF(b)]);
      writePost(b, NEW_ID, 1);
      await sleep(1500);
      assert.equal(b.opened().length, 1, 'a change within the cooldown opened again');
      await sleep(2000);
      writePost(b, NEW_ID, 2);
      assert.ok(await waitUntil(() => b.opened().length >= 2), 'a change after the cooldown opened nothing');
      await sleep(3200);
      unlinkSync(path.join(b.posts, `${NEW_ID}.json`)); // rmSync of Node 24 crashes on a Hangul path on Windows
      assert.ok(await waitUntil(() => b.opened().length >= 3), 'deleting the post opened nothing');
      assert.deepEqual(b.opened(), [URL_OF(b), URL_OF(b), URL_OF(b)]);
      assert.match(readFileSync(path.join(b.home, 'server.log'), 'utf8'), /자동 열기 http/);
    } finally {
      await b.stop();
    }
  });

  test('an open stream gets "changed" with a data line and pings, and the board is not opened', async () => {
    const b = await startBoard();
    let s;
    try {
      s = await events(b.port, { 'Sec-Fetch-Site': 'same-origin' });
      assert.equal(s.status, 200);
      assert.match(s.headers['content-type'], /^text\/event-stream/);
      assert.equal(s.headers['cache-control'], 'no-store');
      await sleep(300);
      writePost(b, POST_ID, 3);
      assert.ok(await s.waitFor(/event: changed\ndata: /), s.text());
      assert.ok(await s.waitFor(/^: ping$/m, 3000), s.text());
      await sleep(500);
      assert.deepEqual(b.opened(), []);
    } finally {
      await s?.close();
      await b.stop();
    }
  });

  test('/api/events refuses a cross-site request and another Host with a JSON reason', async () => {
    const b = await startBoard();
    try {
      const cross = await request(b.port, { path: '/api/events', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } });
      assert.equal(cross.status, 403);
      assert.ok(cross.json?.error, cross.text);
      const host = await request(b.port, { path: '/api/events', headers: { Host: `evil.example:${b.port}` } });
      assert.equal(host.status, 403);
      assert.ok(host.json?.error, host.text);
    } finally {
      await b.stop();
    }
  });

  test('a change right after the last stream closes waits for the grace time, then opens once', async () => {
    const b = await startBoard({ main: { grace_s: 3 } });
    try {
      const s = await events(b.port);
      await sleep(300);
      await s.close();
      await sleep(200);
      writePost(b, NEW_ID);
      await sleep(1000);
      assert.deepEqual(b.opened(), [], 'opened within the grace time');
      assert.ok(await waitUntil(() => b.opened().length >= 1, 8000), 'nothing opened after the grace time');
      await sleep(500);
      assert.deepEqual(b.opened(), [URL_OF(b)]);
    } finally {
      await b.stop();
    }
  });

  test('a file in the answer folder neither opens the board nor tells a stream', async () => {
    const b = await startBoard();
    let s;
    try {
      const answers = path.join(b.root, PKG, 'Board', 'answer');
      mkdirSync(answers, { recursive: true });
      writeFileSync(path.join(answers, `${POST_ID}_answer.md`), '답');
      await sleep(1500);
      assert.deepEqual(b.opened(), []);
      s = await events(b.port);
      await sleep(300);
      writeFileSync(path.join(answers, `${POST_ID}_answer_2.md`), '답 둘');
      await sleep(1500);
      assert.ok(!s.text().includes('changed'), s.text());
      assert.deepEqual(b.opened(), []);
    } finally {
      await s?.close();
      await b.stop();
    }
  });

  test('a window that never connects pauses opening until a stream attaches; stopping ends open streams and answers new ones with an ending 200 stream', async () => {
    const b = await startBoard({ main: { connect_s: 1, cooldown_s: 0.5 } });
    try {
      writePost(b, NEW_ID);
      assert.ok(await waitUntil(() => b.opened().length >= 1), 'the first change opened nothing');
      await sleep(2000);
      writePost(b, NEW_ID, 1);
      await sleep(1500);
      assert.equal(b.opened().length, 1, 'opened again while paused');
      assert.match(readFileSync(path.join(b.home, 'server.log'), 'utf8'), /자동 열기 멈춤/);
      const s = await events(b.port);
      await sleep(300);
      await s.close();
      await sleep(900);
      writePost(b, NEW_ID, 2);
      assert.ok(await waitUntil(() => b.opened().length >= 2), 'a stream attached but opening stayed paused');
      const open = await events(b.port);
      await sleep(300);
      const stop = await json(b.port, '/api/stop', {}, SAME(b.port));
      assert.equal(stop.status, 200, stop.text);
      const closed = await Promise.race([open.ended.then(() => true), sleep(3000).then(() => false)]);
      assert.ok(closed, 'the open stream did not end after stop');
      let late = null;
      try {
        late = await events(b.port);
      } catch {}
      if (late) {
        assert.equal(late.status, 200);
        assert.match(late.headers['content-type'], /^text\/event-stream/);
        const ended = await Promise.race([late.ended.then(() => true), sleep(3000).then(() => false)]);
        assert.ok(ended, 'a stream opened while stopping did not end');
      }
    } finally {
      await b.stop();
    }
  });

  test('with autoOpen false nothing is opened, but an open stream still gets "changed"', async () => {
    const b = await startBoard({ config: { autoOpen: false } });
    let s;
    try {
      writePost(b, NEW_ID);
      await sleep(1500);
      assert.deepEqual(b.opened(), []);
      s = await events(b.port);
      await sleep(300);
      writePost(b, NEW_ID, 1);
      assert.ok(await s.waitFor(/event: changed/), s.text());
      assert.deepEqual(b.opened(), []);
    } finally {
      await s?.close();
      await b.stop();
    }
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
  const d = path.join(b.root, PKG, 'Board', 'answer');
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith(`${id}_answer`)) : [];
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
      const answers = path.join(bd.root, PKG, 'Board', 'answer');
      mkdirSync(answers, { recursive: true });
      writeFileSync(path.join(answers, `${id}_answer.md`), `# 게시판 답\n\n- 글번호: ${id}\n- 보낸 곳: (보내는 중)\n- 읽음:\n\n## 답\n\n- 읽음: 본문의 같은 글자\n`);
      const before = listFiles(bd.base).sort();
      const read = spawnSync(PY, [tool, 'read', id], { cwd: bd.base, env, encoding: 'utf8' });
      assert.equal(read.status, 0, read.stderr);
      const md = readFileSync(path.join(answers, `${id}_answer.md`), 'utf8');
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

  test('list shows an unread answer in the old Korean folders, and read marks it in place without making the new folder', () => {
    const bd = makeBoard();
    try {
      writeFileSync(path.join(bd.home, 'board.json'), JSON.stringify({ port: 8770, roots: [{ path: bd.root, packages: 'AD_Codex_', common: 'Board' }], ascii: { 시험: 'test' } }));
      const id = 'old-20261101-0900';
      const oldDir = path.join(bd.root, PKG, '피드백', 'Board');
      mkdirSync(path.join(oldDir, '글'), { recursive: true });
      mkdirSync(path.join(oldDir, '답'), { recursive: true });
      writeFileSync(path.join(oldDir, '글', `${id}.json`), JSON.stringify({ id, kind: '질문', time: '2026-11-01 09:00', author: 'AD', session: { hc: '', cwd: '' }, title: '옛 글', summary: '요약', facts: [], images: [], questions: [] }));
      const oldAnswer = path.join(oldDir, '답', `${id}_답.md`);
      writeFileSync(oldAnswer, `# 게시판 답\n\n- 글번호: ${id}\n- 보낸 곳: 완료\n- 읽음:\n\n## 답\n\n옛 답\n`);
      const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
      delete env.HC_TERMINAL_ID;
      const tool = path.join(bd.home, 'app', 'board_post.py');
      const list = spawnSync(PY, [tool, 'list', '--pkg', '시험'], { cwd: bd.base, env, encoding: 'utf8' });
      assert.equal(list.status, 0, list.stderr);
      assert.match(list.stdout, /\[안 읽은 답\] .*old-20261101-0900/);
      assert.ok(list.stdout.includes(`${id}_답.md`), list.stdout);
      const read = spawnSync(PY, [tool, 'read', id], { cwd: bd.base, env, encoding: 'utf8' });
      assert.equal(read.status, 0, read.stderr);
      assert.match(readFileSync(oldAnswer, 'utf8'), /^- 읽음: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
      assert.ok(!existsSync(path.join(bd.root, PKG, 'Board', 'answer')));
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

// ───────── setup script (board/scripts/board-setup.mjs) ─────────
// Each case gets its own config folder (made here, as a real one would exist) and calls main with env, out and err.
const PLUGIN_JSON = path.join(REPO, 'board', '.claude-plugin', 'plugin.json');
const PLUGIN_VERSION = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8')).version;

function makeSetup() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'am-board-setup-'));
  const cfgDir = path.join(base, 'cfg');
  mkdirSync(cfgDir);
  const root = path.join(base, 'root');
  mkdirSync(path.join(root, PKG, 'Board', 'post'), { recursive: true });
  // the source app with a __pycache__ that install must leave out
  const src = path.join(base, 'src', 'app');
  cpSync(APP, src, { recursive: true, filter: (s) => path.basename(s) !== '__pycache__' });
  mkdirSync(path.join(src, '__pycache__'));
  writeFileSync(path.join(src, '__pycache__', 'x.pyc'), 'x');
  const home = path.join(cfgDir, 'am', 'board');
  const env = { CLAUDE_CONFIG_DIR: cfgDir };
  const calls = { spawn: [] };
  // install writes this folder as roots when there are none, so no test makes am-board in the real home
  const defaultRoot = path.join(base, 'default-root');
  const run = async (args, extra = {}) => {
    let out = '';
    let err = '';
    const code = await setup(args, {
      env,
      defaultRoot,
      out: (s) => (out += s),
      err: (s) => (err += s),
      appSource: src,
      pluginJson: PLUGIN_JSON,
      startupDir: null,
      regQuery: () => null,
      findPython: () => null,
      // install looks for Herdr's hc when the settings have none; no test looks at this PC's PATH unless it says so
      findHc: () => null,
      spawnDetached: (...a) => calls.spawn.push(a),
      probeMs: 1000,
      ...extra,
    });
    return { code, out, err };
  };
  const remove = () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return { base, cfgDir, root, src, home, app: path.join(home, 'app'), env, run, calls, remove, defaultRoot, cfgFile: path.join(home, 'board.json') };
}

const swapLeft = (home) => readdirSync(home).filter((n) => /^app\.(old|new)-/.test(n));
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

// A Node server on a free port standing in for a board server: `info` answers /api/info (null: 404), /ping.js answers
// like an old board; /api/stop records its headers, removes server.pid (when given) and closes.
async function fakeServer({ info = null, pidFile = null } = {}) {
  const port = await freePort();
  const stops = [];
  const srv = http.createServer((req, res) => {
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(body);
    };
    if (req.url === '/api/info' && info) return send(200, JSON.stringify({ ...info, port }));
    if (req.url.startsWith('/ping.js')) return send(200, 'window.BOARD_UP = 1;', 'application/javascript');
    if (req.method === 'POST' && req.url === '/api/stop' && info) {
      stops.push(req.headers);
      req.resume();
      return req.on('end', () => {
        send(200, '{"ok": true}');
        if (pidFile) rmSync(pidFile, { force: true });
        srv.close();
        srv.closeAllConnections?.();
      });
    }
    send(404, '{}');
  });
  await new Promise((resolve) => srv.listen(port, '127.0.0.1', resolve));
  return { port, stops, close: () => new Promise((resolve) => (srv.listening ? srv.close(() => resolve()) : resolve())) };
}

// The page's inline script compiles, and it listens to the event the server sends (server.py writes "event: changed").
describe('am-board page', () => {
  test('board.html has one inline script that compiles and listens to "changed" on /api/events', () => {
    const html = readFileSync(path.join(APP, 'board.html'), 'utf8');
    const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(blocks.length, 1);
    const src = blocks[0];
    assert.doesNotThrow(() => new vm.Script(src, { filename: 'board.html' }));
    assert.ok(src.includes("new EventSource('/api/events')"));
    assert.ok(src.includes("addEventListener('changed'"));
    assert.ok(readFileSync(path.join(APP, 'server.py'), 'utf8').includes('event: changed\\n'));
  });
});

describe('am-board setup script without Python', () => {
  test('install copies the app without __pycache__, stamps the plugin version and the set port, and a second install restores the app but keeps the settings beside it', async () => {
    const s = makeSetup();
    try {
      const port = await freePort();
      assert.equal((await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root }])])).code, 0);
      assert.equal((await s.run(['config', 'set', 'port', String(port)])).code, 0);
      const r = await s.run(['install']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /설치함/);
      assert.ok(existsSync(path.join(s.app, 'server.py')));
      assert.ok(!existsSync(path.join(s.app, '__pycache__')));
      assert.equal(readJson(path.join(s.app, 'install.json')).version, PLUGIN_VERSION);
      const html = readFileSync(path.join(s.app, 'board.html'), 'utf8');
      assert.ok(html.includes(`const BOARD_URL = 'http://127.0.0.1:${port}/';`));
      assert.ok(!html.includes("127.0.0.1:8770/'") || port === 8770);
      // the source keeps its own line
      assert.ok(readFileSync(path.join(s.src, 'board.html'), 'utf8').includes("const BOARD_URL = 'http://127.0.0.1:8770/';"));
      writeFileSync(path.join(s.app, 'server.py'), 'broken');
      mkdirSync(path.join(s.home, 'sessions'));
      writeFileSync(path.join(s.home, 'sessions', 'a.json'), '{}');
      mkdirSync(path.join(s.home, 'locks'));
      writeFileSync(path.join(s.home, 'locks', 'b.lock'), '');
      const cfgBefore = readFileSync(s.cfgFile, 'utf8');
      const again = await s.run(['install']);
      assert.equal(again.code, 0, again.err);
      assert.equal(readFileSync(path.join(s.app, 'server.py'), 'utf8'), readFileSync(path.join(s.src, 'server.py'), 'utf8'));
      assert.equal(readFileSync(s.cfgFile, 'utf8'), cfgBefore);
      assert.ok(existsSync(path.join(s.home, 'sessions', 'a.json')) && existsSync(path.join(s.home, 'locks', 'b.lock')));
      assert.deepEqual(swapLeft(s.home), []);
      const st = await s.run(['status']);
      assert.match(st.out, new RegExp(`버전 ${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
      assert.match(st.out, /서버: 꺼짐/);
    } finally {
      s.remove();
    }
  });

  test('install without settings makes the default folder and writes it as roots, a second install keeps it, and status names the default first', async () => {
    const s = makeSetup();
    try {
      const st = await s.run(['status']);
      assert.ok(st.out.includes(`install 하면 기본 폴더 ${s.defaultRoot}`), st.out);
      const r = await s.run(['install']);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`기본 게시판 폴더: ${s.defaultRoot}`), r.out);
      assert.ok(statSync(s.defaultRoot).isDirectory());
      assert.deepEqual(readJson(s.cfgFile), { roots: [{ path: s.defaultRoot }] });
      const before = readFileSync(s.cfgFile, 'utf8');
      const again = await s.run(['install']);
      assert.equal(again.code, 0, again.err);
      assert.ok(!again.out.includes('기본 게시판 폴더'), again.out);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
      // settings without roots get the default, and their other keys stay
      writeFileSync(s.cfgFile, JSON.stringify({ _note: '메모', port: 9123 }));
      const st2 = await s.run(['status']);
      assert.match(st2.out, /roots 없음 — install 하면 기본 폴더/);
      assert.equal((await s.run(['install'])).code, 0);
      assert.deepEqual(readJson(s.cfgFile), { _note: '메모', port: 9123, roots: [{ path: s.defaultRoot }] });
    } finally {
      s.remove();
    }
  });

  test('install keeps roots already set with the other keys and makes no default folder', async () => {
    const s = makeSetup();
    try {
      assert.equal((await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root, packages: 'AD_Codex_' }])])).code, 0);
      assert.equal((await s.run(['config', 'set', 'labels', '{"시험":"시험탭"}'])).code, 0);
      const before = readFileSync(s.cfgFile, 'utf8');
      const r = await s.run(['install']);
      assert.equal(r.code, 0, r.err);
      assert.ok(!r.out.includes('기본 게시판 폴더'), r.out);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
      assert.ok(!existsSync(s.defaultRoot));
    } finally {
      s.remove();
    }
  });

  test('a default folder that cannot be made leaves the app installed, writes no roots and exits 1', async () => {
    const s = makeSetup();
    try {
      // a file where the default folder's parent should be
      const blocker = path.join(s.base, 'blocker');
      writeFileSync(blocker, 'x');
      const r = await s.run(['install'], { defaultRoot: path.join(blocker, 'am-board') });
      assert.equal(r.code, 1);
      assert.match(r.err, /앱은 설치됨/);
      assert.ok(existsSync(path.join(s.app, 'server.py')));
      assert.ok(!existsSync(s.cfgFile));
    } finally {
      s.remove();
    }
  });

  test('a config folder that does not exist is not made by install or config set', async () => {
    const s = makeSetup();
    try {
      rmSync(s.cfgDir, { recursive: true, force: true });
      const none = await s.run(['install']);
      assert.equal(none.code, 1);
      assert.ok(!existsSync(s.cfgDir));
      assert.ok(!existsSync(s.defaultRoot));
      const set = await s.run(['config', 'set', 'port', '9000']);
      assert.equal(set.code, 1);
      assert.ok(!existsSync(s.cfgDir));
    } finally {
      s.remove();
    }
  });

  test('a failed swap leaves the old app as it was and no app.new- folder', async () => {
    const s = makeSetup();
    try {
      assert.equal((await s.run(['install'])).code, 0);
      writeFileSync(path.join(s.app, 'marker.txt'), 'old');
      const rename = (from, to) => (path.basename(from).startsWith('app.new-') && to === s.app ? 'EPERM (test)' : renameWithRetry(from, to));
      const r = await s.run(['install'], { rename });
      assert.equal(r.code, 1);
      assert.match(r.err, /그대로/);
      assert.equal(readFileSync(path.join(s.app, 'marker.txt'), 'utf8'), 'old');
      assert.deepEqual(swapLeft(s.home), []);
    } finally {
      s.remove();
    }
  });

  test('a running board server of this folder blocks install, shows in status and is stopped through /api/stop with same-origin headers', async () => {
    const s = makeSetup();
    let f;
    try {
      assert.equal((await s.run(['install'])).code, 0);
      writeFileSync(path.join(s.app, 'marker.txt'), 'kept');
      const pidFile = path.join(s.home, 'server.pid');
      f = await fakeServer({ info: { app: s.app, version: PLUGIN_VERSION, pid: 4321 }, pidFile });
      writeFileSync(pidFile, JSON.stringify({ pid: 4321, port: f.port, app: s.app }));
      const blocked = await s.run(['install']);
      assert.equal(blocked.code, 1);
      assert.match(blocked.err, /stop/);
      assert.equal(readFileSync(path.join(s.app, 'marker.txt'), 'utf8'), 'kept');
      assert.deepEqual(swapLeft(s.home), []);
      const st = await s.run(['status']);
      assert.ok(st.out.includes(`켜짐 http://127.0.0.1:${f.port}`), st.out);
      const stop = await s.run(['stop'], { pollMs: 50, stopWaitMs: 5000 });
      assert.equal(stop.code, 0, stop.err);
      assert.equal(f.stops.length, 1);
      const h = f.stops[0];
      assert.equal(h.origin, `http://127.0.0.1:${f.port}`);
      assert.equal(h.host, `127.0.0.1:${f.port}`);
      assert.match(h['content-type'], /^application\/json/);
      assert.ok(!existsSync(pidFile));
      // stopped already: a pid file left over is removed and nothing is sent
      writeFileSync(pidFile, JSON.stringify({ pid: 4321, port: f.port }));
      const again = await s.run(['stop']);
      assert.equal(again.code, 0);
      assert.match(again.out, /꺼져 있음/);
      assert.ok(!existsSync(pidFile));
    } finally {
      await f?.close();
      s.remove();
    }
  });

  test('a port held by an old board server (only /ping.js answers) is reported by status and start, and start runs nothing', async () => {
    const s = makeSetup();
    let f;
    try {
      f = await fakeServer();
      assert.equal((await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root }])])).code, 0);
      assert.equal((await s.run(['config', 'set', 'port', String(f.port)])).code, 0);
      assert.equal((await s.run(['install'])).code, 0);
      const st = await s.run(['status']);
      assert.match(st.out, new RegExp(`옛\\(또는 다른\\) 게시판 서버가 포트 ${f.port}`));
      const r = await s.run(['start'], { findPython: () => process.execPath });
      assert.equal(r.code, 1);
      assert.match(r.err, /옛\(또는 다른\) 게시판 서버/);
      assert.deepEqual(s.calls.spawn, []);
    } finally {
      await f?.close();
      s.remove();
    }
  });

  test('install names an old link registration and a startup item that start another board, and removes neither', async () => {
    const s = makeSetup();
    try {
      const startup = path.join(s.base, 'Startup');
      mkdirSync(startup);
      const old = path.join(s.base, 'old', 'board_start.pyw');
      writeFileSync(path.join(startup, 'board.cmd'), `@start "" pythonw "${old}"\r\n`);
      writeFileSync(path.join(startup, 'other.cmd'), '@echo other\r\n');
      const reg = `"pythonw.exe" "${old}" "%1"`;
      const r = await s.run(['install'], { startupDir: startup, regQuery: () => reg });
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(reg), r.out);
      assert.match(r.out, /board\.cmd/);
      assert.ok(!r.out.includes('other.cmd'));
      assert.deepEqual(readdirSync(startup).sort(), ['board.cmd', 'other.cmd']);
      // an item that already points at the new app is not named
      writeFileSync(path.join(startup, 'board.cmd'), `@start "" pythonw "${path.join(s.app, 'board_start.pyw')}"\r\n`);
      const again = await s.run(['install'], { startupDir: startup, regQuery: () => `"pythonw.exe" "${path.join(s.app, 'board_start.pyw')}" "%1"` });
      assert.equal(again.code, 0, again.err);
      assert.ok(!again.out.includes('board.cmd') && !again.out.includes('옛 adboard'), again.out);
    } finally {
      s.remove();
    }
  });

  test('config set and show store checked values and keep notes; bad values, unknown keys and a broken file are refused', async () => {
    const s = makeSetup();
    try {
      mkdirSync(s.home, { recursive: true });
      writeFileSync(s.cfgFile, `\uFEFF${JSON.stringify({ _note: '메모' })}`);
      for (const [k, v] of [['roots', JSON.stringify([{ path: s.root, packages: 'AD_Codex_', common: 'Board' }])], ['port', '9123'], ['launchArgs', '["--permission-mode","acceptEdits"]'], ['python', process.execPath], ['labels', '{"시험":"시험탭"}'], ['order', '["시험탭"]'], ['ascii', '{"시험탭":"test-1"}']]) {
        const r = await s.run(['config', 'set', k, v]);
        assert.equal(r.code, 0, `${k}: ${r.err}`);
      }
      const port = await s.run(['config', 'set', 'port', '9124']);
      assert.match(port.out, /install/);
      const data = readJson(s.cfgFile);
      assert.equal(readFileSync(s.cfgFile, 'utf8').charCodeAt(0), '{'.charCodeAt(0));
      assert.equal(data._note, '메모');
      assert.equal(data.port, 9124);
      assert.deepEqual(data.launchArgs, ['--permission-mode', 'acceptEdits']);
      assert.equal(data.python, process.execPath);
      const show = await s.run(['config', 'show']);
      assert.equal(show.code, 0);
      assert.ok(show.out.includes('"port": 9124'));
      const before = readFileSync(s.cfgFile, 'utf8');
      const bad = [
        ['port', '0'],
        ['port', 'abc'],
        ['port', '"9000"'],
        ['nope', '1'],
        ['launchArgs', '["a%b"]'],
        ['launchArgs', '["claude","--x"]'],
        ['launchArgs', '["C:/tools/Claude.EXE"]'],
        ['launchArgs', '["ends\\\\"]'],
        ['roots', JSON.stringify([{ path: path.join(s.base, 'nowhere') }])],
        ['roots', JSON.stringify([{ path: 'relative/dir' }])],
        ['roots', '[]'],
        ['roots', JSON.stringify([{ path: s.root, packages: 'a/b' }])],
        ['hc', 'relative.exe'],
        ['hc', path.join(s.base, 'missing.exe')],
        ['ascii', '{"x":"no space"}'],
      ];
      for (const [k, v] of bad) {
        const r = await s.run(['config', 'set', k, v]);
        assert.equal(r.code, 1, `${k} ${v}: ${r.out}`);
        assert.ok(r.err.trim(), `${k} ${v}`);
      }
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
      const unset = await s.run(['config', 'unset', 'order']);
      assert.equal(unset.code, 0, unset.err);
      assert.ok(!('order' in readJson(s.cfgFile)));
      assert.equal((await s.run(['config', 'set'])).code, 2);
      writeFileSync(s.cfgFile, '{ broken');
      const broken = await s.run(['config', 'set', 'port', '9000']);
      assert.equal(broken.code, 1);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), '{ broken');
      writeFileSync(s.cfgFile, JSON.stringify({ port: 9000, extra: 1 }));
      assert.equal((await s.run(['config', 'show'])).code, 1);
    } finally {
      s.remove();
    }
  });

  test('a lock held by another writer makes config set fail after a short wait', async () => {
    const s = makeSetup();
    try {
      mkdirSync(s.home, { recursive: true });
      writeFileSync(`${s.cfgFile}.lock`, 'someone');
      const r = await s.run(['config', 'set', 'port', '9000'], { lock: { waitMs: 200 } });
      assert.equal(r.code, 1);
      assert.match(r.err, /잠금/);
      assert.ok(!existsSync(s.cfgFile));
      assert.equal(readFileSync(`${s.cfgFile}.lock`, 'utf8'), 'someone');
    } finally {
      s.remove();
    }
  });

  test('config import turns launch into launchArgs, names the keys it leaves, refuses to overwrite without --replace and keeps the other keys with it', async () => {
    const s = makeSetup();
    try {
      const oldFile = path.join(s.base, 'old-board.json');
      writeFileSync(oldFile, `\uFEFF${JSON.stringify({ port: 9200, roots: [{ path: s.root }], launch: ['claude', '--permission-mode', 'acceptEdits'], labels: { a: 'b' }, theme: 'dark' })}`);
      const r = await s.run(['config', 'import', oldFile]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /옮기지 않은 키: theme/);
      const data = readJson(s.cfgFile);
      assert.deepEqual(data.launchArgs, ['--permission-mode', 'acceptEdits']);
      assert.equal(data.port, 9200);
      assert.ok(!('launch' in data) && !('theme' in data));
      const refused = await s.run(['config', 'import', oldFile]);
      assert.equal(refused.code, 1);
      assert.match(refused.err, /--replace/);
      await s.run(['config', 'set', 'ascii', '{"b":"bee"}']);
      writeFileSync(oldFile, JSON.stringify({ port: 9300, roots: [{ path: s.root }] }));
      const replaced = await s.run(['config', 'import', oldFile, '--replace']);
      assert.equal(replaced.code, 0, replaced.err);
      const after2 = readJson(s.cfgFile);
      assert.equal(after2.port, 9300);
      assert.deepEqual(after2.ascii, { b: 'bee' });
      assert.deepEqual(after2.launchArgs, ['--permission-mode', 'acceptEdits']);
      // a key that fails its check writes nothing
      const before = readFileSync(s.cfgFile, 'utf8');
      writeFileSync(oldFile, JSON.stringify({ port: 1, roots: [{ path: s.root }] }));
      const bad = await s.run(['config', 'import', oldFile, '--replace']);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /port/);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
    } finally {
      s.remove();
    }
  });

  test('autoOpen takes only true or false, and set, unset and import of it say the server must be stopped and started', async () => {
    const s = makeSetup();
    const NOTE = 'autoOpen 을 바꿨음 — 서버를 끄고(stop) 켜야(start) 반영됨';
    try {
      const set = await s.run(['config', 'set', 'autoOpen', 'false']);
      assert.equal(set.code, 0, set.err);
      assert.equal(readJson(s.cfgFile).autoOpen, false);
      assert.ok(set.out.includes(NOTE), set.out);
      for (const v of ['"yes"', '1']) {
        const bad = await s.run(['config', 'set', 'autoOpen', v]);
        assert.equal(bad.code, 1, v);
        assert.match(bad.err, /true 또는 false/, v);
      }
      assert.equal(readJson(s.cfgFile).autoOpen, false);
      const unset = await s.run(['config', 'unset', 'autoOpen']);
      assert.equal(unset.code, 0, unset.err);
      assert.ok(!('autoOpen' in readJson(s.cfgFile)));
      assert.ok(unset.out.includes(NOTE), unset.out);
      const none = await s.run(['config', 'unset', 'autoOpen']);
      assert.equal(none.code, 0, none.err);
      assert.ok(!none.out.includes(NOTE), none.out);
      const oldFile = path.join(s.base, 'old-board.json');
      writeFileSync(oldFile, JSON.stringify({ roots: [{ path: s.root }], autoOpen: false }));
      const imported = await s.run(['config', 'import', oldFile, '--replace']);
      assert.equal(imported.code, 0, imported.err);
      assert.equal(readJson(s.cfgFile).autoOpen, false);
      assert.ok(imported.out.includes(NOTE), imported.out);
    } finally {
      s.remove();
    }
  });

  test('config set roots takes a common folder name of ASCII letters, digits, . _ - only, with a letter or digit', async () => {
    const s = makeSetup();
    try {
      assert.equal((await s.run(['config', 'set', 'port', '9000'])).code, 0);
      const before = readFileSync(s.cfgFile, 'utf8');
      for (const common of ['공통', '..', 'a b']) {
        const r = await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root, common }])]);
        assert.equal(r.code, 1, `${common}: ${r.out}`);
        assert.match(r.err, /config set roots/, common);
        assert.equal(readFileSync(s.cfgFile, 'utf8'), before, common);
      }
      const ok = await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root, common: 'Board_2.x-y' }])]);
      assert.equal(ok.code, 0, ok.err);
      assert.equal(readJson(s.cfgFile).roots[0].common, 'Board_2.x-y');
    } finally {
      s.remove();
    }
  });

  test('a stored Hangul common is shown by config show (exit 1), blocks install, start and other writes, and config set roots fixes it keeping the other keys', async () => {
    const s = makeSetup();
    try {
      mkdirSync(s.home, { recursive: true });
      writeFileSync(s.cfgFile, JSON.stringify({ _note: '메모', port: 9000, roots: [{ path: s.root, common: '공통' }] }));
      const show = await s.run(['config', 'show']);
      assert.equal(show.code, 1);
      assert.ok(show.out.includes('"공통"') && show.out.includes('"port": 9000'), show.out);
      assert.match(show.err, /common/);
      const install = await s.run(['install']);
      assert.equal(install.code, 1);
      assert.ok(!existsSync(s.app));
      const start = await s.run(['start'], { findPython: () => process.execPath });
      assert.equal(start.code, 1);
      assert.ok(!existsSync(s.app));
      assert.deepEqual(s.calls.spawn, []);
      const before = readFileSync(s.cfgFile, 'utf8');
      const port = await s.run(['config', 'set', 'port', '9001']);
      assert.equal(port.code, 1);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
      const fixed = await s.run(['config', 'set', 'roots', JSON.stringify([{ path: s.root, common: 'Board' }])]);
      assert.equal(fixed.code, 0, fixed.err);
      assert.deepEqual(readJson(s.cfgFile), { _note: '메모', port: 9000, roots: [{ path: s.root, common: 'Board' }] });
      assert.equal((await s.run(['config', 'show'])).code, 0);
    } finally {
      s.remove();
    }
  });

  test('a stored Hangul common can be unset or replaced by config import, and an import holding one is refused', async () => {
    const s = makeSetup();
    try {
      mkdirSync(s.home, { recursive: true });
      const bad = JSON.stringify({ port: 9000, roots: [{ path: s.root, common: '공통' }] });
      writeFileSync(s.cfgFile, bad);
      const unset = await s.run(['config', 'unset', 'roots']);
      assert.equal(unset.code, 0, unset.err);
      assert.deepEqual(readJson(s.cfgFile), { port: 9000 });
      writeFileSync(s.cfgFile, bad);
      const oldFile = path.join(s.base, 'old-board.json');
      writeFileSync(oldFile, JSON.stringify({ roots: [{ path: s.root, common: 'Board' }] }));
      const imported = await s.run(['config', 'import', oldFile, '--replace']);
      assert.equal(imported.code, 0, imported.err);
      assert.deepEqual(readJson(s.cfgFile), { port: 9000, roots: [{ path: s.root, common: 'Board' }] });
      const before = readFileSync(s.cfgFile, 'utf8');
      writeFileSync(oldFile, JSON.stringify({ roots: [{ path: s.root, common: '공통' }] }));
      const refused = await s.run(['config', 'import', oldFile, '--replace']);
      assert.equal(refused.code, 1);
      assert.match(refused.err, /common/);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
    } finally {
      s.remove();
    }
  });

  const herdrNotes = (out) => out.split('\n').filter((l) => l.startsWith('Herdr 없이 쓸 때: '));

  test('install writes the hc it finds and Herdr confirms, says so, and a second install leaves it', async () => {
    const s = makeSetup();
    try {
      const hc = path.join(s.base, WIN ? 'hc.cmd' : 'hc');
      writeFileSync(hc, 'x');
      const probes = [];
      const opts = { findHc: () => hc, probeHc: (file, o) => (probes.push({ file, o }), { ok: true }), hcProbeMs: 1234 };
      const r = await s.run(['install'], opts);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`Herdr(hc) 를 찾아 hc 로 적음: ${hc}`), r.out);
      assert.deepEqual(herdrNotes(r.out), []);
      assert.equal(readJson(s.cfgFile).hc, hc);
      assert.equal(probes.length, 1);
      assert.equal(probes[0].file, hc);
      assert.equal(probes[0].o.timeoutMs, 1234);
      const before = readFileSync(s.cfgFile, 'utf8');
      const again = await s.run(['install'], opts);
      assert.equal(again.code, 0, again.err);
      assert.ok(!again.out.includes('Herdr(hc)'), again.out);
      assert.equal(readFileSync(s.cfgFile, 'utf8'), before);
      assert.equal(probes.length, 1);
    } finally {
      s.remove();
    }
  });

  test('install without an hc on PATH writes none and prints what works differently without Herdr', async () => {
    const s = makeSetup();
    try {
      const r = await s.run(['install']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Herdr\(hc\) 를 찾지 못해 hc 없이 씀/);
      assert.deepEqual(herdrNotes(r.out), NO_HERDR_NOTES);
      assert.equal(NO_HERDR_NOTES.length, 4);
      assert.ok(!('hc' in readJson(s.cfgFile)));
    } finally {
      s.remove();
    }
  });

  test('install writes no hc that Herdr does not confirm and says it apart from a missing one', async () => {
    const s = makeSetup();
    try {
      const hc = path.join(s.base, 'hc');
      writeFileSync(hc, 'x');
      const r = await s.run(['install'], { findHc: () => hc, probeHc: () => ({ why: '시험 이유' }) });
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`hc 를 찾았지만(${hc}) Herdr 로 확인하지 못해 적지 않음: 시험 이유`), r.out);
      assert.ok(!r.out.includes('찾지 못해'), r.out);
      assert.equal(herdrNotes(r.out).length, 4);
      assert.ok(!('hc' in readJson(s.cfgFile)));
    } finally {
      s.remove();
    }
  });

  test('install does not look for Herdr when hc is already set', async () => {
    const s = makeSetup();
    try {
      const hc = path.join(s.base, 'hc');
      writeFileSync(hc, 'x');
      assert.equal((await s.run(['config', 'set', 'hc', hc])).code, 0);
      let finds = 0;
      const r = await s.run(['install'], { findHc: () => (finds++, null) });
      assert.equal(r.code, 0, r.err);
      assert.equal(finds, 0);
      assert.ok(!r.out.includes('Herdr'), r.out);
      assert.equal(readJson(s.cfgFile).hc, hc);
    } finally {
      s.remove();
    }
  });

  test('install finds a fake Herdr hc on PATH with the default lookup and check, skips one whose ls is not Herdr, and a relative PATH entry is skipped', async () => {
    const s = makeSetup();
    const fake = makeFakes();
    const other = mkdtempSync(path.join(os.tmpdir(), 'am-board-hc-'));
    try {
      // the real environment (cmd.exe on Windows needs it) with PATH holding only the fake folder
      const pathEnv = (dir) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), CLAUDE_CONFIG_DIR: s.cfgDir, PATH: dir });
      const defaults = { findHc: undefined, probeHc: undefined };
      // an hc whose ls prints no JSON
      writeFileSync(path.join(other, 'not-herdr.mjs'), "process.stdout.write('hello');\n");
      const bad = path.join(other, WIN ? 'hc.cmd' : 'hc');
      writeFileSync(bad, WIN ? `@"${process.execPath}" "${path.join(other, 'not-herdr.mjs')}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(other, 'not-herdr.mjs')}" "$@"\n`, { mode: 0o755 });
      const no = await s.run(['install'], { ...defaults, env: pathEnv(other) });
      assert.equal(no.code, 0, no.err);
      assert.ok(no.out.includes(`hc 를 찾았지만(${bad}) Herdr 로 확인하지 못해 적지 않음`), no.out);
      assert.ok(!('hc' in readJson(s.cfgFile)));
      const yes = await s.run(['install'], { ...defaults, env: pathEnv(fake.dir) });
      assert.equal(yes.code, 0, yes.err);
      assert.ok(yes.out.includes(`Herdr(hc) 를 찾아 hc 로 적음: ${fake.hc}`), yes.out);
      assert.equal(readJson(s.cfgFile).hc, fake.hc);
      assert.deepEqual(fake.hcCalls().map((c) => c.argv), [['ls']]);
      // a relative entry that names the fake folder from here is not taken
      const rel = path.relative(process.cwd(), fake.dir);
      assert.ok(rel && !path.isAbsolute(rel));
      assert.equal(defaultFindHc({ PATH: rel }), null);
      assert.equal(defaultFindHc({ PATH: [rel, fake.dir].join(path.delimiter) }), fake.hc);
    } finally {
      s.remove();
      fake.remove();
      rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  test('the setup script copies PARENT_SESSION_VARS of auto/scripts/agent-stage.mjs in the same order', () => {
    assert.deepEqual(SETUP_VARS, PARENT_SESSION_VARS);
  });
});

describe('am-board setup script with a real server', { skip: noPython }, () => {
  test('install, config, start, /api/info and /api/posts, stop: the port closes and server.pid is gone', async () => {
    const s = makeSetup();
    const env = { ...process.env, CLAUDE_CONFIG_DIR: s.cfgDir, PYTHONDONTWRITEBYTECODE: '1' };
    for (const k of Object.keys(env)) if (k.startsWith('HC_')) delete env[k];
    const run = (args, extra = {}) => s.run(args, { env, findPython: undefined, spawnDetached: undefined, ...extra });
    const pidFile = path.join(s.home, 'server.pid');
    let port;
    try {
      port = await freePort();
      assert.equal((await run(['config', 'set', 'roots', JSON.stringify([{ path: s.root }])])).code, 0);
      assert.equal((await run(['config', 'set', 'port', String(port)])).code, 0);
      // the real server would open the PC's browser on a post change; this test writes no post and turns it off anyway
      assert.equal((await run(['config', 'set', 'autoOpen', 'false'])).code, 0);
      const inst = await run(['install']);
      assert.equal(inst.code, 0, inst.err);
      const st = await run(['start']);
      assert.equal(st.code, 0, `${st.out}\n${st.err}`);
      assert.ok(st.out.includes(`http://127.0.0.1:${port}`), st.out);
      assert.ok(st.out.includes(PLUGIN_VERSION), st.out);
      const info = await request(port, { path: '/api/info' });
      assert.equal(info.status, 200, info.text);
      assert.equal(real(info.json.app), real(s.app));
      assert.equal(info.json.version, PLUGIN_VERSION);
      assert.equal(readJson(pidFile).pid, info.json.pid);
      const posts = await request(port, { path: '/api/posts' });
      assert.equal(posts.status, 200, posts.text);
      const again = await run(['start']);
      assert.equal(again.code, 0);
      assert.match(again.out, /이미 켜짐/);
      const stop = await run(['stop'], { pollMs: 100 });
      assert.equal(stop.code, 0, stop.err);
      assert.ok(!existsSync(pidFile));
      await assert.rejects(request(port, { path: '/api/info' }));
      assert.ok(!readFileSync(path.join(s.home, 'server.log'), 'utf8').includes('자동 열기'));
    } finally {
      // a server the stop missed is ended here so no pythonw stays behind
      if (existsSync(pidFile)) {
        try {
          process.kill(readJson(pidFile).pid);
        } catch {}
      }
      s.remove();
    }
  });
});
