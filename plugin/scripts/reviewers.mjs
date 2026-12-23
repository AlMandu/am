// am reviewer check: which second-opinion reviewers to start.
// Asks Claude Code, Codex and Antigravity at the same time whether they can run on this PC and still have usage
// left in every limit that applies to the reviewer's model, and prints the list of reviewers to start. None of the
// three questions reaches a model. When only one tool is left, the list holds two sessions of it, numbered 1 and 2.
// Usage that cannot be read counts as left: a tool is left out only when a used-up limit was clearly read.
//   node reviewers.mjs <brief .md file under .am/>
// The brief is only checked, like the reviewer scripts do; its content is not used.
// Output, in this order: a warning when the user models file is broken, `Claude reviewer: …` when that file changes the
// Claude reviewer, `Reviewer: <name>` lines or `No reviewer can run.`, `Left out: <tool> - <reason>[, resets <time>]`
// and `Usage unknown: <tool> - <reason>` (such a tool is in the list too). Reasons are the fixed words of REASONS:
// no account id, stderr or answer text of a tool is ever printed.
// Exit codes: 0 the check ran (also when no reviewer can run), 1 bad input or the reviewer's built-in model cannot be
// read (reason printed). Node only, no dependencies.

import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { killTree } from '../hooks/gate.mjs';
import { ANTIGRAVITY_MODEL, findAgy, settingsProblem } from './antigravity-opinion.mjs';
import { bgEnv, findClaude } from './claude-opinion.mjs';
import { CODEX_ARGS, checkBrief, findCodex, reviewerLine } from './codex-opinion.mjs';
import { frontmatterModels, readUserModels, resolveOwn, userModelsFile } from './user-models.mjs';

const WIN = process.platform === 'win32';
// Per tool; the three run at the same time.
const TIMEOUT_MS = 20000;
// After a kill or an exit, how long to wait for the pipes to close before giving up on them.
const KILL_GRACE_MS = 3000;
const MAX_STDOUT_CHARS = 1024 * 1024;
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'second-opinion.md');
const USAGE = 'usage: node reviewers.mjs <brief .md file under .am/>';
export const NO_REVIEWER = 'No reviewer can run.';
export const REASONS = {
  missing: 'not installed',
  userFile: 'the user model settings cannot be used',
  agySettings: 'its settings files hold an allow rule or cannot be read',
  usedUp: 'usage limit reached',
  noCli: 'no claude command on PATH to ask',
  timeout: 'no answer in time',
  start: 'the check did not start',
  exit: 'the check ended with an error',
  refused: 'the tool answered with an error',
  shape: 'the answer was not understood',
};

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// --- Asking: runs the tool and returns what it said, not interpreted ---

const quote = (arg) => (/^[A-Za-z0-9_\-./:=\\{}]+$/.test(arg) ? arg : `"${arg}"`);

function start(bin, args, opts) {
  if (!bin.shell) return spawn(bin.file, args, opts);
  return spawn([bin.file, ...args].map(quote).join(' '), { ...opts, shell: true });
}

const active = new Set(); // running checks, ended when this script is stopped
const tempDirs = new Set(); // the checks' working folder, removed when this script is stopped

/** Removes a temporary folder; Windows may hold it for a moment after a process ends, and the list is not lost for it. */
function removeTemp(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Only the temporary folder is left behind.
  }
  tempDirs.delete(dir);
}

/**
 * Runs one check with a hard timeout: { stdout, code, timedOut, spawnError }. With `talk`, stdin stays open:
 * talk({ write, end }) returns the reader of each stdout line, and end() ends the process tree. Never rejects.
 */
function run(bin, args, { cwd, env, timeoutMs, killGraceMs, talk = null }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = start(bin, args, { cwd, env, windowsHide: true, detached: !WIN, stdio: [talk ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ stdout: '', code: null, timedOut: false, spawnError: true });
      return;
    }
    active.add(child);
    let stdout = '';
    let timedOut = false;
    let settled = false;
    let ending = false;
    let grace = null;
    let exited = false;
    let exitCode = null;
    // After exit only POSIX kills the group, whose id stays reserved while it has members; a Windows pid may be reused.
    const kill = () => {
      if (!exited || !WIN) killTree(child);
    };
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      active.delete(child);
      resolve({ stdout, timedOut, spawnError: false, ...r });
    };
    // A grandchild that holds the pipe keeps `close` away; end without it after the grace time.
    const giveUp = () => {
      if (grace) return;
      grace = setTimeout(() => {
        if (exited) kill();
        child.stdout.destroy();
        finish({ code: exitCode });
      }, Math.max(1, killGraceMs));
    };
    const end = () => {
      if (ending || settled) return;
      ending = true;
      clearTimeout(timer);
      kill();
      giveUp();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      end();
    }, Math.max(1, timeoutMs));
    let onLine = null;
    let buf = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (stdout.length + d.length > MAX_STDOUT_CHARS) {
        end();
        return;
      }
      stdout += d;
      if (!onLine) return;
      const parts = (buf + d).split('\n');
      buf = parts.pop();
      for (const line of parts) if (!ending) onLine(line);
    });
    child.on('error', () => finish({ code: null, spawnError: true }));
    child.on('exit', (code) => {
      exitCode = code;
      exited = true;
      clearTimeout(timer);
      giveUp();
    });
    child.on('close', (code) => finish({ code }));
    if (talk) {
      child.stdin.on('error', () => {}); // the tool may end before reading
      onLine = talk({ write: (message) => child.stdin.write(`${JSON.stringify(message)}\n`), end });
    }
  });
}

/** Claude Code's own usage text; `/usage` is answered by the command line itself, without a model. */
export const askClaude = (claude, { env, ...opts }) =>
  run(claude, ['-p', '/usage', '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'user', '--no-session-persistence', '--model', 'haiku'], { ...opts, env: bgEnv(env) });

/**
 * Codex's rate limits from its app server, as `answer` (the whole reply message, or null). Only these three messages
 * may ever be sent: the same server also takes requests that spend the user's limit resets or start a run.
 */
export async function askCodex(codex, opts) {
  let answer = null;
  const talk = ({ write, end }) => {
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'am-reviewers', title: 'am reviewer check', version: '1' } } });
    return (line) => {
      const message = parseJson(line);
      // A message with a method is the server's own notification or request, whatever its id.
      if (!isObject(message) || message.method !== undefined) return;
      if (message.id === 1 && message.error === undefined) {
        write({ method: 'initialized' });
        write({ id: 2, method: 'account/rateLimits/read' });
      } else if (message.id === 1 || message.id === 2) {
        answer = message;
        end();
      }
    };
  };
  const r = await run(codex, ['app-server', '-c', 'mcp_servers={}'], { ...opts, talk });
  return { ...r, answer };
}

/** Antigravity's usage as JSON. */
export const askAgy = (agy, { env, ...opts }) => run(agy, ['usage', '--json'], { ...opts, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' } });

// --- Reading: what the answer says about the reviewer's model ---

const left = () => ({ state: 'left' });
const unknown = (reason) => ({ state: 'unknown', reason });
const out = (reason, resets = null) => ({ state: 'out', reason, resets });

/** Why a run that gave no readable answer gave none. */
const failure = (raw) => unknown(raw.spawnError ? REASONS.start : raw.timedOut ? REASONS.timeout : raw.code !== 0 ? REASONS.exit : REASONS.shape);

/** A date as `YYYY-MM-DD HH:mm` in this PC's time, or null. */
export function localTime(value) {
  const d = new Date(value);
  const year = d.getFullYear();
  if (!(year >= 2000 && year <= 9999)) return null;
  const two = (n) => String(n).padStart(2, '0');
  return `${year}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
const latest = (times) => {
  const known = times.filter((t) => localTime(t) !== null);
  return known.length ? localTime(Math.max(...known)) : null;
};

/**
 * The verdict over the limits that apply, [{ full, resets }]: `full` is null when it cannot be read; `resets` in ms.
 * One used-up limit is enough to leave the tool out; without one, a limit that cannot be read makes the usage unknown.
 */
function judge(limits) {
  const full = limits.filter((l) => l.full);
  if (full.length) return out(REASONS.usedUp, latest(full.map((l) => l.resets)));
  return !limits.length || limits.some((l) => l.full === null) ? unknown(REASONS.shape) : left();
}

const CLAUDE_LIMIT = /^\s*Current (session|week \(([^)]*)\))\s*:\s*(.*)$/i;
const CLAUDE_USED = /^(\d+(?:\.\d+)?)% used\b(.*)$/i;
const SAFE_TIME = /^[A-Za-z0-9,:()/_+\- ]{1,60}$/;

/** The usage text of Claude Code: the session, the week over all models and the week of the reviewer's own model. */
export function readClaude(raw, model) {
  const all = parseJson(raw.stdout);
  // The JSON output is one result, or a list of events that holds it.
  const answer = Array.isArray(all) ? all.findLast((e) => e?.type === 'result') : all;
  if (!isObject(answer) || answer.local_command !== 'usage' || typeof answer.result !== 'string') return failure(raw);
  let read = false;
  let unread = false; // a limit that applies, in words not known here
  for (const line of answer.result.split(/\r?\n/)) {
    const m = CLAUDE_LIMIT.exec(line);
    if (!m) continue;
    const week = m[2]?.toLowerCase();
    if (week !== undefined && week !== 'all models' && !week.includes(model.toLowerCase())) continue;
    const used = CLAUDE_USED.exec(m[3]);
    if (!used) {
      unread = true;
      continue;
    }
    read = true;
    if (Number(used[1]) < 100) continue;
    const resets = /\bresets\s+([^·]+)/i.exec(used[2])?.[1].trim() ?? '';
    return out(REASONS.usedUp, SAFE_TIME.test(resets) ? resets : null);
  }
  return read && !unread ? left() : failure(raw);
}

/** Codex's reply to account/rateLimits/read: the ordinary limits, and a separate limit that names the reviewer's model. */
export function readCodex(raw, model) {
  if (!raw.answer) return failure(raw);
  if (raw.answer.error !== undefined) return unknown(REASONS.refused);
  const result = isObject(raw.answer.result) ? raw.answer.result : {};
  const named = (text) => model !== '' && typeof text === 'string' && text.toLowerCase().includes(model.toLowerCase());
  const byId = isObject(result.rateLimitsByLimitId) ? Object.entries(result.rateLimitsByLimitId) : [];
  const own = byId.filter(([id, s]) => isObject(s) && [id, s.limitId, s.limitName, s.normalModelSlug].some(named)).map(([, s]) => s);
  // A window that is null does not exist on this plan.
  const windows = [result.rateLimits, ...own].filter(isObject).flatMap((s) => [s.primary, s.secondary]).filter(isObject);
  const verdict = judge(windows.map((w) => ({ full: isNumber(w.usedPercent) ? w.usedPercent >= 100 : null, resets: isNumber(w.resetsAt) ? w.resetsAt * 1000 : NaN })));
  return verdict.state !== 'out' && result.ordinaryUsageAllowed === false ? out(REASONS.usedUp) : verdict;
}

/** The percent left that the answer's text (lines of group, bucket, percent and time, split by tabs) gives a bucket, or null. */
function percentInText(text, group, bucket) {
  for (const line of typeof text === 'string' ? text.split(/\r?\n/) : []) {
    const cells = line.split('\t').map((c) => c.trim());
    const m = cells[0] === group && cells[1] === bucket ? /^(\d+(?:\.\d+)?)%$/.exec(cells[2] ?? '') : null;
    if (m) return Number(m[1]);
  }
  return null;
}

/** Antigravity's usage: the buckets of the reviewer's model family. */
export function readAgy(raw, model) {
  const answer = parseJson(raw.stdout);
  const groups = answer?.command?.data?.groups;
  if (!Array.isArray(groups)) return failure(raw);
  const prefix = model.toLowerCase().startsWith('gemini') ? 'gemini-' : '3p-';
  const limits = [];
  for (const group of groups) {
    for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof b?.id !== 'string' || !b.id.startsWith(prefix)) continue;
      // A fraction of 0 may be left out of the JSON, so the text decides when it is missing.
      const rest = isNumber(b.remaining_fraction) ? b.remaining_fraction : percentInText(answer.response, group.name, b.name);
      limits.push({ full: rest === null ? null : rest <= 0, resets: typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN });
    }
  }
  return judge(limits);
}

// --- The list ---

/** The output lines for the verdicts [{ tool, state, reason, resets }], in the order given. */
export function listLines(verdicts) {
  const can = verdicts.filter((v) => v.state !== 'out').map((v) => v.tool);
  const names = can.length === 1 ? [`${can[0]} 1`, `${can[0]} 2`] : can;
  return [
    ...(names.length ? names.map((n) => `Reviewer: ${n}`) : [NO_REVIEWER]),
    ...verdicts.filter((v) => v.state === 'out').map((v) => `Left out: ${v.tool} - ${v.reason}${v.resets ? `, resets ${v.resets}` : ''}`),
    ...verdicts.filter((v) => v.state === 'unknown').map((v) => `Usage unknown: ${v.tool} - ${v.reason}`),
  ];
}

/** Prints the reviewers to start and returns the exit code. `timeoutMs` holds for each tool. */
export async function main(argv, { cwd = process.cwd(), env = process.env, timeoutMs = TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, homeDir = os.homedir(), out: stream = process.stdout, agentFile = AGENT } = {}) {
  const say = (s) => stream.write(`${s}\n`);
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith('-')) {
    say(USAGE);
    return 1;
  }
  const bad = checkBrief(argv[0], cwd);
  if (bad) {
    say(bad);
    return 1;
  }
  const builtin = frontmatterModels(agentFile);
  if (builtin.error) {
    say(`the reviewer's built-in model and effort cannot be read: ${builtin.error}`);
    return 1;
  }
  const file = userModelsFile(env);
  const cfg = readUserModels(file);
  // With a broken file the Codex and Antigravity scripts give no answer, while the Claude reviewer runs on its built-in values.
  if (cfg.error) say(`the user model settings cannot be used (fix or remove the file): ${cfg.error}`);
  const user = cfg.error ? { model: {}, effort: {} } : cfg;
  const own = resolveOwn(user, 'second-opinion', builtin);
  if (own.model !== builtin.model || own.effort !== builtin.effort) say(reviewerLine(own, file));
  const codexModel = user.model['codex-opinion'] ?? CODEX_ARGS.find((a) => a.startsWith('model='))?.slice('model='.length) ?? '';
  const agyModel = user.model['antigravity-opinion'] ?? ANTIGRAVITY_MODEL;

  // Outside the repository, so that no project settings or hooks of it take part.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'am-reviewers-'));
  tempDirs.add(dir);
  const opts = { cwd: dir, env, timeoutMs, killGraceMs };
  const checkClaude = async () => {
    const claude = findClaude(env);
    // Inside a Claude Code session the subagent answers, also without a claude command.
    if (!claude) return env.CLAUDECODE ? unknown(REASONS.noCli) : out(REASONS.missing);
    return readClaude(await askClaude(claude, opts), own.model);
  };
  const checkCodex = async () => {
    const codex = findCodex(env);
    if (!codex) return out(REASONS.missing);
    if (cfg.error) return out(REASONS.userFile);
    // The check runs in another folder, where a relative PATH entry would point elsewhere.
    return readCodex(await askCodex({ ...codex, file: path.resolve(codex.file) }, opts), codexModel);
  };
  const checkAgy = async () => {
    const agy = findAgy(env);
    if (!agy) return out(REASONS.missing);
    if (cfg.error) return out(REASONS.userFile);
    if (settingsProblem(homeDir)) return out(REASONS.agySettings);
    return readAgy(await askAgy(agy, opts), agyModel);
  };
  try {
    const [claude, codex, agy] = await Promise.all([checkClaude(), checkCodex(), checkAgy()]);
    for (const line of listLines([{ tool: 'Claude', ...claude }, { tool: 'Codex', ...codex }, { tool: 'Antigravity', ...agy }])) say(line);
    return 0;
  } finally {
    removeTemp(dir);
  }
}

// Compare real paths: import.meta.url has symlinks resolved, argv[1] does not.
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  // A session that is stopped or times out ends this script; take the running checks down with it.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      for (const child of active) killTree(child);
      for (const dir of tempDirs) removeTemp(dir);
      process.exit(1);
    });
  }
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
