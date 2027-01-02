// Tests for auto/hooks/stage-guard.mjs: the allow lists of the am-auto:agent stage agents, the stage record lookup and
// binding, the heartbeat and the final-answer check. decide is called directly; time, pids and the plugin root are arguments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decide, findRecord, recordRoot, CLAIM_FILE } from '../auto/hooks/stage-guard.mjs';
import { MESSAGE_FORM } from '../auto/scripts/stage.mjs';

const PID = 4242;
const NOW = 1_800_000_000_000;
const PLUGIN = '/opt/plugins/am';
const RUN = 'abc123-0a1b2c';
const now = () => NOW;
const alive = (pid) => pid === PID || pid === PID + 1;

// A file symbolic link needs Developer Mode or an elevated account on Windows; directory links below are junctions, which do not.
const FILE_LINKS = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'am-stage-guard-probe-'));
  try {
    writeFileSync(path.join(dir, 'f'), 'x');
    symlinkSync(path.join(dir, 'f'), path.join(dir, 'l'));
    return true;
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'am-stage-guard-'));
  mkdirSync(path.join(root, '.git'));
  return root;
}

function writeRecord(root, slug, fields = {}, mtime = NOW) {
  const dir = path.join(root, '.am', slug);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'stage.json');
  writeFileSync(file, JSON.stringify({ pid: PID, runId: RUN, stage: 'plan', slug, push: false, fix: false, part: false, t: NOW - 1000, ...fields }));
  utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

// One repository with one open record of the given stage, and a function that runs a payload through decide.
function setup(stage, { push = false, slug = 'task' } = {}) {
  const root = makeRepo();
  const record = writeRecord(root, slug, { stage, push });
  const agent = stage === 'commit' && push ? 'am-auto:stage-commit-push' : `am-auto:stage-${stage}`;
  const run = (fields, opts = {}) => decide({ hook_event_name: 'PreToolUse', agent_type: agent, agent_id: 'agent-1', cwd: root, ...fields }, { pluginRoot: PLUGIN, now, alive, env: {}, ...opts });
  const bash = (command, extra = {}) => verdict(run({ tool_name: 'Bash', tool_input: { command }, ...extra }));
  const write = (file, tool = 'Write') => verdict(run({ tool_name: tool, tool_input: { file_path: path.isAbsolute(file) ? file : path.join(root, file) } }));
  const done = () => rmSync(root, { recursive: true, force: true });
  return { root, record, run, bash, write, done, slug };
}

function verdict(r) {
  assert.ok(r.stdout.endsWith('\n'));
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.ok(out.permissionDecisionReason.length > 0);
  return out.permissionDecision;
}

// ------------------------------------------------------------- plan and commit shell

test('plan: shell characters, line breaks and globs outside quotes are refused', () => {
  const s = setup('plan');
  for (const ch of ['$', '`', '<', '>', '|', ';', '&', '(', ')', '{', '}', '\\']) assert.equal(s.bash(`git log ${ch}x`), 'deny', ch);
  assert.equal(s.bash('git status\ngit log'), 'deny');
  assert.equal(s.bash('git status\rgit log'), 'deny');
  for (const ch of ['*', '?', '[', ']', '~', '!']) assert.equal(s.bash(`git diff a${ch}`), 'deny', ch);
  assert.equal(s.bash('git log -- "a*b"'), 'allow');
  assert.equal(s.bash('git log > x'), 'deny');
  assert.equal(s.bash('git log "x'), 'deny');
  assert.equal(s.bash('git status'), 'allow');
  for (const sub of ['diff', 'log', 'ls-files', 'check-ignore x', 'rev-parse HEAD']) assert.equal(s.bash(`git ${sub}`), 'allow', sub);
  assert.equal(s.bash('git add x'), 'deny');
  assert.equal(s.bash('git commit -m x'), 'deny');
  assert.equal(s.bash('ls'), 'deny');
  s.done();
});

test('plan and commit: refused git options in every form', () => {
  const s = setup('plan');
  for (const opt of ['--output', '--ext-diff', '--textconv', '--exec-path', '--git-dir', '--work-tree']) {
    assert.equal(s.bash(`git diff ${opt}`), 'deny', opt);
    assert.equal(s.bash(`git diff ${opt}=x`), 'deny', `${opt}=`);
  }
  for (const opt of ['-o', '-c', '-C']) {
    assert.equal(s.bash(`git log ${opt} x`), 'deny', opt);
    assert.equal(s.bash(`git log ${opt}x`), 'deny', `${opt} attached`);
  }
  assert.equal(s.bash('git diff --outp=x'), 'deny');
  assert.equal(s.bash('git diff --tex'), 'deny');
  assert.equal(s.bash('git diff --no-ext-diff'), 'allow');
  assert.equal(s.bash('git -C x log'), 'deny');
  assert.equal(s.bash('git -c x log'), 'deny');
  assert.equal(s.bash('git --no-pager log'), 'deny');
  s.done();
});

// The reviewer check and the outside reviewers' scripts: all run from the same folders, with a brief and, for the reviewers, its number.
const OUTSIDE = ['reviewers.mjs', 'codex-opinion.mjs', 'antigravity-opinion.mjs'];

test('plan: only the second-opinion scripts of this plugin, with a brief of this task', () => {
  const s = setup('plan');
  assert.equal(s.bash(`node ${PLUGIN}/scripts/claude-opinion.mjs .am/task/opinion-1.md`), 'allow');
  assert.equal(s.bash(`node ${PLUGIN}/scripts/claude-opinion.mjs .am/task/opinion-1.md --as 1`), 'allow');
  assert.equal(s.bash(`node ${PLUGIN}/scripts/claude-opinion.mjs .am/task/opinion-1.md --as 2`), 'allow');
  assert.equal(s.bash(`node ${PLUGIN}/scripts/claude-opinion.mjs .am/task/opinion-1.md --as 3`), 'deny');
  assert.equal(s.bash(`node ${PLUGIN}/scripts/stage.mjs .am/task/opinion-1.md`), 'deny');
  assert.equal(s.bash('node -e "1"'), 'deny');
  for (const name of OUTSIDE) {
    assert.equal(s.bash(`node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md`), 'allow', name);
    for (const n of [1, 2]) assert.equal(s.bash(`node ${PLUGIN}/scripts/${name} .am/task/opinion-1.md --as ${n}`), name === 'reviewers.mjs' ? 'deny' : 'allow', `${name} --as ${n}`);
    const resume = '--resume=0199a213-81c0-7800-8aa1-bbab2a035a53';
    for (const extra of ['--as 3', '--as', '--as=1', resume, `--as 1 ${resume}`, `${resume} --as 1`, 'x']) assert.equal(s.bash(`node ${PLUGIN}/scripts/${name} .am/task/opinion-1.md ${extra}`), 'deny', `${name} ${extra}`);
    assert.equal(s.bash(`node /elsewhere/scripts/${name} .am/task/opinion-1.md`), 'deny', name);
    for (const brief of ['.am/other/opinion-1.md', '.am/task/../x.md', 'notes.md', '']) assert.equal(s.bash(`node ${PLUGIN}/scripts/${name} ${brief}`), 'deny', `${name} ${brief}`);
  }
  s.done();
});

/** A folder made to look like the am plugin (manifest name, plan skill); `name` changes the manifest's name. */
function fakeCore(dir, name = 'am') {
  mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  mkdirSync(path.join(dir, 'skills', 'plan'), { recursive: true });
  writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '0.1.66' }));
  writeFileSync(path.join(dir, 'skills', 'plan', 'SKILL.md'), 'plan');
  return dir;
}
const slashed = (p) => p.split(path.sep).join('/');

for (const name of OUTSIDE) test(`plan: the ${name} of the recorded core am outside the repository, or of the development sibling; claude-opinion of this plugin only`, () => {
  const out = mkdtempSync(path.join(tmpdir(), 'am-stage-guard-core-'));
  try {
    const core = fakeCore(path.join(out, 'am'));
    const other = fakeCore(path.join(out, 'other'), 'am-auto');
    const brief = '.am/task/opinion-1.md';
    const outside = (root) => `node ${slashed(root)}/scripts/${name} ${brief}`;
    const claude = (root) => `node ${slashed(root)}/scripts/claude-opinion.mjs ${brief}`;

    // A recorded am outside the repository: its outside reviewers' scripts only.
    const s = setup('plan');
    writeRecord(s.root, 'task', { core });
    assert.equal(s.bash(outside(core)), 'allow');
    assert.equal(s.bash(`node "${slashed(core)}/scripts/${name}" ${brief}`), 'allow');
    assert.equal(s.bash(`${outside(core)} --as 2`), name === 'reviewers.mjs' ? 'deny' : 'allow');
    assert.equal(s.bash(`${outside(core)} --as 3`), 'deny');
    assert.equal(s.bash(claude(core)), 'deny');
    assert.equal(s.bash(`node ${slashed(core)}/scripts/stage.mjs ${brief}`), 'deny');
    // Not an am (manifest name) or a relative path: refused.
    writeRecord(s.root, 'task', { core: other });
    assert.equal(s.bash(outside(other)), 'deny');
    writeRecord(s.root, 'task', { core: path.relative(process.cwd(), core) });
    assert.equal(s.bash(outside(core)), 'deny');
    // A record without core: as before, only this plugin's scripts.
    writeRecord(s.root, 'task');
    assert.equal(s.bash(outside(core)), 'deny');
    assert.equal(s.bash(`node ${PLUGIN}/scripts/${name} ${brief}`), 'allow');
    // An am inside the repository is refused even when recorded.
    const inside = fakeCore(path.join(s.root, 'plugin'));
    writeRecord(s.root, 'task', { core: inside });
    assert.equal(s.bash(outside(inside)), 'deny');
    // The same folder as the development sibling of this plugin's root is allowed, record or not.
    const auto = path.join(s.root, 'auto');
    mkdirSync(auto);
    writeRecord(s.root, 'task');
    assert.equal(verdict(s.run({ tool_name: 'Bash', tool_input: { command: outside(inside) } }, { pluginRoot: auto })), 'allow');
    assert.equal(verdict(s.run({ tool_name: 'Bash', tool_input: { command: claude(inside) } }, { pluginRoot: auto })), 'deny');
    s.done();
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('commit: add, commit with a message file or plain -m, restore --staged only, no push', () => {
  const s = setup('commit');
  assert.equal(s.bash('git add plugin/x.mjs'), 'allow');
  assert.equal(s.bash('git status'), 'allow');
  assert.equal(s.bash('git commit -m "feat(x): y"'), 'deny');
  assert.equal(s.bash('git commit -m "plain words" -m "second paragraph"'), 'allow');
  assert.equal(s.bash('git commit -F .am/task/commit-message.txt'), 'allow');
  assert.equal(s.bash('git commit -F .am/other/commit-message.txt'), 'deny');
  assert.equal(s.bash('git commit --amend -m x'), 'deny');
  assert.equal(s.bash('git commit -m x --no-verify'), 'deny');
  assert.equal(s.bash('git restore --staged -- a.txt b.txt'), 'allow');
  assert.equal(s.bash('git restore a.txt'), 'deny');
  assert.equal(s.bash('git restore --staged a.txt'), 'deny');
  assert.equal(s.bash('git restore --worktree --staged -- a.txt'), 'deny');
  assert.equal(s.bash('git push'), 'deny');
  assert.equal(s.bash('git push origin main'), 'deny');
  s.done();
});

test('commit: a message file that is a symbolic link is refused', { skip: !FILE_LINKS && 'this account may not create file symbolic links' }, () => {
  const s = setup('commit');
  writeFileSync(path.join(s.root, 'elsewhere.txt'), 'x');
  symlinkSync(path.join(s.root, 'elsewhere.txt'), path.join(s.root, '.am', 'task', 'commit-message.txt'));
  assert.equal(s.bash('git commit -F .am/task/commit-message.txt'), 'deny');
  s.done();
});

test('commit: git -C runs only in a checked-out submodule named as .gitmodules writes it', () => {
  const s = setup('commit');
  writeFileSync(path.join(s.root, '.gitmodules'), '[submodule "game"]\n\tpath = game\n\turl = ../game.git\n[submodule "lib"]\n\tpath = libs/lib\n\turl = ../lib.git\n[submodule "gone"]\n\tpath = gone\n\turl = ../gone.git\n');
  mkdirSync(path.join(s.root, 'game'));
  writeFileSync(path.join(s.root, 'game', '.git'), 'gitdir: ../.git/modules/game\n');
  mkdirSync(path.join(s.root, 'libs', 'lib', '.git'), { recursive: true });
  mkdirSync(path.join(s.root, 'other', '.git'), { recursive: true });
  for (const c of ['git -C game status', 'git -C game/ diff', 'git -C game add scripts/a.ts', 'git -C game commit -m x', 'git -C game commit -F ../.am/task/commit-message.txt', 'git -C game restore --staged -- a.ts', 'git -C libs/lib log', 'git -C libs/lib commit -F ../../.am/task/commit-message.txt']) assert.equal(s.bash(c), 'allow', c);
  for (const c of ['git -C other status', 'git -C gone status', 'git -C ./game status', 'git -C game/../other status', 'git -C . status', 'git -C game -C game status', 'git -C game -c x=y status', 'git -C game', 'git -C', 'git -C game commit -F .am/task/commit-message.txt', 'git -C game commit -F ../.am/other/commit-message.txt', 'git -C game push', 'git -C game reset --hard', 'git -C GAME status', 'git -C game log -C x']) assert.equal(s.bash(c), 'deny', c);
  // No -C in the plan stage, and none at all without .gitmodules.
  const plan = setup('plan');
  writeFileSync(path.join(plan.root, '.gitmodules'), '[submodule "game"]\n\tpath = game\n');
  mkdirSync(path.join(plan.root, 'game', '.git'), { recursive: true });
  assert.equal(plan.bash('git -C game status'), 'deny');
  plan.done();
  const bare = setup('commit');
  mkdirSync(path.join(bare.root, 'game', '.git'), { recursive: true });
  assert.equal(bare.bash('git -C game status'), 'deny');
  bare.done();
  s.done();
});

test('commit-push: git -C pushes a submodule with the same push rules', () => {
  const s = setup('commit', { push: true });
  writeFileSync(path.join(s.root, '.gitmodules'), '[submodule "game"]\n\tpath = game\n');
  mkdirSync(path.join(s.root, 'game', '.git'), { recursive: true });
  assert.equal(s.bash('git -C game push origin develop'), 'allow');
  assert.equal(s.bash('git -C game push --force'), 'deny');
  s.done();
});

test('commit-push: push takes only [-u] [remote [branch]]', () => {
  const s = setup('commit', { push: true });
  for (const c of ['git push', 'git push origin', 'git push origin main', 'git push -u origin feat/x', 'git push --set-upstream origin main']) assert.equal(s.bash(c), 'allow', c);
  for (const c of ['git push https://example.com/r.git main', 'git push origin +HEAD:main', 'git push origin :main', 'git push origin main:main', 'git push --force', 'git push origin -f', 'git push origin main extra', 'git push --tags']) assert.equal(s.bash(c), 'deny', c);
  // The commit-push agent does not take a plain commit record, nor the other the push one.
  const plain = setup('commit');
  assert.equal(plain.bash('git push origin main'), 'deny');
  plain.done();
  s.done();
});

// ------------------------------------------------------------- do and check shell

test('do and check: history changes and sessions are refused, the rest allowed', () => {
  for (const stage of ['do', 'check']) {
    const s = setup(stage);
    for (const c of ['git commit -m x', 'bash -c "git push"', 'env A=1 git reset --hard', 'git -C d checkout main', 'git switch main', 'git stash', 'git stash pop', 'g\\it push', 'claude -p x', 'codex.exe exec x', 'npm test && git commit -m x', 'git $SUB']) assert.equal(s.bash(c), 'deny', `${stage}: ${c}`);
    for (const c of ['git stash list', 'git stash show', 'npm test', 'git diff', 'node --test tests/x.test.mjs', 'ls | grep x']) assert.equal(s.bash(c), 'allow', `${stage}: ${c}`);
    const quote = (c) => `"${c.replace(/[\\"]/g, (m) => `\\${m}`)}"`;
    let nested = 'ls';
    for (let i = 0; i < 5; i++) nested = `bash -c ${quote(nested)}`;
    assert.equal(s.bash(nested), 'deny');
    s.done();
  }
});

test('PowerShell and unchecked tools are refused in every stage', () => {
  for (const stage of ['plan', 'do', 'check', 'commit']) {
    const s = setup(stage);
    assert.equal(verdict(s.run({ tool_name: 'PowerShell', tool_input: { command: 'git status' } })), 'deny');
    assert.equal(verdict(s.run({ tool_name: 'WebFetch', tool_input: {} })), 'deny');
    assert.equal(verdict(s.run({ tool_name: 'Bash', tool_input: { command: ['git', 'status'] } })), 'deny');
    s.done();
  }
});

// ------------------------------------------------------------- file writes

test('file writes by stage', () => {
  const plan = setup('plan');
  assert.equal(plan.write('.am/task/plan.md'), 'allow');
  assert.equal(plan.write('.am/task/scratch/a.mjs'), 'allow');
  assert.equal(plan.write('.am/.active'), 'deny');
  for (const f of ['stage.json', 'STAGE.JSON', CLAIM_FILE, 'progress.jsonl', 'rules-plan.md', 'skill-plan.md', 'dispatch.json', 'DISPATCH.JSON', 'driver-mode.json', 'DRIVER-MODE.JSON', 'worktree.json']) assert.equal(plan.write(`.am/task/${f}`), 'deny', f);
  assert.equal(plan.write('.am/other/plan.md'), 'deny');
  assert.equal(plan.write('src/x.js'), 'deny');
  assert.equal(plan.write('.am/task/plan.md', 'Edit'), 'allow');
  plan.done();

  const commit = setup('commit');
  for (const f of ['commits.md', 'reply-commit.md', 'commit-message.txt']) assert.equal(commit.write(`.am/task/${f}`), 'allow', f);
  assert.equal(commit.write('.am/task/handoff.md'), 'deny');
  assert.equal(commit.write('.am/task/plan.md'), 'deny');
  assert.equal(commit.write('src/x.js'), 'deny');
  commit.done();

  for (const stage of ['do', 'check']) {
    const s = setup(stage);
    assert.equal(s.write('src/new/x.js'), 'allow');
    assert.equal(verdict(s.run({ tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(s.root, 'n.ipynb') } })), 'allow');
    assert.equal(s.write('.git/config'), 'deny');
    assert.equal(s.write('.GIT/hooks/pre-commit'), 'deny');
    assert.equal(s.write('.claude/settings.json'), 'deny');
    assert.equal(s.write(path.join(path.dirname(s.root), 'outside.txt')), 'deny');
    assert.equal(s.write('../outside.txt'), 'deny');
    const out = mkdtempSync(path.join(tmpdir(), 'am-stage-guard-out-'));
    symlinkSync(out, path.join(s.root, 'link'), 'junction');
    assert.equal(s.write('link/x.txt'), 'deny');
    symlinkSync(path.join(out, 'missing'), path.join(s.root, 'dangling'), 'junction');
    assert.equal(s.write('dangling'), 'deny');
    rmSync(out, { recursive: true, force: true });
    s.done();
  }
});

// ------------------------------------------------------------- agents and records

/** A repository whose task has a relay worktree, with an open record of the stage; `fields` go into the record. */
function relaySetup(stage, fields = {}, { push = false } = {}) {
  const s = setup(stage, { push });
  const wt = path.join(s.root, '.claude', 'worktrees', 'task');
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, '.git'), 'gitdir: x\n');
  const worktree = slashed(wt);
  writeFileSync(path.join(s.root, '.am', 'task', 'worktree.json'), JSON.stringify({ worktree }));
  writeRecord(s.root, 'task', { stage, push, worktree, merge: false, ...fields });
  return { ...s, wt, worktree };
}

test('relay do stage in a worktree: writes only there and in its .am folder, commands only from there', () => {
  const s = relaySetup('do');
  for (const f of ['src/a.js', 'new/deep/b.js']) assert.equal(s.write(path.join(s.wt, f)), 'allow', f);
  for (const f of ['.am/task/do-result.md', '.am/task/branch-message.txt', '.am/task/scratch/x.mjs']) assert.equal(s.write(f), 'allow', f);
  for (const f of ['src/a.js', '.am/other/plan.md', '.am/task/worktree.json', '.am/task/Worktree.JSON', '.am/task/stage.json', '.claude/settings.json', '.claude/worktrees/other/a.js', '.claude/worktrees/task2/a.js']) assert.equal(s.write(f), 'deny', f);
  for (const f of ['.git', '.claude/settings.json', '.am/task/plan.md', '../../../src/a.js']) assert.equal(s.write(path.join(s.wt, f)), 'deny', `worktree ${f}`);
  const cd = `cd "${s.worktree}" && `;
  for (const c of ['npm test', 'git status', 'node --test tests/a.test.mjs', 'git restore a.txt']) {
    assert.equal(s.bash(cd + c), 'allow', c);
    assert.equal(s.bash(c), 'deny', `${c} elsewhere`);
  }
  for (const c of [`cd ${s.worktree} && npm test`, `cd "${s.worktree}"; npm test`, `cd "${s.worktree}/.." && npm test`, `cd "${slashed(s.root)}" && npm test`]) assert.equal(s.bash(c), 'deny', c);
  for (const c of ['git commit -m x', 'git push', 'git reset --hard', 'git switch main', 'git stash', 'claude -p x']) assert.equal(s.bash(cd + c), 'deny', c);
  // The second-opinion scripts find their brief from the repository root only.
  for (const name of OUTSIDE) {
    assert.equal(s.bash(`node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md`), 'allow', name);
    assert.equal(s.bash(`node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md --as 2`), name === 'reviewers.mjs' ? 'deny' : 'allow', `${name} --as 2`);
    for (const c of [`node "${PLUGIN}/scripts/${name}" .am/other/opinion-1.md`, `node scripts/${name} .am/task/opinion-1.md`, `node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md && npm test`]) assert.equal(s.bash(c), 'deny', c);
  }
  s.done();
});

test('relay do --fix, check and commit: the repository folder, with the open merge kept', () => {
  for (const [stage, fields] of [['do', { fix: true, merge: true }], ['check', { merge: true }]]) {
    const s = relaySetup(stage, fields);
    assert.equal(s.write('src/a.js'), 'allow', stage);
    assert.equal(s.write(path.join(s.wt, 'src/a.js')), 'deny', `${stage}: not the worktree`);
    assert.equal(s.write('.am/task/worktree.json'), 'deny');
    assert.equal(s.bash('npm test'), 'allow');
    assert.equal(s.bash('git diff HEAD'), 'allow');
    for (const c of ['git merge --abort', 'git restore --staged a', 'git rebase main', 'git clean -fd', 'git -C . merge --quit', 'npm test && git merge --abort']) assert.equal(s.bash(c), 'deny', `${stage}: ${c}`);
    s.done();
  }
  const commit = relaySetup('commit', { merge: true });
  assert.equal(commit.bash('git restore --staged -- a.txt'), 'deny');
  assert.equal(commit.bash('git add a.txt'), 'allow');
  assert.equal(commit.bash('git commit -F .am/task/commit-message.txt'), 'allow');
  commit.done();
  const concluded = relaySetup('commit', { merge: false });
  assert.equal(concluded.bash('git restore --staged -- a.txt'), 'allow');
  concluded.done();
  // Without the fields (am-auto:agent) nothing changes.
  const plain = setup('check');
  for (const c of ['git merge --abort', 'git restore a', 'git clean -n']) assert.equal(plain.bash(c), 'allow', c);
  plain.done();
});

test('relay check and do --fix with inWorktree: the worktree rules of the do stage, named for the stage', () => {
  for (const [stage, fields] of [['check', { inWorktree: true }], ['do', { fix: true, inWorktree: true }]]) {
    const s = relaySetup(stage, fields);
    const reason = (command) => JSON.parse(s.run({ tool_name: 'Bash', tool_input: { command } }).stdout).hookSpecificOutput.permissionDecisionReason;
    assert.equal(s.bash('npm test'), 'deny', `${stage}: no cd`);
    assert.match(reason('npm test'), new RegExp(`this ${stage} stage works in a worktree`), stage);
    assert.equal(s.bash(`cd "${s.worktree}" && npm test`), 'allow', stage);
    assert.equal(s.write('src/a.js'), 'deny', `${stage}: not the original folder`);
    const writeReason = JSON.parse(s.run({ tool_name: 'Write', tool_input: { file_path: path.join(s.root, 'src/a.js') } }).stdout).hookSpecificOutput.permissionDecisionReason;
    assert.match(writeReason, new RegExp(`this ${stage} stage writes only in its worktree`), stage);
    assert.equal(s.write(path.join(s.wt, 'src/a.js')), 'allow', stage);
    assert.equal(s.write('.am/task/check.md'), 'allow', stage);
    for (const f of ['.am/task/worktree.json', '.am/task/stage.json']) assert.equal(s.write(f), 'deny', `${stage}: ${f}`);
    for (const c of ['git commit -m x', 'git push']) assert.equal(s.bash(`cd "${s.worktree}" && ${c}`), 'deny', `${stage}: ${c}`);
    for (const name of OUTSIDE) assert.equal(s.bash(`node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md`), 'allow', `${stage}: ${name}`);
    s.done();
  }
  // Only `true` counts, and a commit stage never works in the worktree.
  const loose = relaySetup('check', { inWorktree: 'yes', merge: true });
  assert.equal(loose.bash('npm test'), 'allow');
  loose.done();
  const commit = relaySetup('commit', { inWorktree: true, merge: true });
  assert.equal(commit.bash('git add a.txt'), 'allow');
  commit.done();
});

test('relay plan stage of a part (inWorktree): it reads the branch from the root and writes only in its .am folder', () => {
  const s = relaySetup('plan', { inWorktree: true });
  for (const f of ['.am/task/plan.md', '.am/task/opinion-1.md']) assert.equal(s.write(f), 'allow', f);
  for (const c of ['git log feat/task --', 'git diff HEAD...feat/task --', 'git diff HEAD feat/task --', 'git log task --', 'git status']) assert.equal(s.bash(c), 'allow', c);
  for (const name of OUTSIDE) assert.equal(s.bash(`node "${PLUGIN}/scripts/${name}" .am/task/opinion-1.md`), 'allow', name);
  for (const f of [path.join(s.wt, 'src/a.js'), 'src/a.js', '.am/other/plan.md', '.am/task/worktree.json']) assert.equal(s.write(f), 'deny', f);
  for (const c of [`cd "${s.worktree}" && git log`, `git -C ${s.worktree} log`, `git -C "${s.worktree}" log`]) assert.equal(s.bash(c), 'deny', c);
  s.done();
});

test('a commit message file is checked when it is written: a subject of at most 150 characters that is not an automatic one, then an empty line', () => {
  for (const [name, s, file] of [
    ['commit', setup('commit'), 'commit-message.txt'],
    ['do in the worktree', relaySetup('do'), 'branch-message.txt'],
    ['do --fix in the repository folder', relaySetup('do', { fix: true, merge: true }), 'branch-message.txt'],
  ]) {
    const put = (content, f = `.am/task/${file}`) => s.run({ tool_name: 'Write', tool_input: { file_path: path.join(s.root, f), content } });
    for (const ok of ['fix(a): 제목\n\n이유\n\nCo-Authored-By: x\n', 'fix(a): 제목만\n', '가'.repeat(150), 'fix: s\r\n\r\nbody\r\n']) assert.equal(verdict(put(ok)), 'allow', `${name}: ${JSON.stringify(ok)}`);
    for (const bad of ['fix: s\nbody\n', 'fix: s\r\nbody\r\n', 'x'.repeat(151), "Merge branch 'feat/task'\n", 'merge: x\n', 'fix: s\n\n# Conflicts:\n#\ta\n']) {
      const r = put(bad);
      assert.equal(verdict(r), 'deny', `${name}: ${JSON.stringify(bad)}`);
      const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
      for (const part of ['only the form', MESSAGE_FORM, `Write .am/task/${file} again`]) assert.ok(reason.includes(part), `${name}: ${part}`);
    }
    // 글 전체가 없는 호출과 다른 파일은 전과 같다.
    assert.equal(s.write(`.am/task/${file}`, 'Edit'), 'allow', name);
    assert.equal(verdict(put('a\nb\n', name === 'commit' ? '.am/task/commits.md' : '.am/task/do-result.md')), 'allow', name);
    s.done();
  }
  const plan = setup('plan');
  assert.equal(verdict(plan.run({ tool_name: 'Write', tool_input: { file_path: path.join(plan.root, '.am/task/commit-message.txt'), content: 'a\nb\n' } })), 'allow');
  plan.done();
});

test('relay check in the worktree: the temporary merge commands from the root, and the rules while it is open', () => {
  const s = relaySetup('check', { inWorktree: true });
  const script = `${PLUGIN}/scripts/worktree.mjs`;
  for (const c of [`node "${script}" trial task`, `node "${script}" untrial task`]) assert.equal(s.bash(c), 'allow', c);
  for (const c of [`node "${script}" trial other`, `node "${script}" merge task`, `node "${script}" untrial task --x`, `node "${script}" trial task && npm test`, `node scripts/worktree.mjs trial task`, `node "/elsewhere/scripts/worktree.mjs" trial task`]) assert.equal(s.bash(c), 'deny', c);
  // No temporary merge yet: the worktree rules hold.
  assert.equal(s.bash('npm test'), 'deny');
  assert.equal(s.write('.am/task/check.md'), 'allow');
  const open = (task) => writeFileSync(path.join(s.root, '.am', 'task', 'worktree.json'), JSON.stringify({ worktree: s.worktree, trial: task ? { task } : null }));
  open('task');
  for (const c of ['npm test', `cd "${s.worktree}" && npm test`, 'git status', 'git diff HEAD', `node "${script}" untrial task`]) assert.equal(s.bash(c), 'allow', c);
  for (const c of ['git merge --abort', 'git commit -m x', 'git restore a.txt', 'git reset --hard', 'git clean -fd', 'git stash', 'npm test && git merge --abort']) assert.equal(s.bash(c), 'deny', c);
  for (const f of ['.am/task/check.md', '.am/task/scratch/x.mjs']) assert.equal(s.write(f), 'allow', f);
  for (const f of ['src/a.js', path.join(s.wt, 'src/a.js'), '.am/task/worktree.json', '.am/task/stage.json', '.am/other/check.md']) assert.equal(s.write(f), 'deny', f);
  // Another part's temporary merge, or a record of another worktree, changes nothing here.
  open('other');
  assert.equal(s.bash('npm test'), 'deny');
  writeFileSync(path.join(s.root, '.am', 'task', 'worktree.json'), JSON.stringify({ worktree: `${s.worktree}2`, trial: { task: 'task' } }));
  assert.equal(s.bash('npm test'), 'deny');
  s.done();
  // Only the check stage in the worktree runs them; do --fix, do and commit never.
  for (const [stage, fields] of [['do', { fix: true, inWorktree: true }], ['do', {}], ['commit', { merge: true }]]) {
    const t = relaySetup(stage, fields);
    writeFileSync(path.join(t.root, '.am', 'task', 'worktree.json'), JSON.stringify({ worktree: t.worktree, trial: { task: 'task' } }));
    assert.equal(t.bash(`node "${script}" trial task`), 'deny', `${stage} ${JSON.stringify(fields)}`);
    if (stage === 'do') assert.equal(t.bash('npm test'), 'deny', `${stage}: no cd`);
    t.done();
  }
});

test('a hook input from inside the relay worktree finds the record of the folder it belongs to', () => {
  const s = relaySetup('do');
  mkdirSync(path.join(s.wt, 'src'));
  assert.equal(recordRoot(s.wt), s.root);
  assert.equal(s.bash(`cd "${s.worktree}" && npm test`, { cwd: path.join(s.wt, 'src') }), 'allow');
  assert.equal(verdict(s.run({ cwd: s.wt, tool_name: 'Write', tool_input: { file_path: path.join(s.wt, 'a.js') } })), 'allow');
  assert.equal(s.run({ hook_event_name: 'SubagentStop', cwd: s.wt, last_assistant_message: `AM_STAGE: DONE ${RUN}` }).stdout, '');
  // A worktree no record names is a repository of its own.
  writeFileSync(path.join(s.root, '.am', 'task', 'worktree.json'), JSON.stringify({ worktree: `${s.worktree}2` }));
  assert.equal(recordRoot(s.wt), s.wt);
  assert.equal(s.bash(`cd "${s.worktree}" && npm test`, { cwd: s.wt }), 'deny');
  s.done();
  const commit = relaySetup('commit');
  assert.equal(commit.bash('git status', { cwd: commit.wt }), 'deny');
  commit.done();
});

test('two relay tasks in the same stage at once: each session keeps to its own record, worktree and .am folder', () => {
  const s = relaySetup('do');
  const wt = path.join(s.root, '.claude', 'worktrees', 'other');
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, '.git'), 'gitdir: y\n');
  const otherRun = 'def456-3d4e5f';
  const record = writeRecord(s.root, 'other', { stage: 'do', worktree: slashed(wt), merge: false, pid: PID + 1, runId: otherRun });
  writeFileSync(path.join(s.root, '.am', 'other', 'worktree.json'), JSON.stringify({ worktree: slashed(wt) }));
  const sides = [
    { slug: 'task', pid: PID, agent: 'agent-1', wt: s.wt, record: s.record, runId: RUN },
    { slug: 'other', pid: PID + 1, agent: 'agent-2', wt, record, runId: otherRun },
  ];
  // pid 를 주면 자기 기록, 없으면 고를 수 없어 거절한다.
  for (const side of sides) assert.equal(findRecord(s.root, 'do', false, { now, alive, pid: side.pid }).slug, side.slug);
  assert.match(findRecord(s.root, 'do', false, { now, alive }).error, /2 open do stage records/);
  const old = (NOW - 60000) / 1000;
  const claimOf = (slug) => path.join(s.root, '.am', slug, CLAIM_FILE);
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);
  for (const [mine, theirs] of [sides, [...sides].reverse()]) {
    for (const side of sides) utimesSync(side.record, old, old);
    const before = read(claimOf(theirs.slug));
    const run = (fields) => s.run({ agent_id: mine.agent, ...fields }, { env: { CLAUDE_PID: String(mine.pid) } });
    const bash = (command) => verdict(run({ tool_name: 'Bash', tool_input: { command } }));
    const write = (file) => verdict(run({ tool_name: 'Write', tool_input: { file_path: file } }));
    assert.equal(bash(`cd "${slashed(mine.wt)}" && npm test`), 'allow', mine.slug);
    assert.equal(bash(`cd "${slashed(theirs.wt)}" && npm test`), 'deny', `${mine.slug}: a command in the other worktree`);
    for (const f of [path.join(mine.wt, 'src/a.js'), path.join(s.root, '.am', mine.slug, 'do-result.md')]) assert.equal(write(f), 'allow', `${mine.slug}: ${f}`);
    for (const f of [path.join(theirs.wt, 'src/a.js'), path.join(s.root, '.am', theirs.slug, 'do-result.md'), path.join(s.root, 'src/a.js')]) assert.equal(write(f), 'deny', `${mine.slug}: ${f}`);
    // 도구를 쓴 쪽의 기록만 살아 있다고 표시되고 그 에이전트에 묶인다.
    assert.equal(statSync(mine.record).mtimeMs, NOW, `${mine.slug}: its record is touched`);
    assert.equal(statSync(theirs.record).mtimeMs, NOW - 60000, `${mine.slug}: the other record is not`);
    const claim = JSON.parse(read(claimOf(mine.slug)));
    assert.deepEqual([claim.runId, claim.agentId], [mine.runId, mine.agent]);
    assert.equal(read(claimOf(theirs.slug)), before, `${mine.slug}: the other claim stays`);
    const stop = (runId) => run({ hook_event_name: 'SubagentStop', stop_hook_active: false, last_assistant_message: `AM_STAGE: DONE ${runId}` }).stdout;
    assert.equal(JSON.parse(stop(theirs.runId)).decision, 'block', `${mine.slug}: the other runId`);
    assert.equal(stop(mine.runId), '', mine.slug);
  }
  s.done();
});

test('an unknown am-auto:stage- agent is refused', () => {
  const s = setup('plan');
  assert.equal(verdict(s.run({ agent_type: 'am-auto:stage-x', tool_name: 'Bash', tool_input: { command: 'git status' } })), 'deny');
  s.done();
});

test('the record: none, the user decision C1, CLAUDE_PID, ended and dead pids', () => {
  const root = makeRepo();
  const run = (opts = {}) => verdict(decide({ hook_event_name: 'PreToolUse', agent_type: 'am-auto:stage-plan', agent_id: 'a', cwd: root, tool_name: 'Bash', tool_input: { command: 'git status' } }, { pluginRoot: PLUGIN, now, alive, env: {}, ...opts }));
  assert.equal(run(), 'deny');
  writeRecord(root, 'ended', { ended: NOW - 10 });
  writeRecord(root, 'dead', { pid: 99999 });
  writeRecord(root, 'other-stage', { stage: 'do' });
  assert.equal(run(), 'deny');
  // One recent record and an older one started later: the one started last.
  writeRecord(root, 'old', { t: NOW - 100 }, NOW - 30 * 60000);
  writeRecord(root, 'recent', { t: NOW - 5000, runId: 'aaa111-111111' });
  assert.equal(findRecord(root, 'plan', false, { now, alive }).slug, 'old');
  // Two touched within the stale time: refused.
  writeRecord(root, 'recent2', { t: NOW - 4000 });
  assert.match(findRecord(root, 'plan', false, { now, alive }).error, /2 open plan stage records/);
  assert.equal(run(), 'deny');
  rmSync(path.join(root, '.am', 'recent2'), { recursive: true });
  // Only old records: the one started last.
  writeRecord(root, 'recent', { t: NOW - 5000 }, NOW - 40 * 60000);
  writeRecord(root, 'old2', { t: NOW - 50 }, NOW - 50 * 60000);
  assert.equal(findRecord(root, 'plan', false, { now, alive }).slug, 'old2');
  // CLAUDE_PID narrows the records to that session's.
  writeRecord(root, 'mine', { pid: PID + 1, t: NOW - 10000 }, NOW - 60 * 60000);
  assert.equal(findRecord(root, 'plan', false, { now, alive, pid: PID + 1 }).slug, 'mine');
  assert.equal(run({ env: { CLAUDE_PID: String(PID + 1) } }), 'allow');
  rmSync(root, { recursive: true, force: true });
});

test('the record: push is compared only for the commit stage', () => {
  const root = makeRepo();
  // In push mode am-auto:agent passes --push to every start; am-auto:stage-plan, -do and -check still find their record.
  for (const stage of ['plan', 'do', 'check']) {
    writeRecord(root, stage, { stage, push: true });
    assert.equal(findRecord(root, stage, false, { now, alive }).slug, stage, stage);
  }
  writeRecord(root, 'commit', { stage: 'commit', push: true });
  assert.match(findRecord(root, 'commit', false, { now, alive }).error, /no open commit stage record/);
  assert.equal(findRecord(root, 'commit', true, { now, alive }).slug, 'commit');
  writeRecord(root, 'commit', { stage: 'commit', push: false });
  assert.match(findRecord(root, 'commit', true, { now, alive }).error, /no open commit stage record/);
  assert.equal(findRecord(root, 'commit', false, { now, alive }).slug, 'commit');
  rmSync(root, { recursive: true, force: true });
});

test('the heartbeat touches the record, and the record is bound to the first agent', () => {
  const s = setup('plan');
  utimesSync(s.record, (NOW - 60000) / 1000, (NOW - 60000) / 1000);
  assert.equal(s.bash('git status'), 'allow');
  assert.equal(statSync(s.record).mtimeMs, NOW);
  const claim = JSON.parse(readFileSync(path.join(s.root, '.am', 'task', CLAIM_FILE), 'utf8'));
  assert.deepEqual([claim.runId, claim.agentId], [RUN, 'agent-1']);
  // Another agent, or none: refused, and no heartbeat.
  utimesSync(s.record, (NOW - 60000) / 1000, (NOW - 60000) / 1000);
  assert.equal(s.bash('git status', { agent_id: 'agent-2' }), 'deny');
  assert.equal(s.bash('git status', { agent_id: undefined }), 'deny');
  assert.equal(statSync(s.record).mtimeMs, NOW - 60000);
  // A new stage (another runId) binds anew.
  writeRecord(s.root, 'task', { stage: 'plan', runId: 'bbb222-222222' });
  assert.equal(s.bash('git status', { agent_id: 'agent-2' }), 'allow');
  assert.equal(JSON.parse(readFileSync(path.join(s.root, '.am', 'task', CLAIM_FILE), 'utf8')).agentId, 'agent-2');
  assert.equal(s.bash('git status'), 'deny');
  s.done();
});

// ------------------------------------------------------------- SubagentStop

test('SubagentStop: only the one status line of this stage passes, once', () => {
  const s = setup('do');
  const stop = (fields) => s.run({ hook_event_name: 'SubagentStop', stop_hook_active: false, ...fields }).stdout;
  const blocked = (out) => {
    const o = JSON.parse(out);
    assert.equal(o.decision, 'block');
    assert.ok(o.reason.includes('AM_STAGE: <status> <runId>'));
    return true;
  };
  for (const status of ['DONE', 'BLOCKED', 'NEEDS_DECISION']) assert.equal(stop({ last_assistant_message: `AM_STAGE: ${status} ${RUN}` }), '', status);
  assert.equal(stop({ last_assistant_message: `AM_STAGE: DONE ${RUN}\n` }), '');
  assert.equal(stop({ last_assistant_message: 'AM_STAGE: BLOCKED MISSING_RUN_ID' }), '');
  assert.ok(blocked(stop({ last_assistant_message: 'AM_STAGE: DONE MISSING_RUN_ID' })));
  assert.ok(blocked(stop({ last_assistant_message: `Done.\nAM_STAGE: DONE ${RUN}` })));
  assert.ok(blocked(stop({ last_assistant_message: `Done. AM_STAGE: DONE ${RUN}` })));
  assert.ok(blocked(stop({ last_assistant_message: `AM_STAGE: DONE ${RUN}\nAM_STAGE: DONE ${RUN}` })));
  assert.ok(blocked(stop({ last_assistant_message: `AM_STAGE: READY ${RUN}` })));
  assert.ok(blocked(stop({ last_assistant_message: 'AM_STAGE: DONE abc123-ffffff' })));
  assert.equal(stop({ stop_hook_active: true, last_assistant_message: 'anything' }), '');
  // No last_assistant_message: the transcript's last assistant text.
  const transcript = path.join(s.root, 't.jsonl');
  const line = (type, content) => JSON.stringify({ type, message: { role: type, content } });
  writeFileSync(transcript, [line('assistant', [{ type: 'text', text: 'working' }]), line('user', [{ type: 'text', text: 'x' }]), line('assistant', [{ type: 'text', text: `AM_STAGE: DONE ${RUN}` }]), line('assistant', [{ type: 'tool_use', name: 'x' }])].join('\n'));
  assert.equal(stop({ agent_transcript_path: transcript }), '');
  assert.equal(stop({ transcript_path: transcript }), '');
  writeFileSync(transcript, line('assistant', [{ type: 'text', text: 'Summary first' }, { type: 'text', text: `AM_STAGE: DONE ${RUN}` }]));
  assert.ok(blocked(stop({ transcript_path: transcript })));
  assert.ok(blocked(stop({})));
  // Without an open record the runId only has to look like one.
  rmSync(s.record);
  assert.equal(stop({ last_assistant_message: 'AM_STAGE: DONE abc123-ffffff' }), '');
  assert.ok(blocked(stop({ last_assistant_message: 'AM_STAGE: DONE nope' })));
  assert.equal(existsSync(path.join(s.root, '.am', 'task', CLAIM_FILE)), false);
  s.done();
});

// ------------------------------------------------------------- stage-hook.mjs: the relay driver's permission mode

test("stage-hook.mjs records the relay driver's permission mode", async () => {
  const { stageOutput, DRIVER_MODE_FILE } = await import('../auto/hooks/stage-hook.mjs');
  // The plan stage may not write it either (RECORD_FILES).
  const plan = setup('plan');
  assert.equal(plan.write(`.am/task/${DRIVER_MODE_FILE}`), 'deny');
  plan.done();
  const root = makeRepo();
  const dir = path.join(root, '.am', 'task');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, DRIVER_MODE_FILE);
  const cmd = (rest) => `node "C:/plugins/am-auto/scripts/agent-stage.mjs" ${rest}`;
  const input = (fields = {}) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd('mode task') }, cwd: root, session_id: 'drv', permission_mode: 'acceptEdits', ...fields });
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const call = async (fields) => {
    rmSync(file, { force: true });
    assert.equal(await stageOutput(input(fields)), null);
    return existsSync(file) ? read() : null;
  };
  for (const mode of ['acceptEdits', 'auto', 'bypassPermissions']) {
    const before = Date.now();
    const r = await call({ permission_mode: mode });
    assert.equal(r.mode, mode);
    assert.equal(r.sessionId, 'drv');
    assert.ok(r.t >= before && r.t <= Date.now(), String(r.t));
  }
  for (const mode of ['default', 'plan', 'dontAsk', undefined]) assert.equal((await call({ permission_mode: mode })).mode, null, String(mode));
  assert.equal((await call({ session_id: undefined })).sessionId, null);
  assert.equal((await call({ tool_name: 'PowerShell' })).mode, 'acceptEdits');
  // A path in single quotes (as a shell layer may rewrite it) records too.
  assert.equal((await call({ tool_input: { command: "node 'C:/plugins/am-auto/scripts/agent-stage.mjs' mode task" } })).mode, 'acceptEdits');
  // A record already there is replaced.
  writeFileSync(file, '{"mode":"auto","sessionId":"old","t":1}\n');
  assert.equal(await stageOutput(input()), null);
  assert.equal(read().sessionId, 'drv');
  // Agents (any subagent, a stage agent) never record; a stage agent's call still goes to the guard.
  assert.equal(await call({ agent_type: 'general-purpose', agent_id: 'a1' }), null);
  rmSync(file, { force: true });
  await stageOutput(input({ agent_type: 'am-auto:stage-plan', agent_id: 'a1' }));
  assert.equal(existsSync(file), false);
  // Commands that are not exactly the mode call, other events and bad slugs record nothing.
  for (const command of [cmd('mode Task'), cmd('mode ../x'), cmd('mode a/b'), `cd x && ${cmd('mode task')}`, cmd('mode task extra'), 'node C:/plugins/agent-stage.mjs mode task', `node "C:/plugins/agent-stage.mjs' mode task`, `node 'C:/plugins/agent-stage.mjs" mode task`]) assert.equal(await call({ tool_input: { command } }), null, command);
  assert.equal(await call({ hook_event_name: 'PostToolUse' }), null);
  // No folder: neither the file nor the folder is created.
  assert.equal(await stageOutput(input({ tool_input: { command: cmd('mode none') } })), null);
  assert.equal(existsSync(path.join(root, '.am', 'none')), false);
  // A folder that is a link (junction) to another folder: nothing is written there.
  const out = mkdtempSync(path.join(tmpdir(), 'am-stage-hook-out-'));
  let linked = true;
  try {
    symlinkSync(out, path.join(root, '.am', 'linked'), 'junction');
  } catch {
    linked = false;
  }
  if (linked) {
    assert.equal(await stageOutput(input({ tool_input: { command: cmd('mode linked') } })), null);
    assert.equal(existsSync(path.join(out, DRIVER_MODE_FILE)), false);
  }
  // A file tool writing driver-mode.json is refused in any session; other files are as before.
  const denied = (out) => {
    const o = JSON.parse(out);
    assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(o.hookSpecificOutput.permissionDecisionReason, /^am-auto hook: \.am\/<slug>\/driver-mode\.json is written only by the am-auto hook/);
    assert.equal(out.split('\n').filter(Boolean).length, 1);
  };
  for (const extra of [{}, { agent_type: 'am-auto:stage-do', agent_id: 'a1' }]) {
    for (const target of [file, '.am/task/driver-mode.json', '.am\\task\\DRIVER-MODE.JSON']) {
      denied(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: target, content: '{}' }, cwd: root, ...extra })));
      denied(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: target }, cwd: root, ...extra })));
      denied(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: target }, cwd: root, ...extra })));
    }
  }
  // Other spellings of the same file are refused too: `.`, `..`, doubled separators, trailing dots or spaces, a stream suffix,
  // a path relative to a cwd inside the folder, and an existing link to the record (when links can be made).
  const spellings = [`${root}\\.am\\task\\.\\driver-mode.json`, `${root}/.am/task/x/../driver-mode.json`, `${root}/.am//task/driver-mode.json`, `${root}/.am/task/driver-mode.json.`, `${root}/.am/task/driver-mode.json . `, `${root}/.am/task/driver-mode.json::$DATA`, 'driver-mode.json'];
  for (const target of spellings) denied(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: target, content: '{}' }, cwd: target === 'driver-mode.json' ? dir : root })));
  writeFileSync(file, '{}\n');
  const alias = path.join(root, 'alias.json');
  let aliased = true;
  try {
    symlinkSync(file, alias, 'file');
  } catch {
    aliased = false;
  }
  if (aliased) denied(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: alias, content: '{}' }, cwd: root })));
  for (const target of [path.join(dir, 'other.json'), path.join(dir, 'driver-mode.json.bak'), `${dir}/driver-mode.json/..`]) assert.equal(await stageOutput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: target }, cwd: root })), null, target);
  rmSync(root, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
});
