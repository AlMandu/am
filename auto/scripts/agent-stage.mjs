// am-auto:agent stage starter and ender (Claude Code; only the `rules` and `settle` commands are for Codex).
// The am-auto:agent driver runs each stage as a subagent of the user's session and calls this script around it, so that it
// starts, ends and relays nothing by its own judgment:
//   start <plan|do|check|commit> <slug> [--push] [--fix] [--part] [--worktree] [--dispatch <id>]
//     Under the start lock .am/.admission.lock, first finds where the stage works: in the task's worktree (with --worktree,
//     by stageWorktree of worktree.mjs; its error ends the start at once) or in the repository folder, as a commit stage
//     always does. Then it waits, up to WAIT_MS, while an open stage of this task goes on (any pid: the subagents share
//     CLAUDE_PID) or otherRuns of stage.mjs finds a run in the way of that `place`: a worktree stage waits only for another
//     stage of the same task and its parts, a folder stage for every run that uses the folder and for another task's open
//     merge. A merge whose task still shows no activity at the end of the wait is an error that says how to end it, and so
//     is a start lock a live pid has held for longer than AGENT_STALE_MS (never taken away; `rules` waits on). While
//     it waits it writes a `note` event with the stage `wait` (`wait-merge` for another task's merge) and `place` (folder,
//     worktree, or unknown before it could look), again only when one of them changes. Then it writes .am/<slug>/stage.json (this stage's record; its pid is CLAUDE_PID), skill-<stage>.md (the
//     skill with its arguments filled in), rules-<stage>.md (agentRules of stage.mjs) and a `start` event. Prints one
//     JSON line {agent, rules, skill, runId, model, effort, wait, note, error}: the Agent call to make, or why to wait or
//     what failed (the other keys null). --part: the slug is <owner>-p<k>, a part of <owner> (as in am-auto:one).
//     A task another session claimed and still runs (liveClaim of stage.mjs) is refused at once; with --dispatch <id> the
//     task's dispatch.json must be that dispatch, claimed by CLAUDE_PID. --worktree (am-auto:relay; for plan
//     only with --part): the task is implemented in the worktree its worktree.json names, so stage.json also holds that path (`worktree`) and whether
//     its merge is open in this folder (`merge`), and the rules get worktreeRule; a record in another state is an error.
//     When the stage works in the worktree too (`inWorktree`: do, a part's plan, check or do --fix), stage.json holds
//     `inWorktree: true` for the stage hook; `parts` (the parent's end check and commit over its parts) goes to the rules.
//   rules <plan|do|check|commit> <task> [--fix] [--push] --codex
//     For Codex's relay driver, which runs a worktree stage as its own subagent with no stage record or hook. plan takes no
//     other flag and a part only (stageWorktree refuses the whole task), and needs request.md instead of plan.md. Under the
//     start lock it refuses at once while a live claim holds the task or a stage of the task is live in its
//     progress.jsonl. While the lock is held or otherRuns finds another run it waits as start does, up to WAIT_MS and
//     without the lock while it sleeps, then prints `wait`; but while a merge of this task is open in the original folder
//     (ownMergeOpen of worktree.mjs) it does not wait, since the other run's commit could conclude that merge: the lock is
//     tried for LOCK_WAIT_MS and another run is an error. Then stageWorktree of worktree.mjs decides the stage (its error
//     refuses) and originalState of worktree.mjs reads the original folder. It writes .am/<task>/codex-stage.json {stage,
//     task, fix, push, worktree, merge, inWorktree, parts, head, mergeHead, saved, snapshot, t} (rewritten by every
//     successful run; settle compares the folder with it: head its HEAD commit, mergeHead the open merge's MERGE_HEAD or
//     null, saved a commit on no branch of the folder while that merge is open, snapshot {path: "<status> <sha256>"} of
//     its uncommitted changes) and .am/<task>/rules-<stage>.md (worktreeRule with `codex`). Prints one JSON line {rules,
//     wait, note, error}; after a wait or an error neither file is written. It never writes stage.json, progress.jsonl or
//     a skill file, and needs no CLAUDE_PID.
//   rules merge <task> --codex
//     Before Codex's relay driver opens the worktree or a merge: only the refusals and the wait of `rules`, writing nothing.
//     A part needs no plan.md of its own yet: its worktree is opened before its plan stage.
//     All four keys are null when no other run is in the way, also while the merge is open already.
//   settle <task> --codex
//     For Codex's relay driver after that stage: settleState of worktree.mjs compares the original folder with
//     codex-stage.json. Not ok when a temporary merge (trial) is open, when during a stage in the worktree (`inWorktree`)
//     files outside .am/ that the task's plan.md or do-result.md (after a plan stage that left no plan.md, the whole
//     task's plan.md) names appeared, changed, vanished or were committed, or HEAD no longer follows the recorded one, or when the recorded open merge is gone or replaced (a commit stage may
//     conclude it: HEAD's second parent is the recorded MERGE_HEAD). Files the task does not name are ok, with a `notice`.
//     Prints one JSON line {ok, reason, files, saved, notice} (saved: the record's saving commit when not ok); a missing
//     record or a git failure is ok false with the reason. It takes no lock, writes no file and needs no CLAUDE_PID.
//   end <slug> <runId> <status>
//     Under the start lock, ends the stage stage.json names when the runId matches and it is still open: an `end`
//     event and stage.json's status and ended. A status the stage cannot give becomes `failed`. Prints {ended, status, reason}.
//   dispatch <part> [--push]
//     Hands a part to a new background session. Under the lock it writes an open .am/<part>/dispatch.json with no target,
//     unless the part's last dispatch already ended with a commit (`done`; also a dead claim whose part the parent's open
//     worktree.json records as committed on the branch) or is claimed and live (`resume`). Outside the
//     lock it stops the replaced dispatch's session, launches `claude --bg -n am-relay-<part>-<id> --settings <RELAY_SETTINGS>
//     [--permission-mode m] --model <model> --effort <effort> <request>` (RELAY_SETTINGS turns off Claude Code's bg
//     isolation guard, which blocks the subagents' writes to the shared checkout; RELAY_SESSION_MODEL; m is the driver's mode the `mode` command let
//     the hook record, which dispatch reads and removes and keeps as the record's `mode`; the environment without the
//     parent session's variables) and looks for it in `claude agents --json`; under the lock again
//     the target {bgId, name, sessionId, pid} joins the record, or a failed launch closes it and its session is stopped.
//     After a launch that holds, the other relay sessions of this part in this folder are stopped; then it looks, up to
//     CLAIM_WAIT_MS (60 seconds) and writing nothing, whether the session claimed the part. Prints {dispatchId, target,
//     resume, done, none, error, claimed}; none is why no session could be launched; claimed is true (also for resume),
//     false (not in that time, or it cannot be any more) or null (nothing launched).
//   mode <part>
//     The relay driver runs it just before dispatch: the am-auto hook records the calling session's permission mode in
//     .am/<part>/driver-mode.json when it sees this command; dispatch uses it. Prints {ok, mode}: the mode the hook has
//     just recorded for this session (CLAUDE_CODE_SESSION_ID, within MODE_FRESH_MS), else null and the file is removed.
//   claim <part> <id>         marks the open dispatch claimed by CLAUDE_PID ({claimed, reason}).
//   outcome <part> <id> <status> <stage|->   records the end of a dispatch CLAUDE_PID claimed, once ({recorded, reason}).
//   wait <part> <id>
//     Looks at the dispatch until it ends, is closed, its session is gone, it stays unclaimed or goes stale (the last
//     three close it under the lock), it is claimed after this wait saw it open (`started`; wait again for the rest), or
//     about 5 minutes pass (`running`). Every minute it also reads the launched session (target.bgId)
//     in `claude agents --json`: blocked, or done with no open stage, or no longer listed, on two lists in a row with nothing
//     recorded in between, closes it as blocked or gone. Prints {state, status, stage, reason,
//     dispatchId, progress}; state is ended, closed, gone, unclaimed, stale, blocked, started or running; dispatchId is the
//     given id; progress is partProgress for running, started and ended (up to the end), else null; only for running it
//     also holds `activity` (partActivity): what the open stage does now, from its .am/<part>/now.md (NOW_FILE, which a
//     start with --dispatch removes and whose rule it adds: newsRule of stage.mjs) and the end of its agent's transcript
//     under the config folder's projects/. A running dispatch nobody claimed has the reason `not claimed yet`. Before a final line (not started or running) it stops the launched session (`claude stop`) and,
//     after COMMITTED, NOTHING, NEEDS_DECISION or unable, removes it (`claude rm`); what was done goes to `released` of an
//     ended or closed record. Its claude calls and lock waits end within RELAY_SLACK_MS past RELAY_WAIT_MS.
//   close <part> <id> <reason>   closes the dispatch while it is still open ({closed, reason}).
//   card <slug>
//     Prints every open decision card of plan.md (between `<!-- am:card OPEN -->` and `<!-- am:card end -->`), as written.
//   answer <slug> <file>
//     Writes the file's text under every open card of plan.md, as written, and marks the cards answered.
// The stage agents and claude-opinion are this plugin's (OWN_ROOT); the skills come from the core am (findCore), whose
// folder stage.json keeps as `core` for the stage hook. The model and effort are the stage agent's frontmatter, or the user models file's stage (else default) values; a model
// that is not an alias keeps the frontmatter's, with a note. start also notes (and goes on) when this session runs an
// am-auto from the plugin cache that is not the enabled one of `claude plugin list --json` (a session opened before an
// update): open a new session. The list is read once per run and shared with findCore.
// Exit codes: 0 result printed (the failures of start, end and the dispatch commands are in their JSON line), 1 bad
// arguments or a file that cannot be read or used (card, answer), 2 no open card (card, answer).
// Node only, no dependencies.

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendEvent, isWaitNote, pidAlive, readFrom } from './progress.mjs';
import { AGENT_RECORD, AGENT_STAGES, AGENT_STALE_MS, DISPATCH_FILE, GRACE_MS, MARKS, NOW_FILE, POLL_MS, RECORD_SETTLE_MS, WAIT_MS, WORKER_STALE_MS, agentRules, claimedText, dispatchActivity, ensureIgnored, exec, inlineSkill, leaseOf, liveClaim, otherRuns, ownerState, pluginDirFor, readDispatch, readWorktree, skillCall, staleStartLock, takeLock, taskState, worktreeRule } from './stage.mjs';
import { OPINION_MODELS, frontmatterModels, readUserModels, resolveUser, userModelsFile } from './user-models.mjs';
import { findCore, installedPaths, planSteps, pluginList } from '../hooks/handover.mjs';
import { CLAIM_FILE } from '../hooks/stage-guard.mjs';
import { DRIVER_MODE_FILE, DRIVER_MODES } from '../hooks/stage-hook.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `usage: node agent-stage.mjs start <plan|do|check|commit> <slug> [--push] [--fix] [--part] [--worktree] [--dispatch <id>]
       node agent-stage.mjs rules <plan|do|check|commit> <task> [--fix] [--push] --codex
       node agent-stage.mjs rules merge <task> --codex
       node agent-stage.mjs settle <task> --codex
       node agent-stage.mjs end <slug> <runId> <status>
       node agent-stage.mjs dispatch <part> [--push]
       node agent-stage.mjs mode <part>
         (the am-auto hook records the calling session's permission mode in .am/<part>/driver-mode.json when it sees this command; dispatch uses it)
       node agent-stage.mjs claim <part> <id>
       node agent-stage.mjs outcome <part> <id> <status> <plan|do|check|commit|->
       node agent-stage.mjs wait <part> <id>
       node agent-stage.mjs close <part> <id> <reason>
       node agent-stage.mjs card <slug>
       node agent-stage.mjs answer <slug> <file>
`;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
// A run ID or dispatch ID (newRunId).
const ID = /^[a-z0-9]+-[a-f0-9]{6}$/;
// How long `claude agents --json` may run.
export const LIST_MS = 2 * 60000;
// How long one `wait` looks before it prints `running`, and how long an open dispatch may stay unclaimed.
export const RELAY_WAIT_MS = 5 * 60000;
export const CLAIM_MS = 15 * 60000;
// How long `dispatch` looks whether the launched session claimed the part.
export const CLAIM_WAIT_MS = 60000;
// How often `wait` reads `claude agents --json` for the launched session, and how long past RELAY_WAIT_MS its claude
// calls (the list, stop and rm) may still run, so that one `wait` stays within the caller's 10-minute Bash call.
export const RELAY_LIST_MS = 60000;
export const RELAY_SLACK_MS = 30000;
const DISPATCH_KEYS = ['dispatchId', 'target', 'resume', 'done', 'none', 'error', 'claimed'];
const WAIT_KEYS = ['state', 'status', 'stage', 'reason', 'dispatchId', 'progress'];
// Commit-stage ends after which a part is done.
const COMMIT_DONE = ['COMMITTED', 'NOTHING'];
// A tracker that stops nothing: listing sessions leaves nothing to clean up.
export const NO_TRACK = () => ({ start() {}, finish: async () => ({ count: 0, workingSetMB: 0 }) });
// How long `end` tries to take the start lock before it gives up and writes nothing.
export const LOCK_WAIT_MS = 30000;
const LOCK_POLL_MS = 200;
// The card marks of plan.md (agentRules tells the stage to write them); an answered card keeps its text.
export const CARD_OPEN = '<!-- am:card OPEN -->';
export const CARD_ANSWERED = '<!-- am:card answered -->';
export const CARD_END = '<!-- am:card end -->';
export const ANSWER_LINE = "User decision (the user's answer to this card, final):";
const CARD_PREFIX = '<!-- am:card';
export const MAX_ANSWER_BYTES = 64 * 1024;
const START_KEYS = ['agent', 'rules', 'skill', 'runId', 'model', 'effort', 'wait', 'note', 'error'];

/** A run ID: the time in base 36 and 6 random hex digits. */
export const newRunId = () => `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Writes a file through a temp file in the same folder: null, or the error text. */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
    return null;
  } catch (err) {
    rmSync(tmp, { force: true });
    return String(err?.message || err);
  }
}

/** The arguments of `start`, or null. */
export function startArgs(argv) {
  const [stage, slug, ...rest] = argv;
  if (!AGENT_STAGES.includes(stage) || !SLUG.test(slug || '')) return null;
  const flags = [];
  let dispatch = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== '--dispatch') flags.push(rest[i]);
    else if (dispatch !== null || !ID.test(rest[i + 1] || '')) return null;
    else dispatch = rest[++i];
  }
  if (flags.some((f) => !['--push', '--fix', '--part', '--worktree'].includes(f)) || new Set(flags).size !== flags.length) return null;
  // 전체 계획은 원래 폴더에서 세우므로 plan 의 --worktree 는 부분만 받는다.
  if (stage === 'plan' && flags.includes('--worktree') && !flags.includes('--part')) return null;
  return { stage, slug, push: flags.includes('--push'), fix: flags.includes('--fix'), part: flags.includes('--part'), worktree: flags.includes('--worktree'), dispatch };
}

/** The Claude Code session that runs this script, from CLAUDE_PID: {pid}, or {error}. */
export function sessionPid(env, ppid, alive) {
  const pidText = String(env.CLAUDE_PID ?? '');
  const pid = /^[1-9]\d*$/.test(pidText) ? Number(pidText) : null;
  if (!pid) return { error: `CLAUDE_PID is not a process ID (${pidText ? JSON.stringify(pidText) : 'not set'}): run this script from the Bash tool of a Claude Code session` };
  if (pid === ppid) return { error: `CLAUDE_PID ${pid} is the shell that runs this script, not the Claude Code session` };
  if (!alive(pid)) return { error: `CLAUDE_PID ${pid} is not a running process` };
  return { pid };
}

/**
 * Runs fn under the start lock, waiting up to o.lockWaitMs for it, and releases it: {value} (what fn returned), or
 * {busy: reason} when the lock could not be taken (nothing was run).
 */
async function withLock(o, fn) {
  const lockFile = path.join(o.cwd, '.am', '.admission.lock');
  const began = Date.now();
  let lock = takeLock(lockFile, { now: o.now, alive: o.alive });
  while (lock && lock.busy !== undefined && Date.now() - began < o.lockWaitMs) {
    await sleep(Math.min(LOCK_POLL_MS, o.lockWaitMs));
    lock = takeLock(lockFile, { now: o.now, alive: o.alive });
  }
  if (!lock || lock.busy !== undefined) return { busy: lock ? `busy: the start lock is held (pid ${lock.busy ?? '?'}); nothing was written` : 'busy: the start lock cannot be made; nothing was written' };
  try {
    return { value: await fn() };
  } finally {
    lock.release();
  }
}

/** Runs `claude agents --json` (the claude command array): exec's result {code, stdout, stderr, timedOut, spawnError}. */
export function listAgents({ claude, cwd, env, timeoutMs = LIST_MS }) {
  const [cmd, ...pre] = claude;
  return exec(cmd, [...pre, 'agents', '--json'], { cwd, env, timeoutMs, track: NO_TRACK });
}

// How long `claude --bg` may run (it ends in about 2 seconds once the session is launched).
export const LAUNCH_MS = 60000;
// How long dispatch looks for the launched session in `claude agents --json` (it may be listed after the launch prints).
export const LAUNCH_CONFIRM_MS = 15000;
// The model of a launched relay session: models.json's am-auto.relay-session; scripts/models.mjs writes it.
export const RELAY_SESSION_MODEL = { model: 'opus', effort: 'medium' };
// How long after the mode call dispatch uses the driver's recorded permission mode.
export const DRIVER_MODE_MS = 10 * 60000;
// How old a record the `mode` command still takes for one the hook has just written.
export const MODE_FRESH_MS = 60000;
// The settings file a launched session gets with --settings: it turns off Claude Code's bg isolation guard, under which
// the subagents of a bg session that has not isolated cannot write to the shared checkout. Instead, otherRuns under the
// start lock lets one unattended run at a time use the repository folder, while stages in worktrees overlap, and the stage
// hook keeps each stage to its own worktree. A path, not a JSON string: cmd /C on Windows breaks the quotes.
export const RELAY_SETTINGS = path.join(OWN_ROOT, 'scripts', 'relay-session-settings.json');
// The variables of the parent Claude Code session: a launched session must not take them for its own.
export const PARENT_SESSION_VARS = ['CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_EFFORT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SSE_PORT'];

/** A copy of env without PARENT_SESSION_VARS (only those names; env itself is not changed). */
export function launchEnv(env) {
  const copy = { ...env };
  for (const k of PARENT_SESSION_VARS) delete copy[k];
  return copy;
}

/** Launches a background session `claude --bg -n <name> --settings <RELAY_SETTINGS> [--permission-mode <m>] --model <model> --effort <effort> <prompt>`: exec's result {code, stdout, stderr, timedOut, spawnError}. */
export function launchSession({ claude, cwd, env, name, prompt, permissionMode = null, model = RELAY_SESSION_MODEL }) {
  const [cmd, ...pre] = claude;
  // NO_TRACK is required: the default tracker stops what the command left behind once exec ends, and that is the
  // background session just launched.
  return exec(cmd, [...pre, '--bg', '-n', name, '--settings', RELAY_SETTINGS, ...(permissionMode ? ['--permission-mode', permissionMode] : []), '--model', model.model, '--effort', model.effort, prompt], { cwd, env: launchEnv(env), timeoutMs: LAUNCH_MS, track: NO_TRACK });
}

/** Stops a background session `claude stop <id>`: exec's result. */
export function stopSession({ claude, cwd, env, id, timeoutMs = LIST_MS }) {
  const [cmd, ...pre] = claude;
  return exec(cmd, [...pre, 'stop', id], { cwd, env, timeoutMs, track: NO_TRACK });
}

/** Removes a stopped background session from the list `claude rm <id>`: exec's result. */
export function removeSession({ claude, cwd, env, id, timeoutMs = LIST_MS }) {
  const [cmd, ...pre] = claude;
  return exec(cmd, [...pre, 'rm', id], { cwd, env, timeoutMs, track: NO_TRACK });
}

/** The `backgrounded · <id> · <name>` line of `claude --bg` output (any line): {id, name}, or null. */
export function parseLaunched(stdout) {
  const m = /^\s*backgrounded\s*·\s*([^\s·]+)\s*·\s*([^\s·]+)\s*$/m.exec(String(stdout ?? ''));
  return m ? { id: m[1], name: m[2] } : null;
}

/** The session name of dispatch id of part. */
export const relayName = (part, id) => `am-relay-${part}-${id}`;

/** Whether name is a relayName of part (any dispatch id; `demo-p1` does not take `am-relay-demo-p10-…`). */
export function isRelayName(name, part) {
  const prefix = `am-relay-${part}-`;
  return typeof name === 'string' && name.startsWith(prefix) && ID.test(name.slice(prefix.length));
}

/** The session rows of `claude agents --json` output (an array, or an object with one array value): {rows} or {error}. */
export function parseAgents(stdout) {
  let v;
  try {
    v = JSON.parse(String(stdout ?? '').trim());
  } catch {
    return { error: 'the output is not JSON' };
  }
  if (Array.isArray(v)) return { rows: v };
  const arrays = v && typeof v === 'object' ? Object.values(v).filter(Array.isArray) : [];
  return arrays.length === 1 ? { rows: arrays[0] } : { error: 'the output is not a list of sessions' };
}

/** A folder as compared with another: real path (else resolved), no trailing separator, lower case on Windows. */
function folderKey(p, platform) {
  let real;
  try {
    real = realpathSync(String(p));
  } catch {
    real = path.resolve(String(p));
  }
  const bare = real.replace(/[\\/]+$/, '') || real;
  return platform === 'win32' ? bare.toLowerCase() : bare;
}

/** The last `end` event of a task at or after ms, or null. */
function lastEndSince(dir, ms) {
  return readFrom(path.join(dir, 'progress.jsonl'), 0).events.findLast((e) => e.ev === 'end' && Date.parse(e.t) >= ms) ?? null;
}

/** Whole minutes from one time (ms) to another, never below 0. */
const minutesBetween = (from, to) => Math.max(0, Math.floor((to - from) / 60000));

/**
 * How far the part of dispatch d (its dispatch.json) is at `at` (ms), computed from its records only; nothing is written.
 * {claimed, minutes (since the claim), stage, stageMinutes, fix (the open stage), ended: [{stage, status, min}] (the stages
 * ended since the claim), steps (planSteps, only in the do stage), waiting (for another run)}, or null without d.
 * What is unknown or does not apply is null.
 */
export function partProgress(dir, d, at) {
  if (!d) return null;
  const none = { claimed: false, minutes: null, stage: null, stageMinutes: null, fix: null, ended: [], steps: null, waiting: false };
  if (!Number.isFinite(d.claimedAt)) return none;
  const since = d.claimedAt;
  const got = readFrom(path.join(dir, 'progress.jsonl'), 0);
  const news = got.events.filter((e) => Date.parse(e.t) >= since);
  const last = news.at(-1);
  const progress = {
    ...none,
    claimed: true,
    minutes: minutesBetween(since, at),
    ended: got.failed ? null : news.filter((e) => e.ev === 'end').map((e) => ({ stage: e.stage ?? null, status: e.status ?? null, min: e.min ?? null })),
    waiting: got.failed ? null : Boolean(last) && isWaitNote(last),
  };
  // 맡기 전에 시작한 기록은 앞 시도의 것이다.
  const rec = readJson(path.join(dir, AGENT_RECORD));
  if (!rec || typeof rec !== 'object' || rec.ended || !AGENT_STAGES.includes(rec.stage) || !(Number.isFinite(rec.t) && rec.t >= since)) return progress;
  Object.assign(progress, { stage: rec.stage, stageMinutes: minutesBetween(rec.t, at), fix: rec.fix === true });
  if (rec.stage === 'do' && !progress.fix) {
    try {
      progress.steps = planSteps(readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    } catch {
      // 읽을 수 없으면 단계 수를 모른다(null).
    }
  }
  return progress;
}

// How much of the end of a stage agent's transcript partActivity reads (a transcript can be larger than a string may be).
export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const STATUS_CHARS = 300;
const RECENT_MAX = 5;
const RECENT_CHARS = 120;
// A session or agent ID that may become part of a transcript's path.
const PATH_ID = /^[A-Za-z0-9_-]+$/;
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'NotebookRead', 'LS'];
const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** Text on one line, at most max characters (code points; a cut text ends with an ellipsis). */
function oneLine(text, max) {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** The transcript of a stage agent under the config folder's projects/, or null when it is not found. */
function transcriptFile(env, sessionId, agentId) {
  if (![sessionId, agentId].every((id) => typeof id === 'string' && PATH_ID.test(id))) return null;
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  let names;
  try {
    names = readdirSync(projects);
  } catch {
    return null;
  }
  return names.map((n) => path.join(projects, n, sessionId, 'subagents', `agent-${agentId}.jsonl`)).find((f) => existsSync(f)) ?? null;
}

/** The entries (JSON objects) in the last TRANSCRIPT_TAIL_BYTES of a transcript; a cut first line and broken lines are left out. */
function tailEntries(file) {
  const fd = openSync(file, 'r');
  let buf;
  let start;
  try {
    const { size } = fstatSync(fd);
    start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (!n) break;
      got += n;
    }
    buf = buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
  // 줄바꿈 바이트에서 잘라 여러 바이트 글자가 깨지지 않게 한다.
  if (start > 0) buf = buf.subarray(buf.includes(10) ? buf.indexOf(10) + 1 : buf.length);
  const entries = [];
  for (const line of buf.toString('utf8').split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object') entries.push(e);
    } catch {
      // 빈 줄, 쓰는 중인 마지막 줄, 깨진 줄.
    }
  }
  return entries;
}

/** What one tool call of a stage agent does, in a few words; null for a write of its own NOW_FILE (part: the task's slug). */
function callText(call, part) {
  const input = call.input && typeof call.input === 'object' ? call.input : {};
  if (READ_TOOLS.includes(call.name)) return 'read or searched files';
  if (EDIT_TOOLS.includes(call.name)) {
    const file = String(input.file_path ?? input.notebook_path ?? '').replace(/\\/g, '/');
    return file.endsWith(`.am/${part}/${NOW_FILE}`) ? null : `edited ${file.split('/').pop() || 'a file'}`;
  }
  if (typeof input.description === 'string' && input.description.trim()) return `${call.name === 'Agent' || call.name === 'Task' ? 'subagent' : 'ran'}: ${input.description}`;
  // 워크트리 단계의 명령은 모두 같은 cd 로 시작하므로 떼고 줄인다.
  if (typeof input.command === 'string') return `command: ${input.command.replace(/^\s*cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')}`;
  return `used ${call.name}`;
}

/** What a transcript file tells at `at` (ms): {recent, pending, lastMinutes} as partActivity gives them. */
function transcriptActivity(file, part, at) {
  const none = { recent: [], pending: null, lastMinutes: null };
  let entries = [];
  try {
    entries = tailEntries(file);
  } catch {
    // 읽지 못하면 아래에서 파일의 수정 시각만 본다.
  }
  const done = [];
  const answered = new Set();
  let calls = []; // the calls of the last message that made any (parallel calls are entries of one message)
  let last = NaN;
  for (const e of entries) {
    const t = Date.parse(e.timestamp);
    if (!Number.isFinite(t)) continue;
    last = t;
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      if (e.type === 'user' && c.type === 'tool_result') answered.add(c.tool_use_id);
      if (e.type !== 'assistant') continue;
      let what = null;
      if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) what = `said: ${c.text}`;
      else if (c.type === 'tool_use') {
        what = callText(c, part);
        const message = e.message.id ?? null;
        if (message === null || calls[0]?.message !== message) calls = [];
        calls.push({ id: c.id, message, t, what });
      }
      if (what) done.push({ t, what: oneLine(what, RECENT_CHARS) });
    }
  }
  if (!Number.isFinite(last)) {
    try {
      return { ...none, lastMinutes: minutesBetween(statSync(file).mtimeMs, at) };
    } catch {
      return none;
    }
  }
  // 이어지는 같은 것은 마지막 때의 하나로 줄인다. 최근 것이 앞.
  const merged = done.filter((d, i) => d.what !== done[i + 1]?.what);
  const open = calls.find((c) => c.what && !answered.has(c.id));
  return {
    recent: merged.slice(-RECENT_MAX).reverse().map((d) => ({ minutes: minutesBetween(d.t, at), what: d.what })),
    pending: open ? { minutes: minutesBetween(open.t, at), what: oneLine(open.what, RECENT_CHARS) } : null,
    lastMinutes: minutesBetween(last, at),
  };
}

/**
 * What the open stage of dispatch d's part does at `at` (ms), only read, never an error: {status: {text, minutes} | null (its
 * NOW_FILE, when written since the stage started), recent: [{minutes, what}] (its agent's last texts and calls, newest first),
 * pending: {minutes, what} | null (a last call with no result recorded yet), lastMinutes (since its last recorded entry;
 * null: no transcript found)}. null when nobody claimed the part, no stage of it is open or it waits for another run.
 * `sessionId` stands in for a target without one.
 */
export function partActivity(dir, d, at, { env = process.env, sessionId = null } = {}) {
  const progress = partProgress(dir, d, at);
  const rec = readJson(path.join(dir, AGENT_RECORD));
  if (!progress?.stage || progress.waiting || !rec || rec.ended) return null;
  let status = null;
  try {
    const file = path.join(dir, NOW_FILE);
    const { mtimeMs } = statSync(file);
    const text = oneLine(readFileSync(file, 'utf8'), STATUS_CHARS);
    if (text && mtimeMs >= rec.t) status = { text, minutes: minutesBetween(mtimeMs, at) };
  } catch {
    // 아직 쓰지 않았거나 읽을 수 없다.
  }
  const claim = readJson(path.join(dir, CLAIM_FILE));
  const file = claim && rec.runId && claim.runId === rec.runId ? transcriptFile(env, d.target?.sessionId ?? sessionId, claim.agentId) : null;
  return { status, ...(file ? transcriptActivity(file, path.basename(dir), at) : { recent: [], pending: null, lastMinutes: null }) };
}

/** partProgress of a dispatch that ended: up to its outcome, else its last end since the claim, so a later look gives the same minutes. */
function endedProgress(dir, d, now) {
  const at = d.outcome?.t ?? (Number.isFinite(d.claimedAt) ? Date.parse(lastEndSince(dir, d.claimedAt)?.t) : NaN);
  return partProgress(dir, d, Number.isFinite(at) ? at : now());
}

const commitDone = (e) => Boolean(e) && e.stage === 'commit' && COMMIT_DONE.includes(e.status);

/**
 * A dispatch whose part is done: its recorded outcome is a commit end, or it is claimed by no live session (live: the
 * liveClaim) and the part's last end since claimedAt is a commit end, or, failing that, the parent's open worktree.json
 * records the part `committed` on its branch (committedPart). {status, stage}, or null.
 */
function finishedDispatch(d, dir, live) {
  if (!d) return null;
  if (d.state === 'ended') return commitDone(d.outcome) ? { status: d.outcome.status, stage: d.outcome.stage } : null;
  if (d.state !== 'claimed' || live || !Number.isFinite(d.claimedAt)) return null;
  const e = lastEndSince(dir, d.claimedAt);
  if (commitDone(e)) return { status: e.status, stage: e.stage };
  return committedPart(dir);
}

/**
 * A part whose branch commit the parent's open worktree.json records (`committed`): {status, stage: 'commit'}, NOTHING
 * when the branch commit is its base. null when the parent, its record or the part's entry is missing, or the record is closed.
 */
function committedPart(dir) {
  const cwd = path.dirname(path.dirname(dir));
  const p = partOwner(cwd, path.basename(dir));
  if (p.error) return null;
  const w = readWorktree(path.join(cwd, '.am', p.owner));
  // 닫힌 기록은 같은 slug 로 새로 시작한 작업의 것이 아니므로 보지 않는다.
  if (!w || w.closed) return null;
  const t = w.tasks?.[path.basename(dir)];
  if (!t || typeof t !== 'object' || t.state !== 'committed') return null;
  return { status: t.branchCommit === t.base ? 'NOTHING' : 'COMMITTED', stage: 'commit' };
}

/** The request that hands a part to the launched session: one line (no line break or `"`: it may pass cmd.exe). */
export function relayMessage({ cwd, ownRoot, part, id, push }) {
  const flow = `${ownRoot.split(path.sep).join('/')}/flow/relay-part.md`;
  return [
    `am-auto relay request: run part ${part} of ${cwd}, dispatch ${id}`,
    `Repository root: ${cwd}`,
    `Flow file: ${flow}`,
    `Part: ${part}`,
    `Dispatch: ${id}`,
    `Push: ${push ? 'yes' : 'no'}`,
    'Read the flow file and follow it for this part. Do not reply to the sender.',
  ].join('; ');
}

/** The owner of a part slug (`<owner>-p<k>` whose request.md starts with its part line and whose owner has a plan), or {error}. */
export function partOwner(cwd, slug) {
  const m = /^(.+)-p(\d+)$/.exec(slug);
  if (!m) return { error: `--part needs a part slug <owner>-p<k>, not ${slug}` };
  const [, owner, k] = m;
  let request = '';
  try {
    request = readFileSync(path.join(cwd, '.am', slug, 'request.md'), 'utf8');
  } catch {
    return { error: `--part: no .am/${slug}/request.md` };
  }
  if (!new RegExp(`^Part ${k} of \\d+ of \\.am/${owner}/plan\\.md:`).test(request.replace(/^\uFEFF/, ''))) return { error: `--part: .am/${slug}/request.md does not start with \`Part ${k} of <N> of .am/${owner}/plan.md:\`` };
  if (!existsSync(path.join(cwd, '.am', owner, 'plan.md'))) return { error: `--part: no .am/${owner}/plan.md` };
  return { owner };
}

/**
 * The cards of a plan text: {cards: [{open, end, answered}] (line indexes of the marks), error}. A mark is a line that is
 * exactly one of the marks once trimmed (a line end `\r` included); a card mark inside a card, or an end outside one, is an error.
 */
export function findCards(text) {
  const lines = String(text).split('\n');
  const cards = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l === CARD_OPEN || l === CARD_ANSWERED) {
      if (cur) return { cards, error: `line ${i + 1}: a card mark inside the card that starts on line ${cur.open + 1}` };
      cur = { open: i, answered: l === CARD_ANSWERED };
    } else if (l === CARD_END) {
      if (!cur) return { cards, error: `line ${i + 1}: a card end with no card before it` };
      cards.push({ ...cur, end: i });
      cur = null;
    }
  }
  if (cur) return { cards, error: `line ${cur.open + 1}: a card with no end` };
  return { cards, error: null };
}

const result = (out, obj) => {
  out.write(`${JSON.stringify(obj)}\n`);
  return 0;
};
const startLine = (fields) => Object.fromEntries(START_KEYS.map((k) => [k, fields[k] ?? null]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A note when this session runs an am-auto from the plugin cache that is not the enabled installed one (a session opened
 * before an update keeps the old copy); null for a development copy, a matching install or an unreadable list.
 */
export function staleSessionNote(ownRoot, env, plugins, platform = process.platform) {
  // 개발 사본(캐시 밖)은 목록을 읽지 않는다.
  if (pluginDirFor(ownRoot, env) !== '') return null;
  const key = (p) => (platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const installed = installedPaths((p) => String(p.id).startsWith('am-auto@') && p.enabled === true && typeof p.installPath === 'string' && path.isAbsolute(p.installPath), plugins);
  if (!installed.length || installed.some((p) => key(p) === key(ownRoot))) return null;
  return `this session runs am-auto from ${ownRoot}, but the installed am-auto is ${installed.join(', ')}: the plugin was updated after this session started, so open a new Claude Code session to use the update`;
}

/** worktreeRule's worktree arguments ({dir, merge, root, inWorktree, parts, branch, range, notes}) from what stageWorktree returned. */
const treeRuleArgs = (cwd, tree) => ({ dir: tree.worktree, merge: tree.merge, root: path.resolve(cwd).split(path.sep).join('/'), inWorktree: tree.inWorktree === true, parts: tree.parts === true, branch: tree.branch ?? null, range: tree.range ?? null, notes: tree.notes ?? [] });

/** The arguments of `rules`, or null: --codex is required, each flag once; `plan` and `merge` take no other flag. */
export function rulesArgs(argv) {
  const [stage, task, ...flags] = argv;
  if (!['plan', 'do', 'check', 'commit', 'merge'].includes(stage) || !SLUG.test(task || '')) return null;
  if (flags.some((f) => !['--fix', '--push', '--codex'].includes(f)) || new Set(flags).size !== flags.length || !flags.includes('--codex')) return null;
  if (['plan', 'merge'].includes(stage) && flags.length !== 1) return null;
  return { stage, task, fix: flags.includes('--fix'), push: flags.includes('--push') };
}

/**
 * Runs fn(worktree.mjs) under the start lock once no other run of this working tree goes on, for `rules`: fn's result, or
 * {wait} after waitMs, or {error} at once for what waiting does not end. While a merge of this task is open in the original
 * folder nothing is waited for but the lock (lockWaitMs): another run's commit could conclude that merge.
 */
async function whenFree(o, task, fn) {
  const { cwd, env, now, alive } = o;
  const dir = path.join(cwd, '.am', task);
  // worktree.mjs 가 이 파일을 가져다 쓰므로 쓸 때만 읽는다.
  const wt = await import('./worktree.mjs');
  const who = wt.taskOwner(cwd, task);
  // 잠금 안에서 부른다. {other}: 다른 실행이 있어 fn 을 부르지 않았다.
  const attempt = async (trust) => {
    const claim = liveClaim(dir, { now, alive, staleMs: o.agentStaleMs });
    if (claim) return { error: claimedText(task, claim) };
    const own = taskState(readFrom(path.join(dir, 'progress.jsonl'), 0).events, { now, alive, graceMs: o.graceMs });
    if (own.live) return { error: `the ${own.stage || 'open'} stage of this task (pid ${own.pid}) has not ended` };
    if (who.error) return { error: who.error };
    const other = otherRuns(cwd, task, { now, alive, graceMs: o.graceMs, agentStaleMs: o.agentStaleMs, trustStale: trust, owner: who.owner });
    return other.runs.length ? { other: other.text } : fn(wt);
  };
  let open;
  try {
    open = !who.error && (await wt.ownMergeOpen(cwd, who.owner, { env }));
  } catch (err) {
    return { error: `the original folder's state cannot be read: ${err?.message || err}` };
  }
  if (open) {
    const got = await withLock(o, () => attempt(false));
    if (got.busy) return { error: got.busy };
    return got.value.other ? { error: `another run of this repository: ${got.value.other}` } : got.value;
  }
  // start 와 같은 기다리기: 볼 때마다 잠금을 잡고, 자기 전에 놓는다.
  const lockFile = path.join(cwd, '.am', '.admission.lock');
  const waitBegan = Date.now();
  let settleUntil = Date.now() + o.settleMs;
  let looked = Date.now();
  for (;;) {
    if (Date.now() - looked > o.pollMs * 2 + o.settleMs) settleUntil = Date.now() + o.settleMs;
    looked = Date.now();
    const lock = takeLock(lockFile, { now, alive });
    if (!lock) return { error: 'busy: the start lock cannot be made; nothing was written' };
    let blocked;
    if (lock.busy !== undefined) blocked = `another stage of this repository is starting (pid ${lock.busy ?? '?'})`;
    else {
      try {
        const got = await attempt(Date.now() < settleUntil);
        if (!got.other) return got;
        blocked = got.other;
      } finally {
        lock.release();
      }
    }
    const left = o.waitMs - (Date.now() - waitBegan);
    if (left <= 0) return { wait: `waiting for another run of this repository: ${blocked}` };
    await sleep(Math.min(o.pollMs * (1 + Math.random() * 0.5), left));
  }
}

/** `rules`: the Codex rules file of a worktree stage and the original folder's state before it, with no stage record; `merge`: only the wait. */
async function rules(argv, o) {
  const args = rulesArgs(argv);
  if (!args) {
    o.err.write(USAGE);
    return 1;
  }
  const { stage, task, fix, push } = args;
  const { cwd, env, now, ownRoot } = o;
  const line = (fields) => result(o.out, { rules: fields.rules ?? null, wait: fields.wait ?? null, note: fields.note ?? null, error: fields.error ?? null });
  const dir = path.join(cwd, '.am', task);
  if (stage === 'plan') {
    if (!existsSync(path.join(dir, 'request.md'))) return line({ error: `no .am/${task}/request.md: write the request there first` });
  } else if (!existsSync(path.join(dir, 'plan.md')) && !(stage === 'merge' && !partOwner(cwd, task).error)) return line({ error: `no .am/${task}/plan.md: run the plan stage first` });
  if (stage === 'merge') return line(await whenFree(o, task, () => ({})));
  try {
    ensureIgnored(cwd);
  } catch {
    // As in start: a missing .gitignore never stops the stage.
  }
  return line(await whenFree(o, task, async (wt) => {
    let tree;
    let state;
    try {
      // 시험은 o.stageWorktree·o.originalState 로 가짜를 넘긴다.
      tree = await (o.stageWorktree ?? wt.stageWorktree)(cwd, task, { stage, fix, push, env });
      if (tree.error) return { error: tree.error };
      state = await (o.originalState ?? wt.originalState)(cwd, { stage, task, env });
    } catch (err) {
      return { error: `the original folder's state cannot be read: ${err?.message || err}`, note: tree?.note };
    }
    const record = path.join(dir, 'codex-stage.json');
    const recErr = writeAtomic(record, `${JSON.stringify({ stage, task, fix, push, worktree: tree.worktree ?? null, merge: tree.merge === true, inWorktree: tree.inWorktree === true, parts: tree.parts === true, head: state.head ?? null, mergeHead: state.mergeHead ?? null, saved: state.saved ?? null, snapshot: state.snapshot ?? {}, t: now() })}\n`);
    if (recErr) return { error: `could not write .am/${task}/codex-stage.json: ${recErr}`, note: tree.note };
    const rel = `.am/${task}/rules-${stage}.md`;
    let ruleErr;
    try {
      ruleErr = writeAtomic(path.join(dir, `rules-${stage}.md`), worktreeRule(stage, task, { ...treeRuleArgs(cwd, tree), fix, push, ownRoot, codex: true }));
    } catch (err) {
      ruleErr = String(err?.message || err);
    }
    if (ruleErr) {
      rmSync(record, { force: true });
      return { error: `could not write ${rel}: ${ruleErr}`, note: tree.note };
    }
    return { rules: rel, note: tree.note };
  }));
}

/** The arguments of `settle`, or null: exactly <task> --codex. */
export function settleArgs(argv) {
  const [task, ...flags] = argv;
  if (!SLUG.test(task || '') || flags.length !== 1 || flags[0] !== '--codex') return null;
  return { task };
}

/** `settle`: after a Codex stage, whether the original folder is still as `rules` recorded it, but for files not the task's. Reads only, takes no lock. */
async function settle(argv, o) {
  const args = settleArgs(argv);
  if (!args) {
    o.err.write(USAGE);
    return 1;
  }
  const { task } = args;
  const line = (fields) => result(o.out, { ok: fields.ok === true, reason: fields.reason ?? null, files: fields.files ?? [], saved: fields.saved ?? null, notice: fields.notice ?? null });
  const record = readJson(path.join(o.cwd, '.am', task, 'codex-stage.json'));
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.task !== task) return line({ ok: false, reason: `no usable .am/${task}/codex-stage.json: run agent-stage.mjs rules for the stage first` });
  let got;
  try {
    const wt = await import('./worktree.mjs');
    got = await wt.settleState(o.cwd, task, record, { env: o.env });
  } catch (err) {
    return line({ ok: false, reason: `the original folder's state cannot be read: ${err?.message || err}`, saved: record.saved ?? null });
  }
  return line(got.ok ? { ok: true, notice: got.notice } : { ok: false, reason: got.reason, files: got.files, saved: record.saved ?? null });
}

async function start(argv, o) {
  const args = startArgs(argv);
  if (!args) {
    o.err.write(USAGE);
    return 1;
  }
  const { stage, slug, push, fix, part } = args;
  const { cwd, env, ownRoot, now, alive } = o;
  const fail = (error) => result(o.out, startLine({ error }));
  const session = sessionPid(env, o.ppid, alive);
  if (session.error) return fail(session.error);
  const { pid } = session;
  const userFile = userModelsFile(env);
  const user = readUserModels(userFile);
  if (user.error) return fail(`the user model settings cannot be used (fix or remove the file): ${user.error}`);
  // The stage agents are this plugin's; the stage skills come from the core am, looked up once.
  const core = o.core();
  if (core.error) return fail(`the am plugin cannot be used: ${core.error}`);
  const coreRoot = core.root;
  const agentName = stage === 'commit' && push ? 'stage-commit-push' : `stage-${stage}`;
  const fm = frontmatterModels(path.join(ownRoot, 'agents', `${agentName}.md`));
  if (fm.error) return fail(`the stage agent's model and effort cannot be read: ${fm.error}`);
  const picked = resolveUser(user, stage, fm);
  let note = null;
  if (!OPINION_MODELS.includes(picked.model)) {
    note = `model ${JSON.stringify(picked.model)} in ${userFile} is not one of ${OPINION_MODELS.join(', ')}; the stage agent's ${fm.model} is used`;
    picked.model = fm.model;
  }
  // 업데이트 전에 열린 세션은 옛 am-auto 를 계속 쓴다: 그때는 새 세션을 열라고 알리고 그대로 진행한다.
  const stale = staleSessionNote(ownRoot, env, o.plugins, o.platform);
  if (stale) note = note ? `${note}; ${stale}` : stale;
  const dir = path.join(cwd, '.am', slug);
  if (stage === 'plan' && !existsSync(path.join(dir, 'request.md'))) return fail(`no .am/${slug}/request.md: write the request there first`);
  if (stage !== 'plan' && !existsSync(path.join(dir, 'plan.md'))) return fail(`no .am/${slug}/plan.md: run the plan stage first`);
  let owner = null;
  if (part) {
    const p = partOwner(cwd, slug);
    if (p.error) return fail(p.error);
    owner = p.owner;
  }
  let tree = null;
  const baseNote = note;
  // 시작 잠금 안에서 볼 때마다 새로 부른다. 커밋 단계에서는 스테이징을 건드리므로 다른 실행이 없는 것을 확인한 뒤에만 부른다. 오류 글 또는 null.
  const findTree = async () => {
    if (!args.worktree) return null;
    note = baseNote;
    try {
      // worktree.mjs 가 이 파일을 가져다 쓰므로 여기서는 쓸 때만 읽는다. 시험은 o.stageWorktree 로 가짜를 넘긴다.
      const stageWorktree = o.stageWorktree ?? (await import('./worktree.mjs')).stageWorktree;
      tree = await stageWorktree(cwd, slug, { stage, fix, push, env });
    } catch (err) {
      return `--worktree: ${err?.message || err}`;
    }
    if (tree.note) note = note ? `${note}; ${tree.note}` : tree.note;
    return tree.error ?? null;
  };
  try {
    ensureIgnored(cwd);
  } catch {
    // As in stage.mjs: a missing .gitignore never stops the stage.
  }
  const event = (fields) => appendEvent(cwd, slug, fields, { now });
  // This task's own open stage: a live start whose record is missing or fresh (or trusted for now) holds a new one.
  const ownOpen = (trust) => {
    const s = taskState(readFrom(path.join(dir, 'progress.jsonl'), 0).events, { now, alive, graceMs: o.graceMs });
    if (!s.live) return null;
    const lease = leaseOf(dir, s.pid, { staleMs: WORKER_STALE_MS, agentStaleMs: o.agentStaleMs });
    if (lease && !trust && ownerState(lease.file, { now, alive, staleMs: lease.ms }) !== 'live') return null;
    return `the ${s.stage || 'open'} stage of this task (pid ${s.pid}) has not ended`;
  };
  // A dispatch of this task: with --dispatch it must be this one, claimed by this session; without, no live claim may hold it.
  const dispatchProblem = () => {
    if (!args.dispatch) {
      const claim = liveClaim(dir, { now, alive, staleMs: o.agentStaleMs });
      return claim ? claimedText(slug, claim) : null;
    }
    const d = readDispatch(dir);
    const id = args.dispatch;
    if (!d) return `--dispatch ${id}: no readable .am/${slug}/${DISPATCH_FILE}`;
    if (d.id !== id) return `--dispatch ${id}: the dispatch of ${slug} is ${d.id ?? 'unknown'} now`;
    if (d.state !== 'claimed') return `--dispatch ${id}: the dispatch is ${d.state ?? 'unknown'}, not claimed`;
    if (d.claimedBy !== pid) return `--dispatch ${id}: the dispatch is claimed by pid ${d.claimedBy}, not this session (pid ${pid})`;
    return null;
  };
  const write = (runId) => {
    const rel = (name) => `.am/${slug}/${name}`;
    const record = path.join(dir, AGENT_RECORD);
    const news = args.dispatch !== null;
    if (news) {
      try {
        rmSync(path.join(dir, NOW_FILE), { force: true });
      } catch {
        // 앞 단계의 글이 남아도 partActivity 가 수정 시각으로 거른다.
      }
    }
    const recErr = writeAtomic(record, `${JSON.stringify({ pid, runId, stage, slug, push, fix, part, ...(tree ? { worktree: tree.worktree, merge: tree.merge, ...(tree.inWorktree === true ? { inWorktree: true } : {}) } : {}), core: coreRoot, t: now() })}\n`);
    if (recErr) return { error: `could not write ${rel(AGENT_RECORD)}: ${recErr}` };
    try {
      const sc = skillCall(stage, slug, { push });
      writeFileSync(path.join(dir, `skill-${stage}.md`), inlineSkill(readFileSync(path.join(coreRoot, 'skills', sc.skill, 'SKILL.md'), 'utf8'), sc.args, coreRoot));
      writeFileSync(path.join(dir, `rules-${stage}.md`), agentRules(stage, slug, { push, fix, part, owner: owner ?? '', runId, ownRoot, worktree: tree && treeRuleArgs(cwd, tree), news }));
      if (!event({ ev: 'start', text: `stage ${stage} started`, pid, stage })) throw new Error(`could not write ${rel('progress.jsonl')}`);
    } catch (err) {
      rmSync(record, { force: true });
      return { error: String(err?.message || err) };
    }
    return { agent: `am-auto:${agentName}`, rules: rel(`rules-${stage}.md`), skill: rel(`skill-${stage}.md`), runId, model: picked.model, effort: picked.effort, note };
  };
  // 어디서 일하는지와 남의 머지를 기다리는지: 잠금이 잡혀 보지 못한 때에는 마지막으로 본 값을 그대로 둔다.
  let place = args.worktree && stage !== 'commit' ? 'unknown' : 'folder';
  let noteStage = 'wait';
  // One look under the lock (null: no lock file could be made, and as in stage.mjs the stage goes on unchecked): {line} the
  // result to print, or what blocks {kind, text, stale}.
  const look = async (lock, trust) => {
    // Checked even when no lock file could be made, and never waited for.
    const problem = dispatchProblem();
    if (problem) return { line: { error: problem } };
    const own = lock ? ownOpen(trust) : null;
    if (own) return { kind: 'task', text: own };
    if (stage !== 'commit') {
      const treeError = await findTree();
      if (treeError) return { line: { error: treeError } };
      place = tree?.inWorktree === true ? 'worktree' : 'folder';
    }
    const other = lock ? otherRuns(cwd, slug, { now, alive, graceMs: o.graceMs, agentStaleMs: o.agentStaleMs, trustStale: trust, owner: owner ?? slug, place }) : { runs: [] };
    if (other.runs.length) {
      noteStage = other.merge ? 'wait-merge' : 'wait';
      return { kind: 'repo', text: other.text, stale: other.stale };
    }
    const treeError = stage === 'commit' ? await findTree() : null;
    return { line: treeError ? { error: treeError } : write(o.newRunId()) };
  };
  const lockFile = path.join(cwd, '.am', '.admission.lock');
  const waitBegan = Date.now();
  let settleUntil = Date.now() + o.settleMs;
  let looked = Date.now();
  let noted = '';
  for (;;) {
    if (Date.now() - looked > o.pollMs * 2 + o.settleMs) settleUntil = Date.now() + o.settleMs;
    looked = Date.now();
    const trust = Date.now() < settleUntil;
    // 오래된 잠금도 빼앗지 않는다: 돌려받은 suspect 는 다시 넘기지 않고, 다 기다린 뒤의 오류 이유로만 쓴다.
    const lock = takeLock(lockFile, { now, alive, staleMs: o.agentStaleMs });
    let blocked;
    if (lock && lock.busy !== undefined) blocked = { kind: 'repo', text: `another stage of this repository is starting (pid ${lock.busy ?? '?'})`, stale: trust ? null : staleStartLock(lock, now) };
    else {
      try {
        blocked = await look(lock, trust);
      } finally {
        lock?.release();
      }
      if (blocked.line) return result(o.out, startLine(blocked.line));
    }
    const kind = `${blocked.kind} ${place} ${noteStage}`;
    if (noted !== kind) {
      noted = kind;
      event({ ev: 'note', text: blocked.kind === 'task' ? `waiting for this task's open stage to end: ${blocked.text}` : `waiting for another run of this repository to end: ${blocked.text}`, stage: noteStage, place });
    }
    const left = o.waitMs - (Date.now() - waitBegan);
    if (left <= 0) {
      // 활동이 끊긴 머지 주인과 오래된 시작 잠금은 다 기다린 뒤에만 오류로 낸다: 절전에서 막 깬 멀쩡한 작업일 수 있다.
      if (blocked.stale) return fail(blocked.stale);
      return result(o.out, startLine({ wait: blocked.kind === 'task' ? `waiting for this task's open stage: ${blocked.text}` : `waiting for another run of this repository: ${blocked.text}`, note }));
    }
    await sleep(Math.min(o.pollMs * (1 + Math.random() * 0.5), left));
  }
}

async function end(argv, o) {
  const [slug, runId, status, ...rest] = argv;
  if (!SLUG.test(slug || '') || !runId || !status || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const { cwd, now } = o;
  const got = await withLock(o, () => {
    const record = path.join(cwd, '.am', slug, AGENT_RECORD);
    const rec = readJson(record);
    if (!rec || typeof rec !== 'object') return { ended: false, status: null, reason: `no readable .am/${slug}/${AGENT_RECORD}` };
    if (rec.runId !== runId) return { ended: false, status: null, reason: `runId ${runId} is not the stage's runId ${rec.runId}` };
    if (rec.ended) return { ended: false, status: rec.status ?? null, reason: `the stage of runId ${runId} has already ended` };
    const known = [...(MARKS[rec.stage] || []), 'BLOCKED', 'failed'];
    const final = known.includes(status) ? status : 'failed';
    const reason = final === status ? '' : `the stage gave an unknown status: ${status}`;
    const t = Number(rec.t);
    appendEvent(cwd, slug, { ev: 'end', text: reason || `${rec.stage} stage ended`, stage: rec.stage, status: final, min: Number.isFinite(t) ? Math.max(0, Math.floor((now() - t) / 60000)) : 0 }, { now });
    const recErr = writeAtomic(record, `${JSON.stringify({ ...rec, status: final, ended: now() })}\n`);
    return { ended: true, status: final, reason: recErr ? `${reason ? `${reason}; ` : ''}could not mark ${AGENT_RECORD} ended: ${recErr}` : reason };
  });
  return result(o.out, got.busy ? { ended: false, status: null, reason: got.busy } : got.value);
}

const dispatchLine = (fields) => Object.fromEntries(DISPATCH_KEYS.map((k) => [k, fields[k] ?? null]));
const waitLine = (fields) => Object.fromEntries(WAIT_KEYS.map((k) => [k, fields[k] ?? null]));
const dispatchRel = (part) => `.am/${part}/${DISPATCH_FILE}`;

/** The part and id of `claim`, `wait` (and the first two of `outcome` and `close`), or null. */
const partAndId = (part, id) => SLUG.test(part || '') && ID.test(id || '');

/** The first line of a command's output, at most 200 characters. */
const firstLine = (text) => String(text || '').trim().split('\n')[0].trim().slice(0, 200);

/** The rows of a `claude agents --json` run (listAgents' result): {rows} or {error}. */
function listedRows(listed, ms = LIST_MS) {
  if (listed?.spawnError) return { error: listed.spawnError };
  if (listed?.timedOut) return { error: `claude agents --json did not end within ${Math.round(ms / 1000)} seconds` };
  if (listed?.code !== 0) return { error: `claude agents --json ended with code ${listed?.code}${firstLine(listed?.stderr) ? `: ${firstLine(listed.stderr)}` : ''}` };
  return parseAgents(listed.stdout);
}

/** Calls a claude command function; a throw becomes a spawnError. */
async function claudeCall(fn, args) {
  try {
    return await fn(args);
  } catch (err) {
    return { code: null, stdout: '', stderr: '', timedOut: false, spawnError: String(err?.message || err) };
  }
}

async function dispatch(argv, o) {
  const [part, ...flags] = argv;
  if (!SLUG.test(part || '') || flags.some((f) => f !== '--push') || flags.length > 1) {
    o.err.write(USAGE);
    return 1;
  }
  const push = flags.includes('--push');
  const { cwd, env, now, alive } = o;
  const fail = (error) => result(o.out, dispatchLine({ error }));
  const session = sessionPid(env, o.ppid, alive);
  if (session.error) return fail(session.error);
  const p = partOwner(cwd, part);
  if (p.error) return fail(p.error);
  const dir = path.join(cwd, '.am', part);
  // Lock A: a done or live dispatch is printed as it is; otherwise a new open dispatch (no target yet) replaces the last.
  let id = null;
  let prevBgId = null;
  let driverMode = null;
  const opened = await withLock(o, () => {
    const d = readDispatch(dir);
    const live = d ? liveClaim(dir, { now, alive, staleMs: o.agentStaleMs }) : null;
    const done = finishedDispatch(d, dir, live);
    if (done) return { dispatchId: d.id ?? null, target: d.target ?? null, done };
    if (live) return { dispatchId: d.id ?? null, target: d.target ?? null, resume: true, claimed: true };
    const prev = d && (d.state === 'open' || d.state === 'claimed') && typeof d.target?.bgId === 'string' && d.target.bgId ? d.target.bgId : null;
    const newId = o.newDispatchId();
    // The driver's permission mode the hook recorded on the mode call: used only when it is this session's and recent.
    const modeFile = path.join(dir, DRIVER_MODE_FILE);
    const dm = readJson(modeFile);
    const own = typeof env.CLAUDE_CODE_SESSION_ID === 'string' && env.CLAUDE_CODE_SESSION_ID;
    const age = dm && typeof dm === 'object' && Number.isFinite(dm.t) ? now() - dm.t : NaN;
    const usable = dm && typeof dm === 'object' && DRIVER_MODES.includes(dm.mode) && own && typeof dm.sessionId === 'string' && dm.sessionId === own && age >= 0 && age <= DRIVER_MODE_MS;
    const launchMode = usable ? dm.mode : null;
    const record = { id: newId, part, target: null, driver: { pid: session.pid, sessionId: env.CLAUDE_CODE_SESSION_ID || null }, mode: launchMode, push, t: now(), state: 'open', claimedBy: null, claimedAt: null, reason: null, outcome: null };
    const writeErr = writeAtomic(path.join(dir, DISPATCH_FILE), `${JSON.stringify(record)}\n`);
    try {
      rmSync(modeFile, { force: true });
    } catch {}
    if (writeErr) return { error: `could not write ${dispatchRel(part)}: ${writeErr}` };
    id = newId;
    prevBgId = prev;
    driverMode = launchMode;
    return null;
  });
  if (opened.busy) return fail(opened.busy);
  if (opened.value) return result(o.out, dispatchLine(opened.value));
  // Every claude command runs outside the lock: the session of the replaced dispatch is stopped, then a new one launched.
  const base = { claude: o.claude, cwd, env };
  if (prevBgId) await claudeCall(o.stopSession, { ...base, id: prevBgId });
  const name = relayName(part, id);
  const launched = await claudeCall(o.launchSession, { ...base, name, prompt: relayMessage({ cwd, ownRoot: o.ownRoot, part, id, push }), permissionMode: driverMode, model: RELAY_SESSION_MODEL });
  let failure = null;
  let bgId = null;
  if (launched?.spawnError) failure = `launch failed: ${launched.spawnError}`;
  else if (launched?.timedOut) failure = `launch failed: did not end within ${Math.round(LAUNCH_MS / 1000)} seconds`;
  else if (launched?.code !== 0) failure = `launch failed: ended with code ${launched?.code}${firstLine(launched?.stderr) ? `: ${firstLine(launched.stderr)}` : ''}`;
  else {
    const got = parseLaunched(launched.stdout);
    // A launch line with another name still names a session this launch started: it is stopped below.
    if (got) bgId = got.id;
    if (!got || got.name !== name) failure = `launch failed: the output is not understood: ${firstLine(launched.stdout)}`;
  }
  // The launched session is confirmed in the list (it may be listed a little after the launch prints).
  let rows = null;
  let row = null;
  if (!failure) {
    const here = folderKey(cwd, o.platform);
    const began = Date.now();
    let lastError = 'no such row';
    for (;;) {
      const listed = listedRows(await claudeCall(o.listAgents, base));
      if (listed.rows) {
        rows = listed.rows;
        lastError = 'no such row';
        row = rows.find((r) => r && typeof r === 'object' && r.id === bgId && r.name === name && typeof r.cwd === 'string' && folderKey(r.cwd, o.platform) === here) ?? null;
        if (row) break;
      } else lastError = listed.error;
      const left = o.launchConfirmMs - (Date.now() - began);
      if (left <= 0) break;
      await sleep(Math.min(o.relayPollMs, left));
    }
    if (!row) failure = `launch failed: session ${bgId} is not in claude agents --json (${lastError})`;
  }
  // Lock B: the target joins the dispatch (even one already claimed); a failed launch closes the dispatch while it is open.
  const pid = Number(row?.pid);
  const target = bgId ? { bgId, name, sessionId: row?.sessionId ?? null, pid: Number.isInteger(pid) && pid > 0 ? pid : null } : null;
  const merged = await withLock(o, () => {
    const d = readDispatch(dir);
    if (!d || d.id !== id) return { none: `superseded: the dispatch of ${part} is no longer ${id}` };
    // A claimed dispatch whose session was only confirmed too late is kept: that session runs the part.
    if (!failure || (d.state === 'claimed' && bgId)) {
      const writeErr = rewrite(dir, d, { target });
      return writeErr ? { none: `launch failed: could not write ${dispatchRel(part)}: ${writeErr}` } : { ok: true };
    }
    if (d.state === 'open') rewrite(dir, d, { state: 'closed', reason: failure });
    return { none: failure };
  });
  if (!merged.value?.ok) {
    const stopped = bgId ? '; the launched session was stopped' : '';
    if (bgId) await claudeCall(o.stopSession, { ...base, id: bgId });
    const why = merged.busy ? `${failure ? `${failure}; ` : ''}${merged.busy}` : merged.value.none;
    return result(o.out, dispatchLine({ none: `${why}${stopped}` }));
  }
  // Only after a launch that holds: earlier relay sessions of this part in this folder are stopped (not another folder's, not this one).
  if (rows) {
    const here = folderKey(cwd, o.platform);
    for (const r of rows) {
      if (r && typeof r === 'object' && r.kind === 'background' && typeof r.id === 'string' && r.id && r.id !== bgId && typeof r.cwd === 'string' && folderKey(r.cwd, o.platform) === here && isRelayName(r.name, part)) await claudeCall(o.stopSession, { ...base, id: r.id });
    }
  }
  return result(o.out, dispatchLine({ dispatchId: id, target, resume: false, claimed: await seenClaimed(dir, id, target.pid, o) }));
}

/** Whether dispatch id is claimed (or already ended) within claimWaitMs; false at once when it cannot be any more. Only reads, without the lock: closing it is wait's job. */
async function seenClaimed(dir, id, pid, o) {
  const began = Date.now();
  for (;;) {
    const d = readDispatch(dir);
    if (d) {
      if (d.id !== id || d.state === 'closed') return false;
      if (d.state === 'claimed' || d.state === 'ended') return true;
    } else if (!existsSync(path.join(dir, DISPATCH_FILE))) return false;
    if (pid !== null && !o.alive(pid)) return false;
    const left = o.claimWaitMs - (Date.now() - began);
    if (left <= 0) return false;
    await sleep(Math.min(o.relayPollMs, left));
  }
}

/** Rewrites dispatch.json with fields: null, or the error text. */
const rewrite = (dir, d, fields) => writeAtomic(path.join(dir, DISPATCH_FILE), `${JSON.stringify({ ...d, ...fields })}\n`);

/** Why dispatch d is not dispatch id of part, or null. */
const notThis = (d, part, id) => (!d ? `no readable ${dispatchRel(part)}` : d.id !== id ? `dispatch ${id} is not the dispatch of ${part} (${d.id ?? 'unknown'})` : null);

async function claim(argv, o) {
  const [part, id, ...rest] = argv;
  if (!partAndId(part, id) || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const session = sessionPid(o.env, o.ppid, o.alive);
  if (session.error) return result(o.out, { claimed: false, reason: session.error });
  const dir = path.join(o.cwd, '.am', part);
  const got = await withLock(o, () => {
    const d = readDispatch(dir);
    const wrong = notThis(d, part, id);
    if (wrong) return { claimed: false, reason: wrong };
    if (d.state === 'claimed' && d.claimedBy === session.pid) return { claimed: true, reason: 'already claimed by this session' };
    if (d.state === 'claimed') return { claimed: false, reason: `dispatch ${id} is claimed by pid ${d.claimedBy}` };
    if (d.state !== 'open') return { claimed: false, reason: `dispatch ${id} is ${d.state ?? 'unknown'}${d.reason ? ` (${d.reason})` : ''}` };
    const writeErr = rewrite(dir, d, { state: 'claimed', claimedBy: session.pid, claimedAt: o.now() });
    return writeErr ? { claimed: false, reason: `could not write ${dispatchRel(part)}: ${writeErr}` } : { claimed: true, reason: '' };
  });
  return result(o.out, got.busy ? { claimed: false, reason: got.busy } : got.value);
}

async function outcome(argv, o) {
  const [part, id, status, stage, ...rest] = argv;
  const known = stage === '-' ? ['unable'] : AGENT_STAGES.includes(stage) ? [...MARKS[stage], 'BLOCKED', 'failed'] : [];
  if (!partAndId(part, id) || !known.includes(status) || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const session = sessionPid(o.env, o.ppid, o.alive);
  if (session.error) return result(o.out, { recorded: false, reason: session.error });
  const dir = path.join(o.cwd, '.am', part);
  const got = await withLock(o, () => {
    const d = readDispatch(dir);
    const wrong = notThis(d, part, id);
    if (wrong) return { recorded: false, reason: wrong };
    if (d.state === 'ended') return { recorded: false, reason: `dispatch ${id} has already ended (${d.outcome?.status ?? '?'})` };
    if (d.state !== 'claimed') return { recorded: false, reason: `dispatch ${id} is ${d.state ?? 'unknown'}, not claimed` };
    if (d.claimedBy !== session.pid) return { recorded: false, reason: `dispatch ${id} is claimed by pid ${d.claimedBy}, not this session (pid ${session.pid})` };
    const writeErr = rewrite(dir, d, { state: 'ended', outcome: { status, stage: stage === '-' ? null : stage, t: o.now() } });
    return writeErr ? { recorded: false, reason: `could not write ${dispatchRel(part)}: ${writeErr}` } : { recorded: true, reason: '' };
  });
  return result(o.out, got.busy ? { recorded: false, reason: got.busy } : got.value);
}

/** `mode <part>`: the mode the hook has just recorded for this session, else null (and a record that is not is removed). */
function mode(argv, o) {
  const [part, ...rest] = argv;
  if (!SLUG.test(part || '') || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const file = path.join(o.cwd, '.am', part, DRIVER_MODE_FILE);
  const dm = readJson(file);
  const own = typeof o.env.CLAUDE_CODE_SESSION_ID === 'string' && o.env.CLAUDE_CODE_SESSION_ID;
  const age = dm && typeof dm === 'object' && Number.isFinite(dm.t) ? o.now() - dm.t : NaN;
  if (dm && typeof dm === 'object' && own && dm.sessionId === own && age >= 0 && age <= MODE_FRESH_MS) return result(o.out, { ok: true, mode: dm.mode ?? null });
  if (existsSync(file)) {
    try {
      rmSync(file, { force: true });
    } catch {}
  }
  return result(o.out, { ok: true, mode: null });
}

async function close(argv, o) {
  const [part, id, reason, ...rest] = argv;
  if (!partAndId(part, id) || !String(reason || '').trim() || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const dir = path.join(o.cwd, '.am', part);
  const got = await withLock(o, () => {
    const d = readDispatch(dir);
    const wrong = notThis(d, part, id);
    if (wrong) return { closed: false, reason: wrong };
    if (d.state !== 'open') return { closed: false, reason: `dispatch ${id} is ${d.state ?? 'unknown'}, not open` };
    const writeErr = rewrite(dir, d, { state: 'closed', reason });
    return writeErr ? { closed: false, reason: `could not write ${dispatchRel(part)}: ${writeErr}` } : { closed: true, reason };
  });
  return result(o.out, got.busy ? { closed: false, reason: got.busy } : got.value);
}

async function wait(argv, o) {
  const [part, id, ...rest] = argv;
  if (!partAndId(part, id) || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const { now, alive } = o;
  const dir = path.join(o.cwd, '.am', part);
  const file = path.join(dir, DISPATCH_FILE);
  const began = Date.now();
  // Every claude call and lock wait of this wait ends by the deadline: a call gets only the time left (at most LIST_MS).
  const deadline = began + o.relayWaitMs + o.relaySlackMs;
  const budget = () => Math.min(LIST_MS, deadline - Date.now());
  const lockO = () => ({ ...o, lockWaitMs: Math.max(0, Math.min(o.lockWaitMs, deadline - Date.now())) });
  const base = { claude: o.claude, cwd: o.cwd, env: o.env };
  // Closes the dispatch as `state` when it is still as it was seen and `still()` still holds under the lock (a start may have
  // run while this waited for the lock): the result line, or null to look again.
  const closeAs = async (seen, state, text, still) => {
    const got = await withLock(lockO(), () => {
      const d = readDispatch(dir);
      if (!d || d.id !== seen.id || d.state !== seen.state || d.claimedBy !== seen.claimedBy || !still()) return null;
      return rewrite(dir, d, { state: 'closed', reason: `${state}: ${text}` }) ? null : waitLine({ state, reason: text });
    });
    return got.busy ? null : got.value;
  };
  // 이 호출이 마지막으로 본 기록(읽지 못했으면 null)과, 맡기 전(open)을 본 적이 있는지.
  let last = null;
  let seenOpen = false;
  const look = async () => {
    const d = readDispatch(dir);
    last = d;
    // An unreadable record (it may be being replaced) is looked at again; a missing one or another id was superseded.
    if (!d) return existsSync(file) ? null : waitLine({ state: 'closed', reason: 'superseded' });
    if (d.id !== id) return waitLine({ state: 'closed', reason: 'superseded' });
    if (d.state === 'closed') return waitLine({ state: 'closed', reason: d.reason ?? null });
    if (d.state === 'ended') return waitLine({ state: 'ended', status: d.outcome?.status, stage: d.outcome?.stage, progress: endedProgress(dir, d, now) });
    // 아래의 닫기가 잠금에 막혀 다시 보게 되어도 open 을 본 것은 남는다.
    if (d.state === 'open') seenOpen = true;
    const claimed = d.state === 'claimed';
    const live = claimed ? liveClaim(dir, { now, alive, staleMs: o.agentStaleMs }) : null;
    const done = finishedDispatch(d, dir, live);
    if (done) return waitLine({ state: 'ended', status: done.status, stage: done.stage, progress: endedProgress(dir, d, now) });
    const pid = claimed ? d.claimedBy : d.target?.pid;
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) return closeAs(d, 'gone', claimed ? `the session that claimed it (pid ${pid}) is not running` : `the target session (pid ${pid}) is not running`, () => !alive(pid));
    if (!claimed && now() - Number(d.t) > o.claimMs) return closeAs(d, 'unclaimed', `not claimed within ${Math.round(o.claimMs / 60000)} minutes`, () => true);
    const stale = () => now() - dispatchActivity(dir) > o.agentStaleMs;
    if (claimed && stale()) return closeAs(d, 'stale', `no activity for ${Math.round(o.agentStaleMs / 60000)} minutes`, stale);
    if (claimed && seenOpen) return waitLine({ state: 'started', progress: partProgress(dir, d, now()) });
    return listed(d);
  };
  // The launched session as `claude agents --json` shows it, read every relayListMs: blocked, or done with no open stage, or
  // gone from the list after it was listed, on two lists in a row with nothing recorded in between, closes the dispatch.
  // The count lives in this process only (writing it would move the activity it compares).
  let seenRow = null;
  let rowSession = null; // its session ID in the list, for a target without one
  let streak = { kind: null, activity: 0 };
  let lastList = -Infinity;
  const openStage = () => {
    const rec = readJson(path.join(dir, AGENT_RECORD));
    return Boolean(rec) && typeof rec === 'object' && !Array.isArray(rec) && !rec.ended;
  };
  const listed = async (d) => {
    const bgId = typeof d.target?.bgId === 'string' && d.target.bgId ? d.target.bgId : null;
    if (!bgId || Date.now() - lastList < o.relayListMs || Date.now() - began >= o.relayWaitMs) return null;
    const ms = budget();
    if (ms <= 0) return null;
    // A sessionId or pid in the target means dispatch already saw the session listed.
    if (seenRow === null) seenRow = d.target.sessionId != null || d.target.pid != null;
    const got = listedRows(await claudeCall(o.listAgents, { ...base, timeoutMs: ms }), ms);
    lastList = Date.now();
    if (!got.rows) {
      streak.kind = null;
      return null;
    }
    const row = got.rows.find((r) => r && typeof r === 'object' && r.id === bgId) ?? null;
    if (row) seenRow = true;
    if (row?.sessionId) rowSession = row.sessionId;
    let kind = null;
    if (row?.state === 'blocked') kind = 'blocked';
    else if (row?.state === 'done' && !openStage()) kind = 'gone-done';
    else if (!row && seenRow) kind = 'gone-missing';
    if (!kind) {
      streak.kind = null;
      return null;
    }
    // The list says the session does not work: a claim whose part already ended with a commit is taken as not live.
    const fin = finishedDispatch(d, dir, null);
    if (fin) return waitLine({ state: 'ended', status: fin.status, stage: fin.stage, progress: endedProgress(dir, d, now) });
    const activity = dispatchActivity(dir);
    if (kind !== streak.kind) {
      streak = { kind, activity };
      return null;
    }
    if (activity !== streak.activity) {
      streak.activity = activity;
      return null;
    }
    const still = () => dispatchActivity(dir) === streak.activity && !finishedDispatch(readDispatch(dir), dir, null);
    if (kind === 'blocked') return closeAs(d, 'blocked', `the launched session ${bgId} waits in claude agents --json (state blocked) and nothing was recorded for ${Math.round(o.relayListMs / 1000)} seconds`, still);
    return closeAs(d, 'gone', kind === 'gone-done' ? `the launched session ${bgId} is done with no outcome recorded` : `the launched session ${bgId} is no longer in claude agents --json`, still);
  };
  // Once wait prints a final line, the launched session is stopped, and removed from the list when the part ended well or
  // waits for the user (rm); the others stay stopped in the list to be looked at. Only this dispatch's session, by id, name
  // and folder. The result goes to `released` of an ended or closed record; done false (no time, list failed) is done again
  // by the next wait.
  const callError = (res) => (res?.spawnError ? res.spawnError : res?.timedOut ? 'timed out' : res?.code !== 0 ? `code ${res?.code}${firstLine(res?.stderr) ? `: ${firstLine(res.stderr)}` : ''}` : null);
  const release = async (r) => {
    if (r.state === 'running' || r.state === 'started' || (r.state === 'closed' && r.reason === 'superseded')) return;
    const d = readDispatch(dir);
    const bgId = typeof d?.target?.bgId === 'string' && d.target.bgId ? d.target.bgId : null;
    if (!d || d.id !== id || !bgId || d.released?.done === true) return;
    const action = r.state === 'ended' && [...COMMIT_DONE, 'NEEDS_DECISION', 'unable'].includes(r.status) ? 'rm' : 'stop';
    const rel = { action, stopped: false, removed: false, done: false, note: '' };
    const doIt = async () => {
      let ms = budget();
      if (ms <= 0) return void (rel.note = 'no time left');
      const got = listedRows(await claudeCall(o.listAgents, { ...base, timeoutMs: ms }), ms);
      if (!got.rows) return void (rel.note = `list failed: ${got.error}`);
      const row = got.rows.find((x) => x && typeof x === 'object' && x.id === bgId);
      rel.done = true;
      if (!row) return void (rel.note = 'not listed');
      if (row.name !== relayName(part, id) || typeof row.cwd !== 'string' || folderKey(row.cwd, o.platform) !== folderKey(o.cwd, o.platform)) return void (rel.note = `not this dispatch's session (${row.name})`);
      ms = budget();
      if (ms <= 0) {
        rel.done = false;
        return void (rel.note = 'no time left');
      }
      const stopErr = callError(await claudeCall(o.stopSession, { ...base, id: bgId, timeoutMs: ms }));
      if (stopErr) return void (rel.note = `stop failed: ${stopErr}`);
      rel.stopped = true;
      if (action !== 'rm') return;
      ms = budget();
      if (ms <= 0) {
        rel.done = false;
        return void (rel.note = 'no time left');
      }
      const rmErr = callError(await claudeCall(o.removeSession, { ...base, id: bgId, timeoutMs: ms }));
      if (rmErr) rel.note = `rm failed: ${rmErr}`;
      else rel.removed = true;
    };
    await doIt();
    // Written only to an ended or closed record: a write to a claimed one would move its activity and keep the claim live.
    await withLock(lockO(), () => {
      const cur = readDispatch(dir);
      if (cur && cur.id === id && (cur.state === 'ended' || cur.state === 'closed')) rewrite(dir, cur, { released: { ...rel, t: now() } });
    });
  };
  for (;;) {
    const r = await look();
    if (r) {
      await release(r);
      return result(o.out, { ...r, dispatchId: id });
    }
    const left = o.relayWaitMs - (Date.now() - began);
    if (left <= 0) {
      const at = now();
      const progress = partProgress(dir, last, at);
      if (progress) progress.activity = partActivity(dir, last, at, { env: o.env, sessionId: rowSession });
      return result(o.out, waitLine({ state: 'running', reason: last?.state === 'open' ? 'not claimed yet' : null, dispatchId: id, progress }));
    }
    await sleep(Math.min(o.relayPollMs, left));
  }
}

function readPlanText(o, slug) {
  try {
    return readFileSync(path.join(o.cwd, '.am', slug, 'plan.md'), 'utf8');
  } catch (err) {
    o.err.write(`cannot read .am/${slug}/plan.md: ${err?.message || err}\n`);
    return null;
  }
}

function card(argv, o) {
  const [slug, ...rest] = argv;
  if (!SLUG.test(slug || '') || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const text = readPlanText(o, slug);
  if (text === null) return 1;
  const { cards, error } = findCards(text);
  if (error) {
    o.err.write(`.am/${slug}/plan.md: ${error}\n`);
    return 1;
  }
  const lines = text.split('\n');
  const open = cards.filter((c) => !c.answered).map((c) => lines.slice(c.open + 1, c.end).map((l) => l.replace(/\r$/, '')).join('\n'));
  if (!open.length) {
    o.err.write(`.am/${slug}/plan.md has no open card\n`);
    return 2;
  }
  o.out.write(`${open.join('\n\n')}\n`);
  return 0;
}

function answer(argv, o) {
  const [slug, file, ...rest] = argv;
  if (!SLUG.test(slug || '') || !file || rest.length) {
    o.err.write(USAGE);
    return 1;
  }
  const { cwd, alive } = o;
  const rec = readJson(path.join(cwd, '.am', slug, AGENT_RECORD));
  if (rec && typeof rec === 'object' && !rec.ended && Number.isInteger(rec.pid) && rec.pid > 0 && alive(rec.pid)) {
    o.err.write(`the ${rec.stage} stage of .am/${slug} is still open (runId ${rec.runId}): end it first\n`);
    return 1;
  }
  const abs = path.resolve(cwd, file);
  let reply;
  try {
    if (statSync(abs).size > MAX_ANSWER_BYTES) {
      o.err.write(`${file} is larger than ${MAX_ANSWER_BYTES} bytes\n`);
      return 1;
    }
    reply = readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    o.err.write(`cannot read ${file}: ${err?.message || err}\n`);
    return 1;
  }
  if (!reply.trim()) {
    o.err.write(`${file} is empty\n`);
    return 1;
  }
  const answerLines = reply.replace(/(\r?\n)+$/, '').split(/\r?\n/);
  if (answerLines.some((l) => l.trimStart().startsWith(CARD_PREFIX))) {
    o.err.write(`${file} holds a line that starts with ${CARD_PREFIX}\n`);
    return 1;
  }
  const text = readPlanText(o, slug);
  if (text === null) return 1;
  const { cards, error } = findCards(text);
  if (error) {
    o.err.write(`.am/${slug}/plan.md: ${error}\n`);
    return 1;
  }
  const open = cards.filter((c) => !c.answered);
  if (!open.length) {
    o.err.write(`.am/${slug}/plan.md has no open card\n`);
    return 2;
  }
  const lines = text.split('\n');
  // From the last card back, so the line indexes of the earlier ones hold.
  for (const c of [...open].reverse()) {
    const cr = lines[c.end].endsWith('\r') ? '\r' : '';
    const indent = (l) => /^\s*/.exec(l)[0];
    lines.splice(c.end, 0, `${ANSWER_LINE}${cr}`, ...answerLines.map((l) => `${l}${cr}`));
    lines[c.open] = `${indent(lines[c.open])}${CARD_ANSWERED}${lines[c.open].endsWith('\r') ? '\r' : ''}`;
  }
  const writeErr = writeAtomic(path.join(cwd, '.am', slug, 'plan.md'), lines.join('\n'));
  if (writeErr) {
    o.err.write(`cannot write .am/${slug}/plan.md: ${writeErr}\n`);
    return 1;
  }
  return result(o.out, { answered: open.length });
}

/** Runs one subcommand. Returns the exit code. */
export async function main(argv, { cwd = process.cwd(), env = process.env, ownRoot = OWN_ROOT, plugins = pluginList, core = null, out = process.stdout, err = process.stderr, now = Date.now, alive = pidAlive, ppid = process.ppid, pollMs = POLL_MS, waitMs = WAIT_MS, graceMs = GRACE_MS, settleMs = RECORD_SETTLE_MS, agentStaleMs = AGENT_STALE_MS, lockWaitMs = LOCK_WAIT_MS, newRunId: makeRunId = newRunId, newDispatchId = newRunId, claude = ['claude'], listAgents: list = listAgents, launchSession: launch = launchSession, stopSession: stop = stopSession, removeSession: remove = removeSession, launchConfirmMs = LAUNCH_CONFIRM_MS, platform = process.platform, relayWaitMs = RELAY_WAIT_MS, relayPollMs = POLL_MS, relayListMs = RELAY_LIST_MS, relaySlackMs = RELAY_SLACK_MS, claimMs = CLAIM_MS, claimWaitMs = CLAIM_WAIT_MS, stageWorktree = null, originalState = null } = {}) {
  // `claude plugin list --json` 는 한 번만 읽고 core 찾기와 옛 세션 확인이 같이 쓴다.
  let listed;
  const listOnce = () => (listed === undefined ? (listed = plugins() ?? null) : listed);
  const o = { cwd, env, ownRoot, plugins: listOnce, core: core ?? (() => findCore(OWN_ROOT, { list: listOnce })), out, err, now, alive, ppid, pollMs, waitMs, graceMs, settleMs, agentStaleMs, lockWaitMs, newRunId: makeRunId, newDispatchId, claude, listAgents: list, launchSession: launch, stopSession: stop, removeSession: remove, launchConfirmMs, platform, relayWaitMs, relayPollMs, relayListMs, relaySlackMs, claimMs, claimWaitMs, stageWorktree, originalState };
  const [command, ...rest] = argv;
  if (command === 'start') return start(rest, o);
  if (command === 'rules') return rules(rest, o);
  if (command === 'settle') return settle(rest, o);
  if (command === 'end') return end(rest, o);
  if (command === 'dispatch') return dispatch(rest, o);
  if (command === 'mode') return mode(rest, o);
  if (command === 'claim') return claim(rest, o);
  if (command === 'outcome') return outcome(rest, o);
  if (command === 'wait') return wait(rest, o);
  if (command === 'close') return close(rest, o);
  if (command === 'card') return card(rest, o);
  if (command === 'answer') return answer(rest, o);
  err.write(USAGE);
  return 1;
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  main(process.argv.slice(2), { env: process.env }).then((code) => {
    process.exitCode = code;
  });
}
