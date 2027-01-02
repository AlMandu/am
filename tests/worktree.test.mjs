// Run: node --test tests/worktree.test.mjs
// am-auto:relay's implementation worktree (auto/scripts/worktree.mjs) on real temporary repositories: open, merge, commit,
// sync and close, parts committed on the branch and merged once at the end, records of the earlier way of merging each
// part, run again after a stop, conflicts and refusals that leave the original folder as it was, the user's own staged
// and unstaged changes kept through every step, a part's temporary merge for an editor check (trial, untrial), and waiting
// for the original folder while another task uses it (open, merge, trial).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { looksSecret, main, namesPath, stageWorktree, taskOwner } from '../auto/scripts/worktree.mjs';

const KEYS = ['state', 'mode', 'worktree', 'branch', 'commit', 'files', 'notice', 'error'];
const slash = (p) => p.split(path.sep).join('/');

function git(dir, ...args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(t) {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'am-worktree-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  git(dir, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['core.hooksPath', slash(path.join(dir, '.git', 'hooks'))]]) git(dir, 'config', k, v);
  put(dir, '.gitignore', '.am/\ncache/\n');
  put(dir, 'a.txt', 'a\n');
  put(dir, 'b.txt', 'b\n');
  put(dir, 'user.txt', 'user\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  put(dir, '.am/demo/plan.md', '# demo\n## Files\n- `a.txt`\n');
  return dir;
}
function put(dir, rel, text) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}
const read = (dir, rel) => readFileSync(path.join(dir, rel), 'utf8');
const record = (dir, owner = 'demo') => JSON.parse(read(dir, `.am/${owner}/worktree.json`));
/** The branch a new record of the task demo gets. */
const BRANCH = 'feat/demo';
const wtOf = (dir, owner = 'demo') => path.join(dir, '.claude', 'worktrees', owner);

/** One command with other times (or another clock, liveness test or rename) than the real ones. */
async function runWith(dir, opts, ...argv) {
  let out = '';
  let err = '';
  const code = await main(argv, { cwd: dir, ...opts, out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
  const json = out ? JSON.parse(out) : null;
  if (json) assert.deepEqual(Object.keys(json), KEYS);
  return { code, err, ...json };
}
const run = (dir, ...argv) => runWith(dir, {}, ...argv);
async function good(dir, command, task, state) {
  const r = await run(dir, command, task);
  assert.equal(r.error, null, `${command} ${task}`);
  assert.equal(r.state, state, `${command} ${task}: ${r.notice}`);
  return r;
}

/** What the do stage leaves: changes in the worktree, the result file and the commit message. */
function implement(dir, files, task = 'demo', owner = 'demo') {
  for (const [rel, text] of Object.entries(files)) put(wtOf(dir, owner), rel, text);
  put(dir, `.am/${task}/do-result.md`, `Status: done\n${Object.keys(files).map((f) => `- \`${f}\`: changed`).join('\n')}\n`);
  put(dir, `.am/${task}/branch-message.txt`, `feat: work of ${task}\n`);
}
/** A part folder of demo, as the relay driver makes it. */
function part(dir, k, n = 2) {
  put(dir, `.am/demo-p${k}/request.md`, `Part ${k} of ${n} of .am/demo/plan.md: - Part ${k}: Steps ${k}-${k} — x. Plan only this part; the parent plan holds the whole design and its decisions.`);
  put(dir, `.am/demo-p${k}/plan.md`, `# demo-p${k}\n`);
  return `demo-p${k}`;
}
/** A part folder that holds only its request, as it is before the part's plan stage. */
function unplanned(dir, k, n = 2) {
  const task = part(dir, k, n);
  rmSync(path.join(dir, `.am/${task}/plan.md`));
  return task;
}
/** One whole part: open, implement (and check) in the worktree, commit on the branch. Returns the branch commit. */
async function runPart(dir, k, files) {
  const task = part(dir, k);
  await good(dir, 'open', task, 'open');
  implement(dir, files, task);
  return (await good(dir, 'commit', task, 'committed')).commit;
}
/** One implementation run whose commit stage has nothing to do: open, implement, merge, sync. Returns the landed commit. */
async function runWhole(dir, files) {
  await good(dir, 'open', 'demo', 'open');
  implement(dir, files);
  await good(dir, 'merge', 'demo', 'merged');
  return (await good(dir, 'sync', 'demo', 'synced')).commit;
}
/**
 * Merges on main stay open from here on, whatever the command: as a merge of an earlier version, or one whose commit a git
 * hook refused, is left.
 */
const keepOpen = (dir) => git(dir, 'config', 'branch.main.mergeOptions', '--no-ff --no-commit');
const parentsOf = (dir, ref = 'HEAD') => git(dir, 'rev-list', '--parents', '-1', ref).split(' ').slice(1);
const firstParents = (dir) => git(dir, 'log', '--first-parent', '--format=%s').split('\n');

test('arguments, names and owners', async (t) => {
  const dir = makeRepo(t);
  for (const bad of [[], ['open'], ['open', 'Demo'], ['push', 'demo'], ['open', 'demo', '--force'], ['open', 'demo', '--again'], ['merge', 'demo', '--force'], ['merge', 'demo', '--again', 'x']]) {
    const r = await run(dir, ...bad);
    assert.equal(r.code, 1);
    assert.match(r.err, /^usage:/);
  }
  assert.match((await run(dir, 'open', 'none')).error, /no \.am\/none\/plan\.md/);
  for (const s of ['.env', 'x/.env.local', 'credentials.json', 'a/id_rsa', 'cert.pem', 'secrets.yaml']) assert.ok(looksSecret(s), s);
  for (const s of ['.env.example', 'keys.ts', 'environment.md', 'secret-notes.md', 'credentials/readme.md']) assert.ok(!looksSecret(s), s);
  assert.ok(namesPath('- `src/a.js` - x', 'src/a.js') && namesPath('./README.md.', 'README.md') && namesPath('README.md', 'README.md'));
  assert.ok(!namesPath('docs/README.md', 'README.md') && !namesPath('src/a.jsx', 'src/a.js') && !namesPath('a.js.map', 'a.js'));
  part(dir, 1);
  assert.deepEqual(taskOwner(dir, 'demo-p1'), { task: 'demo-p1', owner: 'demo' });
  assert.deepEqual(taskOwner(dir, 'demo'), { task: 'demo', owner: 'demo' });
  assert.match((await run(dir, 'close', 'demo-p1')).error, /takes the whole task's slug demo/);
  assert.match((await run(dir, 'commit', 'demo')).error, /takes a part's slug/);
});

test('one implementation run: the original folder stays clean while it runs, then its commit is there at once, and nothing is left', async (t) => {
  const dir = makeRepo(t);
  const start = git(dir, 'rev-parse', 'HEAD');
  const opened = await good(dir, 'open', 'demo', 'open');
  assert.deepEqual([opened.mode, opened.worktree, opened.branch], ['worktree', slash(wtOf(dir)), BRANCH]);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the worktree folder is ignored');
  assert.equal(read(dir, '.gitignore'), '.am/\ncache/\n', 'no tracked file is changed for it');
  implement(dir, { 'a.txt': 'A\n', 'new/한글 c.txt': 'c\n' });
  put(wtOf(dir), 'cache/x', 'ignored');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  // Run again before the merge: the same worktree.
  await good(dir, 'open', 'demo', 'open');
  // A change of the user's in another file is kept through the merge.
  put(dir, 'user.txt', 'mine\n');
  put(dir, 'untracked.txt', 'mine\n');
  const merged = await good(dir, 'merge', 'demo', 'merged');
  // The branch of the original folder did not move: a fast-forward, with no merge commit.
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  assert.equal(git(dir, 'rev-parse', 'HEAD'), merged.commit);
  assert.deepEqual(parentsOf(dir), [start]);
  assert.equal(read(dir, 'a.txt'), 'A\n');
  assert.equal(read(dir, 'user.txt'), 'mine\n');
  const { landed, ...entry } = record(dir).tasks.demo;
  assert.deepEqual(entry, { mode: 'worktree', state: 'merged', branchCommit: merged.commit, base: start, made: merged.commit });
  assert.equal(landed.commit, merged.commit);
  assert.ok(Math.abs(Date.now() - landed.t) < 10 * 60000);
  assert.equal(read(dir, '.am/demo/commits.md'), `${merged.commit} feat: work of demo\n`);
  const again = await good(dir, 'merge', 'demo', 'merged');
  assert.deepEqual([again.commit, again.notice], [merged.commit, null], 'run again');
  assert.deepEqual(record(dir).tasks.demo.landed, landed);
  assert.equal(read(dir, '.am/demo/commits.md'), `${merged.commit} feat: work of demo\n`);
  const synced = await good(dir, 'sync', 'demo', 'synced');
  assert.equal(record(dir).error, null);
  assert.equal(synced.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(dir, 'rev-parse', BRANCH), synced.commit);
  await good(dir, 'sync', 'demo', 'synced');
  noRelayBase(dir);
  assert.equal(record(dir).mode, 'worktree');
  await good(dir, 'close', 'demo', 'closed');
  assert.ok(!existsSync(wtOf(dir)), 'removed although it held an ignored file');
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
  assert.deepEqual(firstParents(dir), ['feat: work of demo', 'start']);
  assert.deepEqual(git(dir, 'status', '--porcelain').split('\n'), ['M user.txt', '?? untracked.txt']);
  await good(dir, 'close', 'demo', 'closed');
  // A closed record starts over, also when the task has run in a worktree before.
  put(dir, '.am/demo/progress.jsonl', `${JSON.stringify({ t: new Date().toISOString(), ev: 'start', text: 's', stage: 'do', pid: 1 })}\n`);
  // Also when its first open stops.
  put(dir, 'b.txt', 'B\n');
  git(dir, 'add', 'b.txt');
  assert.match((await run(dir, 'open', 'demo')).error, /staged changes/);
  git(dir, 'restore', '--staged', 'b.txt');
  await good(dir, 'open', 'demo', 'open');
});

test('open: what it cannot tell apart from the user\'s work stops it and changes nothing', async (t) => {
  const refuses = async (prepare, pattern, files) => {
    const dir = makeRepo(t);
    prepare(dir);
    const before = [git(dir, 'status', '--porcelain'), git(dir, 'branch', '-a')];
    const r = await run(dir, 'open', 'demo');
    assert.equal(r.state, 'stopped');
    assert.match(r.error, pattern);
    if (files) assert.deepEqual(r.files, files);
    assert.deepEqual([git(dir, 'status', '--porcelain'), git(dir, 'branch', '-a')], before);
    assert.ok(!existsSync(path.join(wtOf(dir), '.git')));
    return dir;
  };
  await refuses((d) => git(d, 'branch', BRANCH), /a branch named feat\/demo already exists/);
  await refuses((d) => put(d, '.claude/worktrees/demo/x', 'x'), /already exists and is not this task's/);
  await refuses((d) => git(d, 'switch', '-q', '--detach'), /detached HEAD/);
  await refuses((d) => { put(d, 'b.txt', 'B\n'); git(d, 'add', 'b.txt'); }, /staged changes/, ['b.txt']);
  await refuses((d) => {
    git(d, 'switch', '-q', '-c', 'side');
    git(d, 'commit', '-q', '--allow-empty', '-m', 'side');
    git(d, 'switch', '-q', 'main');
    git(d, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  }, /in the middle of a git operation \(MERGE_HEAD\)/);
  const dir = await refuses((d) => { put(d, 'a.txt', 'mine\n'); put(d, 'user.txt', 'mine\n'); }, /files the plan names/, ['a.txt']);
  // Once the cause is gone the same command goes on.
  put(dir, 'a.txt', 'a\n');
  await good(dir, 'open', 'demo', 'open');
});

test('the branch is feat/<slug>; a record of an earlier version keeps its branch to the end', async (t) => {
  // 이름만 같은 옛 방식의 브랜치는 새 작업을 막지 않는다.
  const other = makeRepo(t);
  git(other, 'branch', 'demo');
  assert.equal((await good(other, 'open', 'demo', 'open')).branch, BRANCH);
  // 정하기만 하고 아직 열지 않은 옛 기록.
  const dir = makeRepo(t);
  await good(dir, 'decide', 'demo', 'decided');
  assert.deepEqual([record(dir).branch, record(dir).created], [BRANCH, false]);
  put(dir, '.am/demo/worktree.json', JSON.stringify({ ...record(dir), branch: 'demo' }));
  assert.equal((await good(dir, 'open', 'demo', 'open')).branch, 'demo');
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'demo\nmain');
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, git(dir, 'rev-parse', 'refs/heads/demo'));
  await good(dir, 'close', 'demo', 'closed');
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
});

test('open: a branch named feat stops it with nothing left, and it goes on once that branch is gone', async (t) => {
  const dir = makeRepo(t);
  git(dir, 'branch', 'feat');
  const r = await run(dir, 'open', 'demo');
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /the worktree could not be made: [\s\S]*feat/);
  assert.ok(!existsSync(wtOf(dir)));
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'feat\nmain');
  git(dir, 'branch', '-d', 'feat');
  assert.equal((await good(dir, 'open', 'demo', 'open')).branch, BRANCH);
});

test('open: a part before its plan stage is judged by the whole plan', async (t) => {
  // 전체 계획이 언급한 파일의 커밋 전 변경.
  const named = makeRepo(t);
  const n1 = unplanned(named, 1);
  put(named, 'a.txt', 'mine\n');
  put(named, 'user.txt', 'mine\n');
  const r = await run(named, 'open', n1);
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /files the plan names/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.ok(!existsSync(wtOf(named)));
  assert.equal(git(named, 'branch', '--format=%(refname:short)'), 'main');
  // 부분 계획만 언급한 파일도 전처럼 멈춘다.
  const own = makeRepo(t);
  const o1 = part(own, 1);
  put(own, `.am/${o1}/plan.md`, '- `b.txt`\n');
  put(own, 'b.txt', 'mine\n');
  assert.deepEqual((await run(own, 'open', o1)).files, ['b.txt']);
  // 계획 없이 열고, 계획을 쓴 뒤 다시 부르고, 다음 부분은 앞 부분의 커밋에서 시작한다.
  const dir = makeRepo(t);
  const p1 = unplanned(dir, 1);
  await good(dir, 'open', p1, 'open');
  part(dir, 1);
  await good(dir, 'open', p1, 'open');
  implement(dir, { 'a.txt': 'A1\n' }, p1);
  const { commit } = await good(dir, 'commit', p1, 'committed');
  const p2 = unplanned(dir, 2);
  assert.equal((await good(dir, 'open', p2, 'open')).commit, commit);
  assert.equal(read(wtOf(dir), 'a.txt'), 'A1\n');
});

test('open: a run that stopped halfway goes on, and a worktree that is gone is named', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  const head = git(dir, 'rev-parse', 'HEAD');
  // As if it had stopped right after the branch and the folder were made.
  const half = { ...record(dir), created: false, startBranch: null, op: { name: 'open', start: head }, tasks: {} };
  put(dir, '.am/demo/worktree.json', JSON.stringify(half));
  await good(dir, 'open', 'demo', 'open');
  assert.equal(record(dir).created, true);
  // The same after only the branch was made.
  git(dir, 'worktree', 'remove', wtOf(dir));
  put(dir, '.am/demo/worktree.json', JSON.stringify(half));
  await good(dir, 'open', 'demo', 'open');
  rmSync(wtOf(dir), { recursive: true, force: true });
  assert.match((await run(dir, 'open', 'demo')).error, /is gone/);
});

test('open: a worktree whose files were not all written is never used', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  const half = { ...record(dir), created: false, startBranch: null, op: { name: 'open', start: git(dir, 'rev-parse', 'HEAD') }, tasks: {} };
  put(dir, '.am/demo/worktree.json', JSON.stringify(half));
  // As a killed `git worktree add` leaves it: locked, files missing.
  git(dir, 'worktree', 'lock', '--reason', 'initializing', wtOf(dir));
  rmSync(path.join(wtOf(dir), 'b.txt'));
  const r = await run(dir, 'open', 'demo');
  assert.match(r.error, /was interrupted/);
  git(dir, ...(/`git (worktree remove -f -f) /.exec(r.error)[1].split(' ')), wtOf(dir));
  await good(dir, 'open', 'demo', 'open');
  assert.equal(read(wtOf(dir), 'b.txt'), 'b\n');
});

test('a task implemented before any record goes on in the original folder from every later stage', async (t) => {
  for (const command of ['merge', 'sync', 'decide']) {
    const dir = makeRepo(t);
    put(dir, '.am/demo/progress.jsonl', `${JSON.stringify({ t: new Date().toISOString(), ev: 'start', text: 's', stage: 'do', pid: 1 })}\n`);
    const r = await run(dir, command, 'demo');
    assert.equal(r.error, null, command);
    assert.equal(r.mode, 'original', command);
    await good(dir, 'close', 'demo', 'closed');
  }
  // A part too, after the driver's decide for the whole task.
  const dir = makeRepo(t);
  await good(dir, 'decide', 'demo', 'decided');
  put(dir, `.am/${part(dir, 1)}/progress.jsonl`, `${JSON.stringify({ t: new Date().toISOString(), ev: 'start', text: 's', stage: 'do', pid: 1 })}\n`);
  await good(dir, 'merge', 'demo-p1', 'original');
  // With no do stage yet, merge still asks for open.
  const none = makeRepo(t);
  assert.match((await run(none, 'merge', 'demo')).error, /run `open demo` first/);
});

test('the original folder is used when the implementation started there before, or a submodule is checked out', async (t) => {
  const dir = makeRepo(t);
  put(dir, '.am/demo/progress.jsonl', `${JSON.stringify({ t: new Date().toISOString(), ev: 'start', text: 's', stage: 'do', pid: 1 })}\n`);
  const r = await good(dir, 'open', 'demo', 'original');
  assert.deepEqual([r.mode, r.worktree], ['original', null]);
  assert.match(r.notice, /started in the original folder/);
  for (const c of ['merge', 'sync']) await good(dir, c, 'demo', 'original');
  await good(dir, 'close', 'demo', 'closed');

  const sub = makeRepo(t);
  put(sub, '.gitmodules', '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n');
  assert.equal((await good(sub, 'decide', 'demo', 'decided')).mode, 'worktree', 'not checked out');
  rmSync(path.join(sub, '.am/demo/worktree.json'));
  put(sub, 'lib/.git', 'gitdir: x\n');
  const decided = await good(sub, 'decide', 'demo', 'decided');
  assert.equal(decided.mode, 'original');
  assert.match(decided.notice, /checked-out submodule \(lib\)/);
  // The decision stays, also for a part in another session.
  rmSync(path.join(sub, 'lib'), { recursive: true });
  await good(sub, 'open', part(sub, 1), 'original');
  assert.equal((await good(sub, 'merge', 'demo', 'original')).mode, 'original');
  assert.ok(!existsSync(path.join(sub, '.claude')));
});

test('a task the earlier Codex way of relay started in this folder (relay-base.txt) goes on there', async (t) => {
  const dir = makeRepo(t);
  put(dir, '.am/demo/relay-base.txt', `${git(dir, 'rev-parse', 'HEAD')}\n`);
  const decided = await good(dir, 'decide', 'demo', 'decided');
  assert.equal(decided.mode, 'original');
  assert.match(decided.notice, /earlier Codex way of am-auto:relay \(\.am\/demo\/relay-base\.txt\)/);
  await good(dir, 'open', 'demo', 'original');
  assert.ok(!existsSync(path.join(dir, '.claude')));
  // Only a part folder of this task has it.
  const fromPart = makeRepo(t);
  put(fromPart, `.am/${part(fromPart, 1)}/relay-base.txt`, 'x\n');
  await good(fromPart, 'open', 'demo-p1', 'original');
  assert.equal(record(fromPart).mode, 'original');
  assert.match(record(fromPart).reason, /\(\.am\/demo-p1\/relay-base\.txt\)/);
  // A folder named like a part that is not one of this task does not count.
  const named = makeRepo(t);
  put(named, '.am/demo-p3/relay-base.txt', 'x\n');
  assert.equal((await good(named, 'decide', 'demo', 'decided')).mode, 'worktree');
  // A checked-out submodule keeps its own reason.
  const sub = makeRepo(t);
  put(sub, '.gitmodules', '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n');
  put(sub, 'lib/.git', 'gitdir: x\n');
  put(sub, '.am/demo/relay-base.txt', 'x\n');
  assert.match((await good(sub, 'decide', 'demo', 'decided')).notice, /^the repository has a checked-out submodule \(lib\)$/);
  // An open record of a worktree is not changed by a mark that appears later.
  const later = makeRepo(t);
  await good(later, 'open', 'demo', 'open');
  put(later, '.am/demo/relay-base.txt', 'x\n');
  assert.equal((await good(later, 'decide', 'demo', 'decided')).mode, 'worktree');
  assert.equal(record(later).mode, 'worktree');
});

/** No relay-base.txt anywhere under .am/: the new flow's commands never write that mark. */
function noRelayBase(dir) {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [e.name]));
  assert.ok(!walk(path.join(dir, '.am')).includes('relay-base.txt'));
}

/** A task of one run whose change of a.txt conflicts with a commit on main. Returns the stopped merge. */
async function clash(dir, text = 'theirs\n') {
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': text });
  put(dir, '.am/demo/branch-message.txt', 'feat: work of demo\n\nwhy\n\nRefs: 1\n');
  return mainMoves(dir, { 'a.txt': 'ours\n' });
}
/** Another commit on main, then `merge demo`. */
async function mainMoves(dir, files) {
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', `main ${Object.values(files).join('').trim()}`);
  return run(dir, 'merge', 'demo');
}
/** Runs the command a stop gives for the worktree, as the driving session does, and returns its words. */
function catchUp(dir, error) {
  const [, where, words] = /`git -C "([^"]+)" ((?:rebase --merge|merge) [^`]+)`/.exec(error);
  assert.equal(where, slash(wtOf(dir)));
  spawnSync('git', ['-C', where, ...words.split(' ')], { windowsHide: true });
  return words;
}
const REBASE = 'rebase --merge --no-autostash --no-update-refs main';
const noteOf = (dir, text) => put(dir, '.am/demo/conflict-note.txt', text);
const settle = (dir, text, note) => {
  put(wtOf(dir), 'a.txt', text);
  git(wtOf(dir), 'add', 'a.txt');
  if (note !== undefined) noteOf(dir, note);
};
const bodyOf = (dir, ref = 'HEAD') => git(dir, 'log', '-1', '--format=%B', ref);
const rebasing = (dir) => existsSync(path.resolve(wtOf(dir), git(wtOf(dir), 'rev-parse', '--git-path', 'rebase-merge')));

test('merge: a conflict leaves the original folder as it was; the one commit is rebased with the reason and main stays one line', async (t) => {
  const dir = makeRepo(t);
  put(dir, '.am/demo/conflict-note.txt', 'an older reason\n');
  git(dir, 'config', 'user.name', 'Author');
  put(dir, 'user.txt', 'mine\n');
  git(dir, 'stash', '-q');
  const r = await clash(dir);
  git(dir, 'stash', 'pop', '-q');
  const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];
  assert.match(r.error, /conflicts with the original folder's main; nothing was merged/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  assert.ok(!existsSync(path.join(dir, '.am/demo/conflict-note.txt')), 'the note of an earlier conflict goes');
  const made = record(dir).tasks.demo.made;
  assert.equal(made, git(dir, 'rev-parse', BRANCH));
  git(dir, 'config', 'user.name', 'Resolver');
  assert.equal(catchUp(dir, r.error), REBASE);
  assert.ok(rebasing(dir));
  // Nothing is committed while a file is in conflict or not staged, or while the reason is missing.
  for (const f of ['x', null]) {
    if (f) assert.match(read(wtOf(dir), 'a.txt'), /<<<<<<</);
    else put(wtOf(dir), 'a.txt', 'both\n');
    const half = await run(dir, 'merge', 'demo');
    assert.match(half.error, /still in conflict/);
    assert.deepEqual(half.files, ['a.txt']);
  }
  git(wtOf(dir), 'add', 'a.txt');
  for (const empty of [undefined, ' \n']) {
    if (empty) noteOf(dir, empty);
    assert.match((await run(dir, 'merge', 'demo')).error, /conflict-note\.txt is missing or empty, and nothing was merged/);
  }
  noteOf(dir, 'Conflict resolution: kept both.\nEach side is needed.\n');
  put(wtOf(dir), 'new.txt', 'forgotten\n');
  const loose = await run(dir, 'merge', 'demo');
  assert.match(loose.error, /files that are not staged/);
  assert.deepEqual(loose.files, ['new.txt']);
  git(wtOf(dir), 'add', 'new.txt');
  assert.match((await run(dir, 'open', 'demo')).error, /in the middle of a rebase/);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')], before);
  await good(dir, 'merge', 'demo', 'merged');
  assert.ok(!rebasing(dir));
  assert.deepEqual(parentsOf(dir), [before[0]], 'one line: no merge commit of either direction');
  assert.equal(bodyOf(dir), 'feat: work of demo\n\nwhy\n\nConflict resolution: kept both.\nEach side is needed.\n\nRefs: 1');
  assert.equal(git(dir, 'log', '-1', '--format=%an %at'), git(dir, 'log', '-1', '--format=Author %at', made), 'the commit keeps its author and author date');
  assert.deepEqual([read(dir, 'a.txt'), read(dir, 'new.txt'), read(dir, 'user.txt')], ['both\n', 'forgotten\n', 'mine\n']);
  const entry = record(dir).tasks.demo;
  assert.deepEqual([entry.made, entry.notes], [git(dir, 'rev-parse', 'HEAD'), ['Conflict resolution: kept both.\nEach side is needed.']]);
  assert.ok(!existsSync(path.join(dir, '.am/demo/conflict-note.txt')));
  assert.equal(read(dir, '.am/demo/commits.md'), `${git(dir, 'rev-parse', 'HEAD')} feat: work of demo\n`);
  const synced = await good(dir, 'sync', 'demo', 'synced');
  assert.equal(synced.notice, null);
  await good(dir, 'close', 'demo', 'closed');
});

test('merge: a rebase that was cut off goes on from where it stopped, and nothing is committed twice', async (t) => {
  const dir = makeRepo(t);
  const first = await clash(dir);
  const original = record(dir).tasks.demo.made;
  catchUp(dir, first.error);
  settle(dir, 'both\n', 'kept both\n');
  // Killed between the script's commit and `git rebase --continue`.
  git(wtOf(dir), 'commit', '-q', '-m', 'feat: work of demo\n\nkept both');
  const commit = git(wtOf(dir), 'rev-parse', 'HEAD');
  assert.ok(rebasing(dir));
  // A git hook left a change after it: named, never committed a second time.
  put(wtOf(dir), 'b.txt', 'hook\n');
  const left = await run(dir, 'merge', 'demo');
  assert.match(left.error, /the resolved commit is made in/);
  assert.deepEqual(left.files, ['b.txt']);
  git(wtOf(dir), 'restore', 'b.txt');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), commit);
  assert.deepEqual([record(dir).tasks.demo.made, record(dir).tasks.demo.notes], [commit, ['kept both']]);

  // Killed right after `--continue`, before the new hash was saved, and main moved again: still the script's own commit.
  const late = makeRepo(t);
  catchUp(late, (await clash(late)).error);
  settle(late, 'both\n');
  const old = record(late).tasks.demo.made;
  git(wtOf(late), 'commit', '-q', '-C', old);
  git(wtOf(late), 'rebase', '--continue');
  assert.equal(record(late).tasks.demo.made, old);
  const again = await mainMoves(late, { 'a.txt': 'ours 2\n' });
  assert.equal(catchUp(late, again.error), REBASE);
  settle(late, 'both 2\n', 'none\n');
  await good(late, 'merge', 'demo', 'merged');
  assert.deepEqual(firstParents(late), ['feat: work of demo', 'main ours 2', 'main ours', 'start']);
  assert.ok(!('notes' in record(late).tasks.demo), 'none is no reason');
  assert.notEqual(original, commit);
});

test('merge: a second conflict asks for its own reason, and both reasons are kept', async (t) => {
  const dir = makeRepo(t);
  catchUp(dir, (await clash(dir)).error);
  settle(dir, 'both\n', 'first reason\n');
  // main moves again while the first resolution is committed: that call ends with the next conflict.
  put(dir, 'a.txt', 'ours 2\n');
  git(dir, 'commit', '-q', '-am', 'main 2');
  const second = await run(dir, 'merge', 'demo');
  assert.match(second.error, /conflicts with the original folder's main/);
  assert.equal(catchUp(dir, second.error), REBASE);
  settle(dir, 'both 2\n');
  assert.match((await run(dir, 'merge', 'demo')).error, /conflict-note\.txt is missing/);
  noteOf(dir, 'second reason');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(bodyOf(dir), 'feat: work of demo\n\nwhy\n\nfirst reason\n\nsecond reason\n\nRefs: 1');
  assert.deepEqual(record(dir).tasks.demo.notes, ['first reason', 'second reason']);
});

test('merge: a resolution that drops the whole task stops instead of ending as "changed no file"', async (t) => {
  const dir = makeRepo(t);
  const r = await clash(dir);
  const { made } = record(dir).tasks.demo;
  catchUp(dir, r.error);
  // The wrong side taken by mistake, with the reason every judged conflict gets: that is no leave to drop the work.
  for (const note of ['kept the wording of this task', 'none', undefined]) {
    settle(dir, 'ours\n', note);
    const dropped = await run(dir, 'merge', 'demo');
    assert.match(dropped.error, /nothing of this task's work \([0-9a-f]{10}\) is left: in a rebase "ours" is main/);
    assert.ok(rebasing(dir), 'nothing was done');
    assert.ok(!existsSync(path.join(dir, '.am/demo/conflict-note.txt')), 'the reason of that resolution goes');
  }
  // The way back the error gives brings the conflict back.
  git(wtOf(dir), 'checkout', '-m', '--', 'a.txt');
  assert.match(read(wtOf(dir), 'a.txt'), /<<<<<<<[\s\S]*theirs/);
  settle(dir, 'ours\n');
  // Skipped by hand: the branch is main, and the work is only in its old commit.
  noteOf(dir, 'kept the wording of this task');
  const undecided = record(dir);
  delete undecided.tasks.demo.dropped;
  put(dir, '.am/demo/worktree.json', JSON.stringify(undecided));
  git(wtOf(dir), 'rebase', '--skip');
  const lost = await run(dir, 'merge', 'demo');
  assert.ok(lost.error.includes(`(${made.slice(0, 10)}) is not on main`), lost.error);
  assert.match(lost.error, /cherry-pick/);
  assert.equal(record(dir).tasks.demo.state, 'open');
  // Brought back by hand as another commit: merged like any other.
  spawnSync('git', ['cherry-pick', made], { cwd: wtOf(dir), windowsHide: true });
  settle(dir, 'both\n');
  git(wtOf(dir), 'commit', '-q', '-m', 'feat: back');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(read(dir, 'a.txt'), 'both\n');
  assert.ok(!('notes' in record(dir).tasks.demo));

  // Meant that way: a reason written after the stop lets it end, also when the call is run again.
  const meant = makeRepo(t);
  catchUp(meant, (await clash(meant)).error);
  settle(meant, 'ours\n', 'x');
  assert.match((await run(meant, 'merge', 'demo')).error, /one written before does not count/);
  noteOf(meant, 'main has a better fix already\n');
  for (let i = 0; i < 2; i++) await good(meant, 'merge', 'demo', 'nothing');
  assert.equal((await good(meant, 'sync', 'demo', 'synced')).commit, null);
  await good(meant, 'close', 'demo', 'closed');
});

test('merge: the reason of a resolution that was undone does not go into the history', async (t) => {
  const dir = makeRepo(t);
  catchUp(dir, (await clash(dir)).error);
  settle(dir, 'theirs\n', 'kept the wording of this task');
  git(wtOf(dir), 'rebase', '--abort');
  const again = await run(dir, 'merge', 'demo');
  assert.equal(catchUp(dir, again.error), REBASE);
  settle(dir, 'ours and theirs\n', 'kept the wording of main  \n\n\n\nIt is newer.\t\n');
  // main moves without a conflict, so that the work lands with a merge commit: each reason is there once.
  git(wtOf(dir), 'config', 'user.name', 'Someone');
  put(dir, 'user.txt', 'moved\n');
  git(dir, 'commit', '-q', '-am', 'main moves');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(parentsOf(dir).length, 2);
  for (const ref of ['HEAD', 'HEAD^2']) assert.equal(bodyOf(dir, ref), 'feat: work of demo\n\nwhy\n\nkept the wording of main\n\nIt is newer.\n\nRefs: 1');
  assert.deepEqual(record(dir).tasks.demo.notes, ['kept the wording of main\n\nIt is newer.']);
});

test('merge: messages and authors come out of git as they are, whatever the user set for git log', async (t) => {
  for (const conflict of [false, true]) {
    const dir = makeRepo(t);
    git(dir, 'config', 'i18n.logOutputEncoding', 'euc-kr');
    git(dir, 'config', 'log.showSignature', 'true');
    git(dir, 'config', 'user.name', '홍길동');
    await good(dir, 'open', 'demo', 'open');
    implement(dir, { 'a.txt': 'theirs\n' });
    put(dir, '.am/demo/branch-message.txt', 'feat: 저장\n\n이유\n');
    const r = await mainMoves(dir, { [conflict ? 'a.txt' : 'user.txt']: 'ours\n' });
    if (conflict) {
      catchUp(dir, r.error);
      settle(dir, 'both\n', '충돌 해결: 둘 다');
      await good(dir, 'merge', 'demo', 'merged');
    }
    assert.equal(git(dir, 'log', '-1', '--encoding=UTF-8', '--format=%an|%B'), `홍길동|feat: 저장\n\n이유${conflict ? '\n\n충돌 해결: 둘 다' : ''}`);
    assert.ok(read(dir, '.am/demo/commits.md').endsWith(' feat: 저장\n'));
  }
});

test('sync: a fast-forwarded commit whose message was put right is found again by its parent and author', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  put(dir, '.am/demo/branch-message.txt', 'merge: work\n');
  await good(dir, 'merge', 'demo', 'merged');
  const first = await good(dir, 'sync', 'demo', 'synced');
  assert.match(first.notice, /`merge:` prefix/);
  const push = () => stageWorktree(dir, 'demo', { stage: 'commit', push: true });
  git(dir, 'commit', '-q', '--amend', '--only', '-m', 'merge: still');
  assert.match((await push()).error, /nothing was pushed: the message of/);
  git(dir, 'commit', '-q', '--amend', '--only', '-m', 'feat: work');
  assert.deepEqual(await push(), { worktree: null, merge: false });
  const right = await good(dir, 'sync', 'demo', 'synced');
  assert.deepEqual([right.commit, right.notice], [git(dir, 'rev-parse', 'HEAD'), null]);
  assert.ok(read(dir, '.am/demo/commits.md').endsWith(`${right.commit} feat: work\n`));
  // Undone, with someone else's commit in its place: that is not taken for it.
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  git(dir, 'config', 'user.name', 'Other');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'merge: other');
  assert.deepEqual(await push(), { worktree: null, merge: false });

  // A merge commit amended before the first sync: the new hash is listed too.
  const merged = makeRepo(t);
  await good(merged, 'open', 'demo', 'open');
  implement(merged, { 'a.txt': 'A\n' });
  await mainMoves(merged, { 'user.txt': 'x\n' });
  git(merged, 'commit', '-q', '--amend', '--only', '-m', 'feat: better');
  const { commit } = await good(merged, 'sync', 'demo', 'synced');
  assert.equal(commit, git(merged, 'rev-parse', 'HEAD'));
  assert.ok(read(merged, '.am/demo/commits.md').endsWith(`${commit} feat: better\n`));
});

test('merge: a hook that refuses the commit in the middle of the rebase: run again, or the merge instead', async (t) => {
  const dir = makeRepo(t);
  catchUp(dir, (await clash(dir)).error);
  settle(dir, 'both\n', 'kept both');
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  put(dir, '.git/hooks/pre-commit', '#!/bin/sh\ngit symbolic-ref -q HEAD >/dev/null || { echo "no branch name" >&2; exit 1; }\n');
  chmodSync(hook, 0o755);
  let r;
  for (let i = 0; i < 2; i++) {
    r = await run(dir, 'merge', 'demo');
    assert.match(r.error, /was refused in the worktree[\s\S]*no branch name/);
  }
  assert.ok(rebasing(dir));
  git(wtOf(dir), 'rebase', '--abort');
  assert.ok(r.error.includes('rebase --abort'));
  assert.equal(catchUp(dir, r.error.slice(r.error.indexOf('--abort'))), 'merge --no-ff main');
  settle(dir, 'both\n');
  await good(dir, 'merge', 'demo', 'merged');
  assert.deepEqual(firstParents(dir), ['feat: work of demo', 'main ours', 'start']);
  assert.ok(bodyOf(dir).includes('kept both'));
});

test('merge: a branch that is not only the script\'s own commit is never rebased; it lands with a merge commit that says what changed', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'b.txt': 'B\n' });
  put(dir, '.am/demo/branch-message.txt', 'feat: work of demo\n\nwhy\n');
  put(wtOf(dir), 'a.txt', 'theirs\n');
  git(wtOf(dir), 'commit', '-q', '-m', 'the user\'s own', 'a.txt');
  const user = git(wtOf(dir), 'rev-parse', 'HEAD');
  const r = await mainMoves(dir, { 'a.txt': 'ours\n' });
  const ours = git(dir, 'rev-parse', 'HEAD');
  assert.equal(catchUp(dir, r.error), 'merge --no-ff main');
  settle(dir, 'both\n');
  assert.match((await run(dir, 'merge', 'demo')).error, /conflict-note\.txt is missing/);
  noteOf(dir, 'kept both');
  const { commit: tip } = await good(dir, 'merge', 'demo', 'merged');
  assert.equal(bodyOf(dir, tip), `Merge branch 'main' into ${BRANCH}\n\nkept both`, 'the automatic subject, the reason, no list of files');
  assert.deepEqual(parentsOf(dir), [ours, tip], 'main stays the first parent');
  assert.equal(bodyOf(dir), 'feat: work of demo\n\nwhy\n\nkept both', 'the message for the whole work, not that of the newest commit');
  git(dir, 'merge-base', '--is-ancestor', user, 'HEAD');
  assert.equal(read(dir, '.am/demo/commits.md'), `${git(dir, 'rev-parse', 'HEAD')} feat: work of demo\n`);
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).notice, null);

  // A record of an earlier version names no commit of its own.
  const old = makeRepo(t);
  await clash(old);
  const rec = record(old);
  delete rec.tasks.demo.made;
  put(old, '.am/demo/worktree.json', JSON.stringify(rec));
  assert.equal(catchUp(old, (await run(old, 'merge', 'demo')).error), 'merge --no-ff main');
  // A rebase the user began there is not gone on with.
  git(wtOf(old), 'merge', '--abort');
  spawnSync('git', ['rebase', 'main'], { cwd: wtOf(old), windowsHide: true });
  settle(old, 'both\n', 'x');
  assert.match((await run(old, 'merge', 'demo')).error, /in the middle of a rebase/);
  assert.ok(rebasing(old));
});

test('the merge commit of one implementation run says what the task changed: its commit\'s message, without a commit list', async (t) => {
  const message = async (prepare) => {
    const dir = makeRepo(t);
    git(dir, 'config', 'merge.log', 'true');
    await good(dir, 'open', 'demo', 'open');
    implement(dir, { 'a.txt': 'A\n' });
    put(dir, '.am/demo/branch-message.txt', 'feat(x): 제목\n이유\n');
    const stop = await prepare(dir);
    if (stop) assert.match(stop, /commit/);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'user');
    await good(dir, 'merge', 'demo', 'merged');
    assert.equal(parentsOf(dir).length, 2);
    return bodyOf(dir);
  };
  assert.equal(await message(() => null), 'feat(x): 제목\n\n이유');
  // The user put the message right in the worktree.
  assert.equal(await message((dir) => {
    git(wtOf(dir), 'commit', '-q', '-am', 'feat(x): better\n\nreason');
  }), 'feat(x): better\n\nreason');
  // Several commits, and no message for the whole work.
  const two = (text) => (dir) => {
    git(wtOf(dir), 'commit', '-q', '-am', 'one');
    put(wtOf(dir), 'b.txt', 'B\n');
    git(wtOf(dir), 'commit', '-q', '-am', 'two');
    put(dir, '.am/demo/branch-message.txt', text);
  };
  assert.equal(await message(two('feat(x): whole\n')), 'feat(x): whole');
  assert.equal(await message(two('')), 'two');
});

test('merge: an uncommitted change in a merged file, staged changes and an undone merge', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'b.txt': 'B\n' });
  put(dir, 'b.txt', 'mine\n');
  assert.match((await run(dir, 'merge', 'demo')).error, /git did not merge the branch/);
  assert.equal(read(dir, 'b.txt'), 'mine\n');
  assert.equal(record(dir).tasks.demo.state, 'open');
  git(dir, 'add', 'b.txt');
  const staged = await run(dir, 'merge', 'demo');
  assert.match(staged.error, /staged changes/);
  assert.deepEqual(staged.files, ['b.txt']);
  git(dir, 'restore', '--staged', '--worktree', 'b.txt');
  await good(dir, 'merge', 'demo', 'merged');
  const landed = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  assert.match((await run(dir, 'sync', 'demo')).error, /was not found on main[\s\S]*run `merge demo` to merge it again/);
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(read(dir, 'b.txt'), 'B\n');
  assert.equal(record(dir).tasks.demo.landed.commit, landed);
  assert.equal(read(dir, '.am/demo/commits.md'), `${landed} feat: work of demo\n`, 'the same commit is recorded once');
  // Undone once more, and main moved meanwhile: that commit could be the work rewritten, so the user is asked. Then the new
  // merge commit takes its place.
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'user');
  assert.match((await run(dir, 'merge', 'demo')).error, /may have been rewritten/);
  await again(dir);
  assert.equal(record(dir).tasks.demo.landed.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, git(dir, 'rev-parse', 'HEAD'));
});

/** `merge demo --again`, as after the user's answer. */
async function again(dir) {
  const r = await run(dir, 'merge', 'demo', '--again');
  assert.deepEqual([r.state, r.error], ['merged', null]);
  return r;
}

test('merge of one implementation run: work the user rewrote after it was committed is never merged again without --again', async (t) => {
  const amend = (dir, ...args) => git(dir, 'commit', '-q', '--amend', ...args);
  const cases = {
    message: (dir) => amend(dir, '-m', 'feat: better subject'),
    'one more file': (dir) => {
      put(dir, 'extra.txt', 'x\n');
      git(dir, 'add', 'extra.txt');
      amend(dir, '--no-edit');
    },
    'one file taken out': (dir) => {
      git(dir, 'rm', '-q', 'new.txt');
      amend(dir, '--no-edit');
    },
    'another author': (dir) => git(dir, '-c', 'user.name=Other', 'commit', '-q', '--amend', '--no-edit', '--reset-author'),
    'squashed into the commit before': (dir) => {
      git(dir, 'reset', '-q', '--soft', 'HEAD~1');
      amend(dir, '--no-edit');
    },
  };
  for (const [name, rewrite] of Object.entries(cases)) for (const cut of [false, true]) {
    const label = `${name}${cut ? ', the call cut off in merging' : ''}`;
    const dir = makeRepo(t);
    // A commit before the start, so that the start commit can be rewritten too.
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'before the task');
    await good(dir, 'open', 'demo', 'open');
    implement(dir, { 'a.txt': 'A\n', 'new.txt': 'new\n' });
    await good(dir, 'merge', 'demo', 'merged');
    if (cut) {
      const rec = record(dir);
      delete rec.tasks.demo.landed;
      rec.tasks.demo.state = 'merging';
      put(dir, '.am/demo/worktree.json', JSON.stringify(rec));
    }
    rewrite(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    const { tasks } = record(dir);
    for (let i = 0; i < 2; i++) {
      const r = await run(dir, 'merge', 'demo');
      assert.equal(r.state, 'stopped', label);
      assert.match(r.error, /may have been rewritten[\s\S]*Nothing was merged[\s\S]*only when the user chooses[\s\S]*`merge demo --again`/, label);
      assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain'), record(dir).tasks], [head, '', tasks], label);
    }
    assert.match((await stageWorktree(dir, 'demo', { stage: 'check' })).error, /not/, label);
  }
});

test('merge of one implementation run: a merge git refused after an undo does not hide that the work is rewritten later', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n', 'new.txt': 'new\n' });
  await good(dir, 'merge', 'demo', 'merged');
  const { tasks } = record(dir);
  // The user takes the commit apart to rework it: its files are uncommitted, so git refuses to merge over them.
  git(dir, 'reset', '-q', 'HEAD~1');
  assert.match((await run(dir, 'merge', 'demo')).error, /git did not merge the branch/);
  assert.deepEqual([record(dir).tasks, record(dir).op], [tasks, null]);
  git(dir, 'add', 'a.txt', 'new.txt');
  git(dir, 'commit', '-q', '-m', 'feat: reworked');
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.match((await run(dir, 'merge', 'demo')).error, /may have been rewritten/);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  // Only undone: it is still merged again without a question.
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), tasks.demo.landed.commit);
});

test('merge --again: after a conflict a plain merge goes on, and work that is still there is not merged twice', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'demo', 'merged');
  const landed = git(dir, 'rev-parse', 'HEAD');
  await again(dir);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), record(dir).tasks.demo.landed.commit], [landed, landed], 'still there: nothing to merge');
  put(dir, 'a.txt', 'mine\n');
  git(dir, 'commit', '-q', '-a', '--amend', '--no-edit');
  const conflict = await run(dir, 'merge', 'demo', '--again');
  assert.deepEqual([conflict.state, conflict.files], ['stopped', ['a.txt']]);
  assert.deepEqual([record(dir).tasks.demo.state, 'landed' in record(dir).tasks.demo], ['open', false]);
  assert.equal(catchUp(dir, conflict.error), REBASE);
  settle(dir, 'both\n', 'none');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(read(dir, 'a.txt'), 'both\n');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, git(dir, 'rev-parse', 'HEAD'));
});

test('merge of one implementation run: a branch that moved gets a merge commit at once; an interrupted call and fixes on top go on', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  put(dir, 'user.txt', 'user 2\n');
  git(dir, 'commit', '-q', '-am', 'user');
  const moved = git(dir, 'rev-parse', 'HEAD');
  put(dir, '.am/demo/commits.md', 'an earlier line');
  const { commit: tip } = await good(dir, 'merge', 'demo', 'merged');
  const merge = git(dir, 'rev-parse', 'HEAD');
  assert.deepEqual(parentsOf(dir), [moved, tip]);
  assert.equal(git(dir, 'log', '-1', '--format=%B'), 'feat: work of demo');
  const listed = `an earlier line\n${merge} feat: work of demo\n`;
  assert.equal(read(dir, '.am/demo/commits.md'), listed);
  assert.equal(record(dir).tasks.demo.landed.commit, merge);
  // As if the call had been killed right after git committed: no landed, no lines.
  const cut = record(dir);
  delete cut.tasks.demo.landed;
  cut.tasks.demo.state = 'merging';
  cut.op = { name: 'merge', task: 'demo' };
  put(dir, '.am/demo/worktree.json', JSON.stringify(cut));
  put(dir, '.am/demo/commits.md', 'an earlier line\n');
  const again = await good(dir, 'merge', 'demo', 'merged');
  assert.deepEqual([again.commit, again.notice], [tip, null]);
  const { state, landed, base } = record(dir).tasks.demo;
  assert.deepEqual([state, landed.commit, base, record(dir).op], ['merged', merge, moved, null]);
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(read(dir, '.am/demo/commits.md'), listed);
  // The commit stage's commit of a fix is not the task's landed commit.
  put(dir, 'a.txt', 'A fixed\n');
  git(dir, 'commit', '-q', '-am', 'fix: after the check');
  assert.deepEqual((await stageWorktree(dir, 'demo', { stage: 'check' })).range, { base: moved, commit: merge });
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, merge);
  assert.deepEqual(record(dir).merges, [{ task: 'demo', commit: merge, base: moved, branchCommit: tip }]);
  await good(dir, 'close', 'demo', 'closed');
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
});

test('merge of one implementation run follows merge.ff: only stops at a branch that moved, false always makes a merge commit', async (t) => {
  const only = makeRepo(t);
  await good(only, 'open', 'demo', 'open');
  implement(only, { 'a.txt': 'A\n' });
  git(only, 'commit', '-q', '--allow-empty', '-m', 'user');
  git(only, 'config', 'merge.ff', 'only');
  const head = git(only, 'rev-parse', 'HEAD');
  const r = await run(only, 'merge', 'demo');
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /git did not merge the branch into the original folder: [\s\S]*fast-forward/);
  assert.deepEqual([git(only, 'rev-parse', 'HEAD'), git(only, 'status', '--porcelain'), read(only, 'a.txt')], [head, '', 'a\n']);
  assert.deepEqual([record(only).tasks.demo.state, 'landed' in record(only).tasks.demo], ['open', false]);
  assert.ok(!existsSync(path.join(only, '.am/demo/commits.md')));
  // The way out: the script's one commit is rebased, here by git alone since nothing conflicts. Main moves once more.
  const moved = async (error) => {
    assert.equal(catchUp(only, error), REBASE);
    return git(only, 'commit', '-q', '--allow-empty', '-m', 'user again');
  };
  await moved(r.error);
  const twice = await run(only, 'merge', 'demo');
  assert.match(twice.error, /fast-forward/);
  assert.equal(catchUp(only, twice.error), REBASE);
  await good(only, 'merge', 'demo', 'merged');
  assert.deepEqual(firstParents(only), ['feat: work of demo', 'user again', 'user', 'start']);

  // With a commit of the user's it is not rebased, and a merge in the branch never becomes the tip of main.
  const mixed = makeRepo(t);
  await good(mixed, 'open', 'demo', 'open');
  implement(mixed, { 'a.txt': 'A\n' });
  git(wtOf(mixed), 'commit', '-q', '--allow-empty', '-m', 'the user\'s own');
  git(mixed, 'commit', '-q', '--allow-empty', '-m', 'user');
  git(mixed, 'config', 'merge.ff', 'only');
  const refused = await run(mixed, 'merge', 'demo');
  assert.match(refused.error, /rebase feat\/demo on main yourself/);
  assert.ok(!refused.error.includes('`git -C'));
  git(wtOf(mixed), 'merge', '-q', '--no-ff', 'main');
  const at = git(mixed, 'rev-parse', 'HEAD');
  assert.match((await run(mixed, 'merge', 'demo')).error, /holds a merge commit, and this repository allows only a fast-forward/);
  assert.equal(git(mixed, 'rev-parse', 'HEAD'), at);
  git(mixed, 'config', '--unset', 'merge.ff');
  await good(mixed, 'merge', 'demo', 'merged');
  assert.equal(parentsOf(mixed)[0], at);

  const never = makeRepo(t);
  await good(never, 'open', 'demo', 'open');
  implement(never, { 'a.txt': 'A\n' });
  git(never, 'config', 'merge.ff', 'false');
  const start = git(never, 'rev-parse', 'HEAD');
  const { commit } = await good(never, 'merge', 'demo', 'merged');
  assert.deepEqual(parentsOf(never), [start, commit]);
  assert.equal((await good(never, 'sync', 'demo', 'synced')).commit, git(never, 'rev-parse', 'HEAD'));
});

test('merge of one implementation run: a git hook that refuses the merge commit leaves the merge open, and it goes on', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'user');
  const head = git(dir, 'rev-parse', 'HEAD');
  const hook = path.join(dir, '.git', 'hooks', 'pre-merge-commit');
  put(dir, '.git/hooks/pre-merge-commit', '#!/bin/sh\necho "no merges" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const r = await run(dir, 'merge', 'demo');
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /the merge is open in the original folder, but git reported a problem: [\s\S]*no merges/);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  const { commit } = await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), commit);
  assert.ok(!('landed' in record(dir).tasks.demo));
  assert.ok(!existsSync(path.join(dir, '.am/demo/commits.md')), 'the commit stage writes its commit');
  assert.deepEqual(await stageWorktree(dir, 'demo', { stage: 'check' }), { worktree: slash(wtOf(dir)), merge: true });
  // The commit stage concludes it, with the hook content.
  rmSync(hook);
  assert.match((await run(dir, 'sync', 'demo')).error, /still open/);
  git(dir, 'commit', '-q', '-m', 'feat: all');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, git(dir, 'rev-parse', 'HEAD'));
});

test('merge of one implementation run: a commit the user makes right before git merges does not end as "changed no file"', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  let user = null;
  const rename = (from, to) => {
    renameSync(from, to);
    if (user || !to.endsWith('worktree.json') || record(dir).tasks.demo.state !== 'merging') return;
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'user');
    user = git(dir, 'rev-parse', 'HEAD');
  };
  const r = await runWith(dir, { rename }, 'merge', 'demo');
  assert.deepEqual([r.state, r.error], ['merged', null]);
  assert.ok(user);
  assert.deepEqual(parentsOf(dir), [user, r.commit]);
  const merge = git(dir, 'rev-parse', 'HEAD');
  assert.deepEqual([record(dir).tasks.demo.base, record(dir).tasks.demo.landed.commit], [user, merge]);
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, merge);
});

test('merge: secret-looking files, new files the result does not name, a missing message and a refusing git hook stop it', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  const wt = wtOf(dir);
  implement(dir, { 'a.txt': 'A\n' });
  put(wt, '.env', 'KEY=1\n');
  let r = await run(dir, 'merge', 'demo');
  assert.match(r.error, /look secret/);
  assert.deepEqual(r.files, ['.env']);
  rmSync(path.join(wt, '.env'));
  put(wt, 'out/build.log', 'x');
  r = await run(dir, 'merge', 'demo');
  assert.match(r.error, /do-result\.md does not name/);
  assert.deepEqual(r.files, ['out/build.log']);
  rmSync(path.join(wt, 'out'), { recursive: true });
  rmSync(path.join(dir, '.am/demo/branch-message.txt'));
  assert.match((await run(dir, 'merge', 'demo')).error, /no commit message/);
  implement(dir, { 'a.txt': 'A\n' });
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  put(dir, '.git/hooks/pre-commit', '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  assert.match((await run(dir, 'merge', 'demo')).error, /branch commit failed[\s\S]*lint failed/);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  rmSync(hook);
  await good(dir, 'merge', 'demo', 'merged');
});

test('the branch commit has a subject and a body: a missing empty line is put in, and the form never stops it', async (t) => {
  const dir = makeRepo(t);
  const message = (ref, f) => git(dir, 'log', '-1', `--format=${f}`, ref);
  // 부분: 제목 바로 아래에 내용이 붙은 메시지.
  const task = part(dir, 1, 3);
  await good(dir, 'open', task, 'open');
  implement(dir, { 'a.txt': 'A\n' }, task);
  put(dir, `.am/${task}/branch-message.txt`, '제목\n내용\n');
  const p1 = (await good(dir, 'commit', task, 'committed')).commit;
  assert.deepEqual([message(p1, '%s'), message(p1, '%b')], ['제목', '내용']);
  assert.equal(read(dir, `.am/${task}/branch-message.txt`), '제목\n\n내용\n');
  // 이미 나뉜 메시지는 파일이 그대로다.
  const second = part(dir, 2, 3);
  await good(dir, 'open', second, 'open');
  implement(dir, { 'a.txt': 'A2\n' }, second);
  put(dir, `.am/${second}/branch-message.txt`, '둘째\r\n\r\n내용\r\n');
  const p2 = (await good(dir, 'commit', second, 'committed')).commit;
  assert.equal(message(p2, '%s'), '둘째');
  assert.equal(read(dir, `.am/${second}/branch-message.txt`), '둘째\r\n\r\n내용\r\n');
  // 긴 제목도 멈추지 않는다.
  const third = part(dir, 3, 3);
  await good(dir, 'open', third, 'open');
  implement(dir, { 'a.txt': 'A3\n' }, third);
  put(dir, `.am/${third}/branch-message.txt`, `${'x'.repeat(200)}\n`);
  assert.equal(message((await good(dir, 'commit', third, 'committed')).commit, '%s'), 'x'.repeat(200));
  // 작업 전체의 merge.
  const whole = makeRepo(t);
  await good(whole, 'open', 'demo', 'open');
  implement(whole, { 'a.txt': 'A\n' });
  put(whole, '.am/demo/branch-message.txt', '제목\n내용\n');
  const { commit } = await good(whole, 'merge', 'demo', 'merged');
  assert.deepEqual([git(whole, 'log', '-1', '--format=%s', commit), git(whole, 'log', '-1', '--format=%b', commit)], ['제목', '내용']);
});

test('an implementation that changed nothing needs no merge', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  assert.match((await run(dir, 'sync', 'demo')).error, /not merged yet \(open\)/);
  await good(dir, 'merge', 'demo', 'nothing');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, null);
  await good(dir, 'close', 'demo', 'closed');
  assert.deepEqual(firstParents(dir), ['start']);
});

test('two parts are committed on the branch while the original folder stays as it is, then one merge and one commit', async (t) => {
  const dir = makeRepo(t);
  const start = git(dir, 'rev-parse', 'HEAD');
  const p1 = await runPart(dir, 1, { 'a.txt': 'A1\n' });
  // The user's staged and unstaged changes while the parts run.
  put(dir, 'user.txt', 'staged\n');
  git(dir, 'add', 'user.txt');
  put(dir, 'user.txt', 'unstaged\n');
  put(dir, 'b.txt', 'unstaged\n');
  const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];
  const task = part(dir, 2);
  const opened = await good(dir, 'open', task, 'open');
  assert.equal(opened.commit, p1, 'part 2 starts from the branch');
  assert.equal(read(wtOf(dir), 'a.txt'), 'A1\n');
  implement(dir, { 'a.txt': 'A2\n', 'c.txt': 'c\n' }, task);
  const p2 = (await good(dir, 'commit', task, 'committed')).commit;
  assert.equal(git(dir, 'rev-parse', BRANCH), p2);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')], before, 'the original folder is untouched');
  assert.ok(!existsSync(path.join(dir, 'c.txt')));
  assert.equal((await good(dir, 'sync', task, 'committed')).commit, p2);
  noRelayBase(dir);
  assert.equal(record(dir).mode, 'worktree');
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /demo-p1, demo-p2 are committed on the branch feat\/demo only/);
  // git merges only with nothing staged.
  const staged = await run(dir, 'merge', 'demo');
  assert.match(staged.error, /staged changes/);
  assert.deepEqual(staged.files, ['user.txt']);
  assert.equal(record(dir).tasks.demo.state, 'open');
  git(dir, 'restore', '--staged', 'user.txt');
  const merged = await good(dir, 'merge', 'demo', 'merged');
  assert.equal(merged.commit, p2);
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), p2);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt\nc.txt');
  assert.deepEqual([read(dir, 'a.txt'), read(dir, 'user.txt'), read(dir, 'b.txt')], ['A2\n', 'unstaged\n', 'unstaged\n']);
  assert.equal((await good(dir, 'merge', 'demo', 'merged')).commit, p2, 'run again');
  git(dir, 'commit', '-q', '-m', 'feat: the whole task');
  const synced = await good(dir, 'sync', 'demo', 'synced');
  assert.equal(synced.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(firstParents(dir), ['feat: the whole task', 'start']);
  assert.equal(git(dir, 'rev-list', '--parents', '-1', 'HEAD'), `${synced.commit} ${start} ${p2}`);
  assert.deepEqual(git(dir, 'log', '--format=%s', `${start}..${p2}`).split('\n'), ['feat: work of demo-p2', 'feat: work of demo-p1']);
  assert.ok(git(dir, 'rev-list', 'HEAD').includes(p1), 'the parts stay in the inner history');
  assert.deepEqual([read(dir, 'user.txt'), read(dir, 'b.txt'), git(dir, 'diff', '--cached', '--name-only')], ['unstaged\n', 'unstaged\n', '']);
  await good(dir, 'close', 'demo', 'closed');
  assert.ok(!existsSync(wtOf(dir)));
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
});

test('commit: a part is committed on the branch once; secrets, unnamed new files, no message and a part that changed nothing', async (t) => {
  const dir = makeRepo(t);
  const wt = wtOf(dir);
  const task = part(dir, 1);
  const opened = await good(dir, 'open', task, 'open');
  assert.match((await run(dir, 'merge', task)).error, /a part is not merged on its own: run `commit demo-p1`/);
  implement(dir, { 'a.txt': 'A\n' }, task);
  put(wt, '.env', 'KEY=1\n');
  let r = await run(dir, 'commit', task);
  assert.match(r.error, /look secret/);
  assert.deepEqual(r.files, ['.env']);
  rmSync(path.join(wt, '.env'));
  put(wt, 'out/build.log', 'x');
  r = await run(dir, 'commit', task);
  assert.match(r.error, /do-result\.md does not name/);
  assert.deepEqual(r.files, ['out/build.log']);
  rmSync(path.join(wt, 'out'), { recursive: true });
  rmSync(path.join(dir, '.am/demo-p1/branch-message.txt'));
  assert.match((await run(dir, 'commit', task)).error, /no commit message/);
  assert.equal(record(dir).tasks[task].state, 'open');
  implement(dir, { 'a.txt': 'A\n' }, task);
  const done = await good(dir, 'commit', task, 'committed');
  assert.equal(done.commit, git(wt, 'rev-parse', 'HEAD'));
  assert.notEqual(done.commit, opened.commit);
  assert.deepEqual(record(dir).tasks[task], { mode: 'worktree', state: 'committed', branchCommit: done.commit, base: opened.commit });
  assert.equal((await good(dir, 'commit', task, 'committed')).commit, done.commit, 'run again');
  assert.equal((await good(dir, 'open', task, 'committed')).commit, done.commit);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  // A part that changed no file.
  const empty = part(dir, 2);
  await good(dir, 'open', empty, 'open');
  const none = await good(dir, 'commit', empty, 'nothing');
  assert.match(none.notice, /changed no file/);
  assert.deepEqual(record(dir).tasks[empty], { mode: 'worktree', state: 'committed', branchCommit: done.commit, base: done.commit });
  await good(dir, 'commit', empty, 'nothing');
});

test('merge after the parts: unfinished parts and uncommitted changes in files the branch changes stop it', async (t) => {
  const dir = makeRepo(t);
  await runPart(dir, 1, { 'a.txt': 'A1\n' });
  const task = part(dir, 2);
  await good(dir, 'open', task, 'open');
  implement(dir, { 'b.txt': 'B2\n' }, task);
  assert.match((await run(dir, 'merge', 'demo')).error, /parts of demo are not finished: demo-p2 \(open\)/);
  assert.equal(record(dir).tasks.demo, undefined);
  await good(dir, 'commit', task, 'committed');
  put(dir, 'a.txt', 'mine\n');
  put(dir, 'user.txt', 'mine\n');
  const head = git(dir, 'rev-parse', 'HEAD');
  const r = await run(dir, 'merge', 'demo');
  assert.match(r.error, /uncommitted changes in files the branch feat\/demo changes; nothing was merged/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), read(dir, 'a.txt')], [head, 'mine\n']);
  put(dir, 'a.txt', 'a\n');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt\nb.txt');
  assert.equal(read(dir, 'user.txt'), 'mine\n');
});

test('a task begun the earlier way goes on: merged parts stay, and the end merge brings only the rest', async (t) => {
  const dir = makeRepo(t);
  const wt = wtOf(dir);
  const start = git(dir, 'rev-parse', 'HEAD');
  // Part 1 as the earlier version left it: merged into the original folder, committed and synced.
  const p1 = part(dir, 1);
  await good(dir, 'open', p1, 'open');
  put(wt, 'a.txt', 'A1\n');
  git(wt, 'commit', '-qam', 'feat: work of demo-p1');
  const tip1 = git(wt, 'rev-parse', 'HEAD');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'feat: part 1', tip1);
  const m1 = git(dir, 'rev-parse', 'HEAD');
  git(wt, 'merge', '-q', '--ff-only', m1);
  const rec = record(dir);
  rec.tasks[p1] = { mode: 'worktree', state: 'synced', branchCommit: tip1, base: start };
  rec.merges = [{ task: p1, commit: m1, base: start, branchCommit: tip1 }];
  put(dir, '.am/demo/worktree.json', JSON.stringify(rec));
  assert.match((await good(dir, 'commit', p1, 'merged')).notice, /the earlier way/);
  const p2 = part(dir, 2);
  assert.equal((await good(dir, 'open', p2, 'open')).commit, m1);
  implement(dir, { 'b.txt': 'B2\n' }, p2);
  await good(dir, 'commit', p2, 'committed');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'b.txt');
  git(dir, 'commit', '-q', '-m', 'feat: the rest');
  await good(dir, 'sync', 'demo', 'synced');
  assert.deepEqual(firstParents(dir), ['feat: the rest', 'feat: part 1', 'start']);
  await good(dir, 'close', 'demo', 'closed');
});

test('a collapse of an earlier version that stopped halfway is undone by merge and close', async (t) => {
  const dir = makeRepo(t);
  const wt = wtOf(dir);
  const start = git(dir, 'rev-parse', 'HEAD');
  await runPart(dir, 1, { 'a.txt': 'A1\n' });
  await runPart(dir, 2, { 'b.txt': 'B2\n' });
  const halfway = () => {
    git(wt, 'switch', '-q', '--detach', start);
    put(dir, '.am/demo/worktree.json', JSON.stringify({ ...record(dir), op: { name: 'finish', commit: null } }));
  };
  halfway();
  await good(dir, 'close', 'demo', 'left');
  assert.equal(git(wt, 'symbolic-ref', '--short', 'HEAD'), BRANCH);
  assert.equal(record(dir).op, null);
  halfway();
  git(wt, 'merge', '-q', '--no-ff', '--no-commit', BRANCH);
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(wt, 'symbolic-ref', '--short', 'HEAD'), BRANCH);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt\nb.txt');
});

test('the commit stage keeps a file the merge moved by a rename on the other side', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  put(dir, 'old/x.txt', Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join(''));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'old');
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'old/x.txt': read(dir, 'old/x.txt').replace('line 3\n', 'line three\n') });
  git(dir, 'mv', 'old', 'new');
  git(dir, 'commit', '-q', '-m', 'rename');
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal((await stageWorktree(dir, 'demo', { stage: 'commit' })).note, null);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'new/x.txt');
});

test('a record of another folder with a worktree is neither used nor replaced', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  const moved = { ...record(dir), original: `${slash(dir)}-before` };
  put(dir, '.am/demo/worktree.json', JSON.stringify(moved));
  for (const c of ['decide', 'open', 'merge', 'sync', 'close']) assert.match((await run(dir, c, 'demo')).error, /belongs to the folder/, c);
  assert.equal(record(dir).original, moved.original);
  // Without a worktree of its own (nothing to lose) the record starts over.
  put(dir, '.am/demo/worktree.json', JSON.stringify({ ...moved, created: false, tasks: {} }));
  await good(dir, 'decide', 'demo', 'decided');
  assert.equal(record(dir).original, slash(dir));
});

test('close: leftover work in the worktree is never forced away', async (t) => {
  const dir = makeRepo(t);
  await runWhole(dir, { 'a.txt': 'A1\n' });
  put(wtOf(dir), 'left.txt', 'x');
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /could not be removed/);
  assert.ok(existsSync(path.join(wtOf(dir), 'left.txt')));
  rmSync(path.join(wtOf(dir), 'left.txt'));
  await good(dir, 'close', 'demo', 'closed');
});

test('close: a folder git no longer knows does not keep the branch', async (t) => {
  const dir = makeRepo(t);
  await runWhole(dir, { 'a.txt': 'A1\n' });
  // As a locked file leaves it on Windows: unregistered, some files still there.
  git(dir, 'worktree', 'remove', wtOf(dir));
  put(wtOf(dir), 'locked.bin', 'x');
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /delete the folder/);
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
  assert.ok(existsSync(path.join(wtOf(dir), 'locked.bin')));
});

test('stageWorktree: each stage started with --worktree gets its folder only in the right state', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  const start = git(dir, 'rev-parse', 'HEAD');
  const at = (stage, o = {}) => stageWorktree(dir, 'demo', { stage, ...o });
  assert.match((await at('do')).error, /no \.am\/demo\/worktree\.json/);
  await good(dir, 'open', 'demo', 'open');
  const worktree = slash(wtOf(dir));
  assert.deepEqual(await at('do'), { worktree, merge: false, inWorktree: true });
  assert.match((await at('check')).error, /not merged into the original folder \(open\)/);
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'demo', 'merged');
  assert.match((await at('do')).error, /already merged/);
  for (const [stage, o] of [['do', { fix: true }], ['check'], ['commit']]) assert.deepEqual(await at(stage, o), { worktree, merge: true, ...(stage === 'commit' ? { note: null } : {}) }, stage);
  // A do stage to run again after the merge is a --fix run: open says merged instead of stopping.
  assert.equal((await good(dir, 'open', 'demo', 'merged')).commit, git(dir, 'rev-parse', 'MERGE_HEAD'));
  // A file the user staged meanwhile does not slip into the merge commit, whatever the task's records say about it.
  put(dir, 'user.txt', 'mine\n');
  put(dir, 'fix.txt', 'fix\n');
  git(dir, 'add', 'user.txt', 'fix.txt');
  put(dir, '.am/demo/do-result.md', 'Status: done\n- `a.txt`\nNot from this task: `user.txt`\n');
  assert.deepEqual(await at('check'), { worktree, merge: true });
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt\nfix.txt\nuser.txt');
  const commit = await at('commit');
  assert.deepEqual([commit.error, commit.merge], [undefined, true]);
  assert.match(commit.note, /unstaged .*fix\.txt, user\.txt/);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt');
  assert.deepEqual([read(dir, 'user.txt'), read(dir, 'fix.txt')], ['mine\n', 'fix\n']);
  assert.ok(git(dir, 'rev-parse', 'MERGE_HEAD'), 'the merge stays open');
  // A staged text that differs from the file would be lost: stop and change nothing.
  git(dir, 'add', 'user.txt');
  put(dir, 'user.txt', 'later\n');
  assert.match((await at('commit')).error, /staged text differs from the file: user\.txt/);
  assert.equal(git(dir, 'show', ':user.txt'), 'mine');
  git(dir, 'restore', '--staged', 'user.txt');
  assert.deepEqual(await at('commit'), { worktree, merge: true, note: null });
  git(dir, 'commit', '-q', '-m', 'feat: all');
  assert.deepEqual(await at('commit'), { worktree, merge: false, range: { base: start, commit: git(dir, 'rev-parse', 'HEAD') } }, 'committed already');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  assert.match((await at('check')).error, /no longer open/);
  assert.deepEqual(await at('commit', { push: true }), { worktree: null, merge: false });
});

test('stageWorktree: a part is checked and fixed in the worktree, and the end stages work on the one merge of all parts', async (t) => {
  const dir = makeRepo(t);
  const at = (task, stage, o = {}) => stageWorktree(dir, task, { stage, ...o });
  const worktree = slash(wtOf(dir));
  const p1 = part(dir, 1);
  await good(dir, 'open', p1, 'open');
  for (const [stage, o] of [['do'], ['do', { fix: true }], ['check']]) assert.deepEqual(await at(p1, stage, o), { worktree, merge: false, inWorktree: true }, stage);
  assert.match((await at(p1, 'commit')).error, /a part is committed with worktree\.mjs commit demo-p1/);
  implement(dir, { 'a.txt': 'A1\n' }, p1);
  await good(dir, 'commit', p1, 'committed');
  for (const [stage, o] of [['check'], ['do', { fix: true }], ['do']]) assert.match((await at(p1, stage, o)).error, /already committed on the branch/, stage);
  assert.match((await at(p1, 'commit')).error, /a part is committed with worktree\.mjs commit/);
  assert.match((await at('demo', 'check')).error, /run worktree\.mjs merge demo first/);
  await good(dir, 'merge', 'demo', 'merged');
  for (const [stage, o] of [['do', { fix: true }], ['check']]) assert.deepEqual(await at('demo', stage, o), { worktree, merge: true, parts: true }, stage);
  assert.deepEqual(await at('demo', 'commit'), { worktree, merge: true, note: null, parts: true });
  assert.deepEqual(await at('demo', 'commit', { push: true }), { worktree: null, merge: false });
  git(dir, 'commit', '-q', '-m', 'feat: all');
  assert.deepEqual(await at('demo', 'check'), { worktree, merge: false, parts: true }, 'no range for the end merge');
  assert.ok(!('landed' in record(dir).tasks.demo) && !existsSync(path.join(dir, '.am/demo/commits.md')));
});

test('stageWorktree: the plan stage of a part reads the open worktree; the whole task and every other state are refused', async (t) => {
  const dir = makeRepo(t);
  const plan = (task) => stageWorktree(dir, task, { stage: 'plan' });
  const worktree = slash(wtOf(dir));
  // 전체 작업은 기록이 있든 없든 같은 이유로 거절한다.
  assert.match((await plan('demo')).error, /takes a part only; the whole task demo is planned in the original folder/);
  const p1 = unplanned(dir, 1);
  assert.match((await plan(p1)).error, /no \.am\/demo\/worktree\.json/);
  await good(dir, 'decide', 'demo', 'decided');
  assert.match((await plan(p1)).error, /has no worktree yet; run worktree\.mjs open demo-p1 first/);
  await good(dir, 'open', p1, 'open');
  assert.deepEqual(await plan(p1), { worktree, branch: BRANCH, merge: false, inWorktree: true });
  assert.match((await plan('demo')).error, /takes a part only/);
  const rec = record(dir);
  const withRecord = async (fields) => {
    put(dir, '.am/demo/worktree.json', JSON.stringify({ ...rec, ...fields }));
    const got = await plan(p1);
    put(dir, '.am/demo/worktree.json', JSON.stringify(rec));
    return got;
  };
  assert.equal((await withRecord({ branch: 'demo' })).branch, 'demo');
  assert.match((await withRecord({ trial: { task: p1 } })).error, /temporary merge of demo-p1 is open/);
  assert.match((await withRecord({ mode: 'original', tasks: {} })).error, /not implemented in a worktree/);
  assert.match((await withRecord({ tasks: { [p1]: { mode: 'original' } } })).error, /not implemented in a worktree/);
  assert.match((await withRecord({ worktree: `${worktree}-gone` })).error, /-gone is gone/);
  assert.match((await withRecord({ tasks: { [p1]: { ...rec.tasks[p1], state: 'merged' } } })).error, /already merged/);
  implement(dir, { 'a.txt': 'A1\n' }, p1);
  await good(dir, 'commit', p1, 'committed');
  assert.match((await plan(p1)).error, /already committed on the branch/);
});

test('trial: a part\'s work shows in the original folder for an editor check, and untrial puts the folder back as it was', async (t) => {
  const dir = makeRepo(t);
  const wt = wtOf(dir);
  const task = part(dir, 1);
  // 기록이 아직 없어도 untrial 은 되돌릴 것이 없다고 끝난다.
  await good(dir, 'untrial', task, 'reverted');
  assert.ok(!existsSync(path.join(dir, '.am', 'demo', 'worktree.json')));
  await good(dir, 'open', task, 'open');
  implement(dir, { 'a.txt': 'A1\n', 'new/c.txt': 'c\n' }, task);
  // The user's own unstaged change and untracked file in the original folder.
  put(dir, 'user.txt', 'mine\n');
  put(dir, 'notes.txt', 'notes\n');
  const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];
  const inside = [git(wt, 'rev-parse', 'HEAD'), git(wt, 'status', '--porcelain')];
  assert.equal(record(dir).trial, undefined);
  const tr = await good(dir, 'trial', task, 'trial');
  assert.deepEqual(tr.files, ['a.txt', 'new/c.txt']);
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), tr.commit);
  assert.deepEqual([read(dir, 'a.txt'), read(dir, 'new/c.txt'), read(dir, 'user.txt'), read(dir, 'notes.txt')], ['A1\n', 'c\n', 'mine\n', 'notes\n']);
  assert.deepEqual([git(wt, 'rev-parse', 'HEAD'), git(wt, 'status', '--porcelain'), record(dir).tasks[task].state], [...inside, 'open'], 'the branch and the worktree stay');
  assert.equal(record(dir).trial.task, task);
  assert.equal((await good(dir, 'trial', task, 'trial')).commit, tr.commit, 'run again');
  // Nothing else moves git while the temporary merge is open.
  const p2 = part(dir, 2);
  for (const [command, slug] of [['commit', task], ['open', p2], ['merge', 'demo'], ['sync', task], ['close', 'demo']]) assert.match((await run(dir, command, slug)).error, /temporary merge of demo-p1 is open in the original folder: run `untrial demo-p1` first/, command);
  assert.match((await stageWorktree(dir, task, { stage: 'check' })).error, /run worktree\.mjs untrial demo-p1 first/);
  assert.match((await run(dir, 'untrial', p2)).notice, /is demo-p1's, not demo-p2's/);
  const back = await good(dir, 'untrial', task, 'reverted');
  assert.deepEqual([back.files, back.notice], [[], null]);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')], before, 'the original folder is as it was');
  assert.deepEqual([read(dir, 'a.txt'), read(dir, 'user.txt'), read(dir, 'notes.txt'), existsSync(path.join(dir, 'new/c.txt'))], ['a\n', 'mine\n', 'notes\n', false]);
  assert.equal(record(dir).trial, null);
  await good(dir, 'untrial', task, 'reverted');
  assert.deepEqual([git(wt, 'rev-parse', 'HEAD'), git(wt, 'status', '--porcelain')], inside);
  await good(dir, 'commit', task, 'committed');
});

test('untrial: an interrupted check, files an editor left and merged files it saved again', async (t) => {
  const dir = makeRepo(t);
  const task = part(dir, 1);
  await good(dir, 'open', task, 'open');
  implement(dir, { 'a.txt': 'A1\n' }, task);
  const head = git(dir, 'rev-parse', 'HEAD');
  // The merge was undone by hand before untrial ran.
  await good(dir, 'trial', task, 'trial');
  git(dir, 'merge', '--abort');
  await good(dir, 'untrial', task, 'reverted');
  assert.equal(record(dir).trial, null);
  // A file made during the check stays and is named.
  await good(dir, 'trial', task, 'trial');
  put(dir, 'a.txt.meta', 'meta\n');
  let r = await good(dir, 'untrial', task, 'reverted');
  assert.deepEqual(r.files, ['a.txt.meta']);
  assert.match(r.notice, /outside the temporary merge of demo-p1 are left as they are/);
  assert.deepEqual([read(dir, 'a.txt.meta'), read(dir, 'a.txt'), git(dir, 'rev-parse', 'HEAD')], ['meta\n', 'a\n', head]);
  rmSync(path.join(dir, 'a.txt.meta'));
  // A merged file saved again is not lost: untrial stops and keeps the record until it is put back.
  await good(dir, 'trial', task, 'trial');
  put(dir, 'a.txt', 'saved by the editor\n');
  r = await run(dir, 'untrial', task);
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /were changed in the original folder/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.equal(record(dir).trial.task, task);
  assert.ok(existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  git(dir, 'checkout', '--', 'a.txt');
  await good(dir, 'untrial', task, 'reverted');
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain'), read(dir, 'a.txt')], [head, '', 'a\n']);
});

test('trial: overlapping or staged changes, the whole task\'s slug and a committed part stop it with nothing merged', async (t) => {
  const dir = makeRepo(t);
  const task = part(dir, 1);
  await good(dir, 'open', task, 'open');
  implement(dir, { 'a.txt': 'A1\n' }, task);
  put(dir, 'a.txt', 'mine\n');
  let r = await run(dir, 'trial', task);
  assert.match(r.error, /uncommitted changes in files this work changes; nothing was merged/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  assert.equal(record(dir).trial, undefined);
  put(dir, 'a.txt', 'a\n');
  put(dir, 'user.txt', 'staged\n');
  git(dir, 'add', 'user.txt');
  r = await run(dir, 'trial', task);
  assert.match(r.error, /staged changes/);
  assert.deepEqual(r.files, ['user.txt']);
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  git(dir, 'restore', '--staged', 'user.txt');
  assert.match((await run(dir, 'trial', 'demo')).error, /trial takes a part's slug/);
  assert.match((await run(dir, 'untrial', 'demo')).error, /untrial takes a part's slug/);
  await good(dir, 'commit', task, 'committed');
  assert.match((await run(dir, 'trial', task)).error, /demo-p1 is committed, and only an open part is merged for a trial/);
  assert.equal(read(dir, 'user.txt'), 'staged\n');
});

test('trial: an ignored file of the user stops it before it is overwritten, and a file merged under a renamed path is undone too', async (t) => {
  const dir = makeRepo(t);
  const big = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('');
  put(dir, 'big.txt', big);
  git(dir, 'add', 'big.txt');
  git(dir, 'commit', '-q', '-m', 'big');
  const task = part(dir, 1);
  await good(dir, 'open', task, 'open');
  // 부분이 무시 규칙을 빼고 그 파일을 더하면, 원래 폴더의 무시된 사용자 파일을 덮지 않고 멈춘다.
  put(dir, 'cache/local.cfg', 'USERDATA\n');
  implement(dir, { '.gitignore': '.am/\n', 'cache/local.cfg': 'BRANCH\n' }, task);
  const r = await run(dir, 'trial', task);
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /ignored files where this work brings files/);
  assert.deepEqual(r.files, ['cache/local.cfg']);
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  assert.ok(!record(dir).trial);
  assert.equal(read(dir, 'cache/local.cfg'), 'USERDATA\n');
  // 원래 폴더가 그 사이 파일 이름을 바꿔 커밋했으면 merge 는 새 이름에 스테이징하고, untrial 은 그것도 되돌린다.
  put(wtOf(dir), '.gitignore', '.am/\ncache/\n');
  rmSync(path.join(wtOf(dir), 'cache'), { recursive: true, force: true });
  implement(dir, { 'big.txt': big.replace('line 3\n', 'LINE 3\n') }, task);
  git(dir, 'mv', 'big.txt', 'moved.txt');
  git(dir, 'commit', '-q', '-m', 'rename');
  const head = git(dir, 'rev-parse', 'HEAD');
  const tr = await good(dir, 'trial', task, 'trial');
  assert.deepEqual(tr.files, ['big.txt', 'moved.txt']);
  assert.match(read(dir, 'moved.txt'), /LINE 3/);
  const back = await good(dir, 'untrial', task, 'reverted');
  assert.deepEqual([back.files, git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain'), read(dir, 'moved.txt'), read(dir, 'cache/local.cfg')], [[], head, '', big, 'USERDATA\n']);
});

// ------------------------------------------------------------------ waiting for the original folder

/** Short waits. SHORT ends soon with `wait`; LONG goes on for as long as a test needs. */
const SHORT = { pollMs: 10, waitMs: 300, lockMs: 100, settleMs: 0 };
const LONG = { ...SHORT, waitMs: 60000, lockMs: 60000 };

/** The second task `other` of the repository, implemented in its own worktree and ready to merge. */
async function otherTask(dir) {
  put(dir, '.am/other/plan.md', '# other\n- `b.txt`\n');
  await good(dir, 'open', 'other', 'open');
  implement(dir, { 'b.txt': 'other\n' }, 'other', 'other');
}

test('merge: while another task\'s merge is open in the original folder it ends with wait, and changes nothing there', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  implement(dir, { 'a.txt': 'A\n' });
  const { commit } = await good(dir, 'merge', 'other', 'merged');
  const seen = () => [git(dir, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'MERGE_HEAD'), git(dir, 'status', '--porcelain')];
  const before = seen();
  assert.equal(before[1], commit);
  put(dir, '.am/demo/worktree.json', JSON.stringify({ ...record(dir), error: { command: 'merge', task: 'demo', text: 'earlier', t: 1 } }));
  const r = await runWith(dir, SHORT, 'merge', 'demo');
  assert.deepEqual([r.code, r.state, r.error], [0, 'wait', null]);
  assert.match(r.notice, /other \(its merge is open in this folder\)/);
  assert.deepEqual([r.mode, r.worktree, r.branch, r.commit, r.files], [null, null, null, null, []]);
  assert.deepEqual(seen(), before);
  assert.equal(record(dir).error.text, 'earlier');
  assert.ok(!record(dir).folder);
});

test('sync: another task\'s open merge does not keep a task from ending', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'demo', 'merged');
  git(dir, 'commit', '-q', '-m', 'feat: demo');
  const mine = git(dir, 'rev-parse', 'HEAD');
  await good(dir, 'merge', 'other', 'merged');
  const open = git(dir, 'rev-parse', 'MERGE_HEAD');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, mine);
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), open);
  // 자기 머지가 열려 있으면 지금처럼 멈춘다.
  assert.match((await run(dir, 'sync', 'other')).error, /still open/);
  git(dir, 'commit', '-q', '-m', 'feat: other');
  await good(dir, 'sync', 'other', 'synced');
});

test('sync: the merge of another task that was committed meanwhile does not matter', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'demo', 'merged');
  git(dir, 'commit', '-q', '-m', 'feat: demo');
  const mine = git(dir, 'rev-parse', 'HEAD');
  await good(dir, 'merge', 'other', 'merged');
  git(dir, 'commit', '-q', '-m', 'feat: other');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, mine);
  assert.equal(git(dir, 'rev-parse', BRANCH), mine);
});

const OTHER = 101; // a live pid of another session
const alive = (pid) => pid === OTHER || pid === process.pid;
const WORKTREE_LOCK = '.am/.worktree.lock';
const START_LOCK = '.am/.admission.lock';
const has = (dir, rel) => existsSync(path.join(dir, rel));
const event = (e) => `${JSON.stringify({ t: new Date().toISOString(), text: 'x', ...e })}\n`;
const lines = (dir, task) => (has(dir, `.am/${task}/progress.jsonl`) ? read(dir, `.am/${task}/progress.jsonl`).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const stages = (dir, task) => lines(dir, task).map((e) => e.stage);
const merging = (dir) => has(dir, '.git/MERGE_HEAD');
async function until(test, ms = 30000) {
  for (const end = Date.now() + ms; !test(); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < end, 'timed out');
}
/** Makes every record of a task older than the time a run without activity still counts. */
function quiet(dir, task) {
  const old = new Date(Date.now() - 21 * 60000);
  for (const name of readdirSync(path.join(dir, '.am', task))) utimesSync(path.join(dir, '.am', task, name), old, old);
}
/** A live stage of the task `other`, of the session OTHER. */
function otherStage(dir, stage, fields = {}) {
  put(dir, '.am/other/progress.jsonl', event({ ev: 'start', stage, pid: OTHER }));
  put(dir, '.am/other/stage.json', JSON.stringify({ pid: OTHER, runId: 'x-000000', stage, slug: 'other', t: Date.now(), ...fields }));
}
/** A repository where demo is ready to merge and other's merge is open; demo is a task Claude Code runs. */
async function bothReady(t) {
  const dir = makeRepo(t);
  keepOpen(dir);
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  implement(dir, { 'a.txt': 'A\n' });
  await good(dir, 'merge', 'other', 'merged');
  put(dir, '.am/demo/progress.jsonl', '');
  return dir;
}

test('the record is saved although Windows refuses the rename for a moment; any other failure stops it', async (t) => {
  const dir = makeRepo(t);
  let refused = 0;
  const rename = (from, to) => {
    if (refused < 2) {
      refused++;
      throw Object.assign(new Error('in use'), { code: 'EPERM' });
    }
    renameSync(from, to);
  };
  const r = await runWith(dir, { rename }, 'decide', 'demo');
  assert.deepEqual([r.state, refused, record(dir).mode], ['decided', 2, 'worktree']);
  const full = () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  assert.match((await runWith(dir, { rename: full }, 'open', 'demo')).error, /could not write \.am\/demo\/worktree\.json: disk full/);
  assert.deepEqual(readdirSync(path.join(dir, '.am', 'demo')).sort(), ['plan.md', 'worktree.json'], 'no temporary file is left');
  assert.ok(!has(dir, START_LOCK) && !has(dir, WORKTREE_LOCK));
  assert.ok(!has(dir, '.claude'), 'without its mark it does not touch the folder');
});

test('.worktree.lock: every command waits for another one, ends with wait, and never takes an old lock away', async (t) => {
  const dir = makeRepo(t);
  const hold = () => put(dir, WORKTREE_LOCK, JSON.stringify({ pid: OTHER, t: Date.now() }));
  hold();
  for (const command of ['decide', 'open', 'close']) {
    const r = await runWith(dir, { ...LONG, lockMs: 100, alive }, command, 'demo');
    assert.deepEqual([r.state, r.error], ['wait', null], command);
    assert.match(r.notice, /another worktree\.mjs runs in this repository \(pid 101\)/);
  }
  // 전체 한도가 더 짧으면 그때 끝난다.
  assert.equal((await runWith(dir, { ...LONG, waitMs: 100, alive }, 'decide', 'demo')).state, 'wait');
  assert.ok(!has(dir, '.am/demo/worktree.json'));
  let ended = false;
  const going = runWith(dir, { ...LONG, alive }, 'decide', 'demo').finally(() => (ended = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ended, false);
  rmSync(path.join(dir, WORKTREE_LOCK));
  assert.equal((await going).state, 'decided');
  hold();
  const old = new Date(Date.now() - 21 * 60000);
  utimesSync(path.join(dir, WORKTREE_LOCK), old, old);
  const r = await runWith(dir, { ...SHORT, alive }, 'decide', 'demo');
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /held by pid 101 for 21 minutes.*delete the file \.am\/\.worktree\.lock/);
  assert.ok(has(dir, WORKTREE_LOCK));
  // 막 시작했거나 절전에서 깬 동안에는 오래된 잠금이라고 보지 않는다.
  assert.equal((await runWith(dir, { ...SHORT, settleMs: 60000, alive }, 'decide', 'demo')).state, 'wait');
  // 죽은 pid 의 잠금은 지금처럼 걷어 낸다.
  assert.equal((await runWith(dir, { ...SHORT, alive: (pid) => pid === process.pid }, 'decide', 'demo')).state, 'decided');
});

test('merge: it waits with no lock held, another task goes on meanwhile, and it goes on once the other merge is committed', async (t) => {
  const dir = await bothReady(t);
  const p1 = 'other-p1';
  put(dir, `.am/${p1}/request.md`, 'Part 1 of 1 of .am/other/plan.md: x');
  let ended = false;
  const going = runWith(dir, { ...LONG, pollMs: 400 }, 'merge', 'demo').finally(() => (ended = true));
  await until(() => lines(dir, 'demo').length === 1);
  await until(() => !has(dir, START_LOCK) && !has(dir, WORKTREE_LOCK));
  // 자는 동안 다른 작업의 명령이 된다.
  assert.match((await run(dir, 'commit', p1)).error, /has no worktree yet/);
  assert.equal(ended, false);
  assert.ok(!record(dir).folder);
  git(dir, 'commit', '-q', '-m', 'feat: other');
  const head = git(dir, 'rev-parse', 'HEAD');
  const r = await going;
  assert.deepEqual([r.state, r.error], ['merged', null]);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'MERGE_HEAD')], [head, r.commit]);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt', 'only its own file');
  assert.equal(record(dir).folder, null);
  assert.deepEqual(lines(dir, 'demo').map((e) => [e.ev, e.stage, e.place]), [['note', 'wait-merge', 'folder'], ['note', 'turn', 'folder']]);
  assert.match(lines(dir, 'demo')[0].text, /^waiting for another run of this repository to end: other \(its merge is open/);
  assert.ok(!has(dir, START_LOCK) && !has(dir, WORKTREE_LOCK));
  git(dir, 'commit', '-q', '-m', 'feat: demo');
  await good(dir, 'sync', 'demo', 'synced');
  await good(dir, 'sync', 'other', 'synced');
  assert.deepEqual(firstParents(dir), ['feat: demo', 'feat: other', 'start']);
});

test('merge: a call whose whole time went by in a pause (the PC slept) ends with wait instead of another try', async (t) => {
  const dir = await bothReady(t);
  const began = Date.now();
  assert.equal((await runWith(dir, { ...LONG, limitMs: 1 }, 'merge', 'demo')).state, 'wait');
  assert.ok(Date.now() - began < 30000);
});

test('open and trial wait for another task\'s merge too; the next part\'s open and commit do not', async (t) => {
  const dir = makeRepo(t);
  keepOpen(dir);
  await otherTask(dir);
  await good(dir, 'merge', 'other', 'merged');
  const p1 = part(dir, 1);
  const seen = () => [git(dir, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'MERGE_HEAD'), git(dir, 'status', '--porcelain')];
  const before = seen();
  /** wait while the merge is open, then the same command waits until it is committed. */
  const waits = async (command, state) => {
    const short = await runWith(dir, SHORT, command, p1);
    assert.deepEqual([short.state, short.error], ['wait', null], command);
    const going = runWith(dir, LONG, command, p1);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(seen().slice(1), [git(dir, 'rev-parse', 'feat/other'), before[2]], command);
    git(dir, 'commit', '-q', '-m', 'feat: other');
    const r = await going;
    assert.deepEqual([r.state, r.error, record(dir).folder], [state, null, null], command);
  };
  await waits('open', 'open');
  assert.equal(read(wtOf(dir), 'b.txt'), 'other\n', 'made from the HEAD after the other merge');
  await good(dir, 'sync', 'other', 'synced');
  // 두 번째 머지: 이어지는 부분은 기다리지 않는다.
  put(dir, '.am/again/plan.md', '# again\n');
  await good(dir, 'open', 'again', 'open');
  implement(dir, { 'b.txt': 'again\n' }, 'again', 'again');
  implement(dir, { 'a.txt': 'A1\n' }, p1);
  await good(dir, 'merge', 'again', 'merged');
  const trial = runWith(dir, LONG, 'trial', p1);
  assert.equal((await runWith(dir, SHORT, 'trial', p1)).state, 'wait');
  git(dir, 'commit', '-q', '-m', 'feat: again');
  const tr = await trial;
  assert.deepEqual([tr.state, tr.files, record(dir).folder], ['trial', ['a.txt'], null]);
  await good(dir, 'untrial', p1, 'reverted');
  put(dir, '.am/last/plan.md', '# last\n');
  await good(dir, 'open', 'last', 'open');
  implement(dir, { 'user.txt': 'last\n' }, 'last', 'last');
  await good(dir, 'merge', 'last', 'merged');
  assert.equal((await runWith(dir, SHORT, 'commit', p1)).state, 'committed');
  assert.equal((await runWith(dir, SHORT, 'open', part(dir, 2))).state, 'open');
});

test('merge: a branch commit that takes longer than the wait ends with wait and no merge; run again it is not repeated', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  put(dir, '.git/hooks/pre-commit', '#!/bin/sh\nsleep 3\n');
  chmodSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
  const r = await runWith(dir, { ...SHORT, waitMs: 2000 }, 'merge', 'demo');
  assert.deepEqual([r.state, r.error], ['wait', null]);
  assert.match(r.notice, /its turn came too late in this call/);
  assert.ok(!merging(dir) && !record(dir).folder);
  const tip = git(dir, 'rev-parse', BRANCH);
  assert.equal(git(dir, 'log', '-1', '--format=%s', tip), 'feat: work of demo');
  assert.equal((await good(dir, 'merge', 'demo', 'merged')).commit, tip);
});

test('the mark of the original folder is gone after a stop and after an exception, and both locks are free', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  assert.equal(record(dir).folder, null);
  implement(dir, { 'a.txt': 'theirs\n' });
  // 끊긴 지난 실행이 남긴 표시도 지운다.
  put(dir, '.am/demo/worktree.json', JSON.stringify({ ...record(dir), folder: { command: 'merge', task: 'demo', pid: process.pid, t: Date.now() } }));
  const free = (pattern, r) => {
    assert.match(r.error, pattern);
    assert.equal(r.state, 'stopped');
    assert.equal(record(dir).folder, null);
    assert.equal(record(dir).error.text, r.error);
    assert.ok(!has(dir, START_LOCK) && !has(dir, WORKTREE_LOCK) && !merging(dir));
  };
  put(dir, 'b.txt', 'mine\n');
  git(dir, 'add', 'b.txt');
  free(/staged changes/, await run(dir, 'merge', 'demo'));
  git(dir, 'restore', '--staged', '--worktree', 'b.txt');
  put(dir, 'a.txt', 'ours\n');
  git(dir, 'commit', '-q', '-am', 'ours');
  free(/conflicts with the original folder's main/, await run(dir, 'merge', 'demo'));
  otherStage(dir, 'check');
  const boom = () => {
    throw new Error('boom');
  };
  free(/^boom$/, await runWith(dir, { alive: boom }, 'merge', 'demo'));
});

test('merge: another task\'s mark, its stage in the original folder and the start lock are waited for, its stage in a worktree is not', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  const o = { ...SHORT, alive };
  const waits = async (pattern, opts = o) => {
    const r = await runWith(dir, opts, 'merge', 'demo');
    assert.deepEqual([r.state, r.error], ['wait', null], String(pattern));
    assert.match(r.notice, pattern);
    assert.ok(!merging(dir));
  };
  put(dir, '.am/other/worktree.json', JSON.stringify({ ...record(dir), slug: 'other', tasks: {}, folder: { command: 'open', task: 'other', pid: OTHER, t: Date.now() } }));
  await waits(/other \(it is merging in this folder\)/);
  rmSync(path.join(dir, '.am/other/worktree.json'));
  otherStage(dir, 'check');
  await waits(/other \(check stage running\)/);
  // 기록이 20분 지났어도 막 시작했을 때(또는 절전에서 깼을 때)는 도는 단계로 본다.
  quiet(dir, 'other');
  await waits(/other \(check stage running\)/, { ...o, settleMs: 60000 });
  put(dir, START_LOCK, JSON.stringify({ pid: OTHER, t: Date.now() }));
  put(dir, '.am/demo/progress.jsonl', '');
  await waits(/another stage of this repository is starting \(pid 101\)/);
  assert.deepEqual(lines(dir, 'demo'), [], 'no wait line for the start lock');
  rmSync(path.join(dir, START_LOCK));
  otherStage(dir, 'do', { inWorktree: true });
  const r = await runWith(dir, { ...LONG, alive }, 'merge', 'demo');
  assert.deepEqual([r.state, r.error], ['merged', null]);
});

test('merge: a merge whose task shows no activity stops it after the whole wait; a wrong branch and the user\'s merge at once', async (t) => {
  const dir = await bothReady(t);
  quiet(dir, 'other');
  const began = Date.now();
  const r = await runWith(dir, { ...SHORT, waitMs: 1500 }, 'merge', 'demo');
  assert.equal(r.state, 'stopped');
  assert.match(r.error, /^the merge of other is open in this folder and other has shown no activity for 21 minutes/);
  assert.equal(record(dir).error.text, r.error);
  assert.ok(Date.now() - began >= 1000, 'not before the wait is over');
  // 막 시작했거나 절전에서 깬 동안에는 끊겼다고 보지 않는다.
  assert.equal((await runWith(dir, { ...SHORT, settleMs: 60000 }, 'merge', 'demo')).state, 'wait');
  git(dir, 'commit', '-q', '-m', 'feat: other');
  otherStage(dir, 'check');
  git(dir, 'switch', '-q', '-c', 'side');
  assert.match((await runWith(dir, { ...LONG, alive }, 'merge', 'demo')).error, /is on the branch side now/);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(dir, 'switch', '-q', 'main');
  rmSync(path.join(dir, '.am/other/progress.jsonl'));
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  assert.match((await runWith(dir, LONG, 'merge', 'demo')).error, /in the middle of a git operation \(MERGE_HEAD\)/);
});

test('a task whose work is committed holds the folder until it is synced or quiet; its commit stage never concludes another merge', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  implement(dir, { 'b.txt': 'demo\n' });
  const start = git(dir, 'rev-parse', 'HEAD');
  const { commit: theirs } = await good(dir, 'merge', 'other', 'merged');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), theirs);
  const held = await runWith(dir, SHORT, 'merge', 'demo');
  assert.deepEqual([held.state, held.error], ['wait', null]);
  assert.match(held.notice, /other \(its work is committed in this folder and its check is not finished yet\)/);
  // 20분 넘게 조용하면 멈춤 오류 없이 진행한다. 옛 버전이나 사용자가 동기화 머지를 빨리 감기 하면 other 의 커밋은 둘째 부모 쪽으로 간다.
  quiet(dir, 'other');
  const clashed = await run(dir, 'merge', 'demo');
  assert.match(clashed.error, /conflicts with the original folder's main/);
  spawnSync('git', ['merge', 'main'], { cwd: wtOf(dir) });
  put(wtOf(dir), 'b.txt', 'both\n');
  git(wtOf(dir), 'commit', '-q', '-am', 'a merge as the earlier version made it');
  git(dir, 'merge', '-q', '--ff-only', BRANCH);
  const mine = git(dir, 'rev-parse', 'HEAD');
  const asBefore = record(dir);
  Object.assign(asBefore.tasks.demo, { state: 'merged', branchCommit: mine, base: theirs, landed: { commit: mine, t: Date.now() } });
  put(dir, '.am/demo/worktree.json', JSON.stringify(asBefore));
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), mine);
  assert.equal(parentsOf(dir)[1], theirs);
  const range = { base: start, commit: theirs };
  assert.deepEqual((await stageWorktree(dir, 'other', { stage: 'check' })).range, range);
  // Merge is run again before each check: demo's commit at HEAD, whose second parent is other's, is not taken for other's.
  const [before, listed] = [record(dir, 'other').tasks.other, read(dir, '.am/other/commits.md')];
  await good(dir, 'merge', 'other', 'merged');
  assert.deepEqual([record(dir, 'other').tasks.other, read(dir, '.am/other/commits.md')], [before, listed]);
  // The user's merge is open: checking goes on, the commit stage does not start.
  git(dir, 'branch', 'side', start);
  git(dir, 'switch', '-q', 'side');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  assert.deepEqual((await stageWorktree(dir, 'other', { stage: 'check' })).range, range);
  assert.match((await stageWorktree(dir, 'other', { stage: 'commit' })).error, /another merge \([0-9a-f]{10}\) is open in the original folder[\s\S]*run this again once that merge is committed or aborted/);
  git(dir, 'merge', '--abort');
  assert.deepEqual(await stageWorktree(dir, 'other', { stage: 'commit' }), { worktree: slash(wtOf(dir, 'other')), merge: false, range });
  assert.equal((await good(dir, 'sync', 'other', 'synced')).commit, theirs);
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, mine);
  // Synced, although its records just changed: the folder is free.
  put(dir, '.am/again/plan.md', '# again\n');
  await good(dir, 'open', 'again', 'open');
});

test('push: it stops while the branch holds commits of another task that is not finished', async (t) => {
  const dir = makeRepo(t);
  const start = git(dir, 'rev-parse', 'HEAD');
  const push = (task) => stageWorktree(dir, task, { stage: 'commit', push: true });
  const free = { worktree: null, merge: false };
  await good(dir, 'open', 'demo', 'open');
  await otherTask(dir);
  const { commit } = await good(dir, 'merge', 'other', 'merged');
  const stops = async (task = 'demo') => {
    const { error } = await push(task);
    assert.match(error, /nothing was pushed: .*tasks whose check is not finished: other \([0-9a-f]{10}\)\. Finish the am-auto:relay run of that task first/);
    assert.ok(error.includes(commit.slice(0, 10)) && error.includes('not one the user makes'));
  };
  await stops();
  assert.deepEqual(await push('other'), free, 'its own commits do not count');
  // 조용해진 작업도, 원래 폴더에서 구현한 작업의 push 에서도 센다.
  quiet(dir, 'other');
  await stops();
  put(dir, '.am/plain/worktree.json', JSON.stringify({ ...record(dir), slug: 'plain', mode: 'original', tasks: {} }));
  put(dir, '.am/plain/plan.md', '# plain\n');
  await stops('plain');
  // The upstream does not have it yet, then has it.
  for (const [k, v] of [['remote.origin.url', 'x'], ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], ['branch.main.remote', 'origin'], ['branch.main.merge', 'refs/heads/main']]) git(dir, 'config', k, v);
  git(dir, 'update-ref', 'refs/remotes/origin/main', start);
  await stops();
  git(dir, 'update-ref', 'refs/remotes/origin/main', commit);
  assert.deepEqual(await push('demo'), free, 'on the remote already');
  git(dir, 'update-ref', 'refs/remotes/origin/main', start);
  // Undone: not in HEAD; also a commit this repository does not have.
  git(dir, 'reset', '-q', '--hard', start);
  assert.deepEqual(await push('demo'), free, 'not in HEAD');
  const text = read(dir, '.am/other/worktree.json');
  put(dir, '.am/other/worktree.json', text.replaceAll(commit, 'd'.repeat(40)));
  assert.deepEqual(await push('demo'), free, 'an unknown commit');
  put(dir, '.am/other/worktree.json', text);
  git(dir, 'merge', '-q', '--ff-only', commit);
  await stops();
  // Cut off right after git committed, before `landed` was written.
  const cut = JSON.parse(text);
  delete cut.tasks.other.landed;
  cut.tasks.other.state = 'merging';
  put(dir, '.am/other/worktree.json', JSON.stringify(cut));
  await stops();
  put(dir, '.am/other/worktree.json', text);
  // A record that cannot be read is not "none".
  mkdirSync(path.join(dir, '.am/unread/worktree.json'), { recursive: true });
  assert.match((await push('demo')).error, /nothing was pushed: .*\.am\/unread\/worktree\.json cannot be read now; run this again/);
  rmSync(path.join(dir, '.am/unread'), { recursive: true });
  await good(dir, 'sync', 'other', 'synced');
  assert.deepEqual(await push('demo'), free, 'finished');
});

test('merge: a start lock an old live pid holds stops it after the whole wait and the settle time, and is never taken away', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'A\n' });
  const hold = (minutes) => {
    const at = new Date(Date.now() - minutes * 60000);
    put(dir, START_LOCK, JSON.stringify({ pid: OTHER, t: at.getTime() }));
    utimesSync(path.join(dir, START_LOCK), at, at);
    return read(dir, START_LOCK);
  };
  const text = hold(21);
  const began = Date.now();
  const r = await runWith(dir, { ...SHORT, waitMs: 1500, alive }, 'merge', 'demo');
  assert.ok(Date.now() - began >= 1000, 'not before the wait is over');
  assert.deepEqual([r.state, r.notice, merging(dir)], ['stopped', null, false]);
  assert.match(r.error, /^the start lock \.am\/\.admission\.lock has been held by pid 101 for 21 minutes.*delete the file \.am\/\.admission\.lock/);
  assert.equal(record(dir).error.text, r.error);
  assert.equal(read(dir, START_LOCK), text);
  // 막 시작했거나 절전에서 깬 동안, 그리고 20분이 안 된 잠금은 기다린다.
  assert.equal((await runWith(dir, { ...SHORT, settleMs: 60000, alive }, 'merge', 'demo')).state, 'wait');
  assert.equal(read(dir, START_LOCK), text);
  hold(19);
  assert.equal((await runWith(dir, { ...SHORT, alive }, 'merge', 'demo')).state, 'wait');
  // 죽은 pid 의 잠금은 전처럼 걷어 낸다.
  hold(21);
  assert.equal((await runWith(dir, { ...LONG, alive: (pid) => pid === process.pid }, 'merge', 'demo')).state, 'merged');
  assert.ok(!has(dir, START_LOCK));
});

test('the wait and turn lines: only for a task Claude Code runs, and a line an earlier call left is closed', async (t) => {
  const dir = await bothReady(t);
  // Codex 의 작업에는 파일을 만들지 않는다.
  rmSync(path.join(dir, '.am/demo/progress.jsonl'));
  assert.equal((await runWith(dir, SHORT, 'merge', 'demo')).state, 'wait');
  assert.ok(!has(dir, '.am/demo/progress.jsonl'));
  // 앞 호출이 남긴 대기 줄만 있고 이번에는 기다리지 않았다.
  put(dir, '.am/demo/progress.jsonl', '');
  assert.equal((await runWith(dir, { ...SHORT, waitMs: 1500 }, 'merge', 'demo')).state, 'wait');
  assert.deepEqual(stages(dir, 'demo'), ['wait-merge'], 'one line however often it looked');
  git(dir, 'commit', '-q', '-m', 'feat: other');
  await good(dir, 'merge', 'demo', 'merged');
  assert.deepEqual(stages(dir, 'demo'), ['wait-merge', 'turn']);
  // 띄운 부분: 주인의 파일이 없어도 dispatch 가 claimed 면 쓴다.
  const own = makeRepo(t);
  keepOpen(own);
  await otherTask(own);
  await good(own, 'merge', 'other', 'merged');
  const p1 = part(own, 1);
  put(own, `.am/${p1}/dispatch.json`, JSON.stringify({ id: 'x-000000', state: 'open' }));
  assert.equal((await runWith(own, SHORT, 'open', p1)).state, 'wait');
  assert.deepEqual(stages(own, p1), []);
  put(own, `.am/${p1}/dispatch.json`, JSON.stringify({ id: 'x-000000', state: 'claimed', claimedBy: process.pid }));
  assert.equal((await runWith(own, SHORT, 'open', p1)).state, 'wait');
  assert.deepEqual(stages(own, p1), ['wait-merge']);
  assert.ok(!has(own, '.am/demo/progress.jsonl'));
});

test('the end merge of parts: a conflict\'s reason reaches the commit stage; an automatic message is told by sync and holds only relay\'s own push', async (t) => {
  const dir = makeRepo(t);
  await runPart(dir, 1, { 'a.txt': 'theirs\n' });
  await runPart(dir, 2, { 'b.txt': 'B\n' });
  noteOf(dir, 'an old file nobody asked for');
  const r = await mainMoves(dir, { 'a.txt': 'ours\n' });
  assert.equal(catchUp(dir, r.error), 'merge --no-ff main', 'the parts\' commits are never rebased');
  settle(dir, 'both\n', 'kept both\n');
  const { commit: tip } = await good(dir, 'merge', 'demo', 'merged');
  assert.equal(bodyOf(dir, tip), `Merge branch 'main' into ${BRANCH}\n\nkept both`);
  assert.deepEqual((await stageWorktree(dir, 'demo', { stage: 'commit' })).notes, ['kept both']);
  assert.ok(!('notes' in (await stageWorktree(dir, 'demo', { stage: 'check' }))));
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'commit', '-q', '--no-edit');
  const merge = git(dir, 'rev-parse', 'HEAD');
  for (let i = 0; i < 2; i++) {
    const synced = await good(dir, 'sync', 'demo', 'synced');
    assert.equal(synced.commit, merge);
    assert.match(synced.notice, /should say what changed and why: the subject "Merge commit '/, 'also when it runs again');
  }
  const push = (task = 'demo') => stageWorktree(dir, task, { stage: 'commit', push: true });
  const held = await push();
  assert.match(held.error, /nothing was pushed: the message of [0-9a-f]{10}[\s\S]*push by hand to keep it/);
  // Another task is not held by it: this task's own reply told the user.
  await otherTask(dir);
  await good(dir, 'merge', 'other', 'merged');
  await good(dir, 'sync', 'other', 'synced');
  assert.deepEqual(await push('other'), { worktree: null, merge: false });
  git(dir, 'reset', '-q', '--hard', merge);
  // Pushed by hand, without an upstream: nothing to hold any more.
  git(dir, 'update-ref', 'refs/remotes/origin/main', merge);
  assert.deepEqual(await push(), { worktree: null, merge: false });
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
  // Amended to another automatic one, then put right: found again by its parents.
  git(dir, 'commit', '-q', '--amend', '--only', '-m', 'merge: all');
  assert.match((await push()).error, /`merge:` prefix/);
  git(dir, 'commit', '-q', '--amend', '--only', '-m', 'feat: all\n\nwhy');
  assert.deepEqual(await push(), { worktree: null, merge: false });
  const right = await good(dir, 'sync', 'demo', 'synced');
  assert.deepEqual([right.commit, right.notice], [git(dir, 'rev-parse', 'HEAD'), null]);
  assert.deepEqual(parentsOf(dir), [base, tip]);
  assert.ok(read(dir, '.am/demo/commits.md').endsWith(`${right.commit} feat: all\n`));
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /its branch is not/);
});
