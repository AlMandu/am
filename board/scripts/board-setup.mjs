#!/usr/bin/env node
// am-board setup: copies the board program to a fixed folder per PC, checks and writes its settings, and starts, stops and
// links the server. Node only, no dependencies; the board itself runs on Python.
// Folder: <board> = <CLAUDE_CONFIG_DIR or ~/.claude>/am/board, holding app/ (the copy), board.json (the settings),
// server.pid, server.log, sessions/ and locks/. Only app/ is replaced on install. When board.json has no roots, install
// then makes <home>/am-board (the `defaultRoot` option) and writes it as roots; roots already set are never changed. When
// board.json has no hc, install then looks for hc on PATH and writes it only when `hc ls` answers like Herdr; otherwise it
// prints why and what works differently without Herdr. An hc already set is never changed.
// board.json keys (keys starting with `_` are notes, kept as they are; a leading BOM is allowed, it is written without one):
//   roots      [{ path: <absolute folder>, packages?: <prefix>, common?: <folder name> }, ...] (at least one; common is
//              ASCII only: [A-Za-z0-9._-] with at least one letter or digit)
//   hc         <absolute file>            python  <absolute file>
//   port       <1024-65535>               launchArgs  [<argument>, ...] (no leading claude; nothing cmd.exe cannot pass)
//   labels     { <name>: <tab> }          order   [<tab>, ...]          ascii  { <tab>: [A-Za-z0-9-]{1,32} }
// CLI: install | config show | config set <key> <value> | config unset <key> | config import <old board.json> [--replace]
//      | start | stop | status | link | unlink. Output is Korean, one line each.
// Exit codes: 0 done, 1 error or refused, 2 usage.

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PORT = 8770;
export const KEYS = ['roots', 'hc', 'port', 'launchArgs', 'python', 'labels', 'order', 'ascii', 'autoOpen'];
// Keys `config import` takes from an old board.json under the same name; `launch` becomes launchArgs.
const IMPORT_KEYS = ['port', 'roots', 'hc', 'launchArgs', 'labels', 'order', 'ascii', 'python', 'autoOpen'];
// The list of auto/scripts/agent-stage.mjs, in the same order (a test compares them). am-board is installed without
// am-auto, so it is copied, not imported.
export const PARENT_SESSION_VARS = ['CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_EFFORT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SSE_PORT'];
export const REG_KEY = 'HKCU\\Software\\Classes\\adboard\\shell\\open\\command';

// A lock older than this is left over from a writer that died; rename retries cover a virus scanner holding the file.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const RENAME_RETRY_MS = 3_000;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const PROBE_MS = 2_000;
const START_WAIT_MS = 15_000;
const STOP_WAIT_MS = 100_000;
const POLL_MS = 300;
const URL_LINE = /^const BOARD_URL = 'http:\/\/127\.0\.0\.1:\d+\/';$/gm;
const SWAP_NAME = /^app\.(old|new)-[0-9]+-[a-z0-9]+$/;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNote = (k) => k.startsWith('_');
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newToken = () => `${process.pid}-${Math.random().toString(36).slice(2)}`;

/** <board> for this environment. */
export const boardHome = (env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'am', 'board');

/** The board folder install writes as roots when there are none: <home>/am-board. */
export const defaultRootOf = () => path.join(os.homedir(), 'am-board');

/** A copy of env without PARENT_SESSION_VARS and HC_TERMINAL_ID. */
export function serverEnv(env) {
  const copy = { ...env };
  for (const k of [...PARENT_SESSION_VARS, 'HC_TERMINAL_ID']) delete copy[k];
  return copy;
}

const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
/** Same folder after resolving; case is ignored on Windows only. */
export function samePath(a, b, platform = process.platform) {
  const x = path.resolve(real(a));
  const y = path.resolve(real(b));
  return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// ───────── settings ─────────

/** Why a value is not an absolute path, or ''. */
function absoluteProblem(value) {
  if (typeof value !== 'string' || !value) return '비어 있지 않은 글자여야 함';
  if (CONTROL.test(value)) return '제어 문자(탭·줄바꿈 등)가 없어야 함';
  if (!path.isAbsolute(value) || (process.platform === 'win32' && !/^([a-zA-Z]:[\\/]|\\\\)/.test(value))) return '절대 경로여야 함';
  return '';
}

const isKind = (p, dir) => {
  try {
    return dir ? statSync(p).isDirectory() : statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The same rule as boardlib.cmd_refusal, plus no leading claude: why launchArgs cannot be stored, or ''. */
function launchArgsProblem(v) {
  if (!Array.isArray(v) || v.some((a) => typeof a !== 'string' || !a)) return 'launchArgs 는 빈 글자 아닌 글자 배열이어야 함';
  for (const a of v) {
    if (/[%"\r\n]/.test(a)) return `launchArgs 에 cmd.exe 를 지날 수 없는 글자(% " 줄바꿈)가 든 인자: ${a.slice(0, 80)}`;
    if (a.endsWith('\\')) return `launchArgs 에 \\ 로 끝나는 인자: ${a.slice(0, 80)}`;
  }
  if (v.length && /^claude(\.exe|\.cmd|\.bat)?$/i.test(v[0].split(/[\\/]/).pop())) return 'launchArgs 맨 앞에 claude 를 넣지 않음 (게시판이 붙임)';
  return '';
}

const nameProblem = (v) => typeof v !== 'string' || !v || /[\\/]/.test(v) || CONTROL.test(v);

/** Why `value` cannot be the value of `key`, or ''. `exist` also checks that paths exist on this PC. */
export function keyProblem(key, value, { exist = false } = {}) {
  switch (key) {
    case 'roots': {
      if (!Array.isArray(value) || !value.length) return 'roots 는 [{"path": <절대 폴더>}] 처럼 하나 이상의 항목 배열이어야 함';
      for (const [i, r] of value.entries()) {
        if (!isObject(r)) return `roots[${i}] 는 {"path", "packages"?, "common"?} 객체여야 함`;
        const extra = Object.keys(r).find((k) => !['path', 'packages', 'common'].includes(k));
        if (extra) return `roots[${i}] 의 모르는 키 "${extra}" (path, packages, common 만)`;
        const p = absoluteProblem(r.path);
        if (p) return `roots[${i}].path: ${p}`;
        if (exist && !isKind(r.path, true)) return `roots[${i}].path 가 이 PC 에 있는 폴더가 아님: ${r.path}`;
        for (const k of ['packages', 'common']) if (r[k] !== undefined && nameProblem(r[k])) return `roots[${i}].${k} 는 경로 구분자 없는 비어 있지 않은 글자여야 함`;
        if (r.common !== undefined && (!/^[A-Za-z0-9._-]+$/.test(r.common) || !/[A-Za-z0-9]/.test(r.common))) return `roots[${i}].common 은 영문·숫자·. _ - 만(영문이나 숫자 하나 이상): ${r.common} — config set roots 로 고치기`;
      }
      return '';
    }
    case 'hc':
    case 'python': {
      const p = absoluteProblem(value);
      if (p) return `${key}: ${p}`;
      if (exist && !isKind(value, false)) return `${key} 가 이 PC 에 있는 파일이 아님: ${value}`;
      return '';
    }
    case 'port':
      return Number.isInteger(value) && value >= 1024 && value <= 65535 ? '' : 'port 는 1024-65535 의 정수여야 함';
    case 'launchArgs':
      return launchArgsProblem(value);
    case 'labels':
    case 'ascii':
      if (!isObject(value)) return `${key} 는 {"이름": "글자"} 객체여야 함`;
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== 'string' || !v) return `${key}["${k}"] 는 비어 있지 않은 글자여야 함`;
        if (key === 'ascii' && !/^[A-Za-z0-9-]{1,32}$/.test(v)) return `ascii["${k}"] 는 영문·숫자·- 1-32자여야 함`;
      }
      return '';
    case 'order':
      return Array.isArray(value) && value.every((v) => typeof v === 'string') ? '' : 'order 는 글자 배열이어야 함';
    case 'autoOpen':
      return typeof value === 'boolean' ? '' : 'autoOpen 은 true 또는 false 여야 함';
    default:
      return `모르는 키 "${key}" (${KEYS.join(', ')})`;
  }
}

/** The first problem of a board.json, or ''. Keys in `skip` are not checked (the keys a config command replaces). */
function shapeProblem(data, skip = []) {
  if (!isObject(data)) return '맨 위가 JSON 객체여야 함';
  for (const [k, v] of Object.entries(data)) {
    if (isNote(k) || skip.includes(k)) continue;
    const p = keyProblem(k, v);
    if (p) return p;
  }
  return '';
}

/** Reads a JSON file: { data, exists } ({} when missing) or { error }. `check` runs the board.json shape check, without the keys in `skip`. */
export function readConfig(file, { check = true, skip = [] } = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { data: {}, exists: false };
    return { error: `${file}: 읽지 못함 (${oneLine(e && e.message)})` };
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    return { error: `${file}: JSON 이 아님 (${oneLine(e && e.message)})` };
  }
  if (!isObject(data)) return { error: `${file}: 맨 위가 JSON 객체여야 함` };
  const p = check ? shapeProblem(data, skip) : '';
  return p ? { error: `${file}: ${p}` } : { data, exists: true };
}

const readToken = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Takes a lock file: { token } or { error }. The same structure as art-settings.mjs. */
export function takeLock(lock, { now = Date.now, staleMs = LOCK_STALE_MS, waitMs = LOCK_WAIT_MS } = {}) {
  const until = now() + waitMs;
  const token = newToken();
  for (;;) {
    try {
      writeFileSync(lock, token, { flag: 'wx' });
      return { token };
    } catch (err) {
      if (err.code !== 'EEXIST') return { error: `잠금 ${lock} 을 만들지 못함 (${oneLine(err.message)})` };
    }
    try {
      // An old lock is moved aside and checked again: a fresh lock moved by mistake goes back (link never replaces one).
      if (now() - statSync(lock).mtimeMs > staleMs) {
        const taken = `${lock}.stale-${token}`;
        renameSync(lock, taken);
        if (now() - statSync(taken).mtimeMs <= staleMs) {
          try {
            linkSync(taken, lock);
          } catch {
            // a newer lock already stands; its owner keeps it
          }
        }
        rmSync(taken, { force: true });
        continue;
      }
    } catch {
      continue;
    }
    if (now() > until) return { error: `다른 실행이 잠금 ${lock} 을 쥐고 있음 — 잠시 뒤 다시` };
    sleepSync(50);
  }
}

const releaseLock = (lock, held) => {
  if (readToken(lock) === held.token) rmSync(lock, { force: true });
};

/** renameSync with retries for a file held for a moment: '' or the error. */
export function renameWithRetry(from, to) {
  const until = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      renameSync(from, to);
      return '';
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || Date.now() > until) return `${err.code || 'error'} (${oneLine(err.message)})`;
      sleepSync(100);
    }
  }
}

/** Makes <board> (never the config folder above it): '' or the error. */
function makeHome(home) {
  if (!existsSync(path.dirname(path.dirname(home)))) return `설정 폴더 ${path.dirname(path.dirname(home))} 가 없음`;
  try {
    mkdirSync(home, { recursive: true });
    return '';
  } catch (e) {
    return `${home} 를 만들지 못함 (${oneLine(e && e.message)})`;
  }
}

/**
 * Rewrites board.json under its lock: re-reads it inside the lock and calls `change(data)`, which returns the data to write
 * or a string to leave the file unchanged. Returns { error }, { status } or {}. Keys in `skip` are left out of the check of
 * the file read (the keys `change` replaces or removes), so a stored value that fails the check can be fixed.
 */
function writeLocked(file, change, o, skip = []) {
  const made = makeHome(path.dirname(file));
  if (made) return { error: made };
  const lock = `${file}.lock`;
  const held = takeLock(lock, o.lock);
  if (held.error) return { error: held.error };
  const temp = `${file}.tmp-${held.token}`;
  try {
    const read = readConfig(file, { skip });
    if (read.error) return { error: `${read.error} — 먼저 고치거나 지우세요` };
    const data = change(read.data);
    if (typeof data === 'string') return { status: data };
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    if (readToken(lock) !== held.token) {
      rmSync(temp, { force: true });
      return { error: `${file}: 다른 실행이 잠금을 가져감, 바꾸지 않음 — 다시 하세요` };
    }
    const renameError = o.rename(temp, file);
    if (renameError) {
      rmSync(temp, { force: true });
      return { error: `${file}: 바꿔 넣지 못해 그대로 둠: ${renameError}` };
    }
    return {};
  } catch (e) {
    rmSync(temp, { force: true });
    return { error: `${file}: 쓰지 못함 (${oneLine(e && e.message)})` };
  } finally {
    releaseLock(lock, held);
  }
}

const VALUE_HELP = 'hc·python 은 절대 경로 그대로, 나머지는 JSON — port 8770, roots [{"path":"<절대 폴더>","packages":"AD_Codex_","common":"Board"}], launchArgs ["--permission-mode","acceptEdits"], labels {"이름":"탭"}, order ["탭"], ascii {"탭":"tab"}, autoOpen false';

/** Parses a `config set` value: hc and python as given, the rest as JSON. { value } or { error }. */
function parseValue(key, raw) {
  if (key === 'hc' || key === 'python') return { value: raw };
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { error: `${key} 값이 JSON 이 아님 (${VALUE_HELP})` };
  }
}

const PORT_NOTE = 'port 를 바꿨음 — 서버를 끄고(stop) install 을 다시 한 뒤 켜야(start) 반영됨';
const AUTO_OPEN_NOTE = 'autoOpen 을 바꿨음 — 서버를 끄고(stop) 켜야(start) 반영됨';

function config(args, o) {
  const file = path.join(o.home, 'board.json');
  const [sub, key, raw, ...rest] = args;
  if (sub === 'show' && args.length === 1) {
    // A file that fails the check is still shown, so the key it names can be set again from what is stored.
    const r = readConfig(file, { check: false });
    if (r.error) return o.err(`${r.error}\n`), 1;
    if (!r.exists) return o.out(`설정 없음: ${file}\n`), 0;
    o.out(`${file}\n${JSON.stringify(r.data, null, 2)}\n`);
    const p = shapeProblem(r.data);
    if (p) return o.err(`${file}: ${p}\n`), 1;
    return 0;
  }
  if (sub === 'set' && key && raw !== undefined && !rest.length) {
    if (!KEYS.includes(key)) return o.err(`모르는 키 "${key}" (${KEYS.join(', ')})\n`), 1;
    const v = parseValue(key, raw);
    if (v.error) return o.err(`${v.error}\n`), 1;
    const p = keyProblem(key, v.value, { exist: true });
    if (p) return o.err(`${p}\n`), 1;
    const w = writeLocked(file, (data) => ({ ...data, [key]: v.value }), o, [key]);
    if (w.error) return o.err(`${w.error}\n`), 1;
    o.out(`${key} = ${JSON.stringify(v.value)}\n`);
    if (key === 'port') o.out(`${PORT_NOTE}\n`);
    if (key === 'autoOpen') o.out(`${AUTO_OPEN_NOTE}\n`);
    return 0;
  }
  if (sub === 'unset' && key && raw === undefined) {
    if (!KEYS.includes(key)) return o.err(`모르는 키 "${key}" (${KEYS.join(', ')})\n`), 1;
    const w = writeLocked(file, (data) => {
      if (!(key in data)) return `${key} 는 이미 없음`;
      const { [key]: _gone, ...left } = data;
      return left;
    }, o, [key]);
    if (w.error) return o.err(`${w.error}\n`), 1;
    o.out(`${w.status ?? `${key} 지움`}\n`);
    if (key === 'autoOpen' && w.status === undefined) o.out(`${AUTO_OPEN_NOTE}\n`);
    return 0;
  }
  if (sub === 'import' && key && (raw === undefined || (raw === '--replace' && !rest.length))) return importConfig(file, key, raw === '--replace', o);
  return usage(o);
}

/** config import: takes the keys an old board.json shares with this one, launch as launchArgs. */
function importConfig(file, oldFile, replace, o) {
  const old = readConfig(path.resolve(oldFile), { check: false });
  if (old.error) return o.err(`${old.error}\n`), 1;
  if (!old.exists) return o.err(`${oldFile}: 파일이 없음\n`), 1;
  const moved = {};
  const problems = [];
  const left = [];
  for (const [k, v] of Object.entries(old.data)) {
    if (IMPORT_KEYS.includes(k)) moved[k] = v;
    else if (k === 'launch') {
      if (Array.isArray(v) && v.every((a) => typeof a === 'string')) moved.launchArgs = v.length && /^claude(\.exe|\.cmd|\.bat)?$/i.test(v[0].split(/[\\/]/).pop()) ? v.slice(1) : v;
      else problems.push('launch 가 글자 배열이 아님');
    } else left.push(k);
  }
  if ('launch' in old.data && 'launchArgs' in old.data) problems.push('launch 와 launchArgs 가 둘 다 있음 — 하나만 남기고 다시');
  for (const [k, v] of Object.entries(moved)) {
    const p = keyProblem(k, v, { exist: true });
    if (p) problems.push(p);
  }
  for (const k of left) o.out(`옮기지 않은 키: ${k}\n`);
  if (problems.length) {
    for (const p of problems) o.err(`검사에 걸림: ${p}\n`);
    return o.err('아무것도 쓰지 않음\n'), 1;
  }
  const w = writeLocked(file, (data) => {
    if (!replace && Object.keys(data).some((k) => !isNote(k))) return 'EXISTS';
    return { ...data, ...moved };
  }, o, Object.keys(moved));
  if (w.error) return o.err(`${w.error}\n`), 1;
  if (w.status === 'EXISTS') return o.err(`${file} 에 이미 설정이 있음 — 바꾸려면 --replace (옮기는 키만 바뀌고 나머지는 그대로)\n`), 1;
  o.out(`가져옴: ${Object.keys(moved).join(', ') || '(없음)'} → ${file}\n`);
  if ('port' in moved) o.out(`${PORT_NOTE}\n`);
  if ('autoOpen' in moved) o.out(`${AUTO_OPEN_NOTE}\n`);
  return 0;
}

// ───────── server state ─────────

/** One HTTP request to 127.0.0.1:port: { status, text } or { error: <code> }. */
function httpRequest(port, { method = 'GET', path: p = '/', headers = {}, body, timeoutMs = PROBE_MS } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false, timeout: timeoutMs });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => resolve({ error: e.code || 'error' }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (e) => resolve({ error: e.code || 'error' }));
    req.end(body);
  });
}

/**
 * What answers on a port: ours (this <board>/app), other-app (a new board server of another folder), old (only /ping.js
 * answers: an old board server), foreign (another program, or no answer) or off.
 */
export async function probe(port, appDir, { timeoutMs = PROBE_MS, platform = process.platform } = {}) {
  const r = await httpRequest(port, { path: '/api/info', timeoutMs });
  if (r.error) return r.error === 'ECONNREFUSED' ? { state: 'off', port } : { state: 'foreign', port, why: r.error };
  if (r.status === 200) {
    let info = null;
    try {
      info = JSON.parse(r.text);
    } catch {}
    if (isObject(info) && typeof info.app === 'string') return { state: samePath(info.app, appDir, platform) ? 'ours' : 'other-app', port, info };
  }
  const ping = await httpRequest(port, { path: `/ping.js?${Date.now()}`, timeoutMs });
  if (!ping.error && ping.status === 200 && ping.text.includes('BOARD_UP')) return { state: 'old', port };
  return { state: 'foreign', port };
}

export function describe(s) {
  switch (s.state) {
    case 'ours':
      return `켜짐 http://127.0.0.1:${s.port} (버전 ${s.info.version ?? '모름'}, pid ${s.info.pid})`;
    case 'other-app':
      return `다른 폴더(${s.info.app})의 게시판 서버가 포트 ${s.port} 를 씀`;
    case 'old':
      return `옛(또는 다른) 게시판 서버가 포트 ${s.port} 를 쓰는 것 같음`;
    case 'foreign':
      return `다른 프로그램이 포트 ${s.port} 를 씀${s.why ? ` (응답 없음: ${s.why})` : ''}`;
    default:
      return `꺼짐 (포트 ${s.port})`;
  }
}

function readPidFile(home) {
  const r = readConfig(path.join(home, 'server.pid'), { check: false });
  return r.exists ? r.data : null;
}

/** The ports to look at: server.pid's and the settings' (8770 when unset). */
function portsOf(home, cfg) {
  const ports = [];
  const pid = readPidFile(home);
  if (pid && Number.isInteger(pid.port)) ports.push(pid.port);
  const p = Number.isInteger(cfg?.port) ? cfg.port : DEFAULT_PORT;
  if (!ports.includes(p)) ports.push(p);
  return ports;
}

async function probeAll(home, cfg, o) {
  const app = path.join(home, 'app');
  const out = [];
  for (const port of portsOf(home, cfg)) out.push(await probe(port, app, { timeoutMs: o.probeMs }));
  return out;
}

// ───────── old registrations ─────────

/** The value of the adboard link registration, or null. */
function defaultRegQuery() {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('reg', ['query', REG_KEY, '/ve'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  const m = /REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(r.stdout || '');
  return m ? m[1].trim() : null;
}

const holds = (text, part) => text.toLowerCase().includes(part.toLowerCase());

/** Lines about old registrations that do not point at <board>/app: the adboard link and startup folder items. Nothing is removed. */
function oldRegistrations(home, o, linking = false) {
  const app = path.join(home, 'app');
  const variants = [app, app.split(path.sep).join('/'), real(app)];
  const pointsHere = (text) => variants.some((v) => holds(text, v));
  const lines = [];
  const reg = o.regQuery();
  if (reg && !pointsHere(reg)) lines.push(linking ? `옛 등록 ${reg} → 새 앱으로 바뀜` : `옛 adboard 링크 등록: ${reg} — link 를 하면 새 앱으로 바뀜`);
  const dir = o.startupDir;
  if (dir && isKind(dir, true)) {
    for (const name of readdirSync(dir)) {
      const f = path.join(dir, name);
      if (!isKind(f, false)) continue;
      let buf;
      try {
        buf = readFileSync(f);
      } catch {
        continue;
      }
      const text = `${buf.toString('utf8')}\n${buf.toString('utf16le')}`;
      if ((text.includes('board_start') || text.includes('게시판')) && !pointsHere(text)) lines.push(`시작 프로그램의 옛 게시판 항목: ${name} (${dir}) — 지우지 않았음, 필요하면 직접 정리`);
    }
  }
  return lines;
}

// ───────── commands ─────────

const versionOf = (file) => {
  const r = readConfig(file, { check: false });
  return r.exists && typeof r.data.version === 'string' ? r.data.version : null;
};

/** Runs `body` under <board>/setup.lock. */
async function withSetupLock(o, body) {
  const made = makeHome(o.home);
  if (made) return o.err(`${made}\n`), 1;
  const lock = path.join(o.home, 'setup.lock');
  const held = takeLock(lock, o.lock);
  if (held.error) return o.err(`${held.error}\n`), 1;
  try {
    return await body();
  } finally {
    releaseLock(lock, held);
  }
}

function removeSwapFolders(home, o) {
  for (const name of readdirSync(home)) {
    if (!SWAP_NAME.test(name)) continue;
    try {
      rmSync(path.join(home, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {
      o.err(`${path.join(home, name)} 를 지우지 못함 (${oneLine(e && e.message)}) — 나중에 직접 지워도 됨\n`);
    }
  }
}

async function install(o) {
  return withSetupLock(o, async () => {
    const cfgFile = path.join(o.home, 'board.json');
    const cfg = readConfig(cfgFile);
    if (cfg.error) return o.err(`${cfg.error} — config 로 고친 뒤 다시\n`), 1;
    const running = (await probeAll(o.home, cfg.data, o)).find((s) => s.state === 'ours');
    if (running) return o.err(`서버가 켜져 있어 바꾸지 않음: ${describe(running)} — 먼저 stop\n`), 1;
    const port = cfg.data.port ?? DEFAULT_PORT;
    const version = versionOf(o.pluginJson);
    const token = newToken();
    const app = path.join(o.home, 'app');
    const fresh = path.join(o.home, `app.new-${token}`);
    const old = path.join(o.home, `app.old-${token}`);
    try {
      cpSync(o.appSource, fresh, { recursive: true, filter: (src) => path.basename(src) !== '__pycache__' });
      const html = path.join(fresh, 'board.html');
      const text = readFileSync(html, 'utf8');
      const n = (text.match(URL_LINE) || []).length;
      if (n !== 1) throw new Error(`board.html 의 BOARD_URL 줄이 ${n}개 (하나여야 함)`);
      writeFileSync(html, text.replace(URL_LINE, `const BOARD_URL = 'http://127.0.0.1:${port}/';`), 'utf8');
      writeFileSync(path.join(fresh, 'install.json'), `${JSON.stringify({ version, installedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    } catch (e) {
      rmSync(fresh, { recursive: true, force: true });
      return o.err(`복사하지 못함, 앱은 그대로: ${oneLine(e && e.message)}\n`), 1;
    }
    const hadApp = existsSync(app);
    if (hadApp) {
      const e = o.rename(app, old);
      if (e) {
        rmSync(fresh, { recursive: true, force: true });
        return o.err(`앱 폴더를 옮기지 못함, 앱은 그대로: ${e}\n`), 1;
      }
    }
    const e = o.rename(fresh, app);
    if (e) {
      const back = hadApp ? o.rename(old, app) : '';
      rmSync(fresh, { recursive: true, force: true });
      if (back) return o.err(`새 앱을 넣지 못했고 옛 앱도 되돌리지 못함: ${e}; 옛 앱은 ${old} 에 있음\n`), 1;
      return o.err(`새 앱을 넣지 못함, 앱은 그대로: ${e}\n`), 1;
    }
    removeSwapFolders(o.home, o);
    o.out(`설치함: ${app} (버전 ${version ?? '모름'}, 포트 ${port})\n`);
    o.out('앱 폴더 안의 파일은 install 때마다 새로 바뀜 (설정·기록·sessions·locks 는 그 옆이라 그대로)\n');
    const root = writeDefaultRoot(cfgFile, o);
    const hc = await writeHc(cfgFile, o);
    for (const line of oldRegistrations(o.home, o)) o.out(`${line}\n`);
    return root === 1 || hc === 1 ? 1 : 0;
  });
}

/** End of install: only when board.json has no roots, makes the default folder and writes it as roots; other keys and roots already set stay. The exit code. */
function writeDefaultRoot(file, o) {
  const dir = o.defaultRoot;
  const p = keyProblem('roots', [{ path: dir }]);
  if (p) return o.err(`기본 게시판 폴더를 적지 못함 (${p}) — config set roots 로 정한 뒤 start\n`), 1;
  const w = writeLocked(file, (data) => {
    if (data.roots) return 'KEPT';
    try {
      mkdirSync(dir, { recursive: true });
    } catch (e) {
      return `MKDIR ${oneLine(e && e.message)}`;
    }
    return { ...data, roots: [{ path: dir }] };
  }, o);
  if (w.status === 'KEPT') return 0;
  const why = w.error ?? (w.status ? `${dir} 를 만들지 못함 (${w.status.slice('MKDIR '.length)})` : '');
  if (why) return o.err(`기본 게시판 폴더를 적지 못함, 앱은 설치됨: ${why} — config set roots 로 정한 뒤 start\n`), 1;
  o.out(`기본 게시판 폴더: ${dir} (바꾸려면 config set roots)\n`);
  return 0;
}

// What the board cannot do without Herdr; install prints these when it writes no hc.
export const NO_HERDR_NOTES = [
  'Herdr 없이 쓸 때: 답이 글을 쓴 열린 터미널에 바로 들어가지 않고 그 대화를 백그라운드 세션으로 이어 띄우거나 새 세션을 띄움',
  'Herdr 없이 쓸 때: 글 쓴 세션이 아직 열려 있으면 이어 띄운 세션이 사본이 되어 대화가 둘로 갈릴 수 있음',
  'Herdr 없이 쓸 때: 글에 Claude 세션 id 가 없으면 앞 대화 없이 새 세션에서 시작함',
  'Herdr 없이 쓸 때: 띄운 세션이 권한 확인에서 멈추면 claude agents 에서 그 세션을 열어 직접 허용해야 함',
];
export const HC_PROBE_MS = 10_000;

/** The value of an environment name; Windows ignores the name's case. */
const envValue = (env, name, platform) => (platform === 'win32' ? Object.entries(env).find(([k]) => k.toUpperCase() === name)?.[1] : env[name]);

const isExecutable = (f) => {
  try {
    const st = statSync(f);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

/**
 * The first hc on PATH as an absolute file, or null. Relative PATH entries are skipped so the current folder cannot stand
 * in. Windows tries hc plus each PATHEXT extension (lower case); elsewhere the file must have an execute bit.
 */
export function defaultFindHc(env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const raw = envValue(env, 'PATH', platform);
  if (typeof raw !== 'string' || !raw) return null;
  const p = win ? path.win32 : path.posix;
  const exts = win ? (envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter(Boolean) : [''];
  for (const entry of raw.split(win ? ';' : ':')) {
    const dir = win ? entry.trim().replace(/^"(.*)"$/, '$1') : entry;
    if (!dir || (win ? !/^([a-zA-Z]:[\\/]|\\\\)/.test(dir) : !p.isAbsolute(dir))) continue;
    for (const ext of exts) {
      const f = p.join(dir, `hc${ext}`);
      if (win ? isKind(f, false) : isExecutable(f)) return f;
    }
  }
  return null;
}

/**
 * Runs `hc ls` to tell Herdr's hc from another program of that name: { ok: true } only when it exits 0 and prints a JSON
 * object holding a `terminals` array, otherwise { why } (one line). A Windows .cmd/.bat runs through cmd.exe, so a path
 * holding % or " is refused before any call.
 */
export function defaultProbeHc(file, { env = process.env, platform = process.platform, timeoutMs = HC_PROBE_MS } = {}) {
  const opts = { env: serverEnv(env), encoding: 'utf8', windowsHide: true, timeout: timeoutMs };
  let r;
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    if (/[%"]/.test(file)) return { why: '경로에 cmd.exe 로 넘길 수 없는 글자(% ")가 있음' };
    const shell = envValue(env, 'COMSPEC', platform) || 'cmd.exe';
    r = spawnSync(shell, ['/d', '/s', '/c', `""${file}" ls"`], { ...opts, windowsVerbatimArguments: true });
  } else r = spawnSync(file, ['ls'], opts);
  if (r.error) return { why: r.error.code === 'ETIMEDOUT' ? `hc ls 가 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않음` : `hc ls 를 실행하지 못함 (${oneLine(r.error.message)})` };
  if (r.status !== 0) return { why: `hc ls 가 종료 코드 ${r.status ?? r.signal} 로 끝남` };
  let data;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    return { why: 'hc ls 의 출력이 JSON 이 아님' };
  }
  if (!isObject(data) || !Array.isArray(data.terminals)) return { why: 'hc ls 의 출력에 terminals 배열이 없음' };
  return { ok: true };
}

const noHerdr = (line, o) => {
  o.out(`${line}\n`);
  for (const note of NO_HERDR_NOTES) o.out(`${note}\n`);
  return 0;
};

/**
 * End of install: only when board.json has no hc, looks for Herdr's hc on PATH, checks it with `hc ls` (outside the
 * board.json lock, it can take a while) and writes it; otherwise says why and what works differently without Herdr. An hc
 * already set, or set meanwhile, stays. The exit code.
 */
async function writeHc(file, o) {
  const read = readConfig(file);
  if (read.error) return o.err(`Herdr(hc) 를 찾지 않음, 앱은 설치됨: ${read.error}\n`), 1;
  if ('hc' in read.data) return 0;
  const found = o.findHc(o.env, o.platform);
  if (!found) return noHerdr('Herdr(hc) 를 찾지 못해 hc 없이 씀 — Herdr 를 설치한 뒤 install 을 다시 하면 찾아 적음 (PATH 밖이면 config set hc)', o);
  const checked = await o.probeHc(found, { env: o.env, platform: o.platform, timeoutMs: o.hcProbeMs });
  if (!checked?.ok) return noHerdr(`hc 를 찾았지만(${found}) Herdr 로 확인하지 못해 적지 않음: ${oneLine(checked?.why ?? '알 수 없음')} — Herdr 를 켠 뒤 install 을 다시 하거나 config set hc`, o);
  const p = keyProblem('hc', found, { exist: true });
  if (p) return o.err(`Herdr(hc) 를 적지 못함, 앱은 설치됨: ${p} — config set hc 로 직접\n`), 1;
  const w = writeLocked(file, (data) => ('hc' in data ? 'KEPT' : { ...data, hc: found }), o);
  if (w.status === 'KEPT') return 0;
  if (w.error) return o.err(`Herdr(hc) 를 적지 못함, 앱은 설치됨: ${w.error} — config set hc 로 직접\n`), 1;
  o.out(`Herdr(hc) 를 찾아 hc 로 적음: ${found} — 답이 글 쓴 Herdr 터미널로 바로 감\n`);
  return 0;
}

/** The python to run: the settings' or PATH's real one. Windows takes pythonw.exe beside it when `windowed`. */
function pythonFor(cfg, o, windowed) {
  const exe = cfg.python || o.findPython();
  if (!exe) return null;
  if (windowed && o.platform === 'win32') {
    const w = path.join(path.dirname(exe), 'pythonw.exe');
    if (existsSync(w)) return w;
  }
  return exe;
}

/** The real python on PATH (`sys.executable`), skipping the Windows Store stand-in that prints nothing. */
function defaultFindPython() {
  for (const cmd of ['python', 'python3']) {
    const r = spawnSync(cmd, ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8', windowsHide: true });
    const exe = (r.stdout || '').trim();
    if (r.status === 0 && exe && path.isAbsolute(exe)) return exe;
  }
  return null;
}

function logTail(home, lines = 5) {
  try {
    return readFileSync(path.join(home, 'server.log'), 'utf8').trimEnd().split('\n').slice(-lines);
  } catch {
    return [];
  }
}

async function start(o) {
  return withSetupLock(o, async () => {
    const cfg = readConfig(path.join(o.home, 'board.json'));
    if (cfg.error) return o.err(`${cfg.error}\n`), 1;
    if (!cfg.data.roots) return o.err('설정에 roots 가 없음 — config set roots 로 정한 뒤 start\n'), 1;
    const app = path.join(o.home, 'app');
    if (!isKind(path.join(app, 'server.py'), false)) return o.err(`설치된 앱이 없음 (${app}) — install 먼저\n`), 1;
    const port = cfg.data.port ?? DEFAULT_PORT;
    const states = await probeAll(o.home, cfg.data, o);
    const ours = states.find((s) => s.state === 'ours');
    if (ours) return o.out(`이미 ${describe(ours)}\n`), 0;
    const here = states.find((s) => s.port === port);
    if (here.state !== 'off') return o.err(`${describe(here)} — 켜지 않음 (그 서버를 끄거나 config set port 로 다른 포트)\n`), 1;
    const py = pythonFor(cfg.data, o, true);
    if (!py) return o.err('python 을 찾지 못함 — config set python <python 경로>\n'), 1;
    try {
      o.spawnDetached(py, [path.join(app, 'board_start.pyw')], { cwd: app, env: serverEnv(o.env) });
    } catch (e) {
      return o.err(`${py} 를 실행하지 못함 (${oneLine(e && e.message)})\n`), 1;
    }
    const until = Date.now() + o.startWaitMs;
    for (;;) {
      const s = await probe(port, app, { timeoutMs: o.probeMs });
      if (s.state === 'ours') return o.out(`켜짐 http://127.0.0.1:${port} (버전 ${s.info.version ?? '모름'})\n`), 0;
      if (Date.now() > until) break;
      await sleep(o.pollMs);
    }
    o.err(`${Math.round(o.startWaitMs / 1000)}초 안에 켜지지 않음 (포트 ${port})\n`);
    for (const line of logTail(o.home)) o.err(`  server.log: ${line}\n`);
    return 1;
  });
}

async function stop(o) {
  const cfg = readConfig(path.join(o.home, 'board.json'));
  const states = await probeAll(o.home, cfg.data ?? {}, o);
  const ours = states.find((s) => s.state === 'ours');
  const pidFile = path.join(o.home, 'server.pid');
  if (!ours) {
    if (existsSync(pidFile)) rmSync(pidFile, { force: true });
    for (const s of states) if (s.state !== 'off') o.out(`${describe(s)} — 건드리지 않음\n`);
    o.out('꺼져 있음\n');
    return 0;
  }
  const origin = `http://127.0.0.1:${ours.port}`;
  const r = await httpRequest(ours.port, { method: 'POST', path: '/api/stop', body: '{}', timeoutMs: o.probeMs, headers: { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': '2' } });
  if (r.error || r.status !== 200) return o.err(`끄기 요청이 통하지 않음 (${r.error ?? r.status}) — pid ${ours.info.pid} 를 직접 끄세요\n`), 1;
  const app = path.join(o.home, 'app');
  const until = Date.now() + o.stopWaitMs;
  for (;;) {
    const s = await probe(ours.port, app, { timeoutMs: o.probeMs });
    if (s.state === 'off' && !existsSync(pidFile)) return o.out(`꺼짐 (포트 ${ours.port})\n`), 0;
    if (Date.now() > until) break;
    await sleep(o.pollMs);
  }
  o.err(`${Math.round(o.stopWaitMs / 1000)}초 안에 꺼지지 않음 — pid ${ours.info.pid} 를 직접 끄세요\n`);
  return 1;
}

async function status(o) {
  const app = path.join(o.home, 'app');
  const installed = versionOf(path.join(app, 'install.json'));
  const plugin = versionOf(o.pluginJson);
  if (!existsSync(app)) o.out(`앱: 설치 안 됨 (${app}) — install\n`);
  else if (installed !== plugin) o.out(`앱: ${app} 버전 ${installed ?? '모름'}, 플러그인 버전 ${plugin ?? '모름'} 와 다름 — stop 뒤 install 다시\n`);
  else o.out(`앱: ${app} 버전 ${installed}\n`);
  const file = path.join(o.home, 'board.json');
  const cfg = readConfig(file);
  if (cfg.error) o.out(`설정: 오류 ${cfg.error}\n`);
  else if (!cfg.exists) o.out(`설정: 없음 (${file}) — install 하면 기본 폴더 ${o.defaultRoot} 를 씀\n`);
  else o.out(`설정: ${file}${cfg.data.roots ? '' : ` (roots 없음 — install 하면 기본 폴더 ${o.defaultRoot} 를 씀)`}\n`);
  for (const s of await probeAll(o.home, cfg.data ?? {}, o)) o.out(`서버: ${describe(s)}\n`);
  return 0;
}

function link(o, on) {
  if (o.platform !== 'win32') return o.err('link/unlink 는 Windows 전용\n'), 1;
  const pyw = path.join(o.home, 'app', 'board_start.pyw');
  if (!isKind(pyw, false)) return o.err(`설치된 앱이 없음 (${pyw}) — install 먼저\n`), 1;
  const cfg = readConfig(path.join(o.home, 'board.json'));
  if (cfg.error) return o.err(`${cfg.error}\n`), 1;
  const py = pythonFor(cfg.data, o, false);
  if (!py) return o.err('python 을 찾지 못함 — config set python <python 경로>\n'), 1;
  const notes = on ? oldRegistrations(o.home, o, true) : [];
  const r = o.runPython(py, [pyw, on ? '--install' : '--uninstall'], { env: serverEnv(o.env) });
  if (r.out) o.out(`${r.out.trim()}\n`);
  if (r.code !== 0) return o.err(`${on ? '등록' : '등록 지우기'} 실패 (${r.code}) ${oneLine(r.errText || '')}\n`), 1;
  for (const line of notes) o.out(`${line}\n`);
  return 0;
}

const USAGE = `사용법: node board-setup.mjs <명령>
  install                                   앱을 <board>/app 에 복사 (서버가 꺼져 있을 때), roots 가 없으면 기본 폴더를 만들어 적음,
                                            hc 가 없으면 PATH 의 Herdr(hc) 를 hc ls 로 확인해 적음
  config show | set <키> <값> | unset <키> | import <옛 board.json> [--replace]
  start | stop | status | link | unlink     (link/unlink 는 Windows 전용)
config 키: ${KEYS.join(', ')}
config set 값: ${VALUE_HELP}
`;

function usage(o) {
  o.err(USAGE);
  return 2;
}

const defaultSpawnDetached = (exe, args, { cwd, env }) => {
  spawn(exe, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
};

const defaultRunPython = (exe, args, { env }) => {
  const r = spawnSync(exe, args, { env: { ...env, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8', windowsHide: true });
  return { code: r.status, out: r.stdout || '', errText: r.stderr || (r.error ? r.error.message : '') };
};

/**
 * CLI entry: resolves to the exit code. Every wait, path and command is an option so tests need no environment variable:
 * env, defaultRoot, out, err, appSource, pluginJson, startupDir, regQuery, findPython, findHc, probeHc, rename, spawnDetached,
 * runPython, platform, lock ({ waitMs, staleMs }), probeMs, hcProbeMs, startWaitMs, stopWaitMs, pollMs.
 */
export async function main(args, opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const o = {
    env,
    platform,
    home: boardHome(env),
    defaultRoot: opts.defaultRoot ?? defaultRootOf(),
    out: opts.out ?? ((s) => process.stdout.write(s)),
    err: opts.err ?? ((s) => process.stderr.write(s)),
    appSource: opts.appSource ?? path.join(HERE, '..', 'app'),
    pluginJson: opts.pluginJson ?? path.join(HERE, '..', '.claude-plugin', 'plugin.json'),
    startupDir: 'startupDir' in opts ? opts.startupDir : platform === 'win32' && env.APPDATA ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null,
    regQuery: opts.regQuery ?? defaultRegQuery,
    findPython: opts.findPython ?? defaultFindPython,
    findHc: opts.findHc ?? defaultFindHc,
    probeHc: opts.probeHc ?? defaultProbeHc,
    hcProbeMs: opts.hcProbeMs ?? HC_PROBE_MS,
    rename: opts.rename ?? renameWithRetry,
    spawnDetached: opts.spawnDetached ?? defaultSpawnDetached,
    runPython: opts.runPython ?? defaultRunPython,
    lock: opts.lock ?? {},
    probeMs: opts.probeMs ?? PROBE_MS,
    startWaitMs: opts.startWaitMs ?? START_WAIT_MS,
    stopWaitMs: opts.stopWaitMs ?? STOP_WAIT_MS,
    pollMs: opts.pollMs ?? POLL_MS,
  };
  const [cmd, ...rest] = args;
  if (cmd === 'config') return config(rest, o);
  if (rest.length) return usage(o);
  if (cmd === 'install') return install(o);
  if (cmd === 'start') return start(o);
  if (cmd === 'stop') return stop(o);
  if (cmd === 'status') return status(o);
  if (cmd === 'link') return link(o, true);
  if (cmd === 'unlink') return link(o, false);
  return usage(o);
}

const self = real(fileURLToPath(import.meta.url));
const invoked = process.argv[1] ? real(path.resolve(process.argv[1])) : '';
if (invoked && (process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
