// Run: node --test tests/claude-opinion.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_HEADER, buildPrompt, checkBrief, claudeArgs, main, parseArgs, reviewerName } from '../auto/scripts/claude-opinion.mjs';
import { MAX_BRIEF_BYTES, checkBrief as codexCheckBrief } from '../auto/scripts/codex-opinion.mjs'; // the copy claude-opinion.mjs imports
import { EMPTY_MCP_CONFIG } from '../auto/scripts/stage.mjs';
import { PARENT_SESSION_VARS as STAGE_PARENT_VARS } from '../auto/scripts/agent-stage.mjs';
import * as source from '../plugin/scripts/claude-opinion.mjs';
import { FRONTMATTER, OPINION_MODELS, USER_EFFORTS, frontmatterModels } from '../plugin/scripts/user-models.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'auto', 'scripts', 'claude-opinion.mjs');
const AGENT = path.join(here, '..', 'auto', 'scripts', 'second-opinion.md'); // synced copy of plugin/agents/second-opinion.md
const FAKE = path.join(here, 'fake-claude.mjs');
const WIN = process.platform === 'win32';
const REVIEWER = frontmatterModels(AGENT);
const BODY = readFileSync(AGENT, 'utf8').replace(FRONTMATTER, '').trim();
// The start of the instructions' rule for Claude 2; it lives in the body, never in the prompt's head.
const CLAUDE2_RULE = 'Only when the prompt tells you that you are Claude 2';
const PREAMBLE_START = 'You are the second opinion of the am workflow, run as a separate Claude session';

const bases = [];
after(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

/** A repository folder with .am/x/brief.md, a folder with a fake claude, and an empty folder. */
function setup() {
  const base = mkdtempSync(path.join(tmpdir(), 'am-claude-test-'));
  bases.push(base);
  const repo = path.join(base, 'repo');
  mkdirSync(path.join(repo, '.am', 'x'), { recursive: true });
  writeFileSync(path.join(repo, '.am', 'x', 'brief.md'), '## Choices\n1. Cache: A or B\n');
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  if (WIN) writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${FAKE}" %*\r\n`);
  else {
    // No exec: sh stays the parent of node, so a timeout has a process tree to end.
    writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n"${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(path.join(bin, 'claude'), 0o755);
  }
  const empty = path.join(base, 'empty');
  mkdirSync(empty);
  return { base, repo, bin, empty, log: path.join(base, 'calls.jsonl'), config: path.join(base, 'config') };
}

// CLAUDE_CONFIG_DIR points at the test's own folder, so the user's real models file is never read.
async function call(t, argv, { mode = 'ok', pathDir = t.bin, timeoutMs = 20000, killGraceMs, extra = {}, agentFile } = {}) {
  let text = '';
  const env = { ...process.env, CLAUDE_CONFIG_DIR: t.config, PATH: pathDir, FAKE_CLAUDE_OPINION: mode, FAKE_CLAUDE_OPINION_LOG: t.log };
  delete env.AM_HANDOVER_OWNER; // only a test that sets it sees it
  Object.assign(env, extra);
  const opts = { cwd: t.repo, env, timeoutMs, out: { write: (s) => (text += s) } };
  if (killGraceMs !== undefined) opts.killGraceMs = killGraceMs;
  if (agentFile) opts.agentFile = agentFile;
  const code = await main(argv, opts);
  return { code, text };
}
const calls = (t) => (existsSync(t.log) ? readFileSync(t.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
/** Writes the user models file of the test's config folder and returns its path. */
function userFile(t, text) {
  const file = path.join(t.config, 'am', 'models.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  return file;
}
// Values picked to differ from the built-in ones, so the tests survive a change of defaults.
const other = (now, pool) => pool.find((v) => v !== now);
const BRIEF = '.am/x/brief.md';

test('answer: the fixed read-only flags on the reviewer frontmatter values, an empty MCP config, prompt on stdin', async () => {
  const t = setup();
  const r = await call(t, [BRIEF], { extra: { FAKE_CLAUDE_ANSWER: 'Cache: B\nWhy: fewer writes.\nRisk: none' } });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `${ANSWER_HEADER}\nCache: B\nWhy: fewer writes.\nRisk: none\n`, 'stderr progress stays out');
  const [c] = calls(t);
  const mcpFile = c.argv[c.argv.indexOf('--mcp-config') + 1];
  assert.deepEqual(c.argv, claudeArgs(mcpFile, REVIEWER));
  for (const flag of ['--plugin-dir', '--output-format', '--allowedTools', '--dangerously-skip-permissions']) assert.ok(!c.argv.includes(flag), flag);
  assert.equal(c.mcp, EMPTY_MCP_CONFIG);
  assert.ok(!existsSync(path.dirname(mcpFile)), 'temporary folder removed');
  assert.equal(c.env.DISABLE_AUTOUPDATER, '1');
  assert.equal(c.env.FORCE_PROMPT_CACHING_5M, '1');
  assert.ok(c.stdin.startsWith(PREAMBLE_START), c.stdin.slice(0, 120));
  assert.ok(c.stdin.includes(BODY), 'second-opinion.md body');
  assert.ok(!c.stdin.includes(`model: ${REVIEWER.model}`), 'frontmatter left out');
  assert.ok(c.stdin.endsWith('# Brief\n\n## Choices\n1. Cache: A or B\n'));
  assert.ok(BODY.includes(CLAUDE2_RULE), 'the rule for Claude 2 is in the body');
  assert.equal(c.stdin.split(CLAUDE2_RULE).length, 2, 'no rule line outside the body');
});

test('claudeArgs: exact flags, only known model and effort values', () => {
  assert.deepEqual(claudeArgs('m.json', { model: 'opus', effort: 'high' }), [
    '-p', '--tools', 'Read,Grep,Glob', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', 'm.json', '--disable-slash-commands', '--model', 'opus', '--effort', 'high',
  ]);
  for (const model of ['claude-opus-5-5', 'opus --x', '', undefined]) assert.throws(() => claudeArgs('m', { model, effort: 'high' }), /model/, String(model));
  for (const effort of ['minimal', '', undefined]) assert.throws(() => claudeArgs('m', { model: 'opus', effort }), /effort/, String(effort));
});

test('user file second-opinion values go into the flags; default is ignored; no reviewer line', async () => {
  const t = setup();
  const model = other(REVIEWER.model, OPINION_MODELS);
  const effort = other(REVIEWER.effort, USER_EFFORTS);
  userFile(t, { model: { 'second-opinion': model }, effort: { 'second-opinion': effort } });
  const r = await call(t, [BRIEF]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.text.startsWith(`${ANSWER_HEADER}\n`), r.text);
  const [c] = calls(t);
  assert.deepEqual(c.argv, claudeArgs(c.argv[c.argv.indexOf('--mcp-config') + 1], { model, effort }));

  const t2 = setup();
  userFile(t2, { model: { default: model }, effort: { default: effort } });
  assert.equal((await call(t2, [BRIEF])).code, 0);
  const [c2] = calls(t2);
  assert.deepEqual(c2.argv, claudeArgs(c2.argv[c2.argv.indexOf('--mcp-config') + 1], REVIEWER));
});

test('a bad or broken user file: a warning, then the built-in model and effort; without Claude, not installed', async () => {
  const warning = (file) => `the user model settings cannot be used, so the reviewer runs on its built-in model and effort (fix or remove the file): ${file}`;
  for (const text of ['{"model":{"second-opinion":"claude-opus-5-5"}}', '{"effort":{"second-opinion":"minimal"}}', 'not json']) {
    const t = setup();
    const file = userFile(t, text);
    const r = await call(t, [BRIEF]);
    assert.equal(r.code, 0, r.text);
    assert.ok(r.text.startsWith(warning(file)), r.text);
    assert.ok(r.text.includes(`\n${ANSWER_HEADER}\n`), r.text);
    const cs = calls(t);
    assert.equal(cs.length, 1, text);
    assert.deepEqual(cs[0].argv, claudeArgs(cs[0].argv[cs[0].argv.indexOf('--mcp-config') + 1], REVIEWER));

    const t2 = setup();
    const file2 = userFile(t2, text);
    const r2 = await call(t2, [BRIEF], { pathDir: t2.empty });
    assert.equal(r2.code, 2, r2.text);
    const lines = r2.text.split('\n');
    assert.ok(lines[0].startsWith(warning(file2)), r2.text);
    assert.equal(lines[1], 'Claude is not installed: no claude command on PATH.');
    assert.deepEqual(calls(t2), []);
  }
});

test('the reviewer file without frontmatter: exit 1, no call', async () => {
  const t = setup();
  const agentFile = path.join(t.base, 'agent.md');
  writeFileSync(agentFile, 'no frontmatter here\n');
  const r = await call(t, [BRIEF], { agentFile });
  assert.equal(r.code, 1);
  assert.match(r.text, /^the reviewer's built-in model and effort cannot be read: .*no frontmatter block/);
  assert.deepEqual(calls(t), []);
});

test('the brief check is the one of codex-opinion; bad briefs: exit 1, no call', async () => {
  assert.equal(checkBrief, codexCheckBrief, 'the same function, not a copy');
  const t = setup();
  writeFileSync(path.join(t.base, 'outside.md'), 'secret');
  writeFileSync(path.join(t.repo, '.am', 'x', 'brief.txt'), 'x');
  writeFileSync(path.join(t.repo, '.am', 'big.md'), 'x'.repeat(MAX_BRIEF_BYTES + 1));
  for (const [brief, re] of [['../outside.md', /inside \.am/], ['.am/x/brief.txt', /\.md file/], ['.am/big.md', /larger than/], ['.am/missing.md', /not found/]]) {
    const r = await call(t, [brief]);
    assert.equal(r.code, 1, brief);
    assert.match(r.text, re, brief);
  }
  assert.deepEqual(calls(t), []);
});

test('bad arguments: usage and exit 1 before claude starts', async () => {
  const t = setup();
  const b = BRIEF;
  for (const argv of [[], ['--as', '2'], [b, '--as'], [b, '--as', '3'], [b, '--as=2'], [b, '--as', '2', 'x'], [b, '--as', '1', '--as', '2'], [b, '--model', 'haiku'], ['--as', '2', b]]) {
    const r = await call(t, argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.text, /^usage: node claude-opinion\.mjs/, argv.join(' '));
  }
  assert.deepEqual(calls(t), []);
  assert.deepEqual(parseArgs([b]), { brief: b, as: null, bg: false, session: null, noProjectSettings: false });
  assert.deepEqual(parseArgs([b, '--as', '2']), { brief: b, as: '2', bg: false, session: null, noProjectSettings: false });
});

test('--as: the name line for 1 and 2 right before the note; the same body, with the rule for Claude 2, for all', async () => {
  const t = setup();
  for (const argv of [[BRIEF], [BRIEF, '--as', '1'], [BRIEF, '--as', '2']]) assert.equal((await call(t, argv)).code, 0);
  const [none, one, two] = calls(t);
  assert.ok(!none.stdin.includes('You are Claude '), 'no name line without --as');
  assert.ok(one.stdin.startsWith(`${reviewerName('1')}\n\n${PREAMBLE_START}`));
  assert.ok(two.stdin.startsWith(`${reviewerName('2')}\n\n${PREAMBLE_START}`));
  for (const c of [none, one, two]) {
    assert.ok(c.stdin.includes(BODY));
    assert.equal(c.stdin.split(CLAUDE2_RULE).length, 2, 'the rule only once, in the body');
    assert.ok(c.stdin.endsWith('# Brief\n\n## Choices\n1. Cache: A or B\n'));
  }
  assert.equal(buildPrompt('---\nmodel: x\n---\nbody\n', 'b', '2'), `${reviewerName('2')}\n\n${buildPrompt('body', 'b').split('\n\n')[0]}\n\nbody\n\n# Brief\n\nb\n`);
});

test('--no-project-settings: --setting-sources user is added once, in any order with --as; without it nothing changes', async () => {
  const own = { model: 'opus', effort: 'high' };
  const plain = claudeArgs('m.json', own);
  assert.ok(!plain.includes('--setting-sources'));
  assert.deepEqual(claudeArgs('m.json', own, { noProjectSettings: false }), plain);
  assert.deepEqual(claudeArgs('m.json', own, { noProjectSettings: true }), [...plain, '--setting-sources', 'user']);
  const t = setup();
  for (const argv of [[BRIEF, '--no-project-settings'], [BRIEF, '--no-project-settings', '--as', '2'], [BRIEF, '--as', '2', '--no-project-settings']]) {
    const r = await call(t, argv);
    assert.equal(r.code, 0, r.text);
    const c = calls(t).at(-1);
    assert.deepEqual(c.argv, claudeArgs(c.argv[c.argv.indexOf('--mcp-config') + 1], REVIEWER, { noProjectSettings: true }), argv.join(' '));
    assert.equal(c.stdin.startsWith(reviewerName('2')), argv.includes('--as'));
  }
  const ran = calls(t).length;
  for (const argv of [[BRIEF, '--no-project-settings', '--no-project-settings'], [BRIEF, '--no-project-settings', '--bg'], [BRIEF, '--bg', '--no-project-settings'], [BRIEF, '--bg', `--session=${SID}`, '--no-project-settings'], [BRIEF, '--no-project-settings=1'], ['--no-project-settings', BRIEF]]) {
    const r = await call(t, argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.text, /^usage: node claude-opinion\.mjs/, argv.join(' '));
  }
  assert.equal(calls(t).length, ran, 'nothing runs on a usage error');
});

test('claude not on PATH: exit 2 and nothing runs, whatever the brief', async () => {
  const t = setup();
  for (const brief of [BRIEF, '../outside.md']) {
    const r = await call(t, [brief], { pathDir: t.empty });
    assert.equal(r.code, 2, brief);
    assert.equal(r.text, 'Claude is not installed: no claude command on PATH.\n');
  }
});

test('failures: exit 1 with the reason', async () => {
  const t = setup();
  const fail = await call(t, [BRIEF], { mode: 'fail' });
  assert.equal(fail.code, 1);
  assert.match(fail.text, /^Claude failed \(exit 1, no answer\).*not logged in/s);
  const empty = await call(t, [BRIEF], { mode: 'empty' });
  assert.equal(empty.code, 1);
  assert.match(empty.text, /no answer/);
});

test('the hand-over owner never reaches the reviewer session', async () => {
  const t = setup();
  assert.equal((await call(t, [BRIEF], { extra: { AM_HANDOVER_OWNER: '12345' } })).code, 0);
  assert.equal(calls(t)[0].env.AM_HANDOVER_OWNER, null);
});

test('timeout: exit 1 and the whole claude process tree ends', async () => {
  const t = setup();
  const pidFile = path.join(t.base, 'claude.pid');
  const r = await call(t, [BRIEF], { mode: 'hang', timeoutMs: 1500, extra: { FAKE_CLAUDE_PID: pidFile } });
  assert.equal(r.code, 1);
  assert.match(r.text, /no answer within 2 s/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await new Promise((res) => setTimeout(res, 500));
  assert.ok(!running(pid), 'fake claude still running');
});

test('timeout with a grandchild holding the pipes: ends after the grace time', { skip: WIN }, async () => {
  const t = setup();
  const pidFile = path.join(t.base, 'orphan.pid');
  const started = Date.now();
  let orphan = null;
  try {
    const r = await call(t, [BRIEF], { mode: 'orphan', timeoutMs: 1000, killGraceMs: 300, extra: { FAKE_CLAUDE_PID: pidFile } });
    assert.equal(r.code, 1);
    assert.match(r.text, /no answer within 1 s/);
    assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
  } finally {
    if (existsSync(pidFile)) orphan = Number(readFileSync(pidFile, 'utf8'));
    if (orphan) {
      try {
        process.kill(orphan, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  assert.ok(orphan, 'the orphan pid was written');
});

// A killed process whose parent is gone waits as a zombie until PID 1 reaps it, and some
// containers reap late; kill(pid, 0) still finds a zombie, so it counts as ended here.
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

test('CLI: usage error without a brief', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^usage: node claude-opinion\.mjs/);
});

// --bg: the plugin/ source with a fake set of claude commands (claudeCli); nothing real is launched.
const SOURCE_AGENT = path.join(here, '..', 'plugin', 'agents', 'second-opinion.md');
const SOURCE_BODY = readFileSync(SOURCE_AGENT, 'utf8').replace(FRONTMATTER, '').trim();
const BG_ID = 'bg7f3a';
const SID = '0d6c7f1e-2b3a-4c5d-8e9f-a0b1c2d3e4f5';
const OTHER_SID = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false, spawnError: null });
const after1 = (args, flag) => args[args.indexOf(flag) + 1];

/**
 * A fake claudeCli. rows(n, c) gives the n-th list (n counts every list call, the launch confirmation included) as an
 * array of rows, or null for a failed list; c.row(status, extra) is the launched session's row and c.write(text) writes
 * the answer file the launch allowed.
 */
function fakeCli(t, { launch = null, rows = defaultRows } = {}) {
  const log = [];
  let n = 0;
  let name = null;
  let answerFile = null;
  const c = {
    row: (status, extra = {}) => ({ id: BG_ID, name, cwd: t.repo, kind: 'background', status, state: 'working', sessionId: SID, ...extra }),
    write: (text) => writeFileSync(answerFile, text),
  };
  return {
    log,
    async launch(args, o) {
      name = after1(args, '-n');
      answerFile = path.join(t.repo, /^Edit\(\.\/(.*)\)$/.exec(after1(args, '--allowedTools'))[1]);
      log.push({ cmd: 'launch', args, env: o.env, cwd: o.cwd, settings: readFileSync(after1(args, '--settings'), 'utf8'), mcp: readFileSync(after1(args, '--mcp-config'), 'utf8') });
      return launch ? launch(args, name) : ok(`Starting...\nbackgrounded · ${BG_ID} · ${name}\n`);
    },
    async list() {
      n += 1;
      log.push({ cmd: 'list' });
      const got = rows(n, c);
      return got === null ? { code: 1, stdout: '', stderr: 'list failed', timedOut: false, spawnError: null } : ok(JSON.stringify(got));
    },
    async stop(id) {
      log.push({ cmd: 'stop', id });
      return ok();
    },
    async remove(id) {
      log.push({ cmd: 'rm', id });
      return ok();
    },
  };
}
// Busy on the confirmation and the first wait, then the answer is written and the session is idle.
function defaultRows(n, c) {
  if (n >= 3) c.write('Cache: B\nWhy: fewer writes.\nRisk: none\n');
  return [c.row(n >= 3 ? 'idle' : 'busy')];
}

async function callBg(t, argv, cli, { timeoutMs = 20000, extra = {}, pathDir = t.bin } = {}) {
  let text = '';
  const env = { ...process.env, CLAUDE_CONFIG_DIR: t.config, PATH: pathDir, CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_PID: '1', CLAUDECODE: '1', AM_HANDOVER_OWNER: '7', ...extra };
  const code = await source.main(argv, { cwd: t.repo, env, timeoutMs, out: { write: (s) => (text += s) }, claudeCli: cli, pollMs: 1, launchConfirmMs: 100, cleanupMs: 1000 });
  return { code, text };
}
const cmds = (cli) => cli.log.map((e) => e.cmd);
const lastTwo = (cli) => cli.log.slice(-2).map((e) => `${e.cmd} ${e.id}`);

test('--bg: the launch argv, the settings and MCP files, one-line prompt, request file, answer and session line, stop then rm', async () => {
  const t = setup();
  const cli = fakeCli(t);
  const r = await callBg(t, [BRIEF, '--bg'], cli);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `Claude session: ${SID}\n${ANSWER_HEADER}\nCache: B\nWhy: fewer writes.\nRisk: none\n`);
  const [l] = cli.log;
  const name = after1(l.args, '-n');
  assert.match(name, /^am-opinion-brief-claude-[0-9a-f]{6}$/);
  const tag = name.slice('am-opinion-'.length);
  const answerRel = `.am/x/${tag}-answer.md`;
  const prompt = l.args.at(-1);
  assert.deepEqual(l.args, source.bgArgs({ name, session: null, settingsFile: after1(l.args, '--settings'), mcpFile: after1(l.args, '--mcp-config'), answerRel, prompt }, frontmatterModels(SOURCE_AGENT)));
  assert.equal(after1(l.args, '--allowedTools'), `Edit(./${answerRel})`, 'Write allowed for the answer file only');
  assert.equal(after1(l.args, '--tools'), 'Read,Grep,Glob,Write');
  assert.ok(!l.args.includes('--resume') && !l.args.includes('-p'));
  assert.equal(l.settings, source.BG_SETTINGS);
  assert.equal(l.settings, readFileSync(path.join(here, '..', 'auto', 'scripts', 'relay-session-settings.json'), 'utf8').trim() + '\n');
  assert.equal(l.mcp, EMPTY_MCP_CONFIG);
  assert.ok(!existsSync(path.dirname(after1(l.args, '--settings'))), 'temporary folder removed');
  const repo = realpathSync(t.repo); // the script names files by the brief's real path
  const requestFile = path.join(repo, '.am', 'x', `${tag}-request.md`);
  assert.ok(!prompt.includes('\n') && !prompt.includes('"') && !prompt.includes('%'), prompt);
  assert.ok(prompt.startsWith('am second-opinion request: read ') && prompt.includes(requestFile.split(path.sep).join('/')), prompt);
  const request = readFileSync(requestFile, 'utf8');
  assert.ok(request.includes(SOURCE_BODY), 'instructions body');
  assert.ok(!request.includes('You are Claude '), 'no name line without --as');
  assert.ok(request.includes('# Brief\n\n## Choices\n1. Cache: A or B\n'));
  assert.ok(request.trimEnd().endsWith(path.join(repo, '.am', 'x', `${tag}-answer.md`).split(path.sep).join('/')), 'the answer path closes the request');
  for (const k of [...source.PARENT_SESSION_VARS, 'AM_HANDOVER_OWNER']) assert.equal(l.env[k], undefined, k);
  assert.equal(l.env.DISABLE_AUTOUPDATER, '1');
  assert.equal(l.env.FORCE_PROMPT_CACHING_5M, '1');
  assert.deepEqual(lastTwo(cli), [`stop ${BG_ID}`, `rm ${BG_ID}`]);
});

test('--bg: PARENT_SESSION_VARS is the list of agent-stage.mjs', () => {
  assert.deepEqual(source.PARENT_SESSION_VARS, STAGE_PARENT_VARS);
});

test('--bg --session: --resume <id>, the same full request with the name line; any order of the flags', async () => {
  const t = setup();
  const cli = fakeCli(t, { rows: (n, c) => (n >= 2 ? (c.write('A'), [c.row('idle', { sessionId: OTHER_SID })]) : [c.row('busy')]) });
  const r = await callBg(t, [BRIEF, `--session=${SID}`, '--as', '2', '--bg'], cli);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `Claude session: ${OTHER_SID}\n${ANSWER_HEADER}\nA\n`, 'the id the list shows');
  const { args } = cli.log[0];
  assert.deepEqual(args.slice(0, 5), ['--bg', '-n', after1(args, '-n'), '--resume', SID]);
  assert.match(after1(args, '-n'), /^am-opinion-brief-claude2-[0-9a-f]{6}$/);
  const tag = after1(args, '-n').slice('am-opinion-'.length);
  const request = readFileSync(path.join(t.repo, '.am', 'x', `${tag}-request.md`), 'utf8');
  assert.ok(request.includes(`\n\n${source.reviewerName('2')}\n\n`) && request.includes(SOURCE_BODY) && request.includes('# Brief\n\n## Choices'));
});

test('--bg: no session id in the row prints the note instead of the session line', async () => {
  const t = setup();
  const cli = fakeCli(t, { rows: (n, c) => (n >= 2 ? (c.write('A'), [c.row('idle', { sessionId: 'not-a-uuid' })]) : [c.row('busy')]) });
  const r = await callBg(t, [BRIEF, '--bg'], cli);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `${source.NO_SESSION_NOTE}\n${ANSWER_HEADER}\nA\n`);
  assert.ok(!source.NO_SESSION_NOTE.startsWith('Claude session:'));
});

test('--bg: a session that did not start is exit 3; one with an id is stopped and removed', async () => {
  const cases = [
    ['launch error', { launch: () => ({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'spawn EPERM' }) }, /did not start \(launch spawn EPERM\)/, false],
    ['launch exit', { launch: () => ({ code: 1, stdout: '', stderr: 'unknown option --bg', timedOut: false, spawnError: null }) }, /launch exit 1: unknown option --bg/, false],
    ['launch timeout', { launch: () => ({ code: null, stdout: '', stderr: '', timedOut: true, spawnError: null }) }, /launch timed out/, false],
    ['not understood', { launch: () => ok('something else\n') }, /launch output is not understood: something else/, false],
    ['other name', { launch: () => ok(`backgrounded · ${BG_ID} · am-opinion-other\n`) }, /not understood/, true],
    ['never listed', { rows: () => [] }, /is not in claude agents --json: no such row/, true],
    ['blocked twice', { rows: (n, c) => [c.row('waiting', { state: n >= 2 ? 'blocked' : 'working' })] }, /state blocked/, true],
  ];
  for (const [label, opts, re, stopped] of cases) {
    const t = setup();
    const cli = fakeCli(t, opts);
    const r = await callBg(t, [BRIEF, '--bg'], cli);
    assert.equal(r.code, 3, `${label}: ${r.text}`);
    assert.match(r.text, re, label);
    if (stopped) assert.deepEqual(lastTwo(cli), [`stop ${BG_ID}`, `rm ${BG_ID}`], label);
    else assert.ok(!cmds(cli).includes('stop') && !cmds(cli).includes('rm'), label);
    assert.ok(!existsSync(path.dirname(after1(cli.log[0].args, '--settings'))), `${label}: temporary folder removed`);
  }
  const t = setup();
  const cli = fakeCli(t, { launch: () => ({ code: 1, stdout: '', stderr: 'no such session', timedOut: false, spawnError: null }) });
  const r = await callBg(t, [BRIEF, '--bg', `--session=${SID}`], cli);
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, new RegExp(`^Claude failed: session ${SID} cannot be resumed \\(launch exit 1: no such session\\)`));
});

test('--bg: a session that ran without an answer is exit 1; a failed list resets the count; stop and rm at every end', async () => {
  const cases = [
    ['left the list', (n, c) => (n >= 3 ? [] : [c.row('busy')]), /left claude agents --json without an answer/],
    ['idle twice after busy', (n, c) => [c.row(n >= 3 ? 'idle' : 'busy')], /stopped working without writing the answer file/],
    ['done without answer', (n, c) => [c.row('idle', { state: n >= 2 ? 'done' : 'working' })], /ended its turn without writing the answer file/],
  ];
  for (const [label, rows, re] of cases) {
    const t = setup();
    const cli = fakeCli(t, { rows });
    const r = await callBg(t, [BRIEF, '--bg'], cli);
    assert.equal(r.code, 1, `${label}: ${r.text}`);
    assert.match(r.text, re, label);
    assert.deepEqual(lastTwo(cli), [`stop ${BG_ID}`, `rm ${BG_ID}`], label);
  }
  // Idle before it was ever busy is not a stop; an answer still busy is not read yet.
  const t1 = setup();
  const early = fakeCli(t1, { rows: (n, c) => (n >= 5 ? (c.write('A'), [c.row(n >= 6 ? 'idle' : 'busy')]) : [c.row('idle')]) });
  assert.equal((await callBg(t1, [BRIEF, '--bg'], early)).code, 0);
  // busy, busy, idle (1), failed list (back to 0), idle (1), answer: no early end.
  const t2 = setup();
  const reset = fakeCli(t2, { rows: (n, c) => (n === 4 ? null : n >= 6 ? (c.write('A'), [c.row('idle')]) : [c.row(n >= 3 ? 'idle' : 'busy')]) });
  const r2 = await callBg(t2, [BRIEF, '--bg'], reset);
  assert.equal(r2.code, 0, r2.text);
  // Always busy: the time limit, counted from the start.
  const t3 = setup();
  const slow = fakeCli(t3, { rows: (n, c) => [c.row('busy')] });
  const r3 = await callBg(t3, [BRIEF, '--bg'], slow, { timeoutMs: 300 });
  assert.equal(r3.code, 1, r3.text);
  assert.match(r3.text, /no answer within 0 s/);
  assert.deepEqual(lastTwo(slow), [`stop ${BG_ID}`, `rm ${BG_ID}`]);
});

test('--bg: a row gone from the list after the answer was written still gives the answer, with the note', async () => {
  const t = setup();
  const cli = fakeCli(t, { rows: (n, c) => (n >= 3 ? (c.write('A'), []) : [c.row('busy')]) });
  const r = await callBg(t, [BRIEF, '--bg'], cli);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `${source.NO_SESSION_NOTE}\n${ANSWER_HEADER}\nA\n`);
  assert.deepEqual(lastTwo(cli), [`stop ${BG_ID}`, `rm ${BG_ID}`]);
});

test('--bg: a failed stop or rm is one line and keeps the answer', async () => {
  const t = setup();
  const cli = fakeCli(t);
  cli.stop = async (id) => (cli.log.push({ cmd: 'stop', id }), { code: 1, stdout: '', stderr: 'gone', timedOut: false, spawnError: null });
  const r = await callBg(t, [BRIEF, '--bg'], cli);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `could not stop the review session ${BG_ID} (exit 1: gone); see claude agents.\nClaude session: ${SID}\n${ANSWER_HEADER}\nCache: B\nWhy: fewer writes.\nRisk: none\n`);
  assert.deepEqual(lastTwo(cli), [`stop ${BG_ID}`, `rm ${BG_ID}`]);
});

test('--bg: claude not on PATH is exit 2 and nothing is called', async () => {
  const t = setup();
  const cli = fakeCli(t);
  const r = await callBg(t, [BRIEF, '--bg'], cli, { pathDir: t.empty });
  assert.equal(r.code, 2);
  assert.equal(r.text, 'Claude is not installed: no claude command on PATH.\n');
  assert.deepEqual(cli.log, []);
});

test('--bg through cmd.exe: a path with % is refused before the launch', { skip: !WIN }, async () => {
  const t = setup();
  mkdirSync(path.join(t.repo, '.am', 'p%q'));
  writeFileSync(path.join(t.repo, '.am', 'p%q', 'brief.md'), 'b\n');
  const cli = fakeCli(t);
  const r = await callBg(t, ['.am/p%q/brief.md', '--bg'], cli);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /cannot go through cmd\.exe/);
  assert.deepEqual(cli.log, []);
});

test('--bg arguments: any order is taken; duplicates, --session without --bg, a non-UUID and unknown flags are usage errors', async () => {
  const b = BRIEF;
  assert.deepEqual(source.parseArgs([b, '--bg']), { brief: b, as: null, bg: true, session: null, noProjectSettings: false });
  assert.deepEqual(source.parseArgs([b, '--bg', '--as', '1']), { brief: b, as: '1', bg: true, session: null, noProjectSettings: false });
  assert.deepEqual(source.parseArgs([b, '--as', '2', '--bg', `--session=${SID.toUpperCase()}`]), { brief: b, as: '2', bg: true, session: SID.toUpperCase(), noProjectSettings: false });
  assert.deepEqual(source.parseArgs([b, `--session=${SID}`, '--bg']), { brief: b, as: null, bg: true, session: SID, noProjectSettings: false });
  const bad = [[b, '--bg', '--bg'], [b, `--session=${SID}`], [b, '--bg', '--session=abc'], [b, '--bg', '--session='], [b, '--bg', `--session=${SID}`, `--session=${SID}`], [b, '--bg', '--resume', SID], [b, '--bg', '--as', '3'], ['--bg', b]];
  const t = setup();
  const cli = fakeCli(t);
  for (const argv of bad) {
    assert.equal(source.parseArgs(argv), null, argv.join(' '));
    const r = await callBg(t, argv, cli);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.text, 'usage: node claude-opinion.mjs <brief .md file under .am/> [--as 1|2] [--no-project-settings | --bg [--session=<Claude session id>]]\n');
  }
  assert.deepEqual(cli.log, []);
});

test('the util copy reads the second-opinion.md beside it', async () => {
  const util = await import('../util/scripts/claude-opinion.mjs');
  const t = setup();
  let text = '';
  const env = { ...process.env, CLAUDE_CONFIG_DIR: t.config, PATH: t.bin, FAKE_CLAUDE_OPINION: 'ok', FAKE_CLAUDE_OPINION_LOG: t.log };
  const code = await util.main([BRIEF], { cwd: t.repo, env, timeoutMs: 20000, out: { write: (s) => (text += s) } });
  assert.equal(code, 0, text);
  const utilBody = readFileSync(path.join(here, '..', 'util', 'scripts', 'second-opinion.md'), 'utf8').replace(FRONTMATTER, '').trim();
  assert.ok(calls(t)[0].stdin.includes(utilBody));
});
