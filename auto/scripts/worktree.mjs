// The git work of am-auto:relay's implementation worktree (the relay of Claude Code and of Codex both use it).
// The worktree is <repository root>/.claude/worktrees/<owner> on the branch feat/<owner> (a record made by an earlier version
// keeps its own `branch`, <owner>); <owner> is the task's slug, for a part <owner>-p<k> the parent's. A task of one
// implementation run is implemented there only, and `merge` brings it into the folder relay runs in (the original folder)
// and commits it there at once, before its check: by a fast-forward, or by a merge commit when that branch moved meanwhile.
// What its check and fixes change is committed by its commit stage. A part is implemented,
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
//                   merges the branch into the original folder: for a task of one implementation run with git's own choice of
//                   a fast-forward or a merge commit (the repository's merge.ff is followed; a branch that holds a merge is
//                   never fast-forwarded), whose message is that of its one commit, or branch-message.txt when it has
//                   several (mergeMessage), with the reasons of resolved conflicts, writing its commits into
//                   .am/<task>/commits.md (run again it writes only the missing ones); when a git hook refuses that merge
//                   commit the merge stays open, and run again it goes on with it. When that task's recorded work is no
//                   longer on the branch, it is merged again only if HEAD is at `base` or before it (undone). With a commit
//                   after `base` it may have been rewritten (amend, rebase), so it stops; `merge <task> --again`, for the
//                   user's own choice only, puts the record back to open and merges it again. For the owner of parts without a commit.
//                   At a conflict it stops with the command that takes the start branch in (catchUp): a rebase when the
//                   branch is only the one commit this script made (`made`), else a merge. Once the conflicts are resolved
//                   and staged, merge run again makes that commit, with the reason the resolver wrote into
//                   .am/<task>/conflict-note.txt (`none`: nothing to judge; missing: it stops), and finishes the rebase.
//                   Work that was dropped on the way stops it instead of ending as nothing. For the owner of parts that are
//                   all committed it is the one merge of the whole branch; it stops at uncommitted changes of the original
//                   folder in files the branch changes. A part of the new way is not merged on its own.
//   commit <part>   Commits what the part's do and fix stages left in the worktree on the branch, with the message file as
//                   merge takes it: committed, or nothing when the branch did not move. A part merged the earlier way
//                   prints merged: its commit stage concludes it.
//   sync <task>     After the commit stage: finds the merge commit by its two parents (for a task of one implementation run
//                   also the fast-forwarded branch commit), records it and fast-forwards the branch. When that commit's
//                   message is an automatic one (autoMessage of stage.mjs), `notice` says so, also when it runs again; the
//                   commit is looked for again when it was amended since. The last push (stageWorktree with push) stops on it.
//                   It stops while this task's own merge is still open; another task's open merge does not matter.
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
// Waiting: one command runs at a time (.am/.worktree.lock; every command tries for it again for up to LOCK_WAIT_MS). open
// when it makes the worktree or fast-forwards it to the original folder's HEAD, merge unless this task's merge is open or
// committed already, and trial unless it is open already need the original folder. Once the branch, other git operations
// than a merge and what is done in the worktree are through (merge's branch commit, so a slow git hook does not hold the
// folder), they look under the start lock .am/.admission.lock whether another run uses the folder or comes first (otherRuns
// of stage.mjs, `place` folder). When none does, the record's `folder` mark takes the folder before that lock is given back,
// and everything about the original folder is read after it. Otherwise both locks are given back and the command runs again
// from the start after a pause (POLL_MS), until TURN_WAIT_MS from the start of the call: then it prints wait, also when its
// turn came only after that time, and the caller runs the same command again. A merge whose task shows no activity is
// stopped instead, and so is a lock file (.worktree.lock or the start lock) a live pid has held for longer than
// AGENT_STALE_MS, which is never taken away; neither is before the end of the wait. A task whose work is committed there and
// not synced yet (`landed`) holds the folder too, but only while it shows activity within AGENT_STALE_MS: a quiet one is
// passed by, not stopped at. The last push (stageWorktree with push) stops while the branch holds such a commit of another
// task that is not on the upstream yet, quiet or not. While it waits
// it writes `note` lines to .am/<task>/progress.jsonl as agent-stage.mjs start does (stage wait or wait-merge, place
// folder), again only when the stage changes, and a note with the stage turn when its turn came while such a line is open;
// only when the owner has a progress.jsonl or the task's dispatch.json is claimed (never for a Codex run).
// A call is to end within LIMIT_MS: each git call gets the time left, at least GIT_MIN_MS and at most GIT_MS.
// The export originalState gives agent-stage.mjs rules (Codex) the original folder's HEAD, MERGE_HEAD, changes and saving
// commit; settleState gives agent-stage.mjs settle whether what changed there since that record concerns the task (a merge
// the commit stage concluded stays concluded when another task then opened or committed its own); and
// ownMergeOpen tells rules whether a merge of this task is open there, so that it does not wait for another run.
// Each prints one JSON line {state, mode, worktree, branch, commit, files, notice, error}; state is decided, open, merged,
// nothing, original, committed, synced, closed, left, trial, reverted, wait with the reason in `notice` (every other key
// null or empty; the record's `error` is left as it is), or stopped with `error`. A command run again goes on
// from the record. Nothing here resolves a conflict, aborts a merge in the original folder other than its own temporary
// merge, forces, pushes or skips a git hook.
// The am gate is a Claude Code hook, so it does not run on the commits made here: the check stage and the commit that
// concludes the merge run it.
// The record .am/<owner>/worktree.json: {slug, mode, reason, original, worktree, branch, startBranch, created, op,
// tasks: {<task>: {mode, state: open|merging|merged|nothing|committed|synced, branchCommit, base, landed: {commit, t} once
// the merge of a task of one implementation run is committed by `merge` (commit: the merge commit, or the branch commit after a
// fast-forward; absent for an open merge), made: the one commit this script made for such a task (also after its rebase),
// notes: [the reasons of resolved conflicts], asked: while a conflict note is asked for and not taken yet, the branch commit then, or true; dropped: the commit a stop said
// would be lost, so that a reason written after it lets it go}}, merges: [{task, commit, base, branchCommit}], before: [tasks a closed record of this slug implemented in a worktree], closed, error: {command,
// task, text, t}, trial: {task, commit, head, branch, files, snapshot: {<path>: "<status> <sha256>"}, t} while a temporary
// merge is open, else null or absent, folder: {command, task, pid, t} from the moment open, merge or trial of that process
// got its turn until it ends in any way (an opened merge then holds the folder by its MERGE_HEAD), else null or absent
// (read by folderHolder of stage.mjs)}. A part's `base` is the branch's commit when it opened. `op` names a git step under way; an `op` named
// finish, left by an earlier version that stopped halfway, is undone by merge and close.
// Exit codes: 0 one JSON line printed (failures too), 1 bad arguments.
// Node only, no dependencies.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { submoduleDir, submodulePaths } from '../hooks/stage-guard.mjs';
import { NO_TRACK, partOwner } from './agent-stage.mjs';
import { appendEvent, pidAlive, readFrom } from './progress.mjs';
import { AGENT_STALE_MS, BRANCH_MESSAGE, GRACE_MS, POLL_MS, RECORD_SETTLE_MS, RESULT_RENAME_WAITS_MS, WORKTREE_FILE, ensureIgnored, exec, folderWaitOpen, otherRuns, readDispatch, readWorktree, sameFolder, autoMessage, spacedMessage, withNote, staleStartLock, takeLock, worktreeRecords } from './stage.mjs';

const USAGE = `usage: node worktree.mjs decide <slug|part>
       node worktree.mjs open <slug|part>
       node worktree.mjs merge <slug|part> [--again]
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
// 충돌을 푼 쪽이 무엇을 왜 골랐는지 적는 파일(판단이 필요 없었으면 `none`), 스크립트가 머지·rebase 커밋에 쓰는 메시지 파일.
export const CONFLICT_NOTE = 'conflict-note.txt';
const MERGE_MESSAGE = 'merge-message.txt';
const LOCK = '.worktree.lock';
// 단계를 시작하는 쪽(agent-stage.mjs)과 함께 쓰는 시작 잠금.
const START_LOCK = '.admission.lock';
// git 명령 하나의 제한 시간: 호출한 쪽 Bash 의 10분 안에 끝나야 한다 (저장소의 git 훅이 오래 걸릴 수 있다).
export const GIT_MS = 8 * 60000;
// 명령 하나가 도는 시간의 한도: 셸의 10분 제한이 git 도중에 스크립트를 죽이기 전에 git 을 먼저 멈춘다. 그래도 git 호출마다 GIT_MIN_MS 는 준다.
export const LIMIT_MS = 9 * 60000;
const GIT_MIN_MS = 10000;
// 명령이 시작된 때부터 원래 폴더의 차례를 기다리는 시간, 그중 다른 worktree.mjs 의 잠금을 이어서 기다리는 시간.
export const TURN_WAIT_MS = 5 * 60000;
export const LOCK_WAIT_MS = 60000;
const LOCK_POLL_MS = 1000;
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

// 원래 폴더를 쓸 차례가 아니다: main 이 잠금을 놓고 기다렸다가 명령을 처음부터 다시 한다. stale: 기다려도 풀리지 않는 이유.
class NotYet extends Error {
  constructor(text, { stale = null, held = false } = {}) {
    super(text);
    Object.assign(this, { stale, held });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Gives a lock back, trying again while Windows refuses to delete the file; false when it is still there. */
async function letGo(lock) {
  for (const ms of [0, ...RESULT_RENAME_WAITS_MS]) {
    if (ms) await sleep(ms);
    lock.release();
    if (lock.owns() !== 'yes') return true;
  }
  return false;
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

/** The git calls of one run, and what they say about a folder. `until` (ms) is when the whole run should end: a call gets the time left, at most gitMs. */
function gitTools({ env, gitMs, until = Infinity }) {
  const clean = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
  for (const k of GIT_VARS) delete clean[k];
  // NO_TRACK: git 이 남긴 백그라운드 정리(gc)를 exec 가 멈추지 않게 한다.
  // extra: 그 호출에만 덧붙이는 변수 (임시 merge 의 GIT_INDEX_FILE).
  const git = async (dir, args, extra) => {
    const timeoutMs = Math.min(gitMs, Math.max(GIT_MIN_MS, until - Date.now()));
    return { ...(await exec('git', args, { cwd: dir, env: extra ? { ...clean, ...extra } : clean, timeoutMs, track: NO_TRACK })), timeoutMs };
  };
  const said = (r) => (r.spawnError ? r.spawnError : r.timedOut ? `git did not end within ${Math.round(r.timeoutMs / 1000)} seconds` : `${r.stderr.trim()}\n${r.stdout.trim()}`.trim().slice(-1500) || `git ended with code ${r.code}`);
  const must = async (dir, args, what, extra) => {
    const r = await git(dir, args, extra);
    if (r.code !== 0) throw new Stop(`${what}: ${said(r)}`);
    return r.stdout.trim();
  };
  const ok = async (dir, args) => (await git(dir, args)).code === 0;
  /** What `git log` prints for a fixed format, whatever the user's log.showSignature and i18n.logOutputEncoding say: it goes into new commits. */
  const log = (dir, args) => must(dir, ['log', '--no-show-signature', '--encoding=UTF-8', ...args], 'git log failed');
  const messageOf = (dir, commit) => log(dir, ['-1', '--format=%B', commit]);
  /** Name, mail and date of a commit's author, which stay through a rebase and an amend; null when the commit is gone. */
  const authorOf = async (dir, commit) => ((await commitOf(dir, commit)) ? (await log(dir, ['-1', '--date=raw', '--format=%an%n%ae%n%ad', commit])).split(/\r?\n/) : null);
  const sameAuthor = async (dir, a, b) => {
    const [one, two] = [await authorOf(dir, a), await authorOf(dir, b)];
    return one !== null && two !== null && one.join('\n') === two.join('\n');
  };
  /** Whether the repository lets this branch only be fast-forwarded (merge.ff, or its own mergeOptions). */
  const ffOnly = async (dir, branch) => {
    const config = async (key) => (await git(dir, ['config', '--get', key])).stdout.trim();
    return (await config('merge.ff')) === 'only' || (await config(`branch.${branch}.mergeOptions`)).split(/\s+/).includes('--ff-only');
  };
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
  /**
   * The commit that brought `tip` into HEAD after `base` (a task of one implementation run): the merge commit with exactly
   * the parents [base, tip], else `tip` itself when it was fast-forwarded, else null. All of base..HEAD counts, not only the
   * first-parent line: another task that resolved a conflict and was fast-forwarded puts this one on its second parent's side.
   */
  const landedCommit = async (dir, base, tip) => {
    if (!base || !tip) return null;
    const r = await git(dir, ['rev-list', '--parents', `${base}..HEAD`]);
    if (r.code !== 0) return null;
    const rows = r.stdout.trim().split(/\r?\n/).map((l) => l.split(' '));
    const merge = rows.find((l) => l.length === 3 && l[1] === base && l[2] === tip);
    if (merge) return merge[0];
    return rows.some((l) => l[0] === tip) && (await ancestor(dir, base, tip)) ? tip : null;
  };
  return { git, said, must, ok, log, messageOf, authorOf, sameAuthor, ffOnly, commitOf, branchOf, changes, inProgress, ancestor, findMerge, landedCommit };
}

/** One command's work on the owner's record. */
class Run {
  /** `clock`: what lasts over the tries of one command (see main). */
  constructor({ cwd, env, now, alive, gitMs, rename, command, again = false, clock, graceMs, agentStaleMs, task, owner }) {
    Object.assign(this, { cwd, now, alive, rename, command, again, clock, graceMs, agentStaleMs, task, owner, g: gitTools({ env, gitMs, until: clock.limit }) });
    this.dir = path.join(cwd, '.am', owner);
    this.rec = readWorktree(this.dir);
  }

  save() {
    const file = path.join(this.dir, WORKTREE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.rec, null, 2)}\n`);
      // 다른 작업들이 이 파일을 자주 읽는다: 읽는 중이면 Windows 가 바꾸기를 거절하므로 조금 뒤 다시 한다.
      for (let i = 0; ; i++) {
        try {
          this.rename(tmp, file);
          break;
        } catch (err) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || i >= RESULT_RENAME_WAITS_MS.length) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RESULT_RENAME_WAITS_MS[i]);
        }
      }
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

  /** Whether this task is one implementation run: neither a part nor the owner of parts. Its merge is committed at once. */
  get single() {
    return !this.isPart && !this.hasParts;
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

  /**
   * Takes the original folder for this command, or throws NotYet. Under the start lock it looks whether another run uses the
   * folder or comes first (otherRuns); when none does it writes the record's `folder` mark, which holds the others off once
   * the lock is given back, until main removes it. The caller reads the original folder only after this.
   */
  async turn() {
    const { cwd, rec, task, owner, clock, now, alive, graceMs, agentStaleMs } = this;
    // 끊긴 지난 실행의 표시: .worktree.lock 을 쥔 동안 도는 다른 명령은 없다.
    if (rec.folder) {
      rec.folder = null;
      this.save();
    }
    const trustStale = clock.look();
    // 오래된 잠금도 빼앗지 않는다: 돌려받은 suspect 는 다시 넘기지 않고, 다 기다린 뒤의 멈춤 이유로만 쓴다.
    const lock = takeLock(path.join(cwd, '.am', START_LOCK), { now, alive, staleMs: agentStaleMs });
    if (!lock) throw new NotYet(`the start lock .am/${START_LOCK} cannot be made now`);
    if (lock.busy !== undefined) throw new NotYet(`another stage of this repository is starting (pid ${lock.busy ?? '?'})`, { stale: trustStale ? null : staleStartLock(lock, now) });
    let other;
    let late = false;
    let free;
    try {
      other = otherRuns(cwd, task, { now, alive, graceMs, agentStaleMs, trustStale, owner, place: 'folder' });
      late = Date.now() >= clock.until;
      if (!other.runs.length && !late) {
        rec.folder = { command: this.command, task, pid: process.pid, t: now() };
        this.save();
        this.news(null);
      }
    } finally {
      free = await letGo(lock);
    }
    if (other.runs.length) {
      this.news(other);
      throw new NotYet(`another run of this repository: ${other.text}`, { stale: other.stale, held: !free });
    }
    // 앞의 일(워크트리 커밋의 훅 등)이 오래 걸렸다: 지금 머지를 열면 부른 쪽의 제한 시간에 끊길 수 있다.
    if (late) throw new NotYet('its turn came too late in this call to start, and nothing in the original folder was changed', { held: !free });
  }

  /**
   * The task's wait line in its progress.jsonl (as agent-stage.mjs start writes it), once per kind; with null, that its turn
   * came, while a wait line is open (also one an earlier call left). Only for a task Claude Code runs: its owner has that
   * file, or the task is a claimed dispatch. Codex takes the file as the mark of a Claude Code task, so it is not made there.
   */
  news(other) {
    const { cwd, dir, task, clock, now, graceMs } = this;
    const own = path.join(cwd, '.am', task);
    if (!existsSync(path.join(dir, 'progress.jsonl')) && readDispatch(own)?.state !== 'claimed') return;
    if (!other) {
      if (folderWaitOpen(readFrom(path.join(own, 'progress.jsonl'), 0).events, { now, graceMs })) appendEvent(cwd, task, { ev: 'note', text: 'its turn in the repository folder came', stage: 'turn', place: 'folder' }, { now });
      return;
    }
    const stage = other.merge ? 'wait-merge' : 'wait';
    if (clock.noted === stage) return;
    clock.noted = stage;
    appendEvent(cwd, task, { ev: 'note', text: `waiting for another run of this repository to end: ${other.text}`, stage, place: 'folder' }, { now });
  }

  noStaged(changes) {
    const staged = changes.filter((c) => c.staged).map((c) => c.path);
    if (staged.length) throw new Stop('the original folder has staged changes, and git merges only with none: commit or unstage them, then run this again', staged);
  }

  /** The rebase under way in the worktree: {branch, orig, onto}, or null. */
  async rebaseState() {
    const at = (name) => this.g.must(this.wt, ['rev-parse', '--git-path', name], 'git rev-parse failed').then((p) => path.resolve(this.wt, p));
    const dir = await at('rebase-merge');
    if (!existsSync(dir)) return existsSync(await at('rebase-apply')) ? { branch: null, orig: null, onto: null } : null;
    const one = (name) => readText(path.join(dir, name)).trim();
    return { branch: one('head-name').replace(/^refs\/heads\//, ''), orig: one('orig-head'), onto: one('onto') };
  }

  /** The worktree is there and on its branch. With `own` (a task's entry) a stopped rebase of that task's own commit is fine too, and is returned. */
  async worktreeReady({ own = null } = {}) {
    if (!existsSync(path.join(this.wt, '.git'))) throw new Stop(`the worktree ${this.wt} is gone, but its branch ${this.rec.branch} may hold work: restore it with \`git worktree add -f "${this.wt}" ${this.rec.branch}\`, then run this again`);
    const branch = await this.g.branchOf(this.wt);
    if (branch === this.rec.branch) return null;
    const at = branch ? null : await this.rebaseState();
    if (at && own && at.branch === this.rec.branch && (await this.isMade(own, at.orig))) return at;
    // 여기서 브랜치를 바꾸라고 하면 rebase 중의 작업을 잃는다.
    if (at) throw new Stop(`the worktree ${this.wt} is in the middle of a rebase: when \`merge ${this.task}\` gave its command, go on with \`merge ${this.task}\`; otherwise finish it there or undo it with \`git -C "${this.wt}" rebase --abort\`, then run this again`);
    throw new Stop(`the worktree ${this.wt} is on ${branch ?? 'a detached HEAD'}, not on its branch ${this.rec.branch}: switch it back, then run this again`);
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
    // 기다려도 풀리지 않는 것은 기다리기 전에 본다.
    await this.originalReady({ merging: true });
    await this.turn();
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

  amFile(name) {
    return path.join(this.cwd, '.am', this.task, name);
  }

  /** The reason the one who resolved a conflict wrote, or '' for `none`; stops when nothing is written. `asked` lets takeNote take it. */
  note(t) {
    // git 이 커밋 메시지에서 지우는 공백을 먼저 지운다: 다르면 withNote 가 이미 든 글을 못 알아본다.
    const text = readText(this.amFile(CONFLICT_NOTE)).replace(/[ \t\r]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) throw new Stop(`the conflict is resolved in ${this.wt}, but .am/${this.task}/${CONFLICT_NOTE} is missing or empty, and nothing was merged: write there in one paragraph what was chosen and why (no list of files), or only \`none\` when no judgement was needed, then run this again`);
    if (!t.asked) {
      t.asked = true;
      this.save();
    }
    return /^none\.?$/i.test(text) ? '' : text;
  }

  /**
   * Once no catch-up with the start branch is under way any more: moves the note into the entry's `notes`, which the merge
   * into the original folder takes the reasons from. The file goes only after the record is saved, so a call cut off between
   * the commit and this finds it again. A file nobody asked for (`asked`) is an old one and is left out; the branch still at
   * the commit it was asked at means that the resolution was undone, so its reason goes too.
   */
  async takeNote(t) {
    const file = this.amFile(CONFLICT_NOTE);
    if (!t.asked || !readText(file).trim()) return;
    const gone = this.single && t.made && !(await this.g.ancestor(this.wt, t.made, 'HEAD')) && (await this.g.ancestor(this.wt, 'HEAD', `refs/heads/${this.rec.startBranch}`));
    // 작업이 통째로 빠졌는데 그렇게 하라는 답(dropped)이 없으면 이 이유는 남은 것 없는 해결의 이유다.
    if (t.asked === (await this.g.commitOf(this.wt, 'HEAD')) || (gone && t.dropped !== t.made)) {
      rmSync(file, { force: true });
      return;
    }
    const note = this.note(t);
    delete t.asked;
    if (note && !t.notes?.includes(note)) t.notes = [...(t.notes ?? []), note];
    // 작업이 빠진다는 멈춤을 본 뒤에 이유를 적었다: 뒤의 `nothing` 이 잃은 작업으로 보지 않게 한다.
    if (note && gone) t.made = null;
    this.save();
    rmSync(file, { force: true });
  }

  /** Whether `commit` is the commit this script made for the task (`made`), also rebased or amended since (author and author date stay). */
  async isMade(t, commit) {
    if (!t.made || !commit) return false;
    return commit === t.made || this.g.sameAuthor(this.wt, t.made, commit);
  }

  /** Whether the branch is exactly the one commit this script made for the task on top of `head`, so that it may be rebased. */
  async rebasable(t, head, tip) {
    if (!this.single) return false;
    const rows = (await this.g.must(this.wt, ['rev-list', '--parents', `${head}..${tip}`], 'git rev-list failed')).split(/\r?\n/).filter(Boolean);
    if (rows.length !== 1 || rows[0].split(' ').length !== 2 || !(await this.isMade(t, tip))) return false;
    t.made = tip;
    return true;
  }

  /** What to do in the worktree so that the branch holds the start branch: the text for a stop. The note of an earlier conflict goes. */
  async catchUp(t, head, tip) {
    const { rec, wt } = this;
    const rebase = await this.rebasable(t, head, tip);
    t.asked = tip;
    this.save();
    rmSync(this.amFile(CONFLICT_NOTE), { force: true });
    if (!rebase && this.single && (await this.g.ffOnly(this.cwd, rec.startBranch))) return `This repository allows only a fast-forward (merge.ff=only), and the branch does not hold only the one commit this script made, so it is not rebased for you: rebase ${rec.branch} on ${rec.startBranch} yourself in ${wt}, or change that setting, then run this again`;
    const command = rebase ? `rebase --merge --no-autostash --no-update-refs ${rec.startBranch}` : `merge --no-ff ${rec.startBranch}`;
    return `To go on, run \`git -C "${wt}" ${command}\`, resolve the conflicts there if there are any${rebase ? ` (in a rebase "ours" is ${rec.startBranch} and "theirs" is this task)` : ''}, \`git add\` each resolved file there without a commit${rebase ? ' and without `git rebase --continue` or `--skip`' : ''}, write into .am/${this.task}/${CONFLICT_NOTE} what was chosen and why (or only \`none\` when no judgement was needed), then run this again`;
  }

  /** Concludes a stopped rebase of the task's own commit whose conflicts are resolved; run again it does only what is left. */
  async finishRebase(t, at, changes) {
    const { g, wt, rec } = this;
    if ((await g.commitOf(wt, 'HEAD')) === at.onto) {
      const loose = changes.filter((c) => c.unstaged || c.untracked).map((c) => c.path);
      if (loose.length) throw new Stop(`the rebase in ${wt} has files that are not staged: \`git add\` or remove them there, then run this again`, loose);
      if (await g.ok(wt, ['diff', '--cached', '--quiet'])) {
        // 충돌을 푼 이유는 늘 적혀 있으므로, 작업을 빼도 된다는 이유는 이 멈춤 뒤에 적은 것만 받는다.
        if (t.dropped !== at.orig || !readText(this.amFile(CONFLICT_NOTE)).trim() || !this.note(t)) {
          Object.assign(t, { dropped: at.orig, asked: true });
          this.save();
          rmSync(this.amFile(CONFLICT_NOTE), { force: true });
          throw new Stop(`the conflict in ${wt} was resolved so that nothing of this task's work (${short(at.orig)}) is left: in a rebase "ours" is ${rec.startBranch} and "theirs" is this task. Resolve it again (\`git -C "${wt}" checkout -m -- <file>\` brings a conflict back); only when the work is meant to go, write the reason into .am/${this.task}/${CONFLICT_NOTE} (one written before does not count), then run this again`);
        }
        // isMade 로 알아본 커밋일 수 있다: takeNote 가 같은 커밋으로 보게 맞춘다.
        t.made = at.orig;
        this.save();
        await g.must(wt, ['rebase', '--skip'], 'the rebase could not be finished in the worktree');
        return;
      }
      const file = this.amFile(MERGE_MESSAGE);
      writeFileSync(file, withNote(await g.messageOf(wt, at.orig), this.note(t)));
      // `git rebase --continue` 는 pre-commit 훅을 돌리지 않으므로 여기서 커밋한다. 멈춘 rebase 의 git commit 은 원래 작성자를 모르므로 넘긴다(isMade 도 그것으로 알아본다).
      const [name, email, date] = await g.authorOf(wt, at.orig);
      const r = await g.git(wt, ['commit', '-F', file], { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date });
      if (r.code !== 0) {
        const way = (await g.ffOnly(this.cwd, rec.startBranch)) ? 'this repository allows only a fast-forward (merge.ff=only), so the hook or that setting has to change' : `undo the rebase with \`git -C "${wt}" rebase --abort\`, run \`git -C "${wt}" merge --no-ff ${rec.startBranch}\` instead and resolve the conflicts there`;
        throw new Stop(`the resolved commit was refused in the worktree (a git hook of the repository may have refused it): ${g.said(r)}. Put its cause right and run this again; when the hook can never pass in the middle of a rebase (it reads the branch name, for example), ${way}`);
      }
      changes = await g.changes(wt);
    }
    // 커밋은 이미 있다: 다시 커밋하지 않는다.
    this.note(t);
    if (changes.length) throw new Stop(`the resolved commit is made in ${wt}, but there are changes after it (a git hook may have left them): undo them there, or add them to that commit with \`--amend\`, then run this again`, changes.map((c) => c.path));
    await g.must(wt, ['rebase', '--continue'], 'the rebase could not be finished in the worktree');
    t.made = await g.commitOf(wt, 'HEAD');
    this.save();
  }

  /**
   * Commits what the do stage left in the worktree; nothing when it is clean (the user may have committed there). `t`: the
   * task's entry; `at`: the stopped rebase worktreeReady found.
   */
  async commitBranch(t, at = null) {
    const { g, task } = this;
    const changes = await g.changes(this.wt);
    const unmerged = changes.filter((c) => c.unmerged).map((c) => c.path);
    if (unmerged.length) throw new Stop(`files in ${this.wt} are still in conflict: resolve them there and \`git add\` each one, then run this again`, unmerged);
    if (at) {
      await this.finishRebase(t, at, changes);
      return;
    }
    const ops = await g.inProgress(this.wt);
    if (ops.some((n) => n !== 'MERGE_HEAD')) throw new Stop(`the worktree ${this.wt} is in the middle of a git operation (${ops.join(', ')}): finish it there, then run this again`);
    if (ops.length) {
      const loose = changes.filter((c) => c.unstaged).map((c) => c.path);
      if (loose.length) throw new Stop(`the merge in ${this.wt} has files that are not staged: \`git add\` or remove them there, then run this again`, loose);
      const own = readText(path.resolve(this.wt, await g.must(this.wt, ['rev-parse', '--git-path', 'MERGE_MSG'], 'git rev-parse failed')));
      // 충돌이 있었으면 git 이 MERGE_MSG 에 파일 목록을 적는다. 그 목록은 남기지 않고 이유만 남긴다.
      const note = /^\S* ?Conflicts:\s*$/m.test(own) ? this.note(t) : '';
      const file = this.amFile(MERGE_MESSAGE);
      writeFileSync(file, withNote(`${own.split(/\r?\n/).find((l) => l.trim()) ?? `Merge branch '${this.rec.startBranch}' into ${this.rec.branch}`}\n`, note));
      await g.must(this.wt, ['commit', '-F', file], 'the resolved merge could not be committed in the worktree (a git hook of the repository may have refused it)');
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
    if (this.single) {
      // 뒤에서 충돌하면 이 커밋만 rebase 한다. 차례를 기다리다 다시 시작해도 남게 바로 저장한다.
      t.made = await g.commitOf(this.wt, 'HEAD');
      this.save();
    }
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

  /**
   * For a task of one implementation run: the commit its branch landed with in the original folder, or null. When the user
   * committed there while git merged, HEAD is the merge of that commit and the tip, and `base` is put right to it; only in
   * the state merging, as later such a HEAD is another task's branch that took this work in and was fast-forwarded.
   */
  async landing(t) {
    const { g } = this;
    if (!t.base || !t.branchCommit) return null;
    if (t.state === 'merging') {
      const [, first, second, ...more] = (await g.must(this.cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'], 'git rev-list failed')).split(' ');
      // base 가 어긋난 채 두면 다음 호출이 "바뀐 파일 없음" 으로 잘못 끝난다.
      if (second === t.branchCommit && !more.length && first !== t.base) t.base = first;
    }
    return g.landedCommit(this.cwd, t.base, t.branchCommit);
  }

  /**
   * For a task of one implementation run whose recorded work `landing` did not find: undone when HEAD is at `base` or
   * before it, so it may be merged again. Any commit after `base` may be that work rewritten (amend, rebase), which a merge
   * would bring in twice: stops, unless the user chose to merge again (`--again`).
   */
  async checkUndone(t) {
    const { g, rec, task } = this;
    // merging: git 이 커밋한 직후 끊긴 호출의 커밋도 그 뒤에 고쳐 쓰였을 수 있다.
    if (!['merged', 'merging'].includes(t.state) || !t.base) return;
    if (this.again) {
      // 충돌이나 차례 대기로 끝나도 다음 호출이 다시 막히지 않게 먼저 저장한다.
      t.state = 'open';
      delete t.landed;
      rec.op = null;
      this.save();
      return;
    }
    if (await g.ancestor(this.cwd, 'HEAD', t.base)) return;
    throw new Stop(`the work of ${task} (${short(t.landed?.commit ?? t.branchCommit)}) is not found on ${rec.startBranch}, but there are other commits after ${short(t.base)}, where it was merged: it may have been rewritten (amend, rebase), and merging the branch ${rec.branch} again would bring it in twice. Nothing was merged. Look at \`git log ${short(t.base)}..HEAD\`; only when the user chooses to merge it again, run \`merge ${task} --again\``);
  }

  /** Records that the task's work is committed in the original folder, then its commits in .am/<task>/commits.md. */
  async land(t, commit) {
    t.state = 'merged';
    if (t.landed?.commit !== commit) t.landed = { commit, t: this.now() };
    this.rec.op = null;
    // 기록이 먼저다: commits.md 쓰기가 실패해도 다시 부르면 채워진다.
    this.save();
    await this.listCommits([`${t.base}..${commit}`]);
  }

  /** Adds the commits `git log --first-parent <range>` prints to .am/<task>/commits.md, each once. */
  async listCommits(range) {
    const { g, task } = this;
    const lines = (await g.log(this.cwd, ['--reverse', '--first-parent', '--format=%H %s', ...range])).split(/\r?\n/).filter(Boolean);
    const rel = `.am/${task}/commits.md`;
    const file = path.join(this.cwd, rel);
    try {
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const add = lines.filter((l) => !text.includes(l.split(' ')[0]));
      if (add.length) appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
    } catch (err) {
      throw new Stop(`the work of ${task} is committed in the original folder, but ${rel} could not be written: ${err?.message || err}. Run this again to write it`);
    }
  }

  /**
   * The message of the merge commit of a task of one implementation run: that of its one commit (a user may have put it right
   * in the worktree); with several, branch-message.txt, which was written for the whole work. The reasons of resolved
   * conflicts are added when it does not hold them.
   */
  async mergeMessage(t, head, tip) {
    const { g } = this;
    const own = (await g.must(this.cwd, ['rev-list', '--no-merges', `${head}..${tip}`], 'git rev-list failed')).split(/\r?\n/).filter(Boolean);
    const written = own.length === 1 ? '' : readText(this.amFile(BRANCH_MESSAGE));
    const text = written.trim() ? written : `${await g.messageOf(this.cwd, own[0] ?? tip)}\n`;
    return (t.notes ?? []).reduce(withNote, spacedMessage(text));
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
      delete t.landed;
      rec.op = null;
      this.save();
      return this.line('merged', { commit: open });
    }
    await this.originalReady({ merging: true });
    const { single } = this;
    const before = single ? await this.landing(t) : null;
    if (before) {
      // 이미 커밋됐다(머지 도중 끊긴 호출도): 차례를 기다릴 일도 다시 머지할 일도 없다.
      await this.land(t, before);
      return this.line('merged', { commit: t.branchCommit });
    }
    if (single) await this.checkUndone(t);
    if (!single && t.base && t.branchCommit && (await g.findMerge(this.cwd, t.base, t.branchCommit))) {
      t.state = 'merged';
      this.save();
      return this.line('merged', { commit: t.branchCommit, notice: 'the merge is already committed' });
    }
    const at = await this.worktreeReady({ own: single ? t : null });
    // 끝 머지: 부분들은 이미 브랜치에 커밋됐다. 워크트리에서 푼 충돌만 여기서 커밋한다.
    if (!end || (await g.commitOf(this.wt, 'MERGE_HEAD'))) await this.commitBranch(t, at);
    else await this.worktreeClean();
    await this.takeNote(t);
    await this.turn();
    await this.originalReady();
    // 브랜치 커밋의 git 훅이 도는 사이 원래 폴더가 바뀌었을 수 있다.
    if (single) await this.checkUndone(t);
    const head = await g.commitOf(this.cwd, 'HEAD');
    const tip = await g.commitOf(this.wt, 'HEAD');
    if (await g.ancestor(this.cwd, tip, head)) {
      // 충돌을 풀다 작업이 통째로 빠지면 `nothing` 뒤의 close 가 그 작업을 가진 마지막 브랜치를 지운다.
      if (single && t.made && !(await g.ancestor(this.cwd, t.made, head))) {
        Object.assign(t, { asked: true, dropped: t.made });
        throw new Stop(`the branch ${rec.branch} holds nothing ${rec.startBranch} does not have, but the commit of this task's work (${short(t.made)}) is not on ${rec.startBranch}: it was dropped while the branch was rebased or reset. Nothing was merged. Bring it back with \`git -C "${this.wt}" cherry-pick ${short(t.made)}\`; only when the work is meant to go (or ${rec.startBranch} has the same change already), write the reason into .am/${task}/${CONFLICT_NOTE}, then run this again`);
      }
      Object.assign(t, { state: 'nothing', branchCommit: tip, base: head });
      delete t.landed;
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
      throw new Stop(`the branch ${rec.branch} conflicts with the original folder's ${rec.startBranch}; nothing was merged. ${await this.catchUp(t, head, tip)}`, files);
    }
    if (test.code !== 0) throw new Stop(`the conflict test failed (git 2.38 or newer is needed): ${g.said(test)}`);
    // 동기화 머지가 든 브랜치를 빨리 감으면 그 머지가 원래 브랜치의 끝이 되고, 그쪽의 앞 커밋들이 first-parent 이력에서 빠진다.
    const holdsMerge = single && (await g.must(this.cwd, ['rev-list', '--merges', '-n', '1', `${head}..${tip}`], 'git rev-list failed')) !== '';
    const moved = single && !(await g.ancestor(this.cwd, head, tip));
    const ffOnly = (holdsMerge || moved) && (await g.ffOnly(this.cwd, rec.startBranch));
    if (holdsMerge && ffOnly) throw new Stop(`the branch ${rec.branch} holds a merge commit, and this repository allows only a fast-forward (merge.ff=only), which would make the branch's own history the main line of ${rec.startBranch}; nothing was merged. Change that setting, or rebase the branch yourself in ${this.wt}, then run this again`);
    const message = single ? this.amFile(MERGE_MESSAGE) : null;
    if (message) writeFileSync(message, await this.mergeMessage(t, head, tip));
    const undone = single && ['merged', 'merging'].includes(t.state) ? { ...t } : null;
    Object.assign(t, { state: 'merging', branchCommit: tip, base: head });
    // 되돌린 뒤 다시 머지하는 경우의 옛 반영 기록.
    delete t.landed;
    rec.op = { name: 'merge', task };
    this.save();
    // 구현 1회는 저장소의 merge 설정(merge.ff 등)을 따르고, 빨리 감기면 git 이 -F 를 쓰지 않는다. --no-log: merge.log 가 커밋 목록을 붙이지 않게.
    const how = single ? ['-F', message, '--no-log', ...(holdsMerge ? ['--no-ff'] : [])] : ['--no-ff', '--no-commit'];
    const r = await g.git(this.cwd, ['merge', ...how, '--no-autostash', '--no-squash', tip]);
    if ((await g.commitOf(this.cwd, 'MERGE_HEAD')) !== tip) {
      const commit = single ? await this.landing(t) : null;
      if (commit) {
        await this.land(t, commit);
        if (r.code !== 0) throw new Stop(`the work is already committed in the original folder, but git reported a problem: ${g.said(r)}`);
        return this.line('merged', { commit: tip });
      }
      // 되돌린 작업이면 옛 기록으로 둔다: open 이면 그 뒤 고쳐 쓴 커밋을 checkUndone 이 못 알아본다.
      Object.assign(t, undone ?? { state: 'open' });
      rec.op = null;
      this.save();
      throw new Stop(`git did not merge the branch into the original folder: ${g.said(r)}${moved && ffOnly ? `. ${await this.catchUp(t, head, tip)}` : ''}`);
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
      await this.commitBranch(t);
      await this.takeNote(t);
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
    await this.originalReady({ merging: true });
    await this.worktreeReady();
    const wtChanges = await g.changes(this.wt);
    const unmerged = wtChanges.filter((c) => c.unmerged).map((c) => c.path);
    if (unmerged.length) throw new Stop(`files in ${this.wt} are in conflict: resolve them there first`, unmerged);
    const ops = await g.inProgress(this.wt);
    if (ops.length) throw new Stop(`the worktree ${this.wt} is in the middle of a git operation (${ops.join(', ')}): finish it there first`);
    this.newFilesOk(wtChanges, 'merged into the original folder');
    const tip = await g.commitOf(this.wt, 'HEAD');
    const commit = wtChanges.length ? await this.trialCommit(tip) : tip;
    await this.turn();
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
    if (t.state === 'synced') return this.line('synced', await this.landedFields());
    // 새 흐름의 열린 부분은 머지하지 않고 브랜치에 커밋한다.
    if (t.state !== 'merged' && t.state !== 'nothing') throw new Stop(`${task} is not merged yet (${t.state}): run \`${this.isPart && t.state === 'open' ? 'commit' : 'merge'} ${task}\` first`);
    const open = await g.commitOf(this.cwd, 'MERGE_HEAD');
    if (open && open === t.branchCommit) throw new Stop('the merge is still open in the original folder: the commit stage has not committed it');
    // 다른 작업의 머지가 그 사이 열렸어도 이 작업의 머지 커밋은 이미 있다.
    await this.originalReady({ merging: true });
    await this.worktreeReady();
    let commit = null;
    if (t.state === 'merged') {
      const { single } = this;
      commit = await (single ? g.landedCommit : g.findMerge)(this.cwd, t.base, t.branchCommit);
      if (!commit && single) throw new Stop(`the work of ${task} was not found on ${rec.startBranch}, neither its branch commit ${short(t.branchCommit)} after ${short(t.base)} nor a merge commit of the two: the merge was undone, or its commits were rewritten (amend, rebase). The work is still on the branch ${rec.branch}; run \`merge ${task}\` to merge it again`);
      if (!commit) throw new Stop(`no merge commit with the parents ${short(t.base)} and ${short(t.branchCommit)} was found on ${rec.startBranch}: the merge was undone or committed another way. The work is still on the branch ${rec.branch}; run \`merge ${task}\` to merge it again`);
    }
    await this.worktreeClean();
    await g.must(this.wt, ['merge', '--ff-only', commit ?? `refs/heads/${rec.startBranch}`], `the branch ${rec.branch} cannot be fast-forwarded`);
    if (commit) rec.merges.push({ task, commit, base: t.base, branchCommit: t.branchCommit });
    t.state = 'synced';
    this.save();
    // 점검 전에 커밋된 머지를 그 뒤에 고쳤으면(amend) commits.md 에는 옛 해시만 있다.
    if (commit && this.single) await this.listCommits([`${t.base}..${commit}`]);
    return this.line('synced', await this.landedFields());
  }

  /** {commit, notice} of a synced task: the commit its work landed with, looked for again when it was amended since, and what is wrong with its message. */
  async landedFields() {
    const { rec, g, task } = this;
    const m = rec.merges.find((x) => x.task === task);
    if (!m) return { commit: null };
    const commit = await landedAgain(g, this.cwd, m);
    if (commit && commit !== m.commit) {
      m.commit = commit;
      this.save();
      await this.listCommits(['-n', '1', commit]);
    }
    const why = commit ? autoMessage(await g.messageOf(this.cwd, commit)) : null;
    return { commit: m.commit, notice: why ? `the message of ${short(commit)}, this task's commit on ${rec.startBranch}, should say what changed and why: ${why}` : null };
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

/** The commit of a `merges` entry as HEAD holds it now: the recorded one, or after an amend the one with its parents and author; null when it is gone. */
async function landedAgain(g, cwd, m) {
  if (await g.ancestor(cwd, m.commit, 'HEAD')) return m.commit;
  const found = await g.landedCommit(cwd, m.base, m.branchCommit);
  if (found || !(await g.commitOf(cwd, m.commit))) return found;
  const parents = async (...range) => (await g.must(cwd, ['rev-list', '--parents', ...range], 'git rev-list failed')).split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]);
  const [[, old]] = await parents('-n', '1', m.commit);
  for (const [commit, same] of await parents(`${m.base}..HEAD`)) if (same === old && (await g.sameAuthor(cwd, m.commit, commit))) return commit;
  return null;
}

/**
 * The error that stops the last push while this task's own commit on the branch has an automatic message, or null. A commit
 * that a remote-tracking branch holds already (the user pushed it) or that is gone does not count.
 */
async function automaticMessage(cwd, rec, { env, gitMs }) {
  const g = gitTools({ env, gitMs });
  for (const m of rec.merges ?? []) {
    const commit = await landedAgain(g, cwd, m);
    const why = commit ? autoMessage(await g.messageOf(cwd, commit)) : null;
    if (!why || (await g.must(cwd, ['for-each-ref', '--count=1', '--contains', commit, 'refs/remotes'], 'git for-each-ref failed'))) continue;
    return `--worktree: nothing was pushed: the message of ${short(commit)}, this task's commit on this branch, should say what changed and why: ${why}. After a push it can be changed only by force. Change the message, or push by hand to keep it, then run this again. This stops only relay's own push, not one the user makes`;
  }
  return null;
}

/**
 * The error that stops the last push while the current branch holds commits of another relay task that has not finished (its
 * record has `landed`, or was cut off in `merging` after git committed, and is not `synced`), or null. A task whose commit is not in HEAD (undone) or is on the upstream
 * already does not count; with no upstream nothing is on the remote. A git failure throws.
 */
async function unfinishedLanded(cwd, owner, { env, gitMs }) {
  const { records, unreadable } = worktreeRecords(cwd);
  if (unreadable) return `--worktree: nothing was pushed: whether another am-auto:relay task is unfinished here is unknown, because ${unreadable} cannot be read now; run this again`;
  const g = gitTools({ env, gitMs });
  const isIn = async (commit, ref) => {
    const r = await g.git(cwd, ['merge-base', '--is-ancestor', commit, ref]);
    if (r.code !== 0 && r.code !== 1) throw new Stop(`git merge-base failed: ${g.said(r)}`);
    return r.code === 0;
  };
  const upstream = await g.commitOf(cwd, '@{u}');
  const left = [];
  for (const { name, rec } of records) {
    if (name === owner) continue;
    for (const [task, t] of Object.entries(rec.tasks ?? {})) {
      if (!t || t.state === 'synced') continue;
      // merging: git 이 커밋한 직후 끊겨 landed 를 적지 못한 작업일 수 있다.
      const commit = t.landed?.commit ?? (t.state === 'merging' ? await g.landedCommit(cwd, t.base, t.branchCommit) : null);
      if (!commit) continue;
      // --quiet 의 1 은 그 커밋이 이 저장소에 없다는 뜻이다: HEAD 에도 없다.
      const known = await g.git(cwd, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
      if (known.code === 1) continue;
      if (known.code !== 0) throw new Stop(`git rev-parse failed: ${g.said(known)}`);
      if (!(await isIn(commit, 'HEAD')) || (upstream && (await isIn(commit, upstream)))) continue;
      left.push(`${task} (${short(commit)})`);
    }
  }
  if (!left.length) return null;
  return `--worktree: nothing was pushed: this branch holds commits of other am-auto:relay tasks whose check is not finished: ${left.join(', ')}. Finish the am-auto:relay run of ${left.length > 1 ? 'each of them' : 'that task'} first, then run this again. This stops only relay's own push, not one the user makes`;
}

/**
 * What a relay stage started with --worktree works on: {worktree, branch (plan stage), merge, range, inWorktree, parts, note
 * (commit stage)} or {error}. `range` {base, commit}: a task of one implementation run is committed in the original folder
 * already, and base..commit is its work. The plan stage of a part reads the open worktree (`inWorktree`) and its `branch`; the whole
 * task is planned in the original folder. The do stage (no fix) works in the open worktree (`inWorktree`). A part of the
 * new way is checked and fixed in the worktree while it is open (`inWorktree`); `worktree.mjs commit <part>` commits it, never a commit stage. Otherwise
 * the check stage, `do --fix` and the commit stage need this task's merge, open or already committed (`merge`: whether it
 * is open); for the owner of parts that is the one merge of all of them (`parts`). The last push (commit with push) needs
 * only the record, and that no commit of another unfinished task would go out with it (unfinishedLanded).
 */
export async function stageWorktree(cwd, task, { stage, fix = false, push = false, env = process.env, gitMs = GIT_MS }) {
  const who = taskOwner(cwd, task);
  if (who.error) return { error: who.error };
  if (stage === 'plan' && who.owner === task) return { error: `--worktree: the plan stage takes a part only; the whole task ${task} is planned in the original folder, so start its plan stage without --worktree` };
  const rec = readWorktree(path.join(cwd, '.am', who.owner));
  if (!rec) return { error: `--worktree: no .am/${who.owner}/${WORKTREE_FILE}; run worktree.mjs open ${task} first` };
  if (rec.trial) return { error: `--worktree: the temporary merge of ${rec.trial.task} is open in the original folder; run worktree.mjs untrial ${rec.trial.task} first` };
  if (stage === 'commit' && push) {
    try {
      const error = (await unfinishedLanded(cwd, who.owner, { env, gitMs })) ?? (await automaticMessage(cwd, rec, { env, gitMs }));
      return error ? { error } : { worktree: null, merge: false };
    } catch (err) {
      return { error: `--worktree: nothing was pushed: ${err?.message || err}` };
    }
  }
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
  const r = await mergedStage(cwd, task, t, rec, { stage, env, gitMs, single: !isPart && !end });
  return end && !r.error ? { ...r, parts: true } : r;
}

/**
 * The check stage, `do --fix` or the commit stage of a task whose merge is open or committed in the original folder.
 * `single`: a task of one implementation run, whose committed work is given as `range`.
 */
async function mergedStage(cwd, task, t, rec, { stage, env, gitMs, single }) {
  if (t.state === 'nothing' || t.state === 'synced') return { worktree: rec.worktree, merge: false };
  if (t.state !== 'merged') return { error: `--worktree: ${task} is not merged into the original folder (${t.state}); run worktree.mjs merge ${task} first` };
  const g = gitTools({ env, gitMs });
  const open = await g.commitOf(cwd, 'MERGE_HEAD');
  if (open === t.branchCommit) {
    if (stage !== 'commit') return { worktree: rec.worktree, merge: true };
    // 커밋 단계는 열린 머지에서 스테이징을 뺄 수 없으므로, 머지가 가져오지 않은 파일은 시작할 때 여기서 뺀다.
    try {
      const { note, error } = await unstageForeign(g, cwd, t);
      // 부분의 워크트리에서 푼 충돌의 이유도 끝 머지에 남긴다.
      const notes = Object.values(rec.tasks).flatMap((x) => x.notes ?? []);
      return error ? { error } : { worktree: rec.worktree, merge: true, note, ...(notes.length ? { notes } : {}) };
    } catch (err) {
      return { error: `--worktree: ${err?.message || err}` };
    }
  }
  if (single) {
    const commit = await g.landedCommit(cwd, t.base, t.branchCommit);
    // 그대로 커밋하면 남의 열린 머지가 이 작업의 이름으로 끝난다.
    if (commit && open && stage === 'commit') return { error: `--worktree: the work of ${task} is already committed, but another merge (${short(open)}) is open in the original folder, and a commit now would conclude it under this task's name; run this again once that merge is committed or aborted` };
    if (commit) return { worktree: rec.worktree, merge: false, range: { base: t.base, commit } };
  } else if (await g.findMerge(cwd, t.base, t.branchCommit)) return { worktree: rec.worktree, merge: false };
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
 * (a merge commit with two parents, the second the recorded MERGE_HEAD: HEAD, or on its first-parent line since the recorded
 * HEAD, whatever merge is open now). When not ok, `files` names the paths outside .am/ whose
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
    // 커밋 단계가 머지를 끝냈으면 HEAD 가 그 머지 커밋이거나, 그 뒤에 다른 작업이 커밋했으면 HEAD 의 첫 부모 줄에 있다.
    const concluded = async () => {
      const parents = (await g.must(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'], 'git rev-list failed')).split(' ').slice(1);
      return (parents.length === 2 && parents[1] === record.mergeHead) || Boolean(record.head && (await g.findMerge(cwd, record.head, record.mergeHead)));
    };
    let lost = null;
    // 끝난 뒤에 열린 머지는 기다리던 다른 작업의 것이다.
    if (open !== record.mergeHead && !(record.stage === 'commit' && (await concluded()))) lost = `the merge of ${short(record.mergeHead)} that was open before the ${record.stage} stage ${open ? `was replaced by ${short(open)}` : 'is gone'}`;
    if (lost) reasons.push(record.saved ? `${lost}; the commit ${record.saved} holds the original folder from before the stage` : lost);
  }
  const text = (parts) => [...parts, undone].filter(Boolean).join('; ') || null;
  return reasons.length ? { ok: false, reason: text(reasons), files, notice: null } : { ok: true, reason: null, files: [], notice: text([notice]) };
}

/**
 * Takes .worktree.lock, trying again until lockMs or the clock's end: {lock}, or {fields} of the line to print. A lock an
 * old live pid holds is never taken away: nothing shows whether that process still works.
 */
async function takeWorktreeLock(cwd, { clock, now, alive, lockMs, pollMs, agentStaleMs }) {
  const file = path.join(cwd, '.am', LOCK);
  const end = Math.min(Date.now() + lockMs, clock.until);
  const every = Math.min(pollMs, LOCK_POLL_MS);
  for (;;) {
    // 절전에서 깬 직후에는 잠금 주인도 함께 잤을 수 있어 오래됐다고 보지 않는다.
    const settling = clock.look();
    const lock = takeLock(file, { now, alive });
    if (lock && lock.busy === undefined) return { lock };
    if (Date.now() + every <= end) {
      await sleep(every);
      continue;
    }
    if (!lock) return { fields: { state: 'stopped', error: `the lock file .am/${LOCK} cannot be made: look at the folder .am/, then run this again` } };
    const pid = lock.busy ?? '?';
    let age = 0;
    try {
      age = now() - statSync(file).mtimeMs;
    } catch {
      // 막 놓였다: 다시 부르면 잡힌다.
    }
    if (age > agentStaleMs && !settling) return { fields: { state: 'stopped', error: `the lock .am/${LOCK} has been held by pid ${pid} for ${Math.floor(age / 60000)} minutes, longer than any command runs: when that process is not a worktree.mjs (its pid was used again), delete the file .am/${LOCK}, then run this again` } };
    return { fields: { state: 'wait', notice: `another worktree.mjs runs in this repository (pid ${pid}); run the same command again` } };
  }
}

/**
 * Runs one command. Returns the exit code. Under .worktree.lock the command runs from the start; when it is not its turn
 * for the original folder (NotYet of Run.turn) both locks are given back, and it is tried again after a pause, until
 * waitMs from the start of this call. The times are parameters for the tests.
 */
export async function main(argv, { cwd = process.cwd(), env = process.env, out = process.stdout, err = process.stderr, now = Date.now, alive = pidAlive, gitMs = GIT_MS, waitMs = TURN_WAIT_MS, lockMs = LOCK_WAIT_MS, limitMs = LIMIT_MS, pollMs = POLL_MS, settleMs = RECORD_SETTLE_MS, graceMs = GRACE_MS, agentStaleMs = AGENT_STALE_MS, rename = renameSync } = {}) {
  const began = Date.now();
  const [command, task, ...rest] = argv;
  const again = command === 'merge' && rest.length === 1 && rest[0] === '--again';
  if (!COMMANDS.includes(command) || !SLUG.test(task || '') || (rest.length && !again)) {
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
  // 되풀이하는 동안 이어지는 값. look(): 옛 기록을 아직 믿을 때인가 (시작한 뒤와 PC 가 절전에서 깬 뒤 settleMs 동안).
  const clock = {
    until: began + waitMs,
    limit: began + limitMs,
    noted: null,
    looked: began,
    settleUntil: began + settleMs,
    look() {
      if (Date.now() - this.looked > pollMs * 2 + settleMs) this.settleUntil = Date.now() + settleMs;
      this.looked = Date.now();
      return this.looked < this.settleUntil;
    },
  };
  /** One try under the lock: {fields} of the line to print, or {fields, delay} when it may be tried again after delay ms. */
  const attempt = async () => {
    const run = new Run({ cwd, env, now, alive, gitMs, rename, command, again, clock, graceMs, agentStaleMs, ...who });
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
      // 머지가 열렸으면 이제 MERGE_HEAD 와 기록이 자리를 지키므로 표시를 지운다.
      if (run.rec?.error || run.rec?.folder) {
        run.rec.error = null;
        run.rec.folder = null;
        run.save();
      }
      return { fields };
    } catch (e) {
      const text = String(e?.message || e);
      if (e instanceof NotYet) {
        const delay = pollMs * (1 + Math.random() * 0.5);
        const again = !e.held && Date.now() + delay <= clock.until;
        if (again || !e.stale) return { fields: { state: 'wait', notice: `waiting for the original folder: ${text}; run the same command again` }, ...(again ? { delay } : {}) };
      }
      const error = e?.stale ?? text;
      // 띄운 세션에서 멈춰도 부른 쪽이 이유를 읽을 수 있게 기록에 남긴다.
      if (run.rec) {
        run.rec.error = { command, task, text: error, t: now() };
        run.rec.folder = null;
        try {
          run.save();
        } catch {
          // 결과 줄에는 이유가 나간다.
        }
      }
      return { fields: { state: 'stopped', files: e?.files, error } };
    }
  };
  for (;;) {
    const got = await takeWorktreeLock(cwd, { clock, now, alive, lockMs, pollMs, agentStaleMs });
    if (got.fields) return print(got.fields);
    let r;
    let free;
    try {
      r = await attempt();
    } finally {
      free = await letGo(got.lock);
    }
    // 잠금을 놓지 못한 채 자면 다른 작업을 막는다: 끝내면 pid 가 죽어 풀린다.
    if (r.delay === undefined || !free) return print(r.fields);
    await sleep(r.delay);
    // 쉬는 동안 PC 가 절전했다: 남은 시간 없이 다시 하면 git 이 짧은 제한에 걸려 멈춤이 된다.
    if (Date.now() >= clock.limit) return print(r.fields);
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
