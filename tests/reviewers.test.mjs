// Run: node --test tests/reviewers.test.mjs
// Every run uses the fake tools and temporary folders: the real claude, codex and agy and their settings are never touched.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { settingsFiles } from '../plugin/scripts/antigravity-opinion.mjs';
import { CODEX_ARGS, reviewerLine } from '../plugin/scripts/codex-opinion.mjs';
import { NO_REVIEWER, REASONS, listLines, localTime, main, readAgy, readClaude, readCodex } from '../plugin/scripts/reviewers.mjs';
import { OPINION_MODELS, frontmatterModels } from '../plugin/scripts/user-models.mjs';
import { main as utilMain } from '../util/scripts/reviewers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(here, '..');
const SCRIPT = path.join(REPO, 'plugin', 'scripts', 'reviewers.mjs');
const WIN = process.platform === 'win32';
const BRIEF = '.am/x/brief.md';
const FAKES = { claude: 'fake-claude.mjs', codex: 'fake-codex.mjs', agy: 'fake-antigravity.mjs' };
const SECRET = 'secret-account';

const bases = [];
after(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A repository folder with a brief, one folder per fake tool, a home, and a folder for the script's temporary files. */
function setup() {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'am-reviewers-test-')));
  bases.push(base);
  const t = { base, repo: path.join(base, 'repo'), home: path.join(base, 'home'), config: path.join(base, 'config'), log: path.join(base, 'calls.jsonl') };
  mkdirSync(path.join(t.repo, '.am', 'x'), { recursive: true });
  writeFileSync(path.join(t.repo, BRIEF), '## Choices\n1. Cache: A or B\n');
  mkdirSync(t.home);
  for (const [name, fake] of Object.entries(FAKES)) {
    const dir = path.join(base, `bin-${name}`);
    mkdirSync(dir);
    if (WIN) writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "${path.join(here, fake)}" %*\r\n`);
    else {
      // No exec: sh stays the parent of node, so a kill has a process tree to end.
      writeFileSync(path.join(dir, name), `#!/bin/sh\n"${process.execPath}" "${path.join(here, fake)}" "$@"\n`);
      chmodSync(path.join(dir, name), 0o755);
    }
  }
  return t;
}
/** The environment of a run: only the given fakes on PATH, no user models file, and not inside a Claude Code session. */
function envOf(t, tools = Object.keys(FAKES), extra = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: t.config, PATH: tools.map((n) => path.join(t.base, `bin-${n}`)).join(path.delimiter), FAKE_USAGE_LOG: t.log, ...extra };
  if (!('CLAUDECODE' in extra)) delete env.CLAUDECODE;
  return env;
}
async function call(t, { argv = [BRIEF], tools, extra, run = main, ...opts } = {}) {
  let text = '';
  const code = await run(argv, { cwd: t.repo, env: envOf(t, tools, extra), homeDir: t.home, out: { write: (s) => (text += s) }, ...opts });
  return { code, text, lines: text.trimEnd().split('\n') };
}
const calls = (t) => (existsSync(t.log) ? readFileSync(t.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
function userFile(t, value) {
  const file = path.join(t.config, 'am', 'models.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
// A killed process whose parent is gone waits as a zombie until PID 1 reaps it; it counts as ended here.
function running(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!existsSync('/proc/self/stat')) return true;
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0] !== 'Z';
  } catch {
    return false;
  }
}
/** Every fake that ran has ended and its working folder is gone. */
async function assertClean(t, count) {
  const ran = calls(t).filter((c) => c.pid);
  assert.equal(ran.length, count);
  for (const { tool, pid, cwd } of ran) {
    for (let i = 0; i < 50 && running(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!running(pid), `${tool} still running`);
    assert.ok(!existsSync(cwd), `${tool}: temporary folder left`);
    assert.ok(path.relative(t.repo, cwd).startsWith('..'), `${tool} ran inside the repository`);
  }
}

// What a finished run hands to the readers.
const raw = (value, rest = {}) => ({ stdout: typeof value === 'string' ? value : JSON.stringify(value), code: 0, timedOut: false, spawnError: false, ...rest });
const LEFT = { state: 'left' };
const unknown = (reason) => ({ state: 'unknown', reason });
const usedUp = (resets = null) => ({ state: 'out', reason: REASONS.usedUp, resets });
// The reasons for a run without an answer, the same for each tool.
const FAILED = [
  [raw('', { spawnError: true, code: null }), REASONS.start],
  [raw('', { timedOut: true, code: null }), REASONS.timeout],
  [raw('', { code: 1 }), REASONS.exit],
  [raw(''), REASONS.shape],
  [raw('{"cut'), REASONS.shape],
  [raw('null'), REASONS.shape],
  [raw('[]'), REASONS.shape],
];

// --- The list ---

test('listLines: each of the 8 combinations, numbered when one tool is left', () => {
  const tools = ['Claude', 'Codex', 'Antigravity'];
  for (let mask = 0; mask < 8; mask++) {
    const verdicts = tools.map((tool, i) => (mask & (1 << i) ? { tool, state: 'left' } : { tool, state: 'out', reason: REASONS.missing, resets: null }));
    const can = tools.filter((_, i) => mask & (1 << i));
    const names = can.length === 1 ? [`${can[0]} 1`, `${can[0]} 2`] : can;
    const expected = [...(names.length ? names.map((n) => `Reviewer: ${n}`) : [NO_REVIEWER]), ...tools.filter((x) => !can.includes(x)).map((x) => `Left out: ${x} - not installed`)];
    assert.deepEqual(listLines(verdicts), expected, `mask ${mask}`);
  }
  // Unknown usage counts as left; a reset time follows the reason.
  assert.deepEqual(
    listLines([{ tool: 'Claude', ...usedUp('Dec 24, 5am (Asia/Seoul)') }, { tool: 'Codex', ...unknown(REASONS.timeout) }, { tool: 'Antigravity', ...usedUp() }]),
    ['Reviewer: Codex 1', 'Reviewer: Codex 2', 'Left out: Claude - usage limit reached, resets Dec 24, 5am (Asia/Seoul)', 'Left out: Antigravity - usage limit reached', 'Usage unknown: Codex - no answer in time'],
  );
});

// --- The readers ---

test('readClaude: the session, the week over all models and the week of the reviewer model', () => {
  const read = (...lines) => readClaude(raw({ local_command: 'usage', result: lines.join('\n') }), 'opus');
  const week = 'Current week (all models): 58% used · day 7 of 7 · resets Dec 24, 5am (Asia/Seoul)';
  assert.deepEqual(read('You use a plan', '', week, 'Current week (Fable): 0% used'), LEFT);
  assert.deepEqual(read('Current session: 99% used', week), LEFT);
  assert.deepEqual(read('Current session: 100% used · resets Dec 23, 9pm (Asia/Seoul)', week), usedUp('Dec 23, 9pm (Asia/Seoul)'));
  assert.deepEqual(read(week.replace('58', '100')), usedUp('Dec 24, 5am (Asia/Seoul)'));
  assert.deepEqual(read(week, 'Current week (Opus): 100% used'), usedUp());
  assert.deepEqual(read(week, 'Current week (Fable): 100% used · resets Dec 24, 5am'), LEFT, "another model's limit");
  // Percentages elsewhere in the text are not limits.
  assert.deepEqual(read(week, '  100%  Review the plugin', '  Top skills: /am:plan 100%'), LEFT);
  // The first used-up line gives the time, and a time with other characters or too long is left out.
  assert.deepEqual(read('Current session: 100% used · resets 9pm', week.replace('58', '100')), usedUp('9pm'));
  assert.deepEqual(read('Current session: 100% used · resets <b>soon</b>'), usedUp());
  assert.deepEqual(read(`Current session: 100% used · resets ${'x'.repeat(61)}`), usedUp());
  assert.deepEqual(read('No limits here'), unknown(REASONS.shape));
  assert.deepEqual(read('Current week (Fable): 5% used'), unknown(REASONS.shape));
  // A limit that applies but cannot be read is shown as unknown, unless another one is used up.
  assert.deepEqual(read('Current session: limit reached · resets 9pm', week), unknown(REASONS.shape));
  assert.deepEqual(read(week, 'Current week (Opus): limit reached'), unknown(REASONS.shape));
  assert.deepEqual(read('Current session: limit reached', week.replace('58', '100')), usedUp('Dec 24, 5am (Asia/Seoul)'));
  assert.deepEqual(read(week, 'Current week (Fable): limit reached'), LEFT, "another model's limit");
  // The answer can also be a list of events, as parseResult of orchestrator.mjs expects; its last result counts.
  const events = (result) => raw([{ type: 'system', subtype: 'init' }, { type: 'result', local_command: 'usage', result }]);
  assert.deepEqual(readClaude(events('Current session: 100% used · resets 9pm'), 'opus'), usedUp('9pm'));
  assert.deepEqual(readClaude(events(week), 'opus'), LEFT);
  assert.deepEqual(readClaude(raw([null, { type: 'system' }]), 'opus'), unknown(REASONS.shape));
  // An answer of a model to the words "/usage" is not the usage text.
  assert.deepEqual(readClaude(raw({ result: 'Current session: 100% used' }), 'opus'), unknown(REASONS.shape));
  assert.deepEqual(readClaude(raw({ local_command: 'usage', result: null }), 'opus'), unknown(REASONS.shape));
  for (const [r, reason] of FAILED) assert.deepEqual(readClaude(r, 'opus'), unknown(reason), reason);
});

test('readCodex: used-up windows, ordinaryUsageAllowed, a limit of the reviewer model', () => {
  const read = (result, model = 'gpt-6.1-sol') => readCodex({ ...raw(''), answer: { id: 2, result } }, model);
  const T1 = 1798036285;
  const T2 = 1798356456;
  const w = (usedPercent, resetsAt = T1) => ({ usedPercent, resetsAt });
  assert.deepEqual(read({ ordinaryUsageAllowed: true, rateLimits: { primary: w(37), secondary: w(99) } }), LEFT);
  assert.deepEqual(read({ ordinaryUsageAllowed: null, rateLimits: { primary: w(37), secondary: null } }), LEFT);
  assert.deepEqual(read({ rateLimits: { primary: w(100), secondary: w(79, T2) } }), usedUp(localTime(T1 * 1000)));
  assert.deepEqual(read({ rateLimits: { primary: w(5), secondary: w(100, T2) } }), usedUp(localTime(T2 * 1000)));
  assert.deepEqual(read({ rateLimits: { primary: w(100, T2), secondary: w(120, T1) } }), usedUp(localTime(T2 * 1000)), 'the latest time');
  assert.deepEqual(read({ rateLimits: { primary: w(100, null), secondary: null } }), usedUp());
  assert.deepEqual(read({ ordinaryUsageAllowed: false, rateLimits: { primary: w(10), secondary: null } }), usedUp());
  assert.deepEqual(read({ ordinaryUsageAllowed: false, rateLimits: null }), usedUp());
  for (const result of [null, 'x', {}, { ordinaryUsageAllowed: true, rateLimits: {} }, { ordinaryUsageAllowed: null, rateLimits: { primary: null, secondary: null } }, { rateLimits: { primary: w(null), secondary: w(5) } }, { rateLimits: { primary: w('100') } }]) {
    assert.deepEqual(read(result), unknown(REASONS.shape), JSON.stringify(result));
  }
  // A separate limit counts only when it names the reviewer's model.
  const byId = (limitName) => ({ rateLimits: { primary: w(5) }, rateLimitsByLimitId: { codex: { limitName: null, primary: w(5) }, other: { limitName, primary: w(100) } } });
  assert.deepEqual(read(byId('GPT-6.1-Sol')), usedUp(localTime(T1 * 1000)));
  assert.deepEqual(read(byId('GPT-6.1-Spark')), LEFT);
  assert.deepEqual(read(byId('GPT-6.1-Sol'), ''), LEFT, 'no model known');
  assert.deepEqual(readCodex({ ...raw(''), answer: { id: 2, error: { message: SECRET } } }, 'm'), unknown(REASONS.refused));
  for (const [r, reason] of FAILED) assert.deepEqual(readCodex({ ...r, answer: null }, 'm'), unknown(reason), reason);
});

test("readAgy: the buckets of the reviewer model's family, the text when a fraction is missing", () => {
  const T1 = '2026-12-23T11:23:35Z';
  const T2 = '2026-12-25T07:01:08Z';
  const answer = (gemini, other, response = '') => raw({
    response,
    command: { data: { groups: [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly', reset_time: T2, ...gemini[0] }, { id: 'gemini-5h', name: 'Five', reset_time: T1, ...gemini[1] }] },
      { name: 'Others', buckets: [{ id: '3p-weekly', name: 'Weekly', ...other[0] }, { id: '3p-5h', name: 'Five', ...other[1] }] },
    ] } },
  });
  const f = (a, b) => [{ remaining_fraction: a }, { remaining_fraction: b }];
  assert.deepEqual(readAgy(answer(f(0.01, 1), f(0, 0)), 'gemini-4-neon-high'), LEFT, "the other family's limits do not count");
  assert.deepEqual(readAgy(answer(f(0, 0), f(1, 0.5)), 'claude-x'), LEFT);
  assert.deepEqual(readAgy(answer(f(0.5, 0), f(1, 1)), 'gemini-x'), usedUp(localTime(T1)));
  assert.deepEqual(readAgy(answer(f(0, 0), f(1, 1)), 'gemini-x'), usedUp(localTime(T2)), 'the latest time');
  assert.deepEqual(readAgy(answer(f(1, 1), f(1, 0)), 'gpt-x'), usedUp());
  // A missing fraction: the bucket's own line of the text decides.
  const text = (weekly, five) => `Gemini Models\tWeekly\t${weekly}\t${T2}\nOthers\tFive\t0%\t\nGemini Models\tFive\t${five}\t${T1}`;
  assert.deepEqual(readAgy(answer([{ remaining_fraction: 0.4 }, {}], f(1, 1), text('40%', '0%')), 'gemini-x'), usedUp(localTime(T1)));
  assert.deepEqual(readAgy(answer([{ remaining_fraction: 0.4 }, {}], f(1, 1), text('40%', '3%')), 'gemini-x'), LEFT);
  assert.deepEqual(readAgy(answer([{ remaining_fraction: 0.4 }, { remaining_fraction: null }], f(1, 1)), 'gemini-x'), unknown(REASONS.shape));
  assert.deepEqual(readAgy(answer([{ remaining_fraction: 0 }, {}], f(1, 1)), 'gemini-x'), usedUp(localTime(T2)), 'one used-up limit is enough');
  for (const value of [{ command: { data: { groups: [] } } }, { command: { data: { groups: [null, { buckets: null }, { buckets: [null, { id: 3 }] }] } } }, { command: null }, {}]) {
    assert.deepEqual(readAgy(raw(value), 'gemini-x'), unknown(REASONS.shape), JSON.stringify(value));
  }
  for (const [r, reason] of FAILED) assert.deepEqual(readAgy(r, 'gemini-x'), unknown(reason), reason);
});

test("localTime: this PC's time, or null for what is not a date", () => {
  assert.equal(localTime(new Date(2026, 0, 2, 3, 4).getTime()), '2026-01-02 03:04');
  for (const v of [NaN, Infinity, 'x', 0, 1e18]) assert.equal(localTime(v), null, String(v));
});

// --- Whole runs with the fake tools ---

test('all three asked at once: fixed arguments, only the three Codex messages, nothing left behind', async () => {
  const t = setup();
  const r = await call(t, { extra: { CLAUDECODE: '1' } });
  assert.deepEqual(r, { code: 0, text: 'Reviewer: Claude\nReviewer: Codex\nReviewer: Antigravity\n', lines: r.lines });
  const all = calls(t);
  const of = (tool) => all.filter((c) => c.tool === tool);
  assert.deepEqual(of('claude')[0].argv, ['-p', '/usage', '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'user', '--no-session-persistence', '--model', 'haiku']);
  assert.equal(of('claude')[0].claudecode, null, "the parent session's variables are left out");
  assert.deepEqual(of('codex')[0].argv, ['app-server', '-c', 'mcp_servers={}']);
  assert.deepEqual(of('codex').slice(1).map((c) => c.method), ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.deepEqual(of('agy')[0].argv, ['usage', '--json']);
  assert.equal(of('agy')[0].update, '1');
  await assertClean(t, 3);
});

test('nothing installed: no reviewer and exit 0; inside Claude Code the subagent still counts', async () => {
  const t = setup();
  const none = await call(t, { tools: [] });
  assert.equal(none.code, 0);
  assert.deepEqual(none.lines, [NO_REVIEWER, 'Left out: Claude - not installed', 'Left out: Codex - not installed', 'Left out: Antigravity - not installed']);
  const inside = await call(t, { tools: [], extra: { CLAUDECODE: '1' } });
  assert.equal(inside.code, 0);
  assert.deepEqual(inside.lines, ['Reviewer: Claude 1', 'Reviewer: Claude 2', 'Left out: Codex - not installed', 'Left out: Antigravity - not installed', `Usage unknown: Claude - ${REASONS.noCli}`]);
  assert.deepEqual(calls(t), []);
});

test('used-up limits leave the tools out, and no account value is printed', async () => {
  const t = setup();
  const at = 1798036285;
  const r = await call(t, { extra: {
    FAKE_CLAUDE_USAGE: JSON.stringify({ local_command: 'usage', result: `Account ${SECRET}\nCurrent session: 100% used · resets 9pm (Asia/Seoul)` }),
    FAKE_CODEX_USAGE: JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt: at } }, accountId: SECRET } }),
  } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines, ['Reviewer: Antigravity 1', 'Reviewer: Antigravity 2', 'Left out: Claude - usage limit reached, resets 9pm (Asia/Seoul)', `Left out: Codex - usage limit reached, resets ${localTime(at * 1000)}`]);
  await assertClean(t, 3);
});

test('errors and broken answers: every tool stays in the list as unknown, with fixed words only', async () => {
  const t = setup();
  const fail = await call(t, { extra: { FAKE_CLAUDE_USAGE: 'fail', FAKE_CODEX_USAGE: 'fail', FAKE_AGY_USAGE: 'fail' } });
  const shown = (...reasons) => ['Reviewer: Claude', 'Reviewer: Codex', 'Reviewer: Antigravity', ...['Claude', 'Codex', 'Antigravity'].map((n, i) => `Usage unknown: ${n} - ${reasons[i]}`)];
  assert.equal(fail.code, 0);
  assert.deepEqual(fail.lines, shown(REASONS.exit, REASONS.exit, REASONS.exit));
  const broken = await call(t, { extra: { FAKE_CLAUDE_USAGE: `{"${SECRET}`, FAKE_CODEX_USAGE: JSON.stringify({ id: 2, error: { message: SECRET } }), FAKE_AGY_USAGE: SECRET } });
  assert.deepEqual(broken.lines, shown(REASONS.shape, REASONS.refused, REASONS.shape));
  const refused = await call(t, { tools: ['codex'], extra: { FAKE_CODEX_USAGE: 'refuse' } });
  assert.deepEqual(refused.lines.slice(0, 2), ['Reviewer: Codex 1', 'Reviewer: Codex 2']);
  assert.equal(refused.lines.at(-1), `Usage unknown: Codex - ${REASONS.refused}`);
  // Refused at the start: nothing more was asked.
  assert.deepEqual(calls(t).filter((c) => c.method).map((c) => c.method).at(-1), 'initialize');
  for (const { text } of [fail, broken, refused]) assert.ok(!text.includes(SECRET), text);
  await assertClean(t, 7);
});

test('a timeout ends the whole process tree of each tool and removes the folder', async () => {
  const t = setup();
  const r = await call(t, { timeoutMs: 2500, extra: { FAKE_CLAUDE_USAGE: 'hang', FAKE_CODEX_USAGE: 'hang', FAKE_AGY_USAGE: 'hang' } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines.slice(3), ['Claude', 'Codex', 'Antigravity'].map((n) => `Usage unknown: ${n} - ${REASONS.timeout}`));
  await assertClean(t, 3);
});

test('an answer past the size limit is not collected', async () => {
  const t = setup();
  const file = path.join(t.base, 'bin-agy', 'big.mjs');
  writeFileSync(file, `process.stdout.write('x'.repeat(3 * 1024 * 1024)); setInterval(() => {}, 1000);\n`);
  if (WIN) writeFileSync(path.join(t.base, 'bin-agy', 'agy.cmd'), `@"${process.execPath}" "${file}"\r\n`);
  else writeFileSync(path.join(t.base, 'bin-agy', 'agy'), `#!/bin/sh\n"${process.execPath}" "${file}"\n`);
  const started = Date.now();
  const r = await call(t, { tools: ['agy'] });
  assert.match(r.lines.at(-1), /^Usage unknown: Antigravity - /);
  assert.ok(Date.now() - started < 15000, 'ended before the time limit');
});

test('a broken user models file: a warning, Codex and Antigravity left out without a call, Claude kept', async () => {
  const t = setup();
  const file = userFile(t, 'not json');
  const r = await call(t);
  assert.equal(r.code, 0);
  assert.ok(r.lines[0].startsWith(`the user model settings cannot be used (fix or remove the file): ${file}`), r.text);
  assert.deepEqual(r.lines.slice(1), ['Reviewer: Claude 1', 'Reviewer: Claude 2', `Left out: Codex - ${REASONS.userFile}`, `Left out: Antigravity - ${REASONS.userFile}`]);
  assert.deepEqual(calls(t).map((c) => c.tool), ['claude']);
});

test("the user's models: the Claude reviewer line, and the limits of the models named there", async () => {
  const t = setup();
  const builtin = frontmatterModels(path.join(REPO, 'plugin', 'agents', 'second-opinion.md'));
  const model = OPINION_MODELS.find((m) => m !== builtin.model);
  const file = userFile(t, { model: { 'second-opinion': model, 'antigravity-opinion': 'claude-x', 'codex-opinion': 'my-codex' } });
  const w = (usedPercent) => ({ primary: { usedPercent } });
  const extra = {
    FAKE_CLAUDE_USAGE: JSON.stringify({ local_command: 'usage', result: `Current session: 1% used\nCurrent week (${model}): 100% used` }),
    FAKE_CODEX_USAGE: JSON.stringify({ id: 2, result: { rateLimits: w(1), rateLimitsByLimitId: { a: { limitName: 'My-Codex', ...w(100) } } } }),
    FAKE_AGY_USAGE: JSON.stringify({ command: { data: { groups: [{ buckets: [{ id: '3p-5h', remaining_fraction: 0 }, { id: 'gemini-5h', remaining_fraction: 1 }] }] } } }),
  };
  const r = await call(t, { extra });
  assert.deepEqual(r.lines, [reviewerLine({ model, effort: builtin.effort }, file), NO_REVIEWER, ...['Claude', 'Codex', 'Antigravity'].map((n) => `Left out: ${n} - usage limit reached`)]);
  assert.equal(r.code, 0);
  // Without the file the same answers are about other models.
  rmSync(file);
  assert.ok(!CODEX_ARGS.includes('model=my-codex'));
  assert.deepEqual((await call(t, { extra })).lines, ['Reviewer: Claude', 'Reviewer: Codex', 'Reviewer: Antigravity']);
});

test("an allow rule in agy's settings: Antigravity is left out and agy does not run", async () => {
  const t = setup();
  const file = settingsFiles(t.home)[0];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ permissions: { allow: [SECRET] } }));
  const r = await call(t);
  assert.deepEqual(r.lines, ['Reviewer: Claude', 'Reviewer: Codex', `Left out: Antigravity - ${REASONS.agySettings}`]);
  assert.ok(!calls(t).some((c) => c.tool === 'agy'));
});

test('bad arguments, a bad brief or unreadable instructions: exit 1 before any tool runs', async () => {
  const t = setup();
  writeFileSync(path.join(t.base, 'outside.md'), 'x');
  for (const argv of [[], [''], ['--as'], ['-x'], [BRIEF, '--as', '1'], [BRIEF, BRIEF]]) {
    const r = await call(t, { argv });
    assert.deepEqual([r.code, r.text], [1, 'usage: node reviewers.mjs <brief .md file under .am/>\n'], JSON.stringify(argv));
  }
  const outside = await call(t, { argv: ['../outside.md'] });
  assert.equal(outside.code, 1);
  assert.match(outside.text, /inside \.am/);
  const agentFile = await call(t, { agentFile: path.join(t.base, 'outside.md') });
  assert.equal(agentFile.code, 1);
  assert.match(agentFile.text, /^the reviewer's built-in model and effort cannot be read: /);
  assert.deepEqual(calls(t), []);
});

test('the am-util copy reads the reviewer instructions beside it, and the CLI prints the list', async () => {
  const t = setup();
  // No agentFile: a missing copy of the instructions would be exit 1.
  assert.equal((await call(t, { run: utilMain, tools: [] })).code, 0);
  const env = { ...envOf(t, ['codex']), USERPROFILE: t.home, HOME: t.home };
  // taskkill, which ends the process tree, is found through the script's own PATH.
  if (WIN) env.PATH += `${path.delimiter}${path.join(process.env.SystemRoot, 'System32')}`;
  const r = spawnSync(process.execPath, [SCRIPT, BRIEF], { cwd: t.repo, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, 'Reviewer: Codex 1\nReviewer: Codex 2\nLeft out: Claude - not installed\nLeft out: Antigravity - not installed\n');
  assert.equal(r.stderr, '');
  await assertClean(t, 1);
});
