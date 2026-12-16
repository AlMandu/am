// Run: node --test tests/worktree.test.mjs
// am-auto:relay's implementation worktree (auto/scripts/worktree.mjs) on real temporary repositories: open, merge, sync,
// finish and close, run again after a stop, conflicts and refusals that leave the original folder as it was, and the
// user's own staged and unstaged changes kept through every step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const record = (dir) => JSON.parse(read(dir, '.am/demo/worktree.json'));
const wtOf = (dir) => path.join(dir, '.claude', 'worktrees', 'demo');

async function run(dir, ...argv) {
  let out = '';
  let err = '';
  const code = await main(argv, { cwd: dir, out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
  const json = out ? JSON.parse(out) : null;
  if (json) assert.deepEqual(Object.keys(json), KEYS);
  return { code, err, ...json };
}
async function good(dir, command, task, state) {
  const r = await run(dir, command, task);
  assert.equal(r.error, null, `${command} ${task}`);
  assert.equal(r.state, state, `${command} ${task}: ${r.notice}`);
  return r;
}

/** What the do stage leaves: changes in the worktree, the result file and the commit message. */
function implement(dir, files, task = 'demo') {
  for (const [rel, text] of Object.entries(files)) put(wtOf(dir), rel, text);
  put(dir, `.am/${task}/do-result.md`, `Status: done\n${Object.keys(files).map((f) => `- \`${f}\`: changed`).join('\n')}\n`);
  put(dir, `.am/${task}/branch-message.txt`, `feat: work of ${task}\n`);
}
/** A part folder of demo, as the relay driver makes it. */
function part(dir, k, n = 2) {
  put(dir, `.am/demo-p${k}/request.md`, `Part ${k} of ${n} of .am/demo/plan.md: - Part ${k}: Steps ${k}-${k} — x. Plan only this part; the parent plan holds the whole design and its decisions.`);
  put(dir, `.am/demo-p${k}/plan.md`, `# demo-p${k}\n`);
  return `demo-p${k}`;
}
/** One whole part: open, implement, merge, the commit stage's commit, sync. Returns the merge commit. */
async function runPart(dir, k, files) {
  const task = part(dir, k);
  await good(dir, 'open', task, 'open');
  implement(dir, files, task);
  await good(dir, 'merge', task, 'merged');
  git(dir, 'commit', '-q', '-m', `feat: part ${k}`);
  return (await good(dir, 'sync', task, 'synced')).commit;
}
const firstParents = (dir) => git(dir, 'log', '--first-parent', '--format=%s').split('\n');

test('arguments, names and owners', async (t) => {
  const dir = makeRepo(t);
  for (const bad of [[], ['open'], ['open', 'Demo'], ['push', 'demo'], ['open', 'demo', '--force']]) {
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
  assert.match((await run(dir, 'finish', 'demo-p1')).error, /takes the whole task's slug demo/);
});

test('one implementation run: the original folder stays clean while it runs, then one merge commit, and nothing is left', async (t) => {
  const dir = makeRepo(t);
  const start = git(dir, 'rev-parse', 'HEAD');
  const opened = await good(dir, 'open', 'demo', 'open');
  assert.deepEqual([opened.mode, opened.worktree, opened.branch], ['worktree', slash(wtOf(dir)), 'demo']);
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
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), merged.commit);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), start, 'not committed');
  assert.equal(read(dir, 'a.txt'), 'A\n');
  assert.equal(read(dir, 'user.txt'), 'mine\n');
  assert.equal((await good(dir, 'merge', 'demo', 'merged')).commit, merged.commit, 'run again');
  // Not concluded yet.
  assert.match((await run(dir, 'sync', 'demo')).error, /still open/);
  assert.match(record(dir).error.text, /still open/);
  git(dir, 'commit', '-q', '-m', 'feat: all');
  const synced = await good(dir, 'sync', 'demo', 'synced');
  assert.equal(record(dir).error, null);
  assert.equal(synced.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(dir, 'rev-parse', 'demo'), synced.commit);
  await good(dir, 'sync', 'demo', 'synced');
  assert.match((await good(dir, 'finish', 'demo', 'kept')).notice, /only one merge/);
  await good(dir, 'close', 'demo', 'closed');
  assert.ok(!existsSync(wtOf(dir)), 'removed although it held an ignored file');
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
  assert.deepEqual(firstParents(dir), ['feat: all', 'start']);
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
  await refuses((d) => git(d, 'branch', 'demo'), /a branch named demo already exists/);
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
  for (const command of ['merge', 'sync', 'finish', 'decide']) {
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
  assert.equal((await good(sub, 'finish', 'demo', 'original')).mode, 'original');
  assert.ok(!existsSync(path.join(sub, '.claude')));
});

test('merge: a conflict leaves the original folder as it was; the branch takes the other side and it goes on', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  implement(dir, { 'a.txt': 'theirs\n' });
  put(dir, 'a.txt', 'ours\n');
  git(dir, 'commit', '-q', '-am', 'ours');
  put(dir, 'user.txt', 'mine\n');
  const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];
  const r = await run(dir, 'merge', 'demo');
  assert.match(r.error, /conflicts with the original folder's main; nothing was merged/);
  assert.deepEqual(r.files, ['a.txt']);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')], before);
  assert.equal(read(dir, 'a.txt'), 'ours\n');
  assert.ok(!existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  spawnSync('git', ['merge', 'main'], { cwd: wtOf(dir) });
  // Nothing is committed while a file is in conflict, and a resolved file counts once it is staged.
  const half = await run(dir, 'merge', 'demo');
  assert.match(half.error, /still in conflict/);
  assert.deepEqual(half.files, ['a.txt']);
  assert.match(read(wtOf(dir), 'a.txt'), /<<<<<<</);
  put(wtOf(dir), 'a.txt', 'both\n');
  assert.match((await run(dir, 'merge', 'demo')).error, /still in conflict/);
  git(wtOf(dir), 'add', 'a.txt');
  await good(dir, 'merge', 'demo', 'merged');
  assert.doesNotMatch(git(dir, 'log', '-1', '--format=%B', 'demo'), /Conflicts/);
  assert.equal(read(dir, 'a.txt'), 'both\n');
  git(dir, 'commit', '-q', '-m', 'feat: all');
  await good(dir, 'sync', 'demo', 'synced');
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
  git(dir, 'merge', '--abort');
  assert.match((await run(dir, 'sync', 'demo')).error, /no merge commit with the parents/);
  await good(dir, 'merge', 'demo', 'merged');
  assert.equal(read(dir, 'b.txt'), 'B\n');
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

test('an implementation that changed nothing needs no merge', async (t) => {
  const dir = makeRepo(t);
  await good(dir, 'open', 'demo', 'open');
  assert.match((await run(dir, 'sync', 'demo')).error, /not merged yet \(open\)/);
  await good(dir, 'merge', 'demo', 'nothing');
  assert.equal((await good(dir, 'sync', 'demo', 'synced')).commit, null);
  await good(dir, 'finish', 'demo', 'kept');
  await good(dir, 'close', 'demo', 'closed');
  assert.deepEqual(firstParents(dir), ['start']);
});

test('two parts end as one merge commit on the first-parent line, with the user\'s staged and unstaged changes untouched', async (t) => {
  const dir = makeRepo(t);
  const start = git(dir, 'rev-parse', 'HEAD');
  const p1 = await runPart(dir, 1, { 'a.txt': 'A1\n' });
  // A fix of the check stage of part 2 goes in with its merge; part 2 sees part 1.
  const task = part(dir, 2);
  await good(dir, 'open', task, 'open');
  assert.equal(read(wtOf(dir), 'a.txt'), 'A1\n');
  implement(dir, { 'a.txt': 'A2\n', 'c.txt': 'c\n' }, task);
  assert.match((await good(dir, 'finish', 'demo', 'kept')).notice, /demo-p2 is not finished/);
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /demo-p2 is not finished/);
  await good(dir, 'merge', task, 'merged');
  put(dir, 'c.txt', 'fixed\n');
  git(dir, 'add', 'c.txt');
  git(dir, 'commit', '-q', '-m', 'feat: part 2');
  const p2 = (await good(dir, 'sync', task, 'synced')).commit;
  assert.deepEqual(firstParents(dir), ['feat: part 2', 'feat: part 1', 'start']);
  put(dir, 'user.txt', 'staged\n');
  git(dir, 'add', 'user.txt');
  put(dir, 'user.txt', 'unstaged\n');
  put(dir, 'b.txt', 'unstaged\n');
  const before = git(dir, 'status', '--porcelain');
  // No message: the merges stay, and the same command works once there is one.
  assert.match((await good(dir, 'finish', 'demo', 'kept')).notice, /no message in \.am\/demo\/merge-message\.txt/);
  put(dir, '.am/demo/merge-message.txt', 'feat: the whole task\n\nboth parts\n');
  const done = await good(dir, 'finish', 'demo', 'collapsed');
  assert.equal(done.notice, null);
  assert.equal(done.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(firstParents(dir), ['feat: the whole task', 'start']);
  assert.equal(git(dir, 'rev-list', '--parents', '-1', 'HEAD'), `${done.commit} ${start} ${p2}`);
  assert.equal(git(dir, 'rev-parse', 'HEAD^{tree}'), git(dir, 'rev-parse', `${p2}^{tree}`));
  assert.ok(git(dir, 'rev-list', 'HEAD').includes(p1), 'the parts stay in the inner history');
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git(dir, 'status', '--porcelain'), before);
  assert.equal(git(dir, 'show', ':user.txt'), 'staged');
  assert.equal(read(dir, 'user.txt'), 'unstaged\n');
  assert.equal((await good(dir, 'finish', 'demo', 'collapsed')).commit, done.commit, 'run again');
  await good(dir, 'close', 'demo', 'closed');
  assert.ok(!existsSync(wtOf(dir)));
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
});

/** Two finished parts with a message for finish. */
async function twoParts(t) {
  const dir = makeRepo(t);
  await runPart(dir, 1, { 'a.txt': 'A1\n' });
  await runPart(dir, 2, { 'a.txt': 'A2\n' });
  put(dir, '.am/demo/merge-message.txt', 'feat: the whole task\n');
  return dir;
}
async function keeps(dir, pattern) {
  const before = [git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')];
  assert.match((await good(dir, 'finish', 'demo', 'kept')).notice, pattern);
  assert.deepEqual([git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain')], before);
  assert.equal(git(wtOf(dir), 'symbolic-ref', '--short', 'HEAD'), 'demo', 'the worktree is back on its branch');
  await good(dir, 'close', 'demo', 'closed');
}

test('finish: a refusing or changing git hook, another commit and a pushed merge leave the merges of the parts', async (t) => {
  const refused = await twoParts(t);
  put(refused, '.git/hooks/commit-msg', '#!/bin/sh\necho "bad message" >&2\nexit 1\n');
  chmodSync(path.join(refused, '.git/hooks/commit-msg'), 0o755);
  await keeps(refused, /merge commit in the worktree failed[\s\S]*bad message/);

  const changed = await twoParts(t);
  put(changed, '.git/hooks/pre-commit', '#!/bin/sh\necho x > hooked.txt\ngit add hooked.txt\n');
  chmodSync(path.join(changed, '.git/hooks/pre-commit'), 0o755);
  await keeps(changed, /does not hold the same files/);

  const after = await twoParts(t);
  git(after, 'commit', '-q', '--allow-empty', '-m', 'user');
  await keeps(after, /other commits were made/);

  const between = makeRepo(t);
  await runPart(between, 1, { 'a.txt': 'A1\n' });
  git(between, 'commit', '-q', '--allow-empty', '-m', 'user');
  await runPart(between, 2, { 'a.txt': 'A2\n' });
  put(between, '.am/demo/merge-message.txt', 'feat: x\n');
  await keeps(between, /other commits were made/);

  const pushed = await twoParts(t);
  git(pushed, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  await keeps(pushed, /already on a remote branch/);
});

test('finish: a run that stopped halfway goes on', async (t) => {
  // In the worktree, before the original folder was touched.
  const early = await twoParts(t);
  const rec = record(early);
  git(wtOf(early), 'switch', '-q', '--detach', rec.merges[0].base);
  git(wtOf(early), 'merge', '-q', '--no-ff', '--no-commit', 'demo');
  put(early, '.am/demo/worktree.json', JSON.stringify({ ...rec, op: { name: 'finish', commit: null } }));
  await good(early, 'finish', 'demo', 'collapsed');
  assert.deepEqual(firstParents(early), ['feat: the whole task', 'start']);
  // Right after the original folder was moved.
  const late = await twoParts(t);
  const lateRec = record(late);
  const { commit } = await good(late, 'finish', 'demo', 'collapsed');
  git(wtOf(late), 'switch', '-q', '--detach', commit);
  git(wtOf(late), 'branch', '-f', 'demo', lateRec.merges[1].commit);
  put(late, '.am/demo/worktree.json', JSON.stringify({ ...lateRec, op: { name: 'finish', commit } }));
  assert.equal((await good(late, 'finish', 'demo', 'collapsed')).commit, commit);
  await good(late, 'close', 'demo', 'closed');
});

test('the commit stage keeps a file the merge moved by a rename on the other side', async (t) => {
  const dir = makeRepo(t);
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
  for (const c of ['decide', 'open', 'merge', 'sync', 'finish', 'close']) assert.match((await run(dir, c, 'demo')).error, /belongs to the folder/, c);
  assert.equal(record(dir).original, moved.original);
  // Without a worktree of its own (nothing to lose) the record starts over.
  put(dir, '.am/demo/worktree.json', JSON.stringify({ ...moved, created: false, tasks: {} }));
  await good(dir, 'decide', 'demo', 'decided');
  assert.equal(record(dir).original, slash(dir));
});

test('close: leftover work in the worktree is never forced away', async (t) => {
  const dir = makeRepo(t);
  await runPart(dir, 1, { 'a.txt': 'A1\n' });
  put(wtOf(dir), 'left.txt', 'x');
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /could not be removed/);
  assert.ok(existsSync(path.join(wtOf(dir), 'left.txt')));
  rmSync(path.join(wtOf(dir), 'left.txt'));
  await good(dir, 'close', 'demo', 'closed');
});

test('close: a folder git no longer knows does not keep the branch', async (t) => {
  const dir = makeRepo(t);
  await runPart(dir, 1, { 'a.txt': 'A1\n' });
  // As a locked file leaves it on Windows: unregistered, some files still there.
  git(dir, 'worktree', 'remove', wtOf(dir));
  put(wtOf(dir), 'locked.bin', 'x');
  assert.match((await good(dir, 'close', 'demo', 'left')).notice, /delete the folder/);
  assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main');
  assert.ok(existsSync(path.join(wtOf(dir), 'locked.bin')));
});

test('stageWorktree: each stage started with --worktree gets its folder only in the right state', async (t) => {
  const dir = makeRepo(t);
  const at = (stage, o = {}) => stageWorktree(dir, 'demo', { stage, ...o });
  assert.match((await at('do')).error, /no \.am\/demo\/worktree\.json/);
  await good(dir, 'open', 'demo', 'open');
  const worktree = slash(wtOf(dir));
  assert.deepEqual(await at('do'), { worktree, merge: false });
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
  assert.deepEqual(await at('commit'), { worktree, merge: false }, 'committed already');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  assert.match((await at('check')).error, /no longer open/);
  assert.deepEqual(await at('commit', { push: true }), { worktree: null, merge: false });
});
