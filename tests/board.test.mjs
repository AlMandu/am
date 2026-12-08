// Run: node --test tests/board.test.mjs
// The am-board server (board/app/server.py) refuses what another web page could send through the browser:
// a wrong Host, a cross-site request, a foreign or null Origin, a non-JSON POST, a body too large or without a length,
// and attachment names or post ids that would reach outside their folders.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// One start: write board.json with the port and wait for the line the server prints once it is bound.
function startOnce(home, port, waitMs) {
  writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ port, roots: [{ path: path.join(path.dirname(home), 'root'), packages: 'AD_Codex_', common: 'Board' }] }),
  );
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('HC_') || k === 'CLAUDE_CODE_SESSION_ID') delete env[k];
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

// Copies board/app to <tmp>/board/app (no __pycache__ or server.log in the repository), with a package holding one post.
// A start that fails (port taken, no answer within waitMs) is retried once on a new port.
async function startBoard({ waitMs = 15000 } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'am-board-'));
  const home = path.join(base, 'board');
  cpSync(APP, path.join(home, 'app'), { recursive: true, filter: (src) => path.basename(src) !== '__pycache__' });
  const posts = path.join(base, 'root', PKG, '피드백', 'Board', '글');
  mkdirSync(posts, { recursive: true });
  mkdirSync(path.join(base, 'root', 'Board'), { recursive: true });
  const post = { id: POST_ID, kind: '질문', time: '2026-12-08 12:00', author: 'AD', session: { hc: '', cwd: '' }, title: '시험 글', summary: '요약', facts: [], images: [], questions: [] };
  writeFileSync(path.join(posts, `${POST_ID}.json`), JSON.stringify(post));
  const stopProc = async (s) => {
    if (s.proc.exitCode === null) s.proc.kill();
    await s.exited;
  };
  let s = await startOnce(home, await freePort(), waitMs);
  if (!s.ok) {
    await stopProc(s);
    s = await startOnce(home, await freePort(), waitMs);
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
  return { base, home, root: path.join(base, 'root'), port: s.port, stop };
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
  before(async () => {
    b = await startBoard();
  });
  after(async () => {
    await b?.stop();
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
