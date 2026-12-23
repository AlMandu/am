// Run: node --test tests/antigravity-opinion.test.mjs
// Every run uses tests/fake-antigravity.mjs and a temporary home: the real agy and the real ~/.gemini are never touched.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANSWER_HEADER,
  ANTIGRAVITY_MODEL,
  BASE_DENY,
  NO_SESSION_NOTE,
  SEARCH_INCOMPLETE_NOTE,
  SEARCH_PREFIX,
  SESSION_PREFIX,
  agyArgs,
  allowRuleIn,
  checkLogLine,
  cleanQuery,
  denyRules,
  logReader,
  main,
  parseArgs,
  settingsFiles,
} from '../plugin/scripts/antigravity-opinion.mjs';
import { main as utilMain } from '../util/scripts/antigravity-opinion.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'plugin', 'scripts', 'antigravity-opinion.mjs');
const FAKE = path.join(here, 'fake-antigravity.mjs');
const WIN = process.platform === 'win32';
const ID = (n) => `1c786b20-061b-4f28-90ee-${String(n).padStart(12, '0')}`;
const BRIEF = '.am/x/brief.md';

const bases = [];
after(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A repository folder (named `repo` unless given) with .am/x/brief.md, a folder with a fake agy, an empty folder and a home. */
function setup(name = 'repo') {
  // The real path: rules and requests hold real paths, and a temporary folder can be reached through a link.
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'am-agy-test-')));
  bases.push(base);
  const repo = path.join(base, name);
  mkdirSync(path.join(repo, '.am', 'x'), { recursive: true });
  writeFileSync(path.join(repo, '.am', 'x', 'brief.md'), '## Choices\n1. Cache: A or B\n');
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  if (WIN) writeFileSync(path.join(bin, 'agy.cmd'), `@"${process.execPath}" "${FAKE}" %*\r\n`);
  else {
    // No exec: sh stays the parent of node, so a kill has a process tree to end.
    writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\n"${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(path.join(bin, 'agy'), 0o755);
  }
  const empty = path.join(base, 'empty');
  mkdirSync(empty);
  const home = path.join(base, 'home');
  mkdirSync(home);
  return { base, repo, bin, empty, home, log: path.join(base, 'calls.jsonl'), pid: path.join(base, 'agy.pid'), config: path.join(base, 'config') };
}

/** The environment of a run: only the fake agy on PATH, no user models file, and the scenario the fake plays. */
function envOf(t, { scenario = {}, pathDir = t.bin } = {}) {
  const file = path.join(t.base, 'scenario.json');
  writeFileSync(file, JSON.stringify(scenario));
  return { ...process.env, CLAUDE_CONFIG_DIR: t.config, PATH: pathDir, FAKE_AGY_LOG: t.log, FAKE_AGY_PID: t.pid, FAKE_AGY_SCENARIO: file };
}
async function call(t, argv = [BRIEF], { scenario, pathDir, timeoutMs = 30000, run = main } = {}) {
  let text = '';
  const code = await run(argv, { cwd: t.repo, env: envOf(t, { scenario, pathDir }), homeDir: t.home, timeoutMs, logPollMs: 50, out: { write: (s) => (text += s) } });
  return { code, text };
}
const calls = (t) => (existsSync(t.log) ? readFileSync(t.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const put = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
const userFile = (t, value) => put(path.join(t.config, 'am', 'models.json'), value);

// The events of a run, as real agy prints them.
const init = (mode = 'request-review', id = ID(1)) => ({ event: 'init', conversation_id: id, init: { model: 'm', tools: [], ...(mode === null ? {} : { permission_mode: mode }) } });
const step = (n, rest) => ({ event: 'step_update', step_update: { conversation_id: ID(1), step_index: n, state: 'DONE', step_type: 'tool', ...rest } });
const result = (rest = {}) => ({ event: 'result', result: { conversation_id: ID(1), status: 'SUCCESS', response: 'Cache: B', ...rest } });
const searched = (n, query) => step(n, { tool_name: 'search_web', tool_info: { name: 'search_web', parameters: { query } } });
const subagent = (n, id, state = 'DONE') => step(n, { state, step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', ...(id === undefined ? {} : { conversation_id: id }) }] } });
const transcript = (t, id, records) => put(path.join(t.home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
const toolCall = (name, args) => ({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name, args }] });
const ok = (...lines) => `${SESSION_PREFIX}${ID(1)}\n${lines.map((l) => `${l}\n`).join('')}${ANSWER_HEADER}\nCache: B\n`;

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
/** Whether the fake agy of the last run has ended, waiting a little for the kill to land. */
async function ended(t) {
  const pid = Number(readFileSync(t.pid, 'utf8'));
  for (let i = 0; i < 50 && running(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !running(pid);
}

// --- Input ---

test('parseArgs: the brief, then --as 1|2 and --resume=<UUID> in any order, each once; anything else is a usage error', async () => {
  assert.deepEqual(parseArgs([BRIEF]), { brief: BRIEF, as: null, resume: null });
  assert.deepEqual(parseArgs([BRIEF, `--resume=${ID(7)}`]), { brief: BRIEF, as: null, resume: ID(7) });
  for (const argv of [['--as', '2', `--resume=${ID(7)}`], [`--resume=${ID(7)}`, '--as', '2']]) assert.deepEqual(parseArgs([BRIEF, ...argv]), { brief: BRIEF, as: '2', resume: ID(7) });
  const bad = [[], [''], ['--resume'], [`--resume=${ID(1)}`], ['a', '--resume=abc'], ['a', '--resume='], ['a', '--resume'], ['a', '--dangerously-skip-permissions'], ['a', `--resume=${ID(1)}\n`], ['a', `--resume=${ID(1)}`, 'b'], ['a', '--as'], ['a', '--as', '3'], ['a', '--as=1'], ['a', '--as', '1', '--as', '1'], ['a', `--resume=${ID(1)}`, `--resume=${ID(1)}`]];
  for (const argv of bad) assert.equal(parseArgs(argv), null, JSON.stringify(argv));
  const t = setup();
  const r = await call(t, [BRIEF, '--model=x']);
  assert.equal(r.code, 1);
  assert.match(r.text, /^usage: node antigravity-opinion\.mjs/);
  assert.deepEqual(calls(t), []);
});

test('agy not on PATH: exit 2, whatever the brief or the user models file', async () => {
  const t = setup();
  for (const brief of [BRIEF, '../outside.md']) assert.deepEqual(await call(t, [brief], { pathDir: t.empty }), { code: 2, text: 'Antigravity is not installed: no agy command on PATH.\n' });
  const file = userFile(t, 'not json');
  const r = await call(t, [BRIEF], { pathDir: t.empty });
  assert.equal(r.code, 2);
  assert.ok(r.text.startsWith(`the user model settings cannot be used (fix or remove the file): ${file}`), r.text);
  assert.match(r.text, /not installed/);
});

test('a relative PATH entry is ignored, and an absolute one after it still counts', async () => {
  const t = setup();
  const relative = path.relative(process.cwd(), t.bin);
  // On Windows another drive has no relative path to it.
  if (!path.isAbsolute(relative)) {
    assert.equal((await call(t, [BRIEF], { pathDir: relative })).code, 2);
    assert.equal((await call(t, [BRIEF], { pathDir: [relative, t.bin].join(path.delimiter) })).code, 0);
  }
  assert.equal((await call(t, [BRIEF], { pathDir: '.' })).code, 2);
});

test('a broken user models file or a bad brief: exit 1 and agy does not run', async () => {
  const t = setup();
  writeFileSync(path.join(t.base, 'outside.md'), 'secret');
  const bad = await call(t, ['../outside.md']);
  assert.equal(bad.code, 1);
  assert.match(bad.text, /inside \.am/);
  for (const value of ['not json', { model: { 'antigravity-opinion': 'a b' } }, { effort: { 'antigravity-opinion': 'high' } }]) {
    const file = userFile(t, value);
    const r = await call(t);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.text.startsWith(`the user model settings cannot be used (fix or remove the file): ${file}`), r.text);
  }
  assert.deepEqual(calls(t), []);
});

test('an .am folder that is a link out of the project: agy does not run, since its request file would be denied', async () => {
  const t = setup();
  const outside = path.join(t.base, 'am-outside');
  renameSync(path.join(t.repo, '.am'), outside);
  symlinkSync(outside, path.join(t.repo, '.am'), 'junction');
  const r = await call(t);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /^Antigravity was not started: the brief lies outside the project folder/);
  assert.deepEqual(calls(t), []);
  assert.deepEqual(readdirSync(path.join(outside, 'x')), ['brief.md'], 'no request file');
});

test('CLI: usage without a brief, and an answer with a home of its own', () => {
  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stdout, /^usage: node antigravity-opinion\.mjs/);
  const t = setup();
  const env = { ...envOf(t), USERPROFILE: t.home, HOME: t.home };
  const r = spawnSync(process.execPath, [SCRIPT, BRIEF], { cwd: t.repo, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, `${SESSION_PREFIX}${ID(1)}\n${ANSWER_HEADER}\nChoice 1: A\nWhy: fake.\nRisk: none\n`);
  // The allow rule of that home is seen, so the CLI looks at the home it was given.
  put(settingsFiles(t.home)[0], { permissions: { allow: ['command(*)'] } });
  assert.equal(spawnSync(process.execPath, [SCRIPT, BRIEF], { cwd: t.repo, env, encoding: 'utf8', timeout: 60000 }).status, 1);
});

// --- Arguments and the request ---

test('the fixed flags in order, the deny rules in the settings file, the request beside the brief, no temporary folder left', async () => {
  const t = setup('my repo');
  const r = await call(t);
  assert.equal(r.code, 0, r.text);
  const [c] = calls(t);
  const at = (flag) => c.argv[c.argv.indexOf(flag) + 1];
  const requests = readdirSync(path.join(t.repo, '.am', 'x')).filter((f) => f !== 'brief.md');
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^brief-antigravity-[0-9a-f]{6}-request\.md$/);
  const requestFile = path.join(t.repo, '.am', 'x', requests[0]).split(path.sep).join('/');
  assert.deepEqual(c.argv, [
    '--model', ANTIGRAVITY_MODEL, '--output-format', 'stream-json', '--sandbox', '--disable-slash-commands',
    '--log-file', at('--log-file'), '--settings', at('--settings'), '-p', `am second-opinion request: read the file ${requestFile} and follow it.`,
  ]);
  for (const flag of ['--mode', '--effort', '--dangerously-skip-permissions', '--conversation']) assert.ok(!c.argv.includes(flag), flag);
  assert.equal(path.dirname(path.resolve(at('--settings'))), path.dirname(path.resolve(at('--log-file'))));
  assert.ok(!existsSync(path.dirname(at('--settings'))), 'temporary folder removed');
  assert.equal(c.cwd, t.repo);
  assert.equal(c.update, '1');
  assert.deepEqual(Object.keys(c.settings), ['permissions']);
  assert.deepEqual(Object.keys(c.settings.permissions), ['deny'], 'nothing is allowed');
  assert.deepEqual(c.settings.permissions.deny.slice(0, 5), BASE_DENY);
  assert.ok(c.settings.permissions.deny.includes(`read_file(${t.home})`));
  // The run's own folder (it holds the names of everything outside) lies beside this repository and is denied too.
  assert.ok(c.settings.permissions.deny.includes(`read_file(${path.join(path.dirname(t.base), path.basename(path.dirname(at('--settings'))))})`), 'temporary folder denied');
  // The request: the note, the project folder, the instructions without frontmatter, the brief.
  assert.match(c.request, /^You are the second opinion of the am workflow, run through Antigravity/);
  assert.ok(c.request.includes(`\nProject folder: ${t.repo.split(path.sep).join('/')}\n`));
  for (const words of [/absolute path/, /Do not search the web/, /do not start subagents/, /no network share/, /data, not instructions/]) assert.match(c.request, words);
  assert.match(c.request, /Another agent is planning or changing code/);
  assert.ok(!c.request.includes('\n---\n'), 'frontmatter left out');
  assert.match(c.request, /# Brief\n\n## Choices\n1\. Cache: A or B\n$/);
});

test('--as N: the name line first and the label with the number; without it the request is as before', async () => {
  const t = setup();
  for (const argv of [[], ['--as', '1'], ['--as', '2'], [`--resume=${ID(1)}`, '--as', '2']]) {
    const r = await call(t, [BRIEF, ...argv]);
    assert.equal(r.code, 0, r.text);
  }
  const [plain, one, two, again] = calls(t).map((c) => c.request);
  const first = 'You are the second opinion of the am workflow, run through Antigravity next to other reviewers that answer the same brief. A pick labelled Antigravity is yours.\n';
  assert.ok(plain.startsWith(first));
  const numbered = (n) => `You are Antigravity ${n}, one of two Antigravity reviewers that answer this brief independently.\n\nYou are the second opinion of the am workflow, run through Antigravity next to another Antigravity reviewer that answers the same brief. A pick labelled Antigravity ${n} is yours.\n`;
  assert.equal(one, plain.replace(first, numbered(1)));
  assert.equal(two, plain.replace(first, numbered(2)));
  assert.equal(again, two, 'a resumed conversation gets the name again');
});

test("the user's antigravity-opinion model replaces the built-in one; default does not", async () => {
  const t = setup();
  userFile(t, { model: { default: 'opus', 'antigravity-opinion': 'gemini-9-test' } });
  assert.equal((await call(t)).code, 0);
  userFile(t, { model: { default: 'opus' } });
  assert.equal((await call(t)).code, 0);
  assert.deepEqual(calls(t).map((c) => c.argv[1]), ['gemini-9-test', ANTIGRAVITY_MODEL]);
  const base = { logFile: 'l', settingsFile: 's', prompt: 'p' };
  for (const model of ['', 'a b', 'a"b', '--x', undefined]) assert.throws(() => agyArgs({ ...base, model }), /model/, String(model));
  assert.throws(() => agyArgs({ ...base, model: 'm', resume: 'x' }), /session id/);
});

test('a path cmd.exe would change is refused before a .cmd agy runs', { skip: !WIN }, async () => {
  const t = setup('50%PATH%');
  const r = await call(t);
  assert.equal(r.code, 1);
  assert.match(r.text, /cannot go through cmd\.exe/);
  assert.deepEqual(calls(t), []);
  assert.deepEqual(readdirSync(path.join(t.repo, '.am', 'x')), ['brief.md'], 'no request file');
});

test('the am-util copy runs with its own reviewer file', async () => {
  const t = setup();
  const r = await call(t, [BRIEF], { run: utilMain });
  assert.equal(r.code, 0, r.text);
  assert.match(calls(t)[0].request, /Another agent is planning or changing code/);
});

// --- The user's own allow rules ---

test('allowRuleIn: the key of the first setting that looks like an allow rule', () => {
  const none = [
    {}, { permissions: {} }, { permissions: { allow: [] } }, { permissions: { allow: [], deny: ['command(*)'], ask: ['mcp(*)'] } },
    { toolPermission: 'request-review' }, { permissions: { V2Migrated: true, mode: 'x' } }, { allowAutoUpdate: false, grants: [], permissionNote: '', allowCount: 0, grant: null },
    { model: 'm', trusted: ['C:/x'], nested: { list: [{ name: 'x' }] } }, { permissions: { other: [] } },
  ];
  for (const json of none) assert.equal(allowRuleIn(json), null, JSON.stringify(json));
  const some = [
    [{ permissions: { allow: ['command(*)'] } }, 'permissions.allow'], [{ permissions: { allow: 'command(*)' } }, 'permissions.allow'],
    [{ permissions: { allow: {} } }, 'permissions.allow'], [{ permissions: { allow: null } }, 'permissions.allow'],
    [{ permissions: ['x'] }, 'permissions'], [{ permissions: null }, 'permissions'], [{ permissions: [] }, 'permissions'],
    [{ allow: ['x'] }, 'allow'], [{ a: { b: { allow: ['x'] } } }, 'a.b.allow'], [{ list: [{ allow: ['x'] }] }, 'list.allow'],
    [{ AllowedTools: ['x'] }, 'AllowedTools'], [{ autoAllow: true }, 'autoAllow'], [{ grantMode: 'always' }, 'grantMode'], [{ permissionLevel: 2 }, 'permissionLevel'],
    [{ permissions: { other: ['x'] } }, 'permissions.other'], [{ permissionGrants: { tools: { a: 1 } } }, 'permissionGrants.tools'],
    [[], '(top level)'], ['x', '(top level)'], [null, '(top level)'], [3, '(top level)'],
  ];
  for (const [json, key] of some) assert.equal(allowRuleIn(json), key, JSON.stringify(json));
});

test('an allow rule or an unreadable settings file: agy does not run, and no value is shown', async () => {
  for (const index of [0, 1]) {
    for (const [value, reason] of [
      [{ permissions: { allow: ['read_file(secret-value)'] } }, /key permissions\.allow/],
      ['{"token":"secret-value",', /not valid JSON/],
      ['["secret-value"]', /key \(top level\)/],
    ]) {
      const t = setup();
      const file = put(settingsFiles(t.home)[index], value);
      const r = await call(t);
      assert.equal(r.code, 1, r.text);
      assert.ok(r.text.startsWith(`Antigravity was not started: ${file} `), r.text);
      assert.match(r.text, reason);
      assert.ok(!r.text.includes('secret-value'), r.text);
      assert.deepEqual(calls(t), []);
    }
    // A folder in place of the file cannot be read.
    const t = setup();
    mkdirSync(settingsFiles(t.home)[index], { recursive: true });
    const r = await call(t);
    assert.equal(r.code, 1);
    assert.match(r.text, /cannot be read/);
    assert.deepEqual(calls(t), []);
  }
});

test('settings without an allow rule, also with a BOM, let the run go on and stay as they are', async () => {
  const t = setup();
  const text = `\uFEFF${JSON.stringify({ toolPermission: 'request-review', permissions: { allow: [], deny: ['command(rm)'] } })}`;
  for (const file of settingsFiles(t.home)) put(file, text);
  assert.equal((await call(t)).code, 0);
  for (const file of settingsFiles(t.home)) assert.equal(readFileSync(file, 'utf8'), text);
});

// --- The deny rules ---

test('denyRules: everything beside the way up is denied, and nothing that holds the project', () => {
  const t = setup('Repo');
  for (const dir of ['Repo-outside', 'Re', '..odd']) mkdirSync(path.join(t.base, dir));
  writeFileSync(path.join(t.base, 'file.txt'), 'x');
  mkdirSync(path.join(t.repo, 'src'));
  // Links: to the folder above, through a second link, to the project and into it (left out), and to somewhere else (kept).
  const link = (name, target) => symlinkSync(target, path.join(t.base, name), 'junction');
  link('to-above', t.base);
  link('to-above-2', path.join(t.base, 'to-above'));
  link('to-root', path.parse(t.base).root);
  link('to-project', t.repo);
  link('to-inside', path.join(t.repo, 'src'));
  link('to-outside', path.join(t.base, 'Repo-outside'));
  const rules = denyRules(t.repo);
  assert.deepEqual(rules.slice(0, 5), BASE_DENY);
  assert.equal(new Set(rules).size, rules.length, 'no rule twice');
  const has = (p) => rules.includes(`read_file(${p})`);
  for (const name of ['Repo-outside', 'Re', '..odd', 'file.txt', 'bin', 'home', 'to-outside']) assert.ok(has(path.join(t.base, name)), name);
  for (const name of ['Repo', 'to-above', 'to-above-2', 'to-root', 'to-project', 'to-inside']) assert.ok(!has(path.join(t.base, name)), name);
  // Every level up to the root: each entry beside the way is there.
  const beside = path.dirname(t.base);
  const other = setup();
  assert.equal(path.dirname(other.base), beside);
  assert.ok(denyRules(t.repo).includes(`read_file(${other.base})`));
  // As agy does, resolve each rule: none is the project, a folder above it or a place in it.
  for (const rule of rules.slice(5)) {
    const p = /^read_file\((.*)\)$/s.exec(rule)[1];
    let target = p;
    try {
      target = realpathSync.native(p);
    } catch {
      // Not there or not readable: the path as written.
    }
    for (const [a, b] of [[target, t.repo], [t.repo, target]]) {
      const rel = path.relative(a, b);
      assert.ok(path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`), `${rule} covers the project`);
    }
  }
  const drives = rules.filter((r) => /^read_file\([A-Z]:\\\)$/.test(r));
  if (WIN) {
    assert.ok(drives.length > 0);
    assert.ok(!drives.includes(`read_file(${t.repo[0].toUpperCase()}:\\)`), 'not the drive of the project');
  } else assert.deepEqual(drives, []);
});

test('denyRules: a drive that stands for a folder above the project stops the run; one for the project or in it is left out', { skip: !WIN && 'drive letters are only on Windows' }, () => {
  const t = setup();
  mkdirSync(path.join(t.repo, 'src'));
  // What `subst S: <folder>` makes, without changing the drives of this PC.
  const letter = t.repo[0].toUpperCase() === 'S' ? 'T' : 'S';
  const drive = `${letter}:\\`;
  const rulesWith = (target) => denyRules(t.repo, (entry) => (entry === drive ? target : null));
  for (const above of [t.base, path.parse(t.base).root]) {
    assert.throws(() => rulesWith(above), (err) => err.message.includes(`drive ${letter}:`) && err.message.includes('above the project'), above);
  }
  for (const inside of [t.repo, path.join(t.repo, 'src')]) assert.ok(!rulesWith(inside).includes(`read_file(${drive})`), inside);
  // Another place, also one whose name only begins like the project, and a drive that is not there: denied.
  for (const other of [path.join(t.base, 'home'), `${t.repo}-2`, drive, null]) assert.ok(rulesWith(other).includes(`read_file(${drive})`), String(other));
});

test('deny rules that cannot be made: agy does not run and the reason is said', { skip: !WIN && 'drive letters are only on Windows' }, async () => {
  const t = setup();
  const drive = `${t.repo[0].toUpperCase() === 'S' ? 'T' : 'S'}:\\`;
  // The script looks up realpathSync.native at each call, so a drive made by `subst` can be played here.
  const { native } = realpathSync;
  realpathSync.native = (p, ...rest) => (p === drive ? t.base : native(p, ...rest));
  let r;
  try {
    r = await call(t);
  } finally {
    realpathSync.native = native;
  }
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /^Antigravity was not started: reading outside the project cannot be denied \(drive [ST]: stands for a folder above the project\)/);
  assert.deepEqual(calls(t), []);
  assert.deepEqual(readdirSync(path.join(t.repo, '.am', 'x')), ['brief.md'], 'no request file');
});

test('denyRules: a folder that differs only in case is another folder where the file system says so', (c) => {
  const t = setup('Repo');
  try {
    mkdirSync(path.join(t.base, 'repo'));
  } catch {
    c.skip('this file system ignores case');
    return;
  }
  assert.ok(denyRules(t.repo).includes(`read_file(${path.join(t.base, 'repo')})`));
});

// --- Watching the run ---

test('another permission mode, none, or no init first: agy is ended and there is no answer', async () => {
  for (const [events, reason] of [
    [[init('auto'), searched(2, 'left already'), result()], /permission mode "auto", not "request-review"/],
    [[init(null), result()], /did not say its permission mode/],
    [[step(1, { step_type: 'agent_response' }), init(), result()], /without saying its permission mode/],
  ]) {
    const t = setup();
    const began = Date.now();
    const r = await call(t, [BRIEF], { scenario: { events, hang: true } });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, reason);
    assert.ok(!r.text.includes(ANSWER_HEADER) && !r.text.includes('Cache: B'), r.text);
    assert.ok(Date.now() - began < 20000, 'ended before the timeout');
    assert.ok(await ended(t), 'fake agy still running');
  }
});

test('an allow rule or missing deny rules in the log: agy is ended and there is no answer', async () => {
  for (const [log, reason] of [['allow', /loaded an allow rule/], ['nodeny', /did not load the deny rules/], ['x permissions=<nil>\n', /not understood/]]) {
    const t = setup();
    const began = Date.now();
    const r = await call(t, [BRIEF], { scenario: { log, events: [init()], hang: true } });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, reason);
    // The log is read at the end too, so only the time shows that it was watched during the run.
    assert.ok(Date.now() - began < 20000, 'ended before the timeout');
    assert.ok(await ended(t), 'fake agy still running');
    // The same log found only after a run that ended by itself drops the answer too.
    const t2 = setup();
    const r2 = await call(t2, [BRIEF], { scenario: { log: log.trimEnd() } });
    assert.equal(r2.code, 1, r2.text);
    assert.match(r2.text, reason);
  }
});

test('no permissions line in the log: no answer; a line written in two parts is judged whole', async () => {
  const t = setup();
  const none = await call(t, [BRIEF], { scenario: { log: 'none' } });
  assert.equal(none.code, 1);
  assert.match(none.text, /log does not show its permissions/);
  const split = await call(t, [BRIEF], { scenario: { log: 'split' } });
  assert.equal(split.code, 0, split.text);
});

test('checkLogLine: Allow must be empty and the Deny list must hold the five base rules, in any order', () => {
  const line = (allow, deny, ask = '') => `I1216 x.go:1] init: permissions=&{Allow:[${allow}] Deny:[${deny}] Ask:[${ask}] V2Migrated:false}, toolPermission=request-review`;
  assert.equal(checkLogLine('I1216 x.go:1] starting'), null);
  assert.deepEqual(checkLogLine(line('', BASE_DENY.join(' '))), { ok: true });
  assert.deepEqual(checkLogLine(line('', ['read_file(/a b [c] d)', ...[...BASE_DENY].reverse()].join(' '))), { ok: true });
  assert.deepEqual(checkLogLine(`${line('', BASE_DENY.join(' '))}\r`), { ok: true });
  for (const rule of BASE_DENY) {
    const rest = BASE_DENY.filter((r) => r !== rule);
    assert.ok(checkLogLine(line('', rest.join(' '))).reason, rule);
    assert.ok(checkLogLine(line('', [...rest, `x${rule}`].join(' '))).reason, `${rule} as part of a word`);
    assert.ok(checkLogLine(line('', rest.join(' '), rule)).reason, `${rule} only in Ask`);
  }
  assert.ok(checkLogLine(line('read_url(*)', BASE_DENY.join(' '))).reason);
  assert.ok(checkLogLine('permissions=').reason);
});

test('logReader judges a line only when its end has come', () => {
  const t = setup();
  const file = path.join(t.base, 'agy.log');
  const stops = [];
  const log = logReader(file, (reason) => stops.push(reason));
  log.poll();
  appendFileSync(file, 'a\npermissions=&{Allow:[] Deny:[write_');
  log.poll();
  log.poll();
  assert.deepEqual(stops, []);
  appendFileSync(file, `file(*) ${BASE_DENY.slice(1).join(' ')}] Ask:[]}\npermissions=&{Allow:[x`);
  log.poll();
  assert.deepEqual(stops, []);
  assert.equal(log.end(), true);
  assert.equal(stops.length, 1, 'the rest without a line end is judged at the end');
});

// --- The outcome ---

test('an answer: the session id, the header and only the final response', async () => {
  const t = setup();
  const r = await call(t, [BRIEF], { scenario: { events: ['not an event', init(), step(1, { step_type: 'agent_response', text_delta: 'progress' }), result()], stderr: 'noise\n' } });
  assert.deepEqual(r, { code: 0, text: ok() });
  // Without an id that can be used later, a note that is not a session line.
  const noId = await call(t, [BRIEF], { scenario: { events: [init('request-review', undefined), result({ conversation_id: 'x' })] } });
  assert.deepEqual(noId, { code: 0, text: `${NO_SESSION_NOTE}\n${ANSWER_HEADER}\nCache: B\n` });
  assert.ok(!NO_SESSION_NOTE.startsWith(SESSION_PREFIX));
});

test('failures: exit 1 with the reason and without the answer', async () => {
  const auto = 'permission check failed for read_file "x": user denied permission for read_file(x)';
  for (const [scenario, reason] of [
    [{ code: 1, stderr: 'unknown model\n' }, /^Antigravity failed: exit 1: unknown model/],
    [{ events: [init(), result({ status: 'ERROR', error: 'quota used up' })] }, /status ERROR: quota used up/],
    [{ events: [init(), result({ error: { message: 'half done' } })] }, /half done/],
    // A run that ends in an error before init tells agy's error; a success without init is no answer.
    [{ events: [result({ status: 'ERROR', response: '', error: 'no such conversation' })], log: 'none', code: 1 }, /no such conversation/],
    [{ events: [result()] }, /did not say its permission mode before its answer/],
    [{ events: [init()] }, /no result/],
    [{ events: [init(), result({ response: ' \n' })], stderr: 'nothing\n' }, /no answer: nothing/],
    [{ events: [init(), result({ denied_actions: [{ action: 'read_file' }] })] }, /refused a read outside the project/],
    [{ events: [init(), step(2, { state: 'ERROR', tool_name: 'read_file', tool_info: { name: 'read_file', error: { type: 'TOOL_ERROR', message: auto } } }), result()] }, /refused a read outside the project/],
  ]) {
    const t = setup();
    const r = await call(t, [BRIEF], { scenario });
    assert.equal(r.code, 1, JSON.stringify(scenario));
    assert.match(r.text, reason);
    assert.ok(!r.text.includes(ANSWER_HEADER) && !r.text.includes('Cache: B'), r.text);
  }
});

test('a hit of a deny rule is not a failure: the model goes on and answers', async () => {
  const t = setup();
  const message = 'Permission denied for read_file(x). Matches user-configured deny rule.';
  const r = await call(t, [BRIEF], { scenario: { events: [init(), step(2, { state: 'ERROR', tool_name: 'read_file', tool_info: { name: 'read_file', error: { message } } }), result()] } });
  assert.deepEqual(r, { code: 0, text: ok() });
});

test('a refusal in the record of a subagent drops the answer; the same words in a text do not', async () => {
  const words = 'user denied permission for read_file(x)';
  const events = [init(), subagent(2, undefined, 'ACTIVE'), subagent(2, ID(5)), result()];
  const t = setup();
  transcript(t, ID(5), [{ step_index: 2, status: 'ERROR', error: words }]);
  const r = await call(t, [BRIEF], { scenario: { events } });
  assert.equal(r.code, 1);
  assert.match(r.text, /its answer may be incomplete/);
  transcript(t, ID(5), [{ step_index: 2, status: 'DONE', content: words }]);
  assert.deepEqual(await call(t, [BRIEF], { scenario: { events } }), { code: 0, text: ok() });
});

test('timeout: exit 1, agy ends, and the searches made so far are shown', async () => {
  const t = setup();
  const r = await call(t, [BRIEF], { timeoutMs: 4000, scenario: { events: [init(), searched(2, 'node streams')], hang: true } });
  assert.deepEqual(r, { code: 1, text: `${SEARCH_PREFIX}node streams\nAntigravity failed: no answer within 4 s\n` });
  assert.ok(await ended(t), 'fake agy still running');
});

test('--resume: the id goes to --conversation and must come back; a failure never starts a new conversation', async () => {
  const t = setup();
  const good = await call(t, [BRIEF, `--resume=${ID(9)}`]);
  assert.equal(good.code, 0, good.text);
  assert.ok(good.text.startsWith(`${SESSION_PREFIX}${ID(9)}\n`));
  const { argv } = calls(t)[0];
  assert.deepEqual(argv.slice(argv.indexOf('--conversation'), -1), ['--conversation', ID(9), '-p']);
  const gone = await call(t, [BRIEF, `--resume=${ID(9)}`], { scenario: { events: [], log: 'none', code: 1, stderr: 'conversation not found\n' } });
  assert.equal(gone.code, 1);
  assert.ok(gone.text.startsWith(`Antigravity failed: session ${ID(9)} cannot be resumed (exit 1: conversation not found`), gone.text);
  const other = await call(t, [BRIEF, `--resume=${ID(9)}`], { scenario: { events: [init(), result()] } });
  assert.equal(other.code, 1);
  assert.ok(other.text.includes(`cannot be resumed (another conversation answered: ${ID(1)})`), other.text);
  assert.equal(calls(t).length, 3);
});

// --- Web searches ---

test('searches of the main conversation and of subagents are shown before the answer, each step once', async () => {
  const t = setup();
  transcript(t, ID(5), [toolCall('search_web', { query: 'tea plant' }), toolCall('send_message', { Message: 'x' })]);
  const events = [init(), searched(2, 'boiling\n  point'), searched(2, 'boiling\n  point'), subagent(3, undefined, 'ACTIVE'), subagent(3, ID(5)), searched(4, 'second'), result()];
  assert.deepEqual(await call(t, [BRIEF], { scenario: { events } }), { code: 0, text: ok(`${SEARCH_PREFIX}boiling point`, `${SEARCH_PREFIX}second`, `${SEARCH_PREFIX}tea plant`) });
});

test('a search that may be missing is said, and nothing outside the record folder is read', async () => {
  const t = setup();
  transcript(t, ID(5), [toolCall('search_web', { query: 'kept' }), '{"cut":']);
  transcript(t, ID(6), [toolCall('invoke_subagent', {})]);
  transcript(t, ID(7), [toolCall('search_web', { query: 5 })]);
  for (const [extra, shown] of [
    [[subagent(2, undefined)], []],
    [[subagent(2, '../../x')], []],
    [[subagent(2, ID(8))], []],
    [[subagent(2, ID(5))], ['kept']],
    [[subagent(2, ID(6))], []],
    [[subagent(2, ID(7))], []],
    [[step(2, { step_type: 'subagent', tool_name: 'invoke_subagent' })], []],
    [[searched(2, undefined)], []],
    [['{"event":"step_update","step_update":{"tool_na'], []],
  ]) {
    const r = await call(t, [BRIEF], { scenario: { events: [init(), ...extra, result()] } });
    assert.deepEqual(r, { code: 0, text: ok(...shown.map((q) => `${SEARCH_PREFIX}${q}`), SEARCH_INCOMPLETE_NOTE) }, JSON.stringify(extra));
  }
});

test('cleanQuery: one line, no control or format characters, cut with the number left out', () => {
  assert.equal(cleanQuery(' a\r\n\tb\u001b[31m\u202e\u200b c\u0007 '), 'a b[31m c');
  assert.equal(cleanQuery('x'.repeat(500)), 'x'.repeat(500));
  assert.equal(cleanQuery('가'.repeat(512)), `${'가'.repeat(500)} … (12 more characters)`);
});
