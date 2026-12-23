// The git work of am-auto:relay's implementation worktree (the relay of Claude Code and of Codex both use it).
// The worktree is <repository root>/.claude/worktrees/<owner> on the branch feat/<owner> (a record made by an earlier version
// keeps its own `branch`, <owner>); <owner> is the task's slug, for a part <owner>-p<k> the parent's. A task of one
// implementation run is implemented there only, and `merge` brings it into the folder relay runs in (the original folder)
// as an open merge that its check and commit stages conclude. A part is implemented,
// checked and fixed there, and `commit` commits it on the branch; after the last part `merge <owner>` brings all of them
// into the original folder at once, and the parent's check and commit stages conclude that merge.
//   decide <task>   Decides once whether this task implements in a worktree (`mode` worktree) or in the original folder
//                   (`original`: the repository has a checked-out submodule, or a task the earlier Codex relay started
//                   here (relay-base.txt)) and records it. Changes nothing in git.
//   open <task>     Makes the worktree and its branch at the original folder's HEAD, unless the original folder has uncommitted
//                   changes in files the whole plan or the task's own plan names (a part may have no plan yet); the
//                   next part goes on from the branch as it is, without looking at the original folder. A task whose do stage already ran in the original folder
//                   stays there (mode original). For a task that is merged already it prints merged or nothing: the do stage
//                   to run again is a --fix run. For a part committed already it prints committed.
//   merge <task>    Commits what the do stage left in the worktree (message .am/<task>/branch-message.txt, with a
//                   missing empty line after its subject put in), looks for conflicts without touching anything, then
//                   merges the branch into the original folder without a commit.
//                   Conflicts resolved and staged in the worktree are committed there first. For the owner of parts that are
//                   all committed it is the one merge of the whole branch; it stops at uncommitted changes of the original
//                   folder in files the branch changes. A part of the new way is not merged on its own.
//   commit <part>   Commits what the part's do and fix stages left in the worktree on the branch, with the message file as
//                   merge takes it: committed, or nothing when the branch did not move. A part merged the earlier way
//                   prints merged: its commit stage concludes it.
//   sync <task>     After the commit stage: checks the merge commit's two parents, records it and fast-forwards the branch.
//                   A committed part needs nothing.
//   close <owner>   Removes the worktree and the branch name, never by force; what could not be removed is a notice.
//   trial <part>    For a part's check that only the program holding the original folder open (an editor) can do: merges
//                   the branch plus the worktree's uncommitted changes (a commit object on no branch, made with a temporary
//                   index) into the original folder without a commit, after the same overlap and conflict tests as the end
//                   merge and a test for ignored files it would overwrite: trial, or nothing when the original folder has
//                   the work already. The record is written first.
//   untrial <part>  Undoes that merge with `git merge --abort` after comparing HEAD, the branch and MERGE_HEAD with the
//                   record, then compares the original folder's changes with those before the merge: reverted, and files
//                   that appeared or changed outside the merge are named in `files` and `notice`, never removed. While a
//                   temporary merge is open, open, merge, commit, sync, close and stageWorktree refuse.
// The export originalState gives agent-stage.mjs rules (Codex) the original folder's HEAD, MERGE_HEAD, changes and saving
// commit; settleState gives agent-stage.mjs settle whether what changed there since that record concerns the task; and
// ownMergeOpen tells rules whether a merge of this task is open there, so that it does not wait for another run.
// Each prints one JSON line {state, mode, worktree, branch, commit, files, notice, error}; state is decided, open, merged,
// nothing, original, committed, synced, closed, left, trial, reverted, or stopped with `error`. A command run again goes on
// from the record. Nothing here resolves a conflict, aborts a merge in the original folder other than its own temporary
// merge, forces, pushes or skips a git hook.
// The am gate is a Claude Code hook, so it does not run on the commits made here: the check stage and the commit that
// concludes the merge run it.
// The record .am/<owner>/worktree.json: {slug, mode, reason, original, worktree, branch, startBranch, created, op,
// tasks: {<task>: {mode, state: open|merging|merged|nothing|committed|synced, branchCommit, base}}, merges: [{task, commit,
// base, branchCommit}], before: [tasks a closed record of this slug implemented in a worktree], closed, error: {command,
// task, text, t}, trial: {task, commit, head, branch, files, snapshot: {<path>: "<status> <sha256>"}, t} while a temporary
// merge is open, else null or absent}. A part's `base` is the branch's commit when it opened. `op` names a git step under way; an `op` named
// finish, left by an earlier version that stopped halfway, is undone by merge and close.
// Exit codes: 0 one JSON line printed (failures too), 1 bad arguments.
// Node only, no dependencies.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { submoduleDir, submodulePaths } from '../hooks/stage-guard.mjs';
import { NO_TRACK, partOwner } from './agent-stage.mjs';
import { pidAlive, readFrom } from './progress.mjs';
import { BRANCH_MESSAGE, WORKTREE_FILE, ensureIgnored, exec, readWorktree, spacedMessage, takeLock } from './stage.mjs';

const USAGE = `usage: node worktree.mjs decide <slug|part>
       node worktree.mjs open <slug|part>
       node worktree.mjs merge <slug|part>
       node worktree.mjs commit <part>
       node worktree.mjs sync <slug|part>
       node worktree.mjs close <slug>
       node worktree.mjs trial <part>
       node worktree.mjs untrial <part>
`;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const COMMANDS = ['decide', 'open', 'merge', 'commit', 'sync', 'close', 'trial', 'untrial'];
// 부분 점검의 에디터 확인용 임시 merge 와 그 되돌리기.
const TRIAL = ['trial', 'untrial'];
const KEYS = ['state', 'mode', 'worktree', 'branch', 'commit', 'files', 'notice', 'error'];
// 부분이 다 끝났다고 보는 상태: 브랜치에 커밋됨, 또는 옛 방식으로 머지된 것.
const PART_DONE = ['committed', 'synced', 'nothing'];
// 옛 방식(부분마다 머지)으로 머지된 부분의 상태.
const MERGED_BEFORE = ['merging', 'merged', 'nothing', 'synced'];
export const WORKTREE_DIR = '.claude/worktrees';
export { BRANCH_MESSAGE };
const LOCK = '.worktree.lock';
// git 명령 하나의 제한 시간: 호출한 쪽 Bash 의 10분 안에 끝나야 한다 (저장소의 git 훅이 오래 걸릴 수 있다).
export const GIT_MS = 8 * 60000;
// 바깥에서 물려받으면 git 이 다른 저장소나 색인을 보게 하는 변수들.
const GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX'];
// am:commit 이 커밋에서 빼는 비밀 파일 이름. 예시 파일(.env.example 등)은 넣지 않는다.
const SECRET = /^(\.env(\.(?!(example|sample|template|dist)$)[^/]+)?|credentials(\.[^/]+)?|secrets?\.(json|ya?ml|toml|env)|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.pypirc|.+\.(pem|key|p12|pfx|jks|keystore|ppk))$/i;
// 진행 중인 git 작업을 나타내는 git 폴더 안의 이름.
const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];

const slash = (p) => p.split(path.sep).join('/');
const short = (sha) => String(sha).slice(0, 10);

/** Whether a path's file name looks like a secret (the am:commit list). */
export const looksSecret = (file) => SECRET.test(String(file).split('/').pop());

/** Whether a text names a repository path as a whole word (`README.md` is not named by `docs/README.md`). */
export function namesPath(text, file) {
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w./-]|(^|[^\\w.])\\./)${esc}(?![\\w/-]|\\.\\w)`, 'm').test(String(text));
}

/** The task's own slug and its owner's: {task, owner}, or {error} for a part whose request or parent plan is broken. */
export function taskOwner(cwd, task) {
  const request = readText(path.join(cwd, '.am', task, 'request.md')).replace(/^﻿/, '');
  if (!/^Part \d+ of \d+ of \.am\//.test(request)) return { task, owner: task };
  const p = partOwner(cwd, task);
  return p.error ? { error: p.error } : { task, owner: p.owner };
}

/**
 * The relay-base.txt the earlier Codex way of am-auto:relay wrote for this task (the owner's, else the first part folder
 * of this owner, by name), as a path from the repository root, or null.
 */
function codexBefore(cwd, owner) {
  const mark = (name) => `.am/${name}/relay-base.txt`;
  if (existsSync(path.join(cwd, mark(owner)))) return mark(owner);
  let names;
  try {
    names = readdirSync(path.join(cwd, '.am'));
  } catch {
    return null;
  }
  const part = new RegExp(`^${owner}-p\\d+$`);
  // 이름만 같은 다른 작업이 아니라 이 owner 의 부분인 폴더만 센다.
  const found = names.filter((n) => part.test(n)).sort().find((n) => existsSync(path.join(cwd, mark(n))) && taskOwner(cwd, n).owner === owner);
  return found ? mark(found) : null;
}

// 사용자가 고칠 수 있는 멈춤: 이유와 관련 파일을 결과 줄에 싣는다.
class Stop extends Error {
  constructor(text, files = []) {
    super(text);
    this.files = files;
  }
}

/** The sha256 of a file's content, or - when it is no file. */
function fileHash(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return '-';
  }
}

/** {path: "<status> <sha256 of the file, or - when it is no file>"} for each uncommitted change of a folder. */
function snapshot(dir, changes) {
  const status = (c) => (c.untracked ? '??' : `${c.staged ? 'S' : '.'}${c.unstaged ? (c.deleted ? 'D' : 'M') : '.'}`);
  return Object.fromEntries(changes.map((c) => [c.path, `${status(c)} ${fileHash(path.join(dir, c.path))}`]));
}

/** The text of a file, '' when it cannot be read. */
function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The same folder, whatever the spelling (real paths, case on Windows). */
function sameFolder(a, b) {
  const key = (p) => {
    let real;
    try {
      real = realpathSync.native(p);
    } catch {
      real = path.resolve(p);
    }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return key(a) === key(b);
}

/** The git calls of one run, and what they say about a folder. */
function gitTools({ env, gitMs }) {
  const clean = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
  for (const k of GIT_VARS) delete clean[k];
  // NO_TRACK: git 이 남긴 백그라운드 정리(gc)를 exec 가 멈추지 않게 한다.
  // extra: 그 호출에만 덧붙이는 변수 (임시 merge 의 GIT_INDEX_FILE).
  const git = (dir, args, extra) => exec('git', args, { cwd: dir, env: extra ? { ...clean, ...extra } : clean, timeoutMs: gitMs, track: NO_TRACK });
  const said = (r) => (r.spawnError ? r.spawnError : r.timedOut ? `git did not end within ${Math.round(gitMs / 1000)} seconds` : `${r.stderr.trim()}\n${r.stdout.trim()}`.trim().slice(-1500) || `git ended with code ${r.code}`);
  const must = async (dir, args, what, extra) => {
    const r = await git(dir, args, extra);
    if (r.code !== 0) throw new Stop(`${what}: ${said(r)}`);
    return r.stdout.trim();
  };
  const ok = async (dir, args) => (await git(dir, args)).code === 0;
  const commitOf = async (dir, ref) => {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const branchOf = async (dir) => {
    const r = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  /** [{staged, unstaged, untracked, unmerged, deleted, path}] of `git status`; a rename counts as its new path, or as both paths without `renames`. */
  const changes = async (dir, { renames = true } = {}) => {
    const r = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...(renames ? [] : ['--no-renames'])]);
    if (r.code !== 0) throw new Stop(`git status failed in ${slash(dir)}: ${said(r)}`);
    const items = r.stdout.split('\0');
    const found = [];
    for (let i = 0; i < items.length; i++) {
      if (!items[i]) continue;
      const [x, y] = items[i];
      found.push({ staged: x !== ' ' && x !== '?', unstaged: y !== ' ', untracked: x === '?', unmerged: x === 'U' || y === 'U' || ['AA', 'DD'].includes(x + y), deleted: x === 'D' || y === 'D', path: items[i].slice(3) });
      if (x === 'R' || x === 'C') i++;
    }
    return found;
  };
  const inProgress = async (dir) => {
    const paths = (await must(dir, ['rev-parse', ...IN_PROGRESS.flatMap((n) => ['--git-path', n])], 'git rev-parse failed')).split(/\r?\n/);
    return IN_PROGRESS.filter((n, i) => existsSync(path.resolve(dir, paths[i])));
  };
  const ancestor = (dir, a, b) => ok(dir, ['merge-base', '--is-ancestor', a, b]);
  /** The merge commit of base and branchCommit on HEAD's first-parent line after base, or null. */
  const findMerge = async (dir, base, branchCommit) => {
    const r = await git(dir, ['rev-list', '--first-parent', '--parents', `${base}..HEAD`]);
    if (r.code !== 0) return null;
    const row = r.stdout.trim().split(/\r?\n/).map((l) => l.split(' ')).find((l) => l.length === 3 && l[1] === base && l[2] === branchCommit);
    return row ? row[0] : null;
  };
  return { git, said, must, ok, commitOf, branchOf, changes, inProgress, ancestor, findMerge };
}

/** One command's work on the owner's record. */
class Run {
  constructor({ cwd, env, now, gitMs, task, owner }) {
    Object.assign(this, { cwd, now, task, owner, g: gitTools({ env, gitMs }) });
    this.dir = path.join(cwd, '.am', owner);
    this.rec = readWorktree(this.dir);
  }

  save() {
    const file = path.join(this.dir, WORKTREE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.rec, null, 2)}\n`);
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new Stop(`could not write .am/${this.owner}/${WORKTREE_FILE}: ${err?.message || err}`);
    }
  }

  get wt() {
    return this.rec.worktree;
  }

  /** Whether this task is a part of its owner. */
  get isPart() {
    return this.owner !== this.task;
  }

  /** For the owner's slug: whether parts of it are recorded in the worktree (the end of a task of parts). */
  get hasParts() {
    return !this.isPart && Object.entries(this.rec?.tasks ?? {}).some(([name, t]) => name !== this.task && t.mode === 'worktree');
  }

  line(state, fields = {}) {
    const { mode, worktree, branch, created } = this.rec;
    return { state, mode: this.rec.tasks[this.task]?.mode ?? mode, worktree: created ? worktree : null, branch: created ? branch : null, ...fields };
  }

  async decide() {
    const old = this.rec;
    // 닫힌 기록, 다른 폴더에서 복사해 온 기록은 새로 시작한다.
    if (old && !old.closed && sameFolder(old.original, this.cwd)) return this.settleOld();
    const submodule = submodulePaths(this.cwd).find((p) => submoduleDir(this.cwd, p));
    // 닫힌 기록에서 워크트리로 구현한 작업들: 그때의 do 기록 때문에 원래 폴더의 구현으로 보지 않게 남겨 둔다.
    const before = old?.closed ? [...new Set([...(old.before ?? []), ...Object.entries(old.tasks ?? {}).filter(([, t]) => t.mode === 'worktree').map(([name]) => name)])] : [];
    // 옛 Codex relay 가 원래 폴더에 바로 커밋하며 시작한 작업은 끝까지 원래 폴더에서 간다.
    const codex = submodule ? null : codexBefore(this.cwd, this.owner);
    this.rec = {
      slug: this.owner,
      mode: submodule || codex ? 'original' : 'worktree',
      reason: submodule ? `the repository has a checked-out submodule (${submodule})` : codex ? `this task was started in this folder by the earlier Codex way of am-auto:relay (${codex})` : null,
      original: slash(path.resolve(this.cwd)),
      worktree: `${slash(path.resolve(this.cwd))}/${WORKTREE_DIR}/${this.owner}`,
      branch: `feat/${this.owner}`,
      startBranch: null,
      created: false,
      op: null,
      tasks: {},
      before,
      merges: [],
      closed: null,
      error: null,
    };
    this.save();
    this.settleOld();
  }

  /** A record made in another folder that still has a worktree is not this folder's to go on with or to replace. */
  checkFolder() {
    const { rec } = this;
    if (!rec || rec.closed || !rec.created || sameFolder(rec.original, this.cwd)) return;
    throw new Stop(`the worktree record .am/${this.owner}/${WORKTREE_FILE} belongs to the folder ${rec.original}, with the worktree ${rec.worktree}: if this folder was moved or renamed, move it back; if it is a copy, delete the record here to start over`);
  }

  /** A task with no entry whose do stage already ran (before this feature, in the original folder) stays there. */
  settleOld() {
    const { rec, task } = this;
    if (rec.mode === 'original' || rec.tasks[task] || rec.before?.includes(task)) return;
    if (!readFrom(path.join(this.cwd, '.am', task, 'progress.jsonl'), 0).events.some((e) => e.ev === 'start' && e.stage === 'do')) return;
    rec.tasks[task] = { mode: 'original' };
    this.save();
  }

  /** The original folder is on the branch the task started on and no git operation is under way there. */
  async originalReady({ merging = false } = {}) {
    const branch = await this.g.branchOf(this.cwd);
    if (!branch) throw new Stop('the original folder is on a detached HEAD: check out the branch the work should be merged into, then run this again');
    if (this.rec.startBranch && branch !== this.rec.startBranch) throw new Stop(`the original folder is on the branch ${branch} now, but this task started on ${this.rec.startBranch}: check out ${this.rec.startBranch} again, then run this again`);
    const ops = (await this.g.inProgress(this.cwd)).filter((n) => !(merging && n === 'MERGE_HEAD'));
    if (ops.length) throw new Stop(`the original folder is in the middle of a git operation (${ops.join(', ')}): finish or abort it yourself, then run this again`);
    return branch;
  }

  noStaged(changes) {
    const staged = changes.filter((c) => c.staged).map((c) => c.path);
    if (staged.length) throw new Stop('the original folder has staged changes, and git merges only with none: commit or unstage them, then run this again', staged);
  }

  async worktreeReady() {
    if (!existsSync(path.join(this.wt, '.git'))) throw new Stop(`the worktree ${this.wt} is gone, but its branch ${this.rec.branch} may hold work: restore it with \`git worktree add -f "${this.wt}" ${this.rec.branch}\`, then run this again`);
    const branch = await this.g.branchOf(this.wt);
    if (branch !== this.rec.branch) throw new Stop(`the worktree ${this.wt} is on ${branch ?? 'a detached HEAD'}, not on its branch ${this.rec.branch}: switch it back, then run this again`);
  }

  async worktreeClean() {
    const dirty = (await this.g.changes(this.wt)).map((c) => c.path);
    if (dirty.length) throw new Stop(`the worktree ${this.wt} has uncommitted changes that no merge holds: commit or remove them there, then run this again`, dirty);
  }

  async open() {
    await this.decide();
    const { rec, g, task } = this;
    if (rec.mode === 'original') return this.line('original', { notice: `${rec.reason}, so this task is implemented in the original folder` });
    const known = rec.tasks[task];
    if (known?.mode === 'original') return this.line('original', { notice: 'the implementation of this task started in the original folder before, so it goes on there' });
    if (known) {
      // 머지한 뒤의 do 단계는 점검이 막은 것을 고치는 --fix 실행뿐이다: 부른 쪽이 그렇게 다시 시작한다.
      if (known.state === 'merged' || known.state === 'merging' || known.state === 'nothing') return this.line(known.state === 'nothing' ? 'nothing' : 'merged', { commit: known.branchCommit });
      if (known.state === 'committed') return this.line('committed', { commit: known.branchCommit });
      if (known.state !== 'open') throw new Stop(`${task} is already merged and committed (${known.state}): go on with what comes after its commit stage`);
      await this.worktreeReady();
      return this.line('open');
    }
    if (rec.created && this.isPart) {
      // 다음 부분은 브랜치를 그대로 이어 간다: 원래 폴더는 끝 머지까지 보지 않는다.
      const left = Object.entries(rec.tasks).find(([, t]) => t.mode === 'worktree' && t.state !== 'synced' && t.state !== 'committed');
      if (left) throw new Stop(`${left[0]} is not finished (${left[1].state}): finish it first`);
      await this.worktreeReady();
      await this.worktreeClean();
      const base = await g.commitOf(this.wt, 'HEAD');
      rec.tasks[task] = { mode: 'worktree', state: 'open', branchCommit: null, base };
      this.save();
      return this.line('open', { commit: base });
    }
    const branch = await this.originalReady();
    const head = await g.commitOf(this.cwd, 'HEAD');
    if (!head) throw new Stop('the repository has no commit yet: make a first commit, then run this again');
    const changes = await g.changes(this.cwd);
    this.noStaged(changes);
    // 부분은 계획 단계 전에 열리므로 자기 계획이 아직 없을 수 있다: 전체 계획도 함께 본다.
    const plan = [...new Set([this.owner, task])].map((name) => readText(path.join(this.cwd, '.am', name, 'plan.md'))).join('\n').replaceAll('\\', '/');
    const shared = changes.map((c) => c.path).filter((p) => namesPath(plan, p));
    if (shared.length) throw new Stop('the original folder has uncommitted changes in files the plan names, which the worktree would not have: commit them or put them aside, then run this again', shared);
    if (!rec.created) await this.create(head, branch);
    else {
      const left = Object.entries(rec.tasks).find(([, t]) => t.mode === 'worktree' && t.state !== 'synced');
      if (left) throw new Stop(`${left[0]} is not finished (${left[1].state}): finish it and run \`sync ${left[0]}\` first`);
      await this.worktreeReady();
      await this.worktreeClean();
      await g.must(this.wt, ['merge', '--ff-only', head], `the branch ${rec.branch} cannot be fast-forwarded to the original folder's HEAD`);
    }
    // 부분의 base 는 연 때의 브랜치 커밋이다 (막 만든 워크트리면 원래 폴더의 HEAD).
    rec.tasks[task] = { mode: 'worktree', state: 'open', branchCommit: null, base: this.isPart ? await g.commitOf(this.wt, 'HEAD') : null };
    this.save();
    return this.line('open', { commit: head });
  }

  async create(head, startBranch) {
    const { rec, g } = this;
    // 만들다 멈춘 기록이면 그때의 시작 커밋에 있는 브랜치와 폴더는 이 작업의 것이다.
    const mine = rec.op?.name === 'open' ? rec.op.start : null;
    const at = await g.commitOf(this.cwd, `refs/heads/${rec.branch}`);
    if (at && at !== mine) throw new Stop(`a branch named ${rec.branch} already exists and is not this task's: rename or delete it, or use another slug`);
    if (existsSync(this.wt) && !mine) throw new Stop(`the folder ${this.wt} already exists and is not this task's: move or remove it, or use another slug`);
    if (!(await g.ok(this.cwd, ['check-ignore', '-q', `${WORKTREE_DIR}/x`]))) {
      const file = path.resolve(this.cwd, await g.must(this.cwd, ['rev-parse', '--git-path', 'info/exclude'], 'git rev-parse failed'));
      mkdirSync(path.dirname(file), { recursive: true });
      const text = readText(file);
      appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}/${WORKTREE_DIR}/\n`);
    }
    rec.op = { name: 'open', start: at ?? head };
    this.save();
    if (at && existsSync(this.wt)) {
      // 파일을 다 풀기 전에 끊긴 워크트리를 쓰면 빠진 파일이 삭제로 머지된다.
      const half = !existsSync(path.join(this.wt, '.git')) || !(await g.git(this.wt, ['status', '--porcelain']).then((r) => r.code === 0 && r.stdout === ''));
      if (half) throw new Stop(`making the worktree ${this.wt} was interrupted, so its files are not complete; no implementation ran in it. Remove it with \`git worktree remove -f -f "${this.wt}"\`, then run this again`);
      await g.git(this.cwd, ['worktree', 'unlock', this.wt]);
    } else {
      const args = at ? [this.wt, rec.branch] : ['-b', rec.branch, this.wt, head];
      await g.must(this.cwd, ['worktree', 'add', ...args], 'the worktree could not be made');
    }
    if (at && at !== head) await g.must(this.wt, ['merge', '--ff-only', head], `the branch ${rec.branch} cannot be fast-forwarded to the original folder's HEAD`);
    Object.assign(rec, { created: true, startBranch, op: null });
    this.save();
  }

  /** The task's entry, or null for a task implemented in the original folder. */
  async entry() {
    if (!this.rec) await this.decide();
    else this.settleOld();
    const { rec, task } = this;
    if (rec.mode === 'original' || rec.tasks[task]?.mode === 'original') return null;
    if (!rec.tasks[task]) throw new Stop(`${task} has no worktree yet: run \`open ${task}\` first`);
    return rec.tasks[task];
  }

  /** The worktree's uncommitted changes hold no file that looks secret and no new file .am/<task>/do-result.md does not name. */
  newFilesOk(changes, where) {
    const { task } = this;
    const secret = changes.filter((c) => !c.deleted && looksSecret(c.path)).map((c) => c.path);
    if (secret.length) throw new Stop(`files that look secret would be ${where}: remove or ignore them in ${this.wt}, or commit them there yourself if they belong in the history, then run this again`, secret);
    const result = readText(path.join(this.cwd, '.am', task, 'do-result.md')).replaceAll('\\', '/');
    const unknown = changes.filter((c) => c.untracked && !namesPath(result, c.path)).map((c) => c.path);
    if (unknown.length) throw new Stop(`new files in ${this.wt} that .am/${task}/do-result.md does not name: remove them, or add their paths to the changed-files list there, then run this again`, unknown);
  }

  /** Commits what the do stage left in the worktree; nothing when it is clean (the user may have committed there). */
  async commitBranch() {
    const { g, task } = this;
    const changes = await g.changes(this.wt);
    const unmerged = changes.filter((c) => c.unmerged).map((c) => c.path);
    if (unmerged.length) throw new Stop(`files in ${this.wt} are still in conflict: resolve them there and \`git add\` each one, then run this again`, unmerged);
    const ops = await g.inProgress(this.wt);
    if (ops.some((n) => n !== 'MERGE_HEAD')) throw new Stop(`the worktree ${this.wt} is in the middle of a git operation (${ops.join(', ')}): finish it there, then run this again`);
    if (ops.length) {
      const loose = changes.filter((c) => c.unstaged).map((c) => c.path);
      if (loose.length) throw new Stop(`the merge in ${this.wt} has files that are not staged: \`git add\` or remove them there, then run this again`, loose);
      await g.must(this.wt, ['commit', '--no-edit', '--cleanup=strip'], 'the resolved merge could not be committed in the worktree (a git hook of the repository may have refused it)');
      return;
    }
    if (!changes.length) return;
    this.newFilesOk(changes, 'committed to the branch');
    const message = path.join(this.cwd, '.am', task, BRANCH_MESSAGE);
    const text = readText(message);
    if (!text.trim()) throw new Stop(`no commit message in .am/${task}/${BRANCH_MESSAGE}: write one, then run this again`);
    // 제목 바로 아래에 내용이 붙어 있으면 git 이 한 제목으로 합치므로 빈 줄을 채운다. 형식 때문에 멈추지는 않는다.
    const spaced = spacedMessage(text);
    if (spaced !== text) writeFileSync(message, spaced);
    await g.must(this.wt, ['add', '-A'], 'git add failed in the worktree');
    // 줄 끝만 달랐던 파일은 add 뒤에 변경이 없다.
    if (await g.ok(this.wt, ['diff', '--cached', '--quiet'])) return;
    await g.must(this.wt, ['commit', '-F', message], 'the branch commit failed in the worktree (a git hook of the repository may have refused it)');
    const left = (await g.changes(this.wt)).map((c) => c.path);
    if (left.length) throw new Stop(`a git hook left changes in ${this.wt} after the branch commit: commit or undo them there, then run this again`, left);
  }

  /** An earlier version's collapse that stopped halfway (`op` finish): the worktree goes back on its branch. */
  async undoFinish() {
    const { rec } = this;
    if (rec?.op?.name !== 'finish') return;
    const back = await this.backToBranch();
    if (back) throw new Stop(`the worktree ${this.wt} cannot go back to its branch ${rec.branch}: ${back}`);
    rec.op = null;
    this.save();
  }

  /** The owner's entry for the one merge after its parts, made once every part is done. */
  async endEntry() {
    if (!this.rec) await this.decide();
    else this.settleOld();
    const { rec, task } = this;
    if (rec.mode === 'original' || rec.tasks[task] || !this.hasParts) return;
    const left = Object.entries(rec.tasks).filter(([name, t]) => name !== task && t.mode === 'worktree' && !PART_DONE.includes(t.state));
    if (left.length) throw new Stop(`parts of ${task} are not finished: ${left.map(([name, t]) => `${name} (${t.state})`).join(', ')}. Finish them first, then run this again`);
    rec.tasks[task] = { mode: 'worktree', state: 'open', branchCommit: null, base: null };
    this.save();
  }

  async merge() {
    await this.undoFinish();
    if (!this.isPart) await this.endEntry();
    const t = await this.entry();
    if (!t) return this.line('original');
    const { rec, g, task } = this;
    if (this.isPart && (t.state === 'open' || t.state === 'committed')) throw new Stop(`${task} is a part, and a part is not merged on its own: run \`commit ${task}\` for it, and \`merge ${this.owner}\` once after the last part`);
    const end = this.hasParts;
    if (t.state === 'synced') return this.line('merged', { commit: t.branchCommit, notice: 'this task is already merged and committed' });
    const open = await g.commitOf(this.cwd, 'MERGE_HEAD');
    if (open && open === t.branchCommit) {
      // 이미 열린 이 작업의 머지: 멈췄다가 다시 부른 경우다.
      await this.originalReady({ merging: true });
      t.state = 'merged';
      rec.op = null;
      this.save();
      return this.line('merged', { commit: open });
    }
    await this.originalReady();
    if (t.base && t.branchCommit && (await g.findMerge(this.cwd, t.base, t.branchCommit))) {
      t.state = 'merged';
      this.save();
      return this.line('merged', { commit: t.branchCommit, notice: 'the merge is already committed' });
    }
    await this.worktreeReady();
    // 끝 머지: 부분들은 이미 브랜치에 커밋됐다. 워크트리에서 푼 충돌만 여기서 커밋한다.
    if (!end || (await g.commitOf(this.wt, 'MERGE_HEAD'))) await this.commitBranch();
    else await this.worktreeClean();
    const head = await g.commitOf(this.cwd, 'HEAD');
    const tip = await g.commitOf(this.wt, 'HEAD');
    if (await g.ancestor(this.cwd, tip, head)) {
      Object.assign(t, { state: 'nothing', branchCommit: tip, base: head });
      this.save();
      return this.line('nothing', { notice: 'the implementation changed no file' });
    }
    const changes = await g.changes(this.cwd);
    this.noStaged(changes);
    if (end) {
      // 부분이 도는 동안 사용자가 원래 폴더에서 고친 파일을 브랜치도 바꾸면 머지 전에 멈춘다.
      const from = await g.must(this.cwd, ['merge-base', 'HEAD', tip], 'git merge-base failed');
      const touched = new Set((await g.must(this.cwd, ['diff', '--name-only', '--no-renames', '-z', from, tip], 'git diff failed')).split('\0').filter(Boolean));
      const overlap = changes.map((c) => c.path).filter((p) => touched.has(p));
      if (overlap.length) throw new Stop(`the original folder has uncommitted changes in files the branch ${rec.branch} changes; nothing was merged: commit them or put them aside, then run this again`, overlap);
    }
    const test = await g.git(this.cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, tip]);
    if (test.code === 1) {
      const files = [...new Set(test.stdout.split('\0').slice(1).filter(Boolean))];
      throw new Stop(`the branch ${rec.branch} conflicts with the original folder's ${rec.startBranch}; nothing was merged. To go on, run \`git -C "${this.wt}" merge ${rec.startBranch}\`, resolve the conflicts there, \`git add\` each resolved file there without a commit, then run this again`, files);
    }
    if (test.code !== 0) throw new Stop(`the conflict test failed (git 2.38 or newer is needed): ${g.said(test)}`);
    Object.assign(t, { state: 'merging', branchCommit: tip, base: head });
    rec.op = { name: 'merge', task };
    this.save();
    const r = await g.git(this.cwd, ['merge', '--no-ff', '--no-commit', '--no-autostash', '--no-squash', tip]);
    if ((await g.commitOf(this.cwd, 'MERGE_HEAD')) !== tip) {
      t.state = 'open';
      rec.op = null;
      this.save();
      throw new Stop(`git did not merge the branch into the original folder: ${g.said(r)}`);
    }
    t.state = 'merged';
    rec.op = null;
    this.save();
    if (r.code !== 0) throw new Stop(`the merge is open in the original folder, but git reported a problem: ${g.said(r)}`);
    return this.line('merged', { commit: tip });
  }

  /** A part's do and fix stages end on the branch: commits what they left in the worktree there. */
  async commit() {
    const t = await this.entry();
    if (!t) return this.line('original');
    const { g } = this;
    if (MERGED_BEFORE.includes(t.state)) return this.line('merged', { commit: t.branchCommit, notice: 'this part was merged into the original folder the earlier way, so its commit stage concludes it' });
    if (t.state === 'open') {
      await this.worktreeReady();
      const before = await g.commitOf(this.wt, 'HEAD');
      await this.commitBranch();
      // 옛 기록의 부분에는 base 가 없다: 커밋 전 브랜치 커밋으로 둔다.
      t.base ??= before;
      t.branchCommit = await g.commitOf(this.wt, 'HEAD');
      t.state = 'committed';
      this.save();
    }
    if (t.state !== 'committed') throw new Stop(`${this.task} cannot be committed in its state ${t.state}`);
    if (t.branchCommit === t.base) return this.line('nothing', { commit: t.branchCommit, notice: 'the implementation changed no file' });
    return this.line('committed', { commit: t.branchCommit });
  }

  /**
   * A part's check that needs the program holding the original folder open (an editor): merges the branch and the
   * worktree's uncommitted changes into the original folder without a commit. `untrial` undoes it.
   */
  async trial() {
    const t = await this.entry();
    if (!t) return this.line('original');
    const { rec, g, task } = this;
    const held = rec.trial;
    if (held) {
      if (held.task !== task) throw new Stop(`the temporary merge of ${held.task} is still open in the original folder: run \`untrial ${held.task}\` first`);
      if ((await g.commitOf(this.cwd, 'MERGE_HEAD')) === held.commit) return this.line('trial', { commit: held.commit, files: held.files });
      throw new Stop(`a temporary merge of ${task} is recorded, but it is not open in the original folder: run \`untrial ${task}\` first, then run this again`);
    }
    if (t.state !== 'open') throw new Stop(`${task} is ${t.state}, and only an open part is merged for a trial`);
    await this.worktreeReady();
    const wtChanges = await g.changes(this.wt);
    const unmerged = wtChanges.filter((c) => c.unmerged).map((c) => c.path);
    if (unmerged.length) throw new Stop(`files in ${this.wt} are in conflict: resolve them there first`, unmerged);
    const ops = await g.inProgress(this.wt);
    if (ops.length) throw new Stop(`the worktree ${this.wt} is in the middle of a git operation (${ops.join(', ')}): finish it there first`);
    this.newFilesOk(wtChanges, 'merged into the original folder');
    const tip = await g.commitOf(this.wt, 'HEAD');
    const commit = wtChanges.length ? await this.trialCommit(tip) : tip;
    const branch = await this.originalReady();
    const head = await g.commitOf(this.cwd, 'HEAD');
    if (await g.ancestor(this.cwd, commit, head)) return this.line('nothing', { commit, notice: 'the original folder already has all of this work' });
    const changes = await g.changes(this.cwd);
    this.noStaged(changes);
    // 끝 머지와 같은 겹침 검사: 사용자가 원래 폴더에서 고친 파일을 이 작업도 바꾸면 merge 하지 않는다.
    const from = await g.must(this.cwd, ['merge-base', 'HEAD', commit], 'git merge-base failed');
    const files = (await g.must(this.cwd, ['diff', '--name-only', '--no-renames', '-z', from, commit], 'git diff failed')).split('\0').filter(Boolean);
    const overlap = changes.map((c) => c.path).filter((p) => files.includes(p));
    if (overlap.length) throw new Stop(`the original folder has uncommitted changes in files this work changes; nothing was merged`, overlap);
    // git merge 는 무시된 파일을 말없이 덮고 merge --abort 는 그 파일을 지우므로, 이 작업이 가져올 경로의 무시된 파일이 있으면 멈춘다.
    const ignored = (await g.must(this.cwd, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], 'git ls-files failed')).split('\0').filter(Boolean);
    const hidden = files.filter((f) => ignored.some((i) => (i.endsWith('/') ? f.startsWith(i) : f === i)));
    if (hidden.length) throw new Stop(`the original folder has ignored files where this work brings files, and the temporary merge would overwrite them; nothing was merged: move them aside, then run this again`, hidden);
    const test = await g.git(this.cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, commit]);
    if (test.code === 1) throw new Stop(`this work conflicts with the original folder's ${branch}; nothing was merged`, [...new Set(test.stdout.split('\0').slice(1).filter(Boolean))]);
    if (test.code !== 0) throw new Stop(`the conflict test failed (git 2.38 or newer is needed): ${g.said(test)}`);
    // 기록을 먼저 남긴다: merge 도중에 끊겨도 untrial 이 되돌릴 수 있게.
    rec.trial = { task, commit, head, branch, files, snapshot: snapshot(this.cwd, changes), t: this.now() };
    this.save();
    const r = await g.git(this.cwd, ['merge', '--no-ff', '--no-commit', '--no-autostash', '--no-squash', commit]);
    if ((await g.commitOf(this.cwd, 'MERGE_HEAD')) !== commit) {
      rec.trial = null;
      this.save();
      throw new Stop(`git did not make the temporary merge in the original folder: ${g.said(r)}`);
    }
    // merge 가 이름 바꾸기를 따라가 다른 경로에 스테이징한 파일도 merge 가 가져온 파일로 적는다.
    const staged = (await g.must(this.cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'], 'git diff failed')).split('\0').filter(Boolean);
    rec.trial.files = [...new Set([...files, ...staged])];
    this.save();
    if (r.code !== 0) throw new Stop(`the temporary merge is open in the original folder, but git reported a problem: ${g.said(r)}. Run \`untrial ${task}\` to undo it`);
    return this.line('trial', { commit, files: rec.trial.files });
  }

  /** A commit object, on no branch, of the branch tip plus the worktree's uncommitted changes (a temporary index). */
  async trialCommit(tip) {
    const { g } = this;
    const index = path.resolve(this.wt, await g.must(this.wt, ['rev-parse', '--git-path', 'am-trial-index'], 'git rev-parse failed'));
    const env = { GIT_INDEX_FILE: index };
    try {
      await g.must(this.wt, ['read-tree', tip], 'git read-tree failed in the worktree', env);
      await g.must(this.wt, ['add', '-A'], 'git add failed in the worktree', env);
      const tree = await g.must(this.wt, ['write-tree'], 'git write-tree failed in the worktree', env);
      // 줄 끝만 달랐던 변경이면 브랜치 tip 그대로다.
      if (tree === (await g.must(this.wt, ['rev-parse', `${tip}^{tree}`], 'git rev-parse failed'))) return tip;
      return await g.must(this.wt, ['commit-tree', tree, '-p', tip, '-m', `am-auto temporary merge for an editor check of ${this.task}`], 'the temporary commit could not be made in the worktree');
    } finally {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }

  /** Undoes the part's temporary merge in the original folder; files changed outside it are named, never removed. */
  async untrial() {
    const { rec, g, task } = this;
    const held = rec?.trial;
    if (!held || held.task !== task) {
      const notice = held ? `the temporary merge open in the original folder is ${held.task}'s, not ${task}'s: run \`untrial ${held.task}\` for it` : null;
      return rec ? this.line('reverted', { notice }) : { state: 'reverted', notice };
    }
    const branch = await g.branchOf(this.cwd);
    const head = await g.commitOf(this.cwd, 'HEAD');
    if (branch !== held.branch || head !== held.head) throw new Stop(`the original folder is on ${branch ?? 'a detached HEAD'} at ${short(head)}, but the temporary merge of ${task} was made on ${held.branch} at ${short(held.head)}: it was committed or the branch changed, so nothing is undone here. Put the original folder back yourself (nothing here resets), then remove the key "trial" from .am/${this.owner}/${WORKTREE_FILE}`);
    const open = await g.commitOf(this.cwd, 'MERGE_HEAD');
    if (open && open !== held.commit) throw new Stop(`another merge (${short(open)}) is open in the original folder, not the temporary merge of ${task}: finish or abort it yourself, then run this again`);
    const names = async (args) => (await g.must(this.cwd, ['diff', '--name-only', '--no-renames', '-z', ...args], 'git diff failed')).split('\0').filter(Boolean);
    if (open) {
      const ops = (await g.inProgress(this.cwd)).filter((n) => n !== 'MERGE_HEAD');
      if (ops.length) throw new Stop(`the original folder is in the middle of a git operation (${ops.join(', ')}) besides the temporary merge: finish or abort it yourself, then run this again`);
      const foreign = (await names(['--cached', 'HEAD'])).filter((f) => !held.files.includes(f));
      if (foreign.length) throw new Stop(`files the temporary merge of ${task} did not bring are staged in the original folder, so it is not undone: unstage them (\`git restore --staged\`), then run this again`, foreign);
      // 에디터가 다시 저장한 merge 파일은 되돌리면 잃는다: 사람이 정하게 멈춘다.
      const edited = (await names([])).filter((f) => held.files.includes(f));
      if (edited.length) throw new Stop(`files the temporary merge of ${task} brought were changed in the original folder (an editor may have saved them), and undoing the merge would lose that: undo those changes, then run this again`, edited);
      const r = await g.git(this.cwd, ['merge', '--abort']);
      if (r.code !== 0) throw new Stop(`git merge --abort failed in the original folder: ${g.said(r)}`, (await names([])).filter((f) => held.files.includes(f)));
    }
    const staged = await names(['--cached', 'HEAD']);
    if (staged.length) throw new Stop(`the original folder has staged changes after the temporary merge of ${task} was undone: unstage them (\`git restore --staged\`), then run this again`, staged);
    const after = snapshot(this.cwd, await g.changes(this.cwd));
    const differ = [...new Set([...Object.keys(held.snapshot ?? {}), ...Object.keys(after)])].filter((f) => after[f] !== held.snapshot?.[f]);
    rec.trial = null;
    this.save();
    const notice = differ.length ? `files that appeared or changed in the original folder outside the temporary merge of ${task} are left as they are (an editor may have made them); they may need to be committed or put aside before the end merge` : null;
    return this.line('reverted', { files: differ, notice });
  }

  async sync() {
    const t = await this.entry();
    if (!t) return this.line('original');
    const { rec, g, task } = this;
    if (t.state === 'committed') return this.line('committed', { commit: t.branchCommit });
    if (t.state === 'synced') return this.line('synced', { commit: rec.merges.find((m) => m.task === task)?.commit ?? null });
    // 새 흐름의 열린 부분은 머지하지 않고 브랜치에 커밋한다.
    if (t.state !== 'merged' && t.state !== 'nothing') throw new Stop(`${task} is not merged yet (${t.state}): run \`${this.isPart && t.state === 'open' ? 'commit' : 'merge'} ${task}\` first`);
    if (await g.commitOf(this.cwd, 'MERGE_HEAD')) throw new Stop('the merge is still open in the original folder: the commit stage has not committed it');
    await this.originalReady();
    await this.worktreeReady();
    let commit = null;
    if (t.state === 'merged') {
      commit = await g.findMerge(this.cwd, t.base, t.branchCommit);
      if (!commit) throw new Stop(`no merge commit with the parents ${short(t.base)} and ${short(t.branchCommit)} was found on ${rec.startBranch}: the merge was undone or committed another way. The work is still on the branch ${rec.branch}; run \`merge ${task}\` to merge it again`);
    }
    await this.worktreeClean();
    await g.must(this.wt, ['merge', '--ff-only', commit ?? `refs/heads/${rec.startBranch}`], `the branch ${rec.branch} cannot be fast-forwarded`);
    if (commit) rec.merges.push({ task, commit, base: t.base, branchCommit: t.branchCommit });
    t.state = 'synced';
    this.save();
    return this.line('synced', { commit });
  }

  /** Puts the worktree back on its branch after an earlier version's collapse that stopped halfway; an error text, or null. */
  async backToBranch() {
    const { rec, g } = this;
    if ((await g.branchOf(this.wt)) === rec.branch) return null;
    if (await g.commitOf(this.wt, 'MERGE_HEAD')) await g.git(this.wt, ['merge', '--abort']);
    const r = await g.git(this.wt, ['switch', rec.branch]);
    return r.code === 0 ? null : g.said(r);
  }

  async close() {
    if (!this.rec) await this.decide();
    const { rec, g } = this;
    const closed = () => {
      rec.closed ??= this.now();
      this.save();
      return this.line('closed');
    };
    if (rec.closed || !rec.created) return closed();
    await this.undoFinish();
    const open = Object.entries(rec.tasks).find(([, t]) => t.mode === 'worktree' && t.state !== 'synced' && t.state !== 'committed');
    if (open) return this.line('left', { notice: `${open[0]} is not finished (${open[1].state}), so the worktree and its branch stay` });
    // 브랜치에만 커밋된 부분은 끝 머지가 원래 폴더에 커밋하기 전까지 브랜치에만 있다.
    const committed = Object.entries(rec.tasks).filter(([, t]) => t.mode === 'worktree' && t.state === 'committed').map(([name]) => name);
    if (committed.length && rec.tasks[this.owner]?.state !== 'synced') return this.line('left', { notice: `${committed.join(', ')} ${committed.length > 1 ? 'are' : 'is'} committed on the branch ${rec.branch} only, and the merge of ${this.owner} is not committed yet, so the worktree and its branch stay` });
    const listed = async () => (await g.must(this.cwd, ['worktree', 'list', '--porcelain'], 'git worktree list failed')).split(/\r?\n/).some((l) => l.startsWith('worktree ') && sameFolder(l.slice(9), this.wt));
    if (!existsSync(this.wt)) await g.git(this.cwd, ['worktree', 'prune']);
    else if (await listed()) {
      const r = await g.git(this.cwd, ['worktree', 'remove', this.wt]);
      // 잠긴 파일 때문에 폴더만 남고 git 에서는 빠졌으면 브랜치 정리는 이어 간다.
      if (r.code !== 0 && (await listed())) return this.line('left', { notice: `the worktree could not be removed: ${g.said(r)}` });
    }
    if (await g.commitOf(this.cwd, `refs/heads/${rec.branch}`)) {
      const r = await g.git(this.cwd, ['branch', '-d', rec.branch]);
      if (r.code !== 0) return this.line('left', { notice: `the worktree is removed, but its branch is not: ${g.said(r)}` });
    }
    const done = closed();
    return existsSync(this.wt) ? { ...done, state: 'left', notice: `git no longer knows the worktree, but files of it could not be deleted (a program may hold them): delete the folder ${this.wt} by hand` } : done;
  }
}

/**
 * Takes the files out of the index that the open merge did not bring (the user staged them, or a commit stage that was
 * blocked did): the commit stage may not unstage and stages the task's own again. {note} names them; {error} when the staged
 * text of one differs from its file, since unstaging would lose it.
 */
async function unstageForeign(g, cwd, t) {
  const names = async (args) => (await g.must(cwd, ['diff', '--name-only', '--no-renames', '-z', ...args], 'git diff failed')).split('\0').filter(Boolean);
  const merged = (await g.must(cwd, ['merge-tree', '--write-tree', t.base, t.branchCommit], 'git merge-tree failed')).split(/\r?\n/)[0];
  const ours = new Set(await names([t.base, merged]));
  const foreign = (await names(['--cached', 'HEAD'])).filter((f) => !ours.has(f));
  if (!foreign.length) return { note: null };
  const differs = new Set(await names([]));
  const lost = foreign.filter((f) => differs.has(f));
  if (lost.length) return { error: `--worktree: files the merge did not bring are staged in the original folder, and their staged text differs from the file: ${lost.join(', ')}. They would go into the merge commit; commit or unstage them after looking at both texts, then run this again` };
  await g.must(cwd, ['restore', '--staged', '--', ...foreign], 'git restore --staged failed');
  return { note: `unstaged before the merge commit, their content is unchanged: ${foreign.join(', ')}` };
}

/**
 * What a relay stage started with --worktree works on: {worktree, branch (plan stage), merge, inWorktree, parts, note
 * (commit stage)} or {error}. The plan stage of a part reads the open worktree (`inWorktree`) and its `branch`; the whole
 * task is planned in the original folder. The do stage (no fix) works in the open worktree (`inWorktree`). A part of the
 * new way is checked and fixed in the worktree while it is open (`inWorktree`); `worktree.mjs commit <part>` commits it, never a commit stage. Otherwise
 * the check stage, `do --fix` and the commit stage need this task's merge, open or already committed (`merge`: whether it
 * is open); for the owner of parts that is the one merge of all of them (`parts`). The last push (commit with push) needs
 * only the record.
 */
export async function stageWorktree(cwd, task, { stage, fix = false, push = false, env = process.env, gitMs = GIT_MS }) {
  const who = taskOwner(cwd, task);
  if (who.error) return { error: who.error };
  if (stage === 'plan' && who.owner === task) return { error: `--worktree: the plan stage takes a part only; the whole task ${task} is planned in the original folder, so start its plan stage without --worktree` };
  const rec = readWorktree(path.join(cwd, '.am', who.owner));
  if (!rec) return { error: `--worktree: no .am/${who.owner}/${WORKTREE_FILE}; run worktree.mjs open ${task} first` };
  if (rec.trial) return { error: `--worktree: the temporary merge of ${rec.trial.task} is open in the original folder; run worktree.mjs untrial ${rec.trial.task} first` };
  if (stage === 'commit' && push) return { worktree: null, merge: false };
  const t = rec.tasks?.[task];
  const isPart = who.owner !== task;
  const end = !isPart && Object.entries(rec.tasks ?? {}).some(([name, x]) => name !== task && x?.mode === 'worktree');
  if (end && !t && rec.mode === 'worktree') return { error: `--worktree: the parts of ${task} are not merged into the original folder yet; run worktree.mjs merge ${task} first` };
  // 아직 열지 않은 부분을 --worktree 없이 계획하면 앞 부분이 없는 옛 코드를 보게 되므로 open 을 먼저 시킨다.
  if (stage === 'plan' && rec.mode === 'worktree' && !t) return { error: `--worktree: ${task} has no worktree yet; run worktree.mjs open ${task} first` };
  if (rec.mode !== 'worktree' || t?.mode !== 'worktree') return { error: `--worktree: ${task} is not implemented in a worktree, so start its stages without --worktree` };
  const gone = () => !existsSync(path.join(rec.worktree, '.git'));
  if (stage === 'plan' || (stage === 'do' && !fix)) {
    if (t.state !== 'open') return { error: `--worktree: the implementation of ${task} is already ${t.state === 'committed' ? 'committed on the branch' : 'merged'} (${t.state})` };
    if (gone()) return { error: `--worktree: the worktree ${rec.worktree} is gone` };
    return { worktree: rec.worktree, ...(stage === 'plan' ? { branch: rec.branch } : {}), merge: false, inWorktree: true };
  }
  if (isPart && (t.state === 'open' || t.state === 'committed')) {
    if (stage === 'commit') return { error: `--worktree: a part is committed with worktree.mjs commit ${task}, not by a commit stage` };
    if (t.state === 'committed') return { error: `--worktree: ${task} is already committed on the branch ${rec.branch}, so it is not checked or fixed again` };
    if (gone()) return { error: `--worktree: the worktree ${rec.worktree} is gone` };
    return { worktree: rec.worktree, merge: false, inWorktree: true };
  }
  const r = await mergedStage(cwd, task, t, rec, { stage, env, gitMs });
  return end && !r.error ? { ...r, parts: true } : r;
}

/** The check stage, `do --fix` or the commit stage of a task whose merge is open or committed in the original folder. */
async function mergedStage(cwd, task, t, rec, { stage, env, gitMs }) {
  if (t.state === 'nothing' || t.state === 'synced') return { worktree: rec.worktree, merge: false };
  if (t.state !== 'merged') return { error: `--worktree: ${task} is not merged into the original folder (${t.state}); run worktree.mjs merge ${task} first` };
  const g = gitTools({ env, gitMs });
  if ((await g.commitOf(cwd, 'MERGE_HEAD')) === t.branchCommit) {
    if (stage !== 'commit') return { worktree: rec.worktree, merge: true };
    // 커밋 단계는 열린 머지에서 스테이징을 뺄 수 없으므로, 머지가 가져오지 않은 파일은 시작할 때 여기서 뺀다.
    try {
      const { note, error } = await unstageForeign(g, cwd, t);
      return error ? { error } : { worktree: rec.worktree, merge: true, note };
    } catch (err) {
      return { error: `--worktree: ${err?.message || err}` };
    }
  }
  if (await g.findMerge(cwd, t.base, t.branchCommit)) return { worktree: rec.worktree, merge: false };
  return { error: `--worktree: the merge of ${task} is no longer open in the original folder and was not committed; run worktree.mjs merge ${task} to merge it again` };
}

/**
 * Whether a merge of this owner is open in the original folder: its record holds a temporary merge (`trial`), or MERGE_HEAD
 * is the branch commit of one of its tasks. Another run's commit would conclude such a merge. A git failure throws.
 */
export async function ownMergeOpen(cwd, owner, { env = process.env, gitMs = GIT_MS } = {}) {
  const rec = readWorktree(path.join(cwd, '.am', owner));
  if (!rec) return false;
  if (rec.trial) return true;
  const g = gitTools({ env, gitMs });
  const r = await g.git(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD^{commit}']);
  // --quiet 의 1 은 열린 머지가 없다는 뜻이고, 그 밖의 코드는 git 실패다.
  if (r.code === 1) return false;
  if (r.code !== 0) throw new Stop(`git rev-parse failed: ${g.said(r)}`);
  return Object.values(rec.tasks ?? {}).some((t) => t?.branchCommit === r.stdout.trim());
}

/**
 * The original folder's state before a Codex stage (agent-stage.mjs rules): {head, mergeHead, snapshot, saved}. `head` is the
 * HEAD commit (null without one), read before the snapshot; `mergeHead` is the open merge's MERGE_HEAD or null; `snapshot` is
 * {path: "<status> <sha256>"} of its uncommitted changes (a rename is both paths); `saved` is, only while a merge is
 * open, a commit object on no branch of HEAD plus every change of the folder (a temporary index; HEAD when nothing
 * differs), else null. A git failure throws.
 */
export async function originalState(cwd, { stage, task, env = process.env, gitMs = GIT_MS }) {
  const g = gitTools({ env, gitMs });
  // HEAD 를 먼저 읽는다: 두 읽기 사이의 사용자 커밋이 settleState 에서 커밋된 경로로 잡히게.
  // 커밋이 없을 때(1)만 null 이다: git 실패를 null 로 적으면 settleState 가 커밋 비교를 조용히 건너뛴다.
  const at = await g.git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (at.code !== 0 && at.code !== 1) throw new Stop(`git rev-parse failed: ${g.said(at)}`);
  const start = at.code === 0 ? at.stdout.trim() : null;
  const mergeHead = await g.commitOf(cwd, 'MERGE_HEAD');
  const snap = snapshot(cwd, await g.changes(cwd, { renames: false }));
  if (!mergeHead) return { head: start, mergeHead: null, snapshot: snap, saved: null };
  // 열린 머지의 작업을 실제 인덱스에 손대지 않고 보관 커밋으로 남긴다(trialCommit 과 같은 임시 인덱스 방식).
  const index = path.resolve(cwd, await g.must(cwd, ['rev-parse', '--git-path', 'am-stage-index'], 'git rev-parse failed'));
  const extra = { GIT_INDEX_FILE: index };
  try {
    await g.must(cwd, ['read-tree', 'HEAD'], 'git read-tree failed in the original folder', extra);
    await g.must(cwd, ['add', '-A'], 'git add failed in the original folder', extra);
    const tree = await g.must(cwd, ['write-tree'], 'git write-tree failed in the original folder', extra);
    const head = await g.must(cwd, ['rev-parse', 'HEAD'], 'git rev-parse failed');
    if (tree === (await g.must(cwd, ['rev-parse', 'HEAD^{tree}'], 'git rev-parse failed'))) return { head: start, mergeHead, snapshot: snap, saved: head };
    const saved = await g.must(cwd, ['commit-tree', tree, '-p', head, '-m', `am-auto: the original folder before the ${stage} stage of ${task}`], 'the saving commit could not be made in the original folder');
    return { head: start, mergeHead, snapshot: snap, saved };
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/** Paths for one line of text: the first 20, then how many more. */
const someOf = (files) => `${files.slice(0, 20).join(', ')}${files.length > 20 ? ` and ${files.length - 20} more` : ''}`;

/**
 * What changed outside .am/ in the original folder during a stage that works in the worktree only: {files, reasons, notice, lost}.
 * `files` are the paths that differ from the snapshot plus those committed since the recorded HEAD (a record without
 * `head` skips that). A path the task's plan.md or do-result.md names (every path when plan.md cannot be read or is empty)
 * is a reason, and so is a HEAD that does not follow the recorded one; other paths are only the `notice`. After a plan
 * stage that left no plan.md the plan of `owner`, the whole task, is judged by instead. `lost` tells of
 * recorded changes that are gone, not committed and of other content, as the user's work may have been reverted.
 */
async function strayChanges(g, cwd, task, owner, record, { was, differ, gone }) {
  const reasons = [];
  let committed = [];
  if (record.head) {
    const head = await g.commitOf(cwd, 'HEAD');
    if (!head || !(await g.ancestor(cwd, record.head, head))) reasons.push(`HEAD of the original folder was ${record.head} before the ${record.stage} stage and is ${head ?? 'no commit'} now, which does not follow it (a reset, an amended commit or another branch)`);
    if (head) committed = (await g.must(cwd, ['diff', '--name-only', '--no-renames', '-z', record.head, head], 'git diff failed')).split('\0').filter((f) => f && !f.startsWith('.am/'));
  }
  const files = [...new Set([...differ, ...committed])].sort();
  const during = `appeared, changed or vanished during the ${record.stage} stage, which works in the worktree only`;
  const textOf = (slug, name) => readText(path.join(cwd, '.am', slug, name));
  // 계획을 쓰지 못하고 끝난 계획 단계는 전체 계획으로 판정한다.
  const from = record.stage === 'plan' && !textOf(task, 'plan.md').trim() ? owner : task;
  const plan = textOf(from, 'plan.md');
  if (files.length && !plan.trim()) reasons.push(`files of the original folder outside .am/ ${during}, and .am/${from}/plan.md cannot be read or is empty, so whether they are this task's is unknown`);
  else {
    const text = `${plan}\n${textOf(task, 'do-result.md')}`.replaceAll('\\', '/');
    const named = files.filter((f) => namesPath(text, f));
    if (named.length) reasons.push(`files of the original folder outside .am/ that ${from === task ? "this task's plan.md or do-result.md" : `the whole task's plan .am/${from}/plan.md`} names ${during}: ${named.join(', ')}`);
  }
  // 내용이 그대로면 (새로 무시된 파일 등) 되돌려진 것이 아니다.
  const undone = gone.filter((f) => !committed.includes(f) && fileHash(path.join(cwd, f)) !== was[f].split(' ').pop());
  const lost = undone.length ? `uncommitted changes from before the stage are gone without a commit, so the user's work may have been reverted: ${someOf(undone)}` : null;
  return { files, reasons, notice: files.length ? `files of the original folder outside .am/ that this task does not name ${during}: ${someOf(files)}` : null, lost };
}

/**
 * After a Codex stage (agent-stage.mjs settle): whether the original folder is still as the record of agent-stage.mjs rules
 * (codex-stage.json) left it, {ok, reason, files, notice}. A stage in the worktree must not change files of this task outside
 * .am/ (strayChanges; other files are a `notice`); an open merge must still be open, or concluded by the commit stage
 * (HEAD's parents exactly two, the second the recorded MERGE_HEAD). When not ok, `files` names the paths outside .am/ whose
 * status or content differs from the record, for a stage in the worktree also those committed since, and `notice` is null.
 * Reads only; a git failure throws.
 */
export async function settleState(cwd, task, record, { env = process.env, gitMs = GIT_MS } = {}) {
  const g = gitTools({ env, gitMs });
  const reasons = [];
  const who = taskOwner(cwd, task);
  const held = who.error ? null : readWorktree(path.join(cwd, '.am', who.owner))?.trial;
  if (held) reasons.push(`the temporary merge of ${held.task} is open in the original folder: run worktree.mjs untrial ${held.task} first, then settle again`);
  // .am/ 는 단계가 쓰는 곳이라 비교에서 뺀다.
  const outside = (snap) => Object.fromEntries(Object.entries(snap ?? {}).filter(([f]) => !f.startsWith('.am/')));
  // 변경 목록을 HEAD 보다 먼저 읽는다: 두 읽기 사이의 사용자 커밋을 "사라짐" 으로 보지 않게.
  const now = outside(snapshot(cwd, await g.changes(cwd, { renames: false })));
  const was = outside(record.snapshot);
  let files = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((f) => now[f] !== was[f]).sort();
  let notice = null;
  let undone = null;
  if (record.inWorktree === true) {
    const stray = await strayChanges(g, cwd, task, who.owner ?? task, record, { was, differ: files, gone: Object.keys(was).filter((f) => !(f in now)) });
    ({ files, notice, lost: undone } = stray);
    reasons.push(...stray.reasons);
  }
  if (record.mergeHead) {
    const open = await g.commitOf(cwd, 'MERGE_HEAD');
    let lost = null;
    if (!open) {
      // 커밋 단계가 머지를 끝냈으면 HEAD 가 그 머지 커밋이다.
      const parents = record.stage === 'commit' ? (await g.must(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'], 'git rev-list failed')).split(' ').slice(1) : [];
      if (!(parents.length === 2 && parents[1] === record.mergeHead)) lost = `the merge of ${short(record.mergeHead)} that was open before the ${record.stage} stage is gone`;
    } else if (open !== record.mergeHead) lost = `the merge of ${short(record.mergeHead)} that was open before the ${record.stage} stage was replaced by ${short(open)}`;
    if (lost) reasons.push(record.saved ? `${lost}; the commit ${record.saved} holds the original folder from before the stage` : lost);
  }
  const text = (parts) => [...parts, undone].filter(Boolean).join('; ') || null;
  return reasons.length ? { ok: false, reason: text(reasons), files, notice: null } : { ok: true, reason: null, files: [], notice: text([notice]) };
}

/** Runs one command. Returns the exit code. */
export async function main(argv, { cwd = process.cwd(), env = process.env, out = process.stdout, err = process.stderr, now = Date.now, alive = pidAlive, gitMs = GIT_MS } = {}) {
  const [command, task, ...rest] = argv;
  if (!COMMANDS.includes(command) || !SLUG.test(task || '') || rest.length) {
    err.write(USAGE);
    return 1;
  }
  const print = (fields) => {
    out.write(`${JSON.stringify(Object.fromEntries(KEYS.map((k) => [k, fields[k] ?? (k === 'files' ? [] : null)])))}\n`);
    return 0;
  };
  const stopped = (error, files = []) => print({ state: 'stopped', files, error });
  const who = taskOwner(cwd, task);
  if (who.error) return stopped(who.error);
  if (command === 'close' && who.owner !== task) return stopped(`${command} takes the whole task's slug ${who.owner}, not a part`);
  if (command === 'commit' && who.owner === task) return stopped(`commit takes a part's slug, not the whole task's ${task}: the whole task is merged with \`merge ${task}\` and committed by its commit stage`);
  if (TRIAL.includes(command) && who.owner === task) return stopped(`${command} takes a part's slug, not the whole task's ${task}: the whole task is checked in the original folder after \`merge ${task}\``);
  if (!existsSync(path.join(cwd, '.am', who.owner, 'plan.md'))) return stopped(`no .am/${who.owner}/plan.md`);
  try {
    ensureIgnored(cwd);
  } catch {
    // .gitignore 를 못 만들어도 멈추지 않는다 (agent-stage.mjs 와 같다).
  }
  const lock = takeLock(path.join(cwd, '.am', LOCK), { now, alive });
  if (!lock || lock.busy !== undefined) return stopped(`another worktree.mjs runs in this repository (pid ${lock?.busy ?? '?'}): run this again when it has ended`);
  const run = new Run({ cwd, env, now, gitMs, ...who });
  try {
    const top = await run.g.git(cwd, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) throw new Stop(`this folder is not a git repository: ${run.g.said(top)}`);
    if (!sameFolder(top.stdout.trim(), cwd)) throw new Stop(`run this from the repository root ${top.stdout.trim()}`);
    run.checkFolder();
    // 임시 merge 가 원래 폴더에 열린 동안에는 git 을 움직이는 다른 명령을 하지 않는다.
    if (command !== 'decide' && !TRIAL.includes(command) && run.rec?.trial) throw new Stop(`the temporary merge of ${run.rec.trial.task} is open in the original folder: run \`untrial ${run.rec.trial.task}\` first, then run this again`);
    let fields;
    if (command === 'decide') {
      await run.decide();
      fields = run.line('decided', { notice: run.rec.reason });
    } else fields = await run[command]();
    if (run.rec?.error) {
      run.rec.error = null;
      run.save();
    }
    return print(fields);
  } catch (e) {
    const text = String(e?.message || e);
    // 띄운 세션에서 멈춰도 부른 쪽이 이유를 읽을 수 있게 기록에 남긴다.
    if (run.rec) {
      run.rec.error = { command, task, text, t: now() };
      try {
        run.save();
      } catch {
        // 결과 줄에는 이유가 나간다.
      }
    }
    return stopped(text, e?.files);
  } finally {
    lock.release();
  }
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
