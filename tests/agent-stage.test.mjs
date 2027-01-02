// Run: node --test tests/agent-stage.test.mjs
// The am-auto:agent stage starter and ender: start (lock, waits, records, rules and skill files, model and effort), end
// (runId, once, under the lock), card and answer (the cards and answers as written), and the relay commands (dispatch
// launches a background session through fake claude commands; claim, outcome, wait, close).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_LINE, CARD_ANSWERED, CARD_END, CARD_OPEN, CLAIM_WAIT_MS, MAX_ANSWER_BYTES, PARENT_SESSION_VARS, RELAY_LIST_MS, RELAY_WAIT_MS, findCards, isRelayName, launchEnv, main, newRunId, RELAY_SESSION_MODEL, RELAY_SETTINGS, TRANSCRIPT_TAIL_BYTES, parseAgents, parseLaunched, partActivity, partProgress, relayMessage, relayName, startArgs } from '../auto/scripts/agent-stage.mjs';
import { AGENT_RECORD, AGENT_STALE_MS, NOW_FILE, agentRules, inlineSkill, worktreeRule } from '../auto/scripts/stage.mjs';
import { main as worktreeMain } from '../auto/scripts/worktree.mjs';
import { frontmatterModels } from '../plugin/scripts/user-models.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWN = path.join(REPO, 'auto'); // am-auto: stage agents, claude-opinion
const AM = path.join(REPO, 'plugin'); // the core am: skills
// main 의 머지를 열린 채 남긴다: 옛 버전의 머지나 git 훅이 커밋을 거절한 머지와 같다.
const KEEP_OPEN = ['config', 'branch.main.mergeOptions', '--no-ff --no-commit'];
const LIVE = 101;
const OTHER = 103;
const DEAD = 102;
const SHELL = 999;
const aliveOnly = (pid) => pid === LIVE || pid === OTHER || pid === SHELL || pid === process.pid;
const SMALL = '# p\n## Summary\n- Scale: 1 implementation runs, 1 commits\n## Steps\n1. a. Check: x\n';
const KEYS = ['agent', 'rules', 'skill', 'runId', 'model', 'effort', 'wait', 'note', 'error'];

function makeRepo(t, { plan = null, request = 'Fix the typo' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'am-agent-stage-'));
  const cfg = mkdtempSync(path.join(os.tmpdir(), 'am-agent-stage-cfg-'));
  t.after(() => Promise.all([dir, cfg].map((d) => rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))));
  mkdirSync(path.join(dir, '.am', 'demo'), { recursive: true });
  if (request !== null) writeFileSync(path.join(dir, '.am', 'demo', 'request.md'), request);
  if (plan !== null) writeFileSync(path.join(dir, '.am', 'demo', 'plan.md'), plan);
  return { dir, cfg };
}

/** A core lookup that finds `root`. */
const coreAt = (root) => () => ({ root, source: 'list', version: '0.1.66' });
let ids = 0;
async function run({ dir, cfg }, argv, opts = {}) {
  let out = '';
  let err = '';
  const env = { CLAUDE_CONFIG_DIR: cfg, CLAUDE_PID: String(LIVE), ...(opts.env || {}) };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const code = await main(argv, { cwd: dir, ownRoot: OWN, core: coreAt(AM), alive: aliveOnly, ppid: SHELL, pollMs: 10, waitMs: 80, settleMs: 0, lockWaitMs: 60, newRunId: () => `r${++ids}-abcdef`, ...opts, env, out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
  let json = null;
  try {
    json = JSON.parse(out);
  } catch {
    // Not a JSON line.
  }
  return { code, out, err, json };
}

const read = (dir, rel) => readFileSync(path.join(dir, rel), 'utf8');
const events = (dir, slug = 'demo') => (existsSync(path.join(dir, '.am', slug, 'progress.jsonl')) ? read(dir, `.am/${slug}/progress.jsonl`).trim().split('\n').map((l) => JSON.parse(l)) : []);
function taskEvents(dir, slug, lines) {
  mkdirSync(path.join(dir, '.am', slug), { recursive: true });
  writeFileSync(path.join(dir, '.am', slug, 'progress.jsonl'), lines.map((l) => `${JSON.stringify({ t: new Date().toISOString(), ...l })}\n`).join(''));
}
const fm = (name) => frontmatterModels(path.join(OWN, 'agents', `${name}.md`));

test('startArgs and newRunId: the stage, slug and flags, each flag once', () => {
  assert.deepEqual(startArgs(['do', 'demo', '--fix', '--push']), { stage: 'do', slug: 'demo', push: true, fix: true, part: false, worktree: false, dispatch: null });
  assert.equal(startArgs(['do', 'demo', '--worktree']).worktree, true);
  assert.deepEqual(startArgs(['plan', 'demo-p1', '--part', '--worktree']), { stage: 'plan', slug: 'demo-p1', push: false, fix: false, part: true, worktree: true, dispatch: null });
  for (const bad of [['handover', 'demo'], ['plan', 'Demo'], ['plan'], ['plan', 'demo', '--push', '--push'], ['plan', 'demo', '--solo'], ['plan', 'demo', 'x'], ['plan', 'demo', '--worktree']]) assert.equal(startArgs(bad), null, bad.join(' '));
  assert.match(newRunId(), /^[a-z0-9]+-[a-f0-9]{6}$/);
});

test('start: under the lock it writes stage.json, the skill and rules files and a start event with CLAUDE_PID, then prints one JSON line', async (t) => {
  const repo = makeRepo(t);
  const r = await run(repo, ['start', 'plan', 'demo']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(r.json), KEYS);
  const { model, effort } = fm('stage-plan');
  const runId = r.json.runId;
  assert.match(runId, /^r\d+-abcdef$/);
  assert.deepEqual(r.json, { agent: 'am-auto:stage-plan', rules: '.am/demo/rules-plan.md', skill: '.am/demo/skill-plan.md', runId, model, effort, wait: null, note: null, error: null });
  assert.equal(r.out.split('\n').length, 2, 'one line');
  const rec = JSON.parse(read(repo.dir, `.am/demo/${AGENT_RECORD}`));
  assert.deepEqual({ ...rec, t: 0 }, { pid: LIVE, runId, stage: 'plan', slug: 'demo', push: false, fix: false, part: false, core: AM, t: 0 });
  assert.equal(read(repo.dir, '.am/demo/rules-plan.md'), agentRules('plan', 'demo', { runId, ownRoot: OWN }));
  assert.equal(read(repo.dir, '.am/demo/skill-plan.md'), inlineSkill(read(AM, 'skills/plan/SKILL.md'), 'Read the request in .am/demo/request.md (slug demo)', AM));
  assert.ok(!read(repo.dir, '.am/demo/skill-plan.md').startsWith('---'));
  const ev = events(repo.dir);
  assert.equal(ev.length, 1);
  assert.deepEqual({ ...ev[0], t: 0 }, { t: 0, ev: 'start', text: 'stage plan started', pid: LIVE, stage: 'plan' });
  assert.ok(!existsSync(path.join(repo.dir, '.am', '.admission.lock')), 'the lock is released');
  assert.ok(existsSync(path.join(repo.dir, '.am', '.gitignore')));
  // Each stage needs its input.
  const none = await run(makeRepo(t), ['start', 'do', 'demo']);
  assert.match(none.json.error, /no \.am\/demo\/plan\.md/);
  const bad = await run(repo, ['start', 'plan', 'demo', '--bogus']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /^usage:/);
});

test('start: another run of the working tree makes it wait (one note, nothing written); once that ends it starts', async (t) => {
  const repo = makeRepo(t);
  taskEvents(repo.dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  const r = await run(repo, ['start', 'plan', 'demo']);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.json), KEYS);
  assert.match(r.json.wait, /waiting for another run of this repository: a \(do stage running\)/);
  for (const k of KEYS.filter((k) => k !== 'wait')) assert.equal(r.json[k], null, k);
  assert.deepEqual(events(repo.dir).map((e) => [e.ev, e.stage]), [['note', 'wait']], 'one wait note over several looks');
  assert.ok(!existsSync(path.join(repo.dir, '.am', 'demo', AGENT_RECORD)));
  assert.ok(!existsSync(path.join(repo.dir, '.am', 'demo', 'rules-plan.md')));
  taskEvents(repo.dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'commit' }, { ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED' }]);
  const go = await run(repo, ['start', 'plan', 'demo']);
  assert.equal(go.json.agent, 'am-auto:stage-plan');
  assert.deepEqual(events(repo.dir).map((e) => e.ev), ['note', 'start']);
  // Another stage taking the start lock right now is waited for too.
  const held = makeRepo(t);
  writeFileSync(path.join(held.dir, '.am', '.admission.lock'), JSON.stringify({ pid: OTHER, t: Date.now() }));
  assert.match((await run(held, ['start', 'plan', 'demo'])).json.wait, /another stage of this repository is starting \(pid 103\)/);
});

/** Leaves a start lock of `pid` made `minutes` ago; {file, kept}: kept checks that it is still there as it was. */
function oldStartLock(dir, minutes, pid = OTHER) {
  const file = path.join(dir, '.am', '.admission.lock');
  const at = new Date(Date.now() - minutes * 60000);
  const text = JSON.stringify({ pid, t: at.getTime() });
  writeFileSync(file, text);
  utimesSync(file, at, at);
  return { file, kept: () => assert.equal(readFileSync(file, 'utf8'), text, 'the lock is not taken away') };
}

test('start: a start lock an old live pid holds is an error after the whole wait and the settle time, and is never taken away', async (t) => {
  const repo = makeRepo(t);
  const start = async (opts) => (await run(repo, ['start', 'plan', 'demo'], opts)).json;
  const old = oldStartLock(repo.dir, 21);
  const began = Date.now();
  const r = await start({ waitMs: 300 });
  assert.ok(Date.now() - began >= 290, 'not before the wait is over');
  assert.deepEqual([r.wait, r.runId], [null, null]);
  assert.match(r.error, /^the start lock \.am\/\.admission\.lock has been held by pid 103 for 21 minutes.*agent-stage\.mjs, worktree\.mjs or stage\.mjs.*delete the file \.am\/\.admission\.lock/);
  old.kept();
  assert.ok(!existsSync(path.join(repo.dir, '.am', 'demo', AGENT_RECORD)));
  // 막 시작했거나 절전에서 깬 동안, 그리고 20분이 안 된 잠금은 기다린다.
  assert.match((await start({ settleMs: 60000 })).wait, /is starting \(pid 103\)/);
  old.kept();
  const young = oldStartLock(repo.dir, 19);
  assert.match((await start()).wait, /is starting \(pid 103\)/);
  young.kept();
  // 죽은 pid 의 잠금은 전처럼 걷어 낸다.
  const dead = oldStartLock(repo.dir, 21, DEAD);
  assert.equal((await start()).agent, 'am-auto:stage-plan');
  assert.ok(!existsSync(dead.file));
});

test('start: push, fix and part', async (t) => {
  const repo = makeRepo(t, { plan: SMALL });
  const push = await run(repo, ['start', 'commit', 'demo', '--push']);
  assert.equal(push.json.agent, 'am-auto:stage-commit-push');
  assert.equal(push.json.model, fm('stage-commit-push').model);
  assert.ok(read(repo.dir, push.json.rules).includes('(the push keyword is that confirmation for the push)'));
  assert.equal(read(repo.dir, push.json.skill), inlineSkill(read(AM, 'skills/commit/SKILL.md'), 'push', AM));
  await run(repo, ['end', 'demo', push.json.runId, 'COMMITTED']);
  const fix = await run(repo, ['start', 'do', 'demo', '--fix']);
  assert.equal(fix.json.agent, 'am-auto:stage-do');
  assert.ok(read(repo.dir, fix.json.rules).includes('Read .am/demo/check.md first'));
  assert.equal(JSON.parse(read(repo.dir, `.am/demo/${AGENT_RECORD}`)).fix, true);
  // A part of demo: not held by its owner's gap between stages.
  const part = makeRepo(t, { plan: SMALL });
  mkdirSync(path.join(part.dir, '.am', 'demo-p1'));
  writeFileSync(path.join(part.dir, '.am', 'demo-p1', 'request.md'), 'Part 1 of 2 of .am/demo/plan.md: steps 1-2');
  taskEvents(part.dir, 'demo', [{ ev: 'start', text: 's', pid: DEAD, stage: 'plan' }, { ev: 'end', text: 'e', stage: 'plan', status: 'READY' }]);
  const p = await run(part, ['start', 'plan', 'demo-p1', '--part']);
  assert.equal(p.json.error, null, p.json.error);
  assert.equal(p.json.agent, 'am-auto:stage-plan');
  const rules = read(part.dir, p.json.rules);
  assert.ok(rules.includes('This is a part plan') && !rules.includes('## Parts'));
  assert.equal(JSON.parse(read(part.dir, `.am/demo-p1/${AGENT_RECORD}`)).part, true);
  // Without --part the owner's gap holds it.
  const plain = makeRepo(t, { plan: SMALL });
  mkdirSync(path.join(plain.dir, '.am', 'demo-p1'));
  writeFileSync(path.join(plain.dir, '.am', 'demo-p1', 'request.md'), 'Part 1 of 2 of .am/demo/plan.md: steps 1-2');
  taskEvents(plain.dir, 'demo', [{ ev: 'start', text: 's', pid: DEAD, stage: 'plan' }, { ev: 'end', text: 'e', stage: 'plan', status: 'READY' }]);
  assert.match((await run(plain, ['start', 'plan', 'demo-p1'])).json.wait, /demo \(between stages\)/);
  // A part slug, its request's first words and the owner's plan are all required.
  assert.match((await run(makeRepo(t), ['start', 'plan', 'demo', '--part'])).json.error, /--part needs a part slug/);
  const wrong = makeRepo(t, { plan: SMALL });
  mkdirSync(path.join(wrong.dir, '.am', 'demo-p2'));
  writeFileSync(path.join(wrong.dir, '.am', 'demo-p2', 'request.md'), 'Part 1 of 2 of .am/demo/plan.md: steps 1-2');
  assert.match((await run(wrong, ['start', 'plan', 'demo-p2', '--part'])).json.error, /does not start with `Part 2 of <N> of \.am\/demo\/plan\.md:`/);
  const orphan = makeRepo(t);
  mkdirSync(path.join(orphan.dir, '.am', 'x-p1'));
  writeFileSync(path.join(orphan.dir, '.am', 'x-p1', 'request.md'), 'Part 1 of 2 of .am/x/plan.md: steps');
  assert.match((await run(orphan, ['start', 'plan', 'x-p1', '--part'])).json.error, /no \.am\/x\/plan\.md/);
  assert.ok(!existsSync(path.join(orphan.dir, '.am', 'x-p1', AGENT_RECORD)));
});

test('start --worktree: the record names the worktree and the open merge, and the rules say where to work; a wrong state starts nothing', async (t) => {
  const repo = makeRepo(t, { plan: SMALL });
  const { dir } = repo;
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  writeFileSync(path.join(dir, '.gitignore'), '.am/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  const tree = async (command) => {
    let out = '';
    await worktreeMain([command, 'demo'], { cwd: dir, out: { write: (s) => (out += s) } });
    return JSON.parse(out);
  };
  const rec = () => JSON.parse(read(dir, `.am/demo/${AGENT_RECORD}`));
  const root = path.resolve(dir).split(path.sep).join('/');
  const none = await run(repo, ['start', 'do', 'demo', '--worktree']);
  assert.match(none.json.error, /no \.am\/demo\/worktree\.json/);
  assert.ok(!existsSync(path.join(dir, '.am', 'demo', AGENT_RECORD)));
  const { worktree } = await tree('open');
  const go = async (...args) => {
    const r = await run(repo, ['start', ...args]);
    assert.equal(r.json.error, null);
    const rules = read(dir, r.json.rules);
    const seen = rec();
    await run(repo, ['end', 'demo', r.json.runId, 'BLOCKED']);
    return { rules, rec: seen, runId: r.json.runId };
  };
  const impl = await go('do', 'demo', '--worktree');
  assert.deepEqual([impl.rec.worktree, impl.rec.merge], [worktree, false]);
  assert.equal(impl.rules, agentRules('do', 'demo', { runId: impl.runId, ownRoot: OWN, worktree: { dir: worktree, root, merge: false } }));
  assert.ok(impl.rules.includes(`cd "${worktree}" && `) && impl.rules.includes(`${root}/.am/`));
  assert.match((await run(repo, ['start', 'check', 'demo', '--worktree'])).json.error, /not merged into the original folder/);
  writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
  git(worktree, 'commit', '-q', '-am', 'feat: x');
  git(dir, ...KEEP_OPEN);
  assert.equal((await tree('merge')).state, 'merged');
  for (const args of [['do', 'demo', '--fix', '--worktree'], ['check', 'demo', '--worktree'], ['commit', 'demo', '--worktree']]) {
    const s = await go(...args);
    assert.deepEqual([s.rec.worktree, s.rec.merge], [worktree, true], args.join(' '));
    assert.ok(s.rules.includes('merge is open') || s.rules.includes('open merge'), args.join(' '));
  }
  assert.match((await run(repo, ['start', 'do', 'demo', '--worktree'])).json.error, /already merged/);
  // While another run holds the folder the index is left alone; once it starts, the note names what it unstaged.
  writeFileSync(path.join(dir, 'user.txt'), 'mine\n');
  git(dir, 'add', 'user.txt');
  taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  assert.match((await run(repo, ['start', 'commit', 'demo', '--worktree'])).json.wait, /another run/);
  assert.match(git(dir, 'diff', '--cached', '--name-only'), /user\.txt/);
  rmSync(path.join(dir, '.am', 'a'), { recursive: true });
  const unstaged = await run(repo, ['start', 'commit', 'demo', '--worktree']);
  assert.match(unstaged.json.note, /unstaged .*user\.txt/);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'a.txt');
  await run(repo, ['end', 'demo', unstaged.json.runId, 'BLOCKED']);
  const push = await go('commit', 'demo', '--push', '--worktree');
  assert.deepEqual([push.rec.worktree, push.rec.merge], [null, false]);
  assert.ok(push.rules.includes('This stage only pushes'));
  // Without the flag nothing of it is in the record or the rules, whatever worktree.json says.
  const plain = await go('check', 'demo');
  assert.ok(!('worktree' in plain.rec) && !('merge' in plain.rec));
  assert.equal(plain.rules, agentRules('check', 'demo', { runId: plain.runId, ownRoot: OWN }));
});

test('start --worktree: inWorktree goes to stage.json and the rules, parts to the rules only', async (t) => {
  const repo = makeRepo(t, { plan: SMALL });
  const { dir } = repo;
  const root = path.resolve(dir).split(path.sep).join('/');
  const worktree = `${root}/.claude/worktrees/demo`;
  const go = async (stage, tree) => {
    const seen = [];
    const stageWorktree = async (cwd, slug, opts) => {
      seen.push([cwd, slug, opts.stage]);
      return { worktree, ...tree };
    };
    const r = await run(repo, ['start', stage, 'demo', '--worktree'], { stageWorktree });
    assert.equal(r.json.error, null);
    assert.deepEqual(seen, [[dir, 'demo', stage]]);
    const out = { rules: read(dir, r.json.rules), rec: JSON.parse(read(dir, `.am/demo/${AGENT_RECORD}`)), runId: r.json.runId };
    await run(repo, ['end', 'demo', r.json.runId, 'BLOCKED']);
    return out;
  };
  const inside = await go('check', { merge: false, inWorktree: true });
  assert.deepEqual([inside.rec.worktree, inside.rec.merge, inside.rec.inWorktree], [worktree, false, true]);
  assert.equal(inside.rules, agentRules('check', 'demo', { runId: inside.runId, ownRoot: OWN, worktree: { dir: worktree, merge: false, root, inWorktree: true, parts: false } }));
  const end = await go('check', { merge: true, parts: true });
  assert.ok(!('inWorktree' in end.rec));
  assert.deepEqual([end.rec.worktree, end.rec.merge], [worktree, true]);
  assert.equal(end.rules, agentRules('check', 'demo', { runId: end.runId, ownRoot: OWN, worktree: { dir: worktree, merge: true, root, inWorktree: false, parts: true } }));
  const reasons = await go('commit', { merge: true, parts: true, notes: ['kept both'] });
  assert.ok(reasons.rules.includes('"kept both"'), 'the reasons of resolved conflicts reach the commit stage');
  assert.ok(!('notes' in reasons.rec));
  // Only `true` counts.
  const loose = await go('check', { merge: false, inWorktree: 'yes' });
  assert.ok(!('inWorktree' in loose.rec));
});

/** A git repository with a committed a.txt and b.txt, .am/ ignored, and a worktree.mjs runner. */
function gitRepo(t) {
  const repo = makeRepo(t, { plan: SMALL });
  const { dir } = repo;
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  writeFileSync(path.join(dir, '.gitignore'), '.am/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  const tree = async (command, task = 'demo') => {
    let out = '';
    await worktreeMain([command, task], { cwd: dir, out: { write: (s) => (out += s) } });
    return JSON.parse(out);
  };
  return { repo, dir, git, tree, root: path.resolve(dir).split(path.sep).join('/') };
}

// rules 는 CLAUDE_PID 없이 돌고 stage.json·progress.jsonl·skill 파일을 만들지 않는다.
const codexRun = (repo, argv, opts = {}) => run(repo, argv, { ...opts, env: { CLAUDE_PID: undefined, ...(opts.env || {}) } });
const noStageFiles = (dir, task = 'demo') => {
  for (const name of readdirSync(path.join(dir, '.am', task))) assert.ok(name !== AGENT_RECORD && name !== 'progress.jsonl' && !name.startsWith('skill-'), name);
};

test('rules --codex: the Codex rules file and the original folder before the stage, with no stage record', async (t) => {
  const { repo, dir, git, tree, root } = gitRepo(t);
  const { worktree } = await tree('open');
  writeFileSync(path.join(dir, 'user.txt'), 'mine\n');
  const r = await codexRun(repo, ['rules', 'do', 'demo', '--codex']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { rules: '.am/demo/rules-do.md', wait: null, note: null, error: null });
  assert.equal(r.out.split('\n').length, 2, 'one line');
  assert.equal(read(dir, '.am/demo/rules-do.md'), worktreeRule('do', 'demo', { dir: worktree, root, merge: false, inWorktree: true, parts: false, ownRoot: OWN, codex: true }));
  const rec = JSON.parse(read(dir, '.am/demo/codex-stage.json'));
  assert.deepEqual({ ...rec, snapshot: null, t: 0 }, { stage: 'do', task: 'demo', fix: false, push: false, worktree, merge: false, inWorktree: true, parts: false, head: git(dir, 'rev-parse', 'HEAD'), mergeHead: null, saved: null, snapshot: null, t: 0 });
  assert.match(rec.snapshot['user.txt'], /^\?\? [0-9a-f]{64}$/);
  noStageFiles(dir);
  // The merge open: mergeHead is the branch commit, saved a commit on HEAD alone with the folder as it is; the index stays.
  rmSync(path.join(dir, 'user.txt'));
  writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
  git(worktree, 'commit', '-q', '-am', 'feat: x');
  const branchCommit = git(worktree, 'rev-parse', 'HEAD');
  git(dir, ...KEEP_OPEN);
  assert.equal((await tree('merge')).state, 'merged');
  writeFileSync(path.join(dir, 'b.txt'), 'B\n');
  const head = git(dir, 'rev-parse', 'HEAD');
  const staged = git(dir, 'diff', '--cached', '--name-only');
  const c = await codexRun(repo, ['rules', 'commit', 'demo', '--codex']);
  assert.deepEqual(c.json, { rules: '.am/demo/rules-commit.md', wait: null, note: null, error: null });
  assert.equal(read(dir, '.am/demo/rules-commit.md'), worktreeRule('commit', 'demo', { dir: worktree, root, merge: true, inWorktree: false, parts: false, ownRoot: OWN, codex: true }));
  const merged = JSON.parse(read(dir, '.am/demo/codex-stage.json'));
  assert.equal(merged.stage, 'commit');
  assert.equal(merged.head, head);
  assert.equal(merged.mergeHead, branchCommit);
  assert.match(merged.saved, /^[0-9a-f]{40}$/);
  assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', merged.saved), `${merged.saved} ${head}`);
  assert.equal(git(dir, 'diff', merged.saved), '');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), staged);
  assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), branchCommit);
  assert.ok(!existsSync(path.join(dir, '.git', 'am-stage-index')), 'the temporary index is removed');
  noStageFiles(dir);
});

test('a task whose work is committed by merge: start --worktree and rules --codex give its stages the same range', async (t) => {
  const { repo, dir, git, tree, root } = gitRepo(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  const { worktree } = await tree('open');
  writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
  git(worktree, 'commit', '-q', '-am', 'feat: x');
  const { commit } = await tree('merge');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), commit);
  const range = { base, commit };
  for (const [stage, ...flags] of [['check'], ['do', '--fix'], ['commit']]) {
    const fix = flags.includes('--fix');
    const c = await codexRun(repo, ['rules', stage, 'demo', ...flags, '--codex']);
    assert.equal(c.json.error, null);
    const codex = read(dir, c.json.rules);
    assert.equal(codex, worktreeRule(stage, 'demo', { dir: worktree, root, merge: false, fix, range, ownRoot: OWN, codex: true }), stage);
    const s = await run(repo, ['start', stage, 'demo', ...flags, '--worktree']);
    assert.equal(s.json.error, null);
    const claude = read(dir, s.json.rules);
    assert.equal(claude, agentRules(stage, 'demo', { fix, runId: s.json.runId, ownRoot: OWN, worktree: { dir: worktree, root, merge: false, range } }), stage);
    for (const text of [codex, claude]) assert.ok(text.includes(`\`git diff ${base} ${commit}\``), stage);
    await run(repo, ['end', 'demo', s.json.runId, 'BLOCKED']);
    for (const name of [AGENT_RECORD, 'progress.jsonl']) rmSync(path.join(dir, '.am', 'demo', name));
  }
});

test('rules --codex: refusals and waits write nothing; bad arguments print the usage', async (t) => {
  const { repo, dir, tree } = gitRepo(t);
  const nothing = () => {
    for (const name of ['codex-stage.json', 'rules-do.md']) assert.ok(!existsSync(path.join(dir, '.am', 'demo', name)), name);
    noStageFiles(dir);
  };
  const refused = async (re) => {
    const r = await codexRun(repo, ['rules', 'do', 'demo', '--codex']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.json.rules, r.json.wait], [null, null]);
    assert.match(r.json.error, re);
    nothing();
  };
  const waits = async (re) => {
    const r = await codexRun(repo, ['rules', 'do', 'demo', '--codex']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.json.rules, r.json.note, r.json.error], [null, null, null]);
    assert.match(r.json.wait, re);
    nothing();
  };
  await refused(/no \.am\/demo\/worktree\.json/);
  await tree('open');
  // The start lock held by a live pid.
  const lock = path.join(dir, '.am', '.admission.lock');
  writeFileSync(lock, JSON.stringify({ pid: OTHER, t: Date.now() }));
  await waits(/^waiting for another run of this repository: another stage of this repository is starting \(pid 103\)$/);
  // start 와 달리 오래된 잠금에도 오류를 내지 않고 기다린다.
  const old = oldStartLock(dir, 21);
  await waits(/^waiting for another run of this repository: another stage of this repository is starting \(pid 103\)$/);
  old.kept();
  rmSync(lock);
  // A live stage of another task.
  taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  await waits(/^waiting for another run of this repository: a \(do stage running\)$/);
  rmSync(path.join(dir, '.am', 'a'), { recursive: true });
  // A live claim on the task.
  const claim = path.join(dir, '.am', 'demo', 'dispatch.json');
  writeFileSync(claim, JSON.stringify({ id: 'x1-abcdef', part: 'demo', target: { bgId: 'b-A', name: 'A' }, state: 'claimed', claimedBy: OTHER, claimedAt: Date.now(), t: Date.now() }));
  await refused(/is being run by session A/);
  rmSync(claim);
  // A live Claude Code stage of the task.
  taskEvents(dir, 'demo', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  const own = await codexRun(repo, ['rules', 'do', 'demo', '--codex']);
  assert.deepEqual([own.json.rules, own.json.wait], [null, null]);
  assert.match(own.json.error, /^the do stage of this task \(pid 103\) has not ended$/);
  rmSync(path.join(dir, '.am', 'demo', 'progress.jsonl'));
  nothing();
  // The temporary merge of trial open.
  const recFile = path.join(dir, '.am', 'demo', 'worktree.json');
  const rec = JSON.parse(read(dir, '.am/demo/worktree.json'));
  writeFileSync(recFile, JSON.stringify({ ...rec, trial: { task: 'demo' } }));
  await refused(/temporary merge of demo is open/);
  writeFileSync(recFile, JSON.stringify(rec));
  const ok = await codexRun(repo, ['rules', 'do', 'demo', '--codex']);
  assert.equal(ok.json.error, null);
  for (const bad of [['rules', 'plan', 'demo'], ['rules', 'plan', 'demo', '--codex', '--fix'], ['rules', 'plan', 'demo', '--push', '--codex'], ['rules', 'do', 'demo'], ['rules', 'do', 'demo', '--codex', '--codex'], ['rules', 'do', 'demo', '--codex', '--part'], ['rules', 'merge', 'demo'], ['rules', 'merge', 'demo', '--codex', '--fix'], ['rules', 'merge', 'demo', '--push', '--codex']]) {
    const r = await codexRun(repo, bad);
    assert.equal(r.code, 1, bad.join(' '));
    assert.match(r.err, /^usage:/);
  }
  assert.match((await codexRun(makeRepo(t), ['rules', 'do', 'demo', '--codex'])).json.error, /no \.am\/demo\/plan\.md/);
  noStageFiles(dir);
});

const until = async (check) => {
  for (const began = Date.now(); !check(); ) {
    assert.ok(Date.now() - began < 20000, 'not reached in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('rules --codex: it waits without holding the lock and goes on once the other run ends', async (t) => {
  const { repo, dir, tree } = gitRepo(t);
  await tree('open');
  const lock = path.join(dir, '.am', '.admission.lock');
  taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  let ended = false;
  const going = codexRun(repo, ['rules', 'do', 'demo', '--codex'], { waitMs: 60000, pollMs: 50 }).finally(() => (ended = true));
  // 기다리는 동안 다른 쪽이 시작 잠금을 잡을 수 있다.
  await until(() => {
    try {
      writeFileSync(lock, JSON.stringify({ pid: OTHER, t: Date.now() }), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  });
  assert.equal(ended, false);
  assert.ok(!existsSync(path.join(dir, '.am', 'demo', 'codex-stage.json')));
  rmSync(path.join(dir, '.am', 'a'), { recursive: true });
  rmSync(lock);
  const r = await going;
  assert.deepEqual(r.json, { rules: '.am/demo/rules-do.md', wait: null, note: null, error: null });
  assert.ok(existsSync(path.join(dir, '.am', 'demo', 'codex-stage.json')));
  assert.ok(!existsSync(lock), 'the lock is released');
  noStageFiles(dir);
});

test('rules --codex: a record that went stale is trusted for the settle time only', async (t) => {
  const { repo, dir, tree } = gitRepo(t);
  await tree('open');
  taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  const rec = path.join(dir, '.am', 'a', AGENT_RECORD);
  writeFileSync(rec, JSON.stringify({ pid: OTHER }));
  const old = new Date(Date.now() - AGENT_STALE_MS - 60000);
  utimesSync(rec, old, old);
  assert.match((await codexRun(repo, ['rules', 'do', 'demo', '--codex'], { settleMs: 60000 })).json.wait, /a \(do stage running\)/);
  assert.equal((await codexRun(repo, ['rules', 'do', 'demo', '--codex'])).json.rules, '.am/demo/rules-do.md');
});

test('rules --codex and rules merge: the wait before a merge, and no wait while a merge of this task is open', async (t) => {
  const { repo, dir, git, tree } = gitRepo(t);
  const { worktree } = await tree('open');
  const demo = path.join(dir, '.am', 'demo');
  const free = { rules: null, wait: null, note: null, error: null };
  /** Runs argv, and checks that .am/demo/ keeps its files and their text. */
  const kept = async (argv, opts) => {
    const seen = () => readdirSync(demo).sort().map((n) => [n, readFileSync(path.join(demo, n), 'utf8')]);
    const before = seen();
    const r = await codexRun(repo, argv, opts);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(seen(), before, argv.join(' '));
    return r.json;
  };
  const mergeCmd = ['rules', 'merge', 'demo', '--codex'];
  const doCmd = ['rules', 'do', 'demo', '--codex'];
  const checkCmd = ['rules', 'check', 'demo', '--codex'];
  const other = () => taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  const noOther = () => rmSync(path.join(dir, '.am', 'a'), { recursive: true });
  // 기다리지 않는다는 것은 waitMs 를 시험 제한보다 길게 주어 본다.
  const long = { waitMs: 10 * 60000 };
  const lock = path.join(dir, '.am', '.admission.lock');
  assert.deepEqual(await kept(mergeCmd), free);
  other();
  assert.deepEqual(await kept(mergeCmd), { ...free, wait: 'waiting for another run of this repository: a (do stage running)' });
  // The temporary merge of trial.
  const recFile = path.join(demo, 'worktree.json');
  const text = readFileSync(recFile, 'utf8');
  writeFileSync(recFile, JSON.stringify({ ...JSON.parse(text), trial: { task: 'demo' } }));
  for (const cmd of [mergeCmd, doCmd]) assert.deepEqual(await kept(cmd, long), { ...free, error: 'another run of this repository: a (do stage running)' });
  writeFileSync(recFile, text);
  noOther();
  writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
  git(worktree, 'commit', '-q', '-am', 'feat: x');
  git(dir, ...KEEP_OPEN);
  assert.equal((await tree('merge')).state, 'merged');
  // The merge open: fine alone, an error with another run or a held lock.
  assert.deepEqual(await kept(mergeCmd), free);
  other();
  for (const cmd of [mergeCmd, checkCmd]) assert.deepEqual(await kept(cmd, long), { ...free, error: 'another run of this repository: a (do stage running)' });
  noOther();
  writeFileSync(lock, JSON.stringify({ pid: OTHER, t: Date.now() }));
  for (const cmd of [mergeCmd, checkCmd]) assert.match((await kept(cmd, long)).error, /^busy: the start lock is held \(pid 103\)/);
  rmSync(lock);
  assert.equal((await codexRun(repo, checkCmd)).json.rules, '.am/demo/rules-check.md');
  assert.match((await codexRun(makeRepo(t), mergeCmd)).json.error, /no \.am\/demo\/plan\.md/);
});

/** settle 을 돌리고, 그 작업 폴더의 파일 목록과 git status 가 그대로인지 본다. */
async function settled({ repo, dir, git }, task = 'demo') {
  const seen = () => [readdirSync(path.join(dir, '.am', task)).sort().join(','), git(dir, 'status', '--porcelain')];
  const before = seen();
  const r = await codexRun(repo, ['settle', task, '--codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.split('\n').length, 2, 'one line');
  assert.deepEqual(Object.keys(r.json), ['ok', 'reason', 'files', 'saved', 'notice']);
  assert.deepEqual(seen(), before, 'settle changes no file');
  noStageFiles(dir, task);
  return r.json;
}

/** Part k of demo as it is before its plan stage: only its request. */
function unplanned(dir, k) {
  mkdirSync(path.join(dir, '.am', `demo-p${k}`), { recursive: true });
  writeFileSync(path.join(dir, '.am', `demo-p${k}`, 'request.md'), `Part ${k} of 2 of .am/demo/plan.md: steps ${k}`);
  return `demo-p${k}`;
}

test('start plan --part --worktree: the plan stage of the next part is told of the worktree and its branch', async (t) => {
  const { repo, dir, git, tree, root } = gitRepo(t);
  const p1 = unplanned(dir, 1);
  const { worktree } = await tree('open', p1);
  writeFileSync(path.join(worktree, 'a.txt'), 'A1\n');
  git(worktree, 'commit', '-q', '-am', 'feat: p1');
  assert.equal((await tree('commit', p1)).state, 'committed');
  const p2 = unplanned(dir, 2);
  assert.match((await run(repo, ['start', 'plan', p2, '--part', '--worktree'])).json.error, /run worktree\.mjs open demo-p2 first/);
  assert.ok(!existsSync(path.join(dir, '.am', p2, AGENT_RECORD)));
  assert.equal((await tree('open', p2)).state, 'open');
  const r = await run(repo, ['start', 'plan', p2, '--part', '--worktree']);
  assert.equal(r.json.error, null);
  const rules = read(dir, r.json.rules);
  assert.equal(rules, agentRules('plan', p2, { part: true, owner: 'demo', runId: r.json.runId, ownRoot: OWN, worktree: { dir: worktree, root, merge: false, inWorktree: true, parts: false, branch: 'feat/demo' } }));
  assert.ok(rules.includes(worktree) && rules.includes('git log feat/demo --'));
  assert.equal(readFileSync(path.join(worktree, 'a.txt'), 'utf8'), 'A1\n');
  const rec = JSON.parse(read(dir, `.am/${p2}/${AGENT_RECORD}`));
  assert.deepEqual([rec.worktree, rec.merge, rec.inWorktree, 'branch' in rec], [worktree, false, true, false]);
});

test('rules plan and rules merge of a part before its plan: the wait writes nothing, the plan rules name the worktree', async (t) => {
  const { repo, dir, tree, root } = gitRepo(t);
  const p1 = unplanned(dir, 1);
  const seen = () => readdirSync(path.join(dir, '.am', p1)).sort();
  assert.deepEqual((await codexRun(repo, ['rules', 'merge', p1, '--codex'])).json, { rules: null, wait: null, note: null, error: null });
  assert.deepEqual(seen(), ['request.md']);
  // 아직 열지 않은 부분과 전체 작업은 거절하고 아무것도 쓰지 않는다.
  assert.match((await codexRun(repo, ['rules', 'plan', p1, '--codex'])).json.error, /no \.am\/demo\/worktree\.json/);
  const { worktree } = await tree('open', p1);
  const whole = await codexRun(repo, ['rules', 'plan', 'demo', '--codex']);
  assert.equal(whole.code, 0, whole.err);
  assert.match(whole.json.error, /takes a part only/);
  assert.ok(!existsSync(path.join(dir, '.am', 'demo', 'codex-stage.json')));
  assert.deepEqual(seen(), ['request.md']);
  const r = await codexRun(repo, ['rules', 'plan', p1, '--codex']);
  assert.deepEqual(r.json, { rules: `.am/${p1}/rules-plan.md`, wait: null, note: null, error: null });
  assert.deepEqual(seen(), ['codex-stage.json', 'request.md', 'rules-plan.md']);
  assert.equal(read(dir, r.json.rules), worktreeRule('plan', p1, { dir: worktree, root, inWorktree: true, branch: 'feat/demo', ownRoot: OWN, codex: true }));
  const rec = JSON.parse(read(dir, `.am/${p1}/codex-stage.json`));
  assert.deepEqual(Object.keys(rec), ['stage', 'task', 'fix', 'push', 'worktree', 'merge', 'inWorktree', 'parts', 'head', 'mergeHead', 'saved', 'snapshot', 't']);
  assert.deepEqual([rec.stage, rec.task, rec.worktree, rec.inWorktree], ['plan', p1, worktree, true]);
  // 요청이 없는 계획, 부모 계획이 없는 부분의 merge, 계획 없는 부분의 do.
  assert.match((await codexRun(repo, ['rules', 'plan', 'demo-p2', '--codex'])).json.error, /no \.am\/demo-p2\/request\.md: write the request there first/);
  assert.match((await codexRun(repo, ['rules', 'do', p1, '--codex'])).json.error, /no \.am\/demo-p1\/plan\.md: run the plan stage first/);
  const orphan = makeRepo(t);
  unplanned(orphan.dir, 1);
  assert.match((await codexRun(orphan, ['rules', 'merge', p1, '--codex'])).json.error, /no \.am\/demo-p1\/plan\.md/);
});

test('settle --codex: after a plan stage that left no plan the whole plan says which files are the task\'s', async (t) => {
  const g = gitRepo(t);
  const { repo, dir, tree } = g;
  const p1 = unplanned(dir, 1);
  writeFileSync(path.join(dir, '.am', 'demo', 'plan.md'), `${SMALL}Files: a.txt\n`);
  await tree('open', p1);
  assert.equal((await codexRun(repo, ['rules', 'plan', p1, '--codex'])).json.error, null);
  writeFileSync(path.join(dir, 'b.txt'), 'mine\n');
  const other = await settled(g, p1);
  assert.deepEqual({ ...other, notice: null }, { ok: true, reason: null, files: [], saved: null, notice: null });
  assert.match(other.notice, /during the plan stage, .*: b\.txt$/);
  writeFileSync(path.join(dir, 'a.txt'), 'mine\n');
  const named = await settled(g, p1);
  assert.deepEqual([named.ok, named.files], [false, ['a.txt', 'b.txt']]);
  assert.match(named.reason, /that the whole task's plan \.am\/demo\/plan\.md names .* during the plan stage, .*: a\.txt$/);
  // 부분 계획이 써졌으면 그 계획으로 판정한다.
  writeFileSync(path.join(dir, '.am', p1, 'plan.md'), 'Files: b.txt\n');
  assert.match((await settled(g, p1)).reason, /this task's plan\.md or do-result\.md names .*: b\.txt$/);
  // 전체 계획도 읽을 수 없으면 알 수 없다고 멈춘다.
  writeFileSync(path.join(dir, '.am', p1, 'plan.md'), '\n');
  writeFileSync(path.join(dir, '.am', 'demo', 'plan.md'), '');
  assert.match((await settled(g, p1)).reason, /\.am\/demo\/plan\.md cannot be read or is empty/);
});

test('settle --codex: during a stage in the worktree the files the task names stay as they were; others are a notice', async (t) => {
  const g = gitRepo(t);
  const { repo, dir, tree } = g;
  writeFileSync(path.join(dir, '.am', 'demo', 'plan.md'), `${SMALL}Files: a.txt\n`);
  const { worktree } = await tree('open');
  writeFileSync(path.join(dir, 'user.txt'), 'mine\n');
  assert.equal((await codexRun(repo, ['rules', 'do', 'demo', '--codex'])).json.error, null);
  writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
  writeFileSync(path.join(worktree, 'new.txt'), 'n\n');
  writeFileSync(path.join(dir, '.am', 'demo', 'do-result.md'), 'Status: done\n');
  assert.deepEqual(await settled(g), { ok: true, reason: null, files: [], saved: null, notice: null });
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const changed = await settled(g);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.files, ['a.txt']);
  assert.match(changed.reason, /appeared, changed or vanished during the do stage, which works in the worktree only: a\.txt$/);
  assert.equal(changed.saved, null);
  assert.equal(changed.notice, null);
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  writeFileSync(path.join(dir, 'user.txt'), 'other\n');
  writeFileSync(path.join(dir, 'c.txt'), 'c\n');
  const others = await settled(g);
  assert.deepEqual({ ...others, notice: null }, { ok: true, reason: null, files: [], saved: null, notice: null });
  assert.match(others.notice, /does not name .* during the do stage, .*: c\.txt, user\.txt$/);
  // The user's change from before the stage is gone.
  rmSync(path.join(dir, 'user.txt'));
  const undone = await settled(g);
  assert.equal(undone.ok, true);
  assert.match(undone.notice, /may have been reverted: user\.txt$/);
  // With a file of the task changed too, all of it is the reason and `files` holds every changed path.
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const both = await settled(g);
  assert.deepEqual([both.ok, both.files, both.notice], [false, ['a.txt', 'c.txt', 'user.txt'], null]);
  assert.match(both.reason, /worktree only: a\.txt; .*may have been reverted: user\.txt$/);
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  // The temporary merge of trial open.
  rmSync(path.join(dir, 'c.txt'));
  writeFileSync(path.join(dir, 'user.txt'), 'mine\n');
  assert.equal((await settled(g)).ok, true);
  const recFile = path.join(dir, '.am', 'demo', 'worktree.json');
  const rec = read(dir, '.am/demo/worktree.json');
  writeFileSync(recFile, JSON.stringify({ ...JSON.parse(rec), trial: { task: 'demo' } }));
  const held = await settled(g);
  assert.equal(held.ok, false);
  assert.match(held.reason, /temporary merge of demo is open in the original folder: run worktree\.mjs untrial demo first/);
  writeFileSync(recFile, rec);
});

/** An open worktree, a user.txt from before the do stage, the plan naming `named`, and the do rules made over it. */
async function duringDo(t, named = 'a.txt') {
  const g = gitRepo(t);
  await g.tree('open');
  writeFileSync(path.join(g.dir, '.am', 'demo', 'plan.md'), `${SMALL}Files: ${named}\n`);
  writeFileSync(path.join(g.dir, 'user.txt'), 'mine\n');
  assert.equal((await codexRun(g.repo, ['rules', 'do', 'demo', '--codex'])).json.error, null);
  const put = (name, text = 'x\n') => {
    mkdirSync(path.dirname(path.join(g.dir, name)), { recursive: true });
    writeFileSync(path.join(g.dir, name), text);
  };
  const commit = (...names) => {
    g.git(g.dir, 'add', '--', ...names);
    g.git(g.dir, 'commit', '-q', '-m', 'user');
  };
  return { ...g, put, commit };
}

test('settle --codex: commits during a stage in the worktree count like uncommitted changes', async (t) => {
  // The user commits the change from before the stage and another file: a notice, and nothing was reverted.
  const user = await duringDo(t);
  user.put('b.txt');
  user.commit('user.txt', 'b.txt');
  const ok = await settled(user);
  assert.equal(ok.ok, true);
  assert.match(ok.notice, /: b\.txt, user\.txt$/);
  // A file the plan names, committed.
  user.put('a.txt');
  user.commit('a.txt');
  const named = await settled(user);
  assert.deepEqual([named.ok, named.files], [false, ['a.txt', 'b.txt', 'user.txt']]);
  assert.match(named.reason, /worktree only: a\.txt$/);
  // A record without `head` (an earlier version's) looks at uncommitted changes only.
  const file = path.join(user.dir, '.am', 'demo', 'codex-stage.json');
  const { head, ...old } = JSON.parse(readFileSync(file, 'utf8'));
  assert.match(head, /^[0-9a-f]{40}$/);
  writeFileSync(file, JSON.stringify(old));
  const headless = await settled(user);
  assert.equal(headless.ok, true);
  assert.match(headless.notice, /: user\.txt$/);
  // HEAD moved off the recorded commit's line.
  const amended = await duringDo(t);
  const before = amended.git(amended.dir, 'rev-parse', 'HEAD');
  amended.git(amended.dir, 'commit', '-q', '--amend', '-m', 'other');
  const off = await settled(amended);
  assert.deepEqual([off.ok, off.files, off.notice], [false, [], null]);
  assert.ok(off.reason.includes(before) && off.reason.includes(amended.git(amended.dir, 'rev-parse', 'HEAD')), off.reason);
  const reset = await duringDo(t);
  reset.commit('user.txt');
  assert.equal((await codexRun(reset.repo, ['rules', 'do', 'demo', '--codex'])).json.error, null);
  reset.git(reset.dir, 'reset', '-q', '--hard', 'HEAD~1');
  const back = await settled(reset);
  assert.deepEqual([back.ok, back.files], [false, ['user.txt']]);
  assert.match(back.reason, /does not follow it/);
});

test('settle --codex: how a file is named, and what a missing plan or a gone change means', async (t) => {
  // Backslashes in the plan, a file only do-result.md names, and both paths of a staged move.
  const slashes = await duringDo(t, 'src\\deep\\x.txt');
  slashes.put('src/deep/x.txt');
  assert.match((await settled(slashes)).reason, /worktree only: src\/deep\/x\.txt$/);
  const result = await duringDo(t);
  result.put('b.txt');
  assert.equal((await settled(result)).ok, true);
  writeFileSync(path.join(result.dir, '.am', 'demo', 'do-result.md'), 'Status: done\n- b.txt: modified\n');
  assert.match((await settled(result)).reason, /worktree only: b\.txt$/);
  const moved = await duringDo(t);
  moved.git(moved.dir, 'mv', 'a.txt', 'z.txt');
  assert.match((await settled(moved)).reason, /worktree only: a\.txt$/);
  // A Korean name as it is, and at most 20 names.
  const many = await duringDo(t);
  many.put('메모.txt');
  assert.match((await settled(many)).notice, /: 메모\.txt$/);
  for (let i = 10; i < 32; i++) many.put(`m${i}.txt`);
  assert.match((await settled(many)).notice, /m29\.txt and 3 more$/);
  // No plan to judge by: any change stops; none does not.
  const bare = await duringDo(t);
  rmSync(path.join(bare.dir, '.am', 'demo', 'plan.md'));
  assert.equal((await settled(bare)).ok, true);
  bare.put('b.txt');
  const unknown = await settled(bare);
  assert.deepEqual([unknown.ok, unknown.files], [false, ['b.txt']]);
  assert.match(unknown.reason, /plan\.md cannot be read or is empty/);
  // A change that is no longer listed but has the same content (newly ignored) was not reverted; a restored file was.
  const ignored = await duringDo(t);
  ignored.put('.git/info/exclude', `${read(ignored.dir, '.git/info/exclude')}/user.txt\n`);
  const same = await settled(ignored);
  assert.equal(same.ok, true);
  assert.match(same.notice, /: user\.txt$/);
  assert.doesNotMatch(same.notice, /reverted/);
  const restored = await duringDo(t);
  restored.put('b.txt', 'mine\n');
  assert.equal((await codexRun(restored.repo, ['rules', 'do', 'demo', '--codex'])).json.error, null);
  restored.git(restored.dir, 'checkout', '--', 'b.txt');
  assert.match((await settled(restored)).notice, /may have been reverted: b\.txt$/);
});

test('settle --codex: the merge open before a check or commit stage must stay open, or be concluded by the commit stage', async (t) => {
  /** A fresh repository whose task's merge is open in the original folder, and the rules of `stage` made over it. */
  const mergedRepo = async (stage) => {
    const g = gitRepo(t);
    const { worktree } = await g.tree('open');
    writeFileSync(path.join(worktree, 'a.txt'), 'A\n');
    g.git(worktree, 'commit', '-q', '-am', 'feat: x');
    g.git(g.dir, ...KEEP_OPEN);
    assert.equal((await g.tree('merge')).state, 'merged');
    assert.equal((await codexRun(g.repo, ['rules', stage, 'demo', '--codex'])).json.error, null);
    const rec = JSON.parse(read(g.dir, '.am/demo/codex-stage.json'));
    assert.match(rec.saved, /^[0-9a-f]{40}$/);
    return { ...g, rec, branch: 'feat/demo' };
  };
  const check = await mergedRepo('check');
  assert.deepEqual(await settled(check), { ok: true, reason: null, files: [], saved: null, notice: null });
  // The check stage may not conclude the merge.
  check.git(check.dir, 'commit', '-q', '--no-edit');
  const gone = await settled(check);
  assert.equal(gone.ok, false);
  assert.match(gone.reason, new RegExp(`the merge of ${check.rec.mergeHead.slice(0, 10)} that was open before the check stage is gone; the commit ${check.rec.saved} holds the original folder from before the stage`));
  assert.equal(gone.saved, check.rec.saved);
  // The commit stage concludes it.
  const done = await mergedRepo('commit');
  done.git(done.dir, 'commit', '-q', '--no-edit');
  assert.deepEqual(await settled(done), { ok: true, reason: null, files: [], saved: null, notice: null });
  // An aborted merge: the file it brought is named.
  const aborted = await mergedRepo('commit');
  aborted.git(aborted.dir, 'merge', '--abort');
  const lost = await settled(aborted);
  assert.equal(lost.ok, false);
  assert.match(lost.reason, /is gone/);
  assert.deepEqual(lost.files, ['a.txt']);
  assert.equal(lost.saved, aborted.rec.saved);
  // A fast-forward after the abort has one parent, not the merge commit.
  const forward = await mergedRepo('commit');
  forward.git(forward.dir, 'merge', '--abort');
  forward.git(forward.dir, 'merge', '-q', '--ff-only', forward.branch);
  const ff = await settled(forward);
  assert.equal(ff.ok, false);
  assert.match(ff.reason, /is gone/);
  // 커밋 직후 기다리던 다른 작업이 자기 머지를 열거나 커밋까지 해도 이 커밋은 끝난 것이다. 점검 단계는 머지를 끝낼 수 없다.
  for (const [stage, ok] of [['commit', true], ['check', false]]) {
    const next = await mergedRepo(stage);
    next.git(next.dir, 'commit', '-q', '--no-edit');
    otherMerge(next);
    const open = await settled(next);
    assert.equal(open.ok, ok, `${stage}: ${open.reason}`);
    if (!ok) assert.match(open.reason, /was replaced by/);
    next.git(next.dir, 'commit', '-q', '-m', 'merge a');
    assert.equal((await settled(next)).ok, ok, stage);
  }
  // 끝내지 않고 바뀐 머지는 커밋 단계에서도 멈춘다.
  const swapped = await mergedRepo('commit');
  swapped.git(swapped.dir, 'merge', '--abort');
  otherMerge(swapped);
  assert.match((await settled(swapped)).reason, /was replaced by/);
});

test('settle --codex: no usable record; bad arguments print the usage', async (t) => {
  const g = gitRepo(t);
  const { repo, dir } = g;
  const none = await settled(g);
  assert.deepEqual(none, { ok: false, reason: 'no usable .am/demo/codex-stage.json: run agent-stage.mjs rules for the stage first', files: [], saved: null, notice: null });
  for (const text of [JSON.stringify({ stage: 'do', task: 'other', snapshot: {} }), '[]', 'broken']) {
    writeFileSync(path.join(dir, '.am', 'demo', 'codex-stage.json'), text);
    assert.match((await settled(g)).reason, /^no usable/, text);
  }
  for (const bad of [['settle', 'demo'], ['settle', 'demo', '--codex', '--codex'], ['settle', 'demo', '--codex', 'x'], ['settle', 'Demo', '--codex']]) {
    const r = await codexRun(repo, bad);
    assert.equal(r.code, 1, bad.join(' '));
    assert.match(r.err, /^usage:/);
    assert.equal(r.out, '');
  }
});

test('start: an open stage of this task holds a new one, even with the same pid, until stage.json goes stale', async (t) => {
  const repo = makeRepo(t);
  const first = await run(repo, ['start', 'plan', 'demo']);
  const again = await run(repo, ['start', 'plan', 'demo']);
  assert.match(again.json.wait, /waiting for this task's open stage: the plan stage of this task \(pid 101\) has not ended/);
  const rec = path.join(repo.dir, '.am', 'demo', AGENT_RECORD);
  const old = new Date(Date.now() - AGENT_STALE_MS - 60000);
  utimesSync(rec, old, old);
  assert.ok((await run(repo, ['start', 'plan', 'demo'], { settleMs: 60000 })).json.wait, 'trusted for the settle time');
  const late = await run(repo, ['start', 'plan', 'demo']);
  assert.equal(late.json.error, null);
  assert.notEqual(late.json.runId, first.json.runId);
  assert.equal(JSON.parse(read(repo.dir, `.am/demo/${AGENT_RECORD}`)).runId, late.json.runId);
  // The ended stage no longer holds anything.
  await run(repo, ['end', 'demo', late.json.runId, 'READY']);
  assert.equal((await run(repo, ['start', 'do', 'demo'], { env: {} })).json.error, 'no .am/demo/plan.md: run the plan stage first');
});

test('start: CLAUDE_PID must name the running session, not the shell', async (t) => {
  for (const [pid, re] of [[undefined, /CLAUDE_PID is not a process ID \(not set\)/], ['abc', /CLAUDE_PID is not a process ID \("abc"\)/], [String(DEAD), /CLAUDE_PID 102 is not a running process/], [String(SHELL), /CLAUDE_PID 999 is the shell that runs this script/]]) {
    const repo = makeRepo(t);
    const r = await run(repo, ['start', 'plan', 'demo'], { env: { CLAUDE_PID: pid } });
    assert.equal(r.code, 0);
    assert.match(r.json.error, re);
    assert.deepEqual(Object.keys(r.json), KEYS);
    assert.ok(!existsSync(path.join(repo.dir, '.am', 'demo', AGENT_RECORD)));
    assert.deepEqual(events(repo.dir), []);
  }
});

test('start: the skill comes from the core am and the stage agent and claude-opinion from this plugin; no core, nothing written', async (t) => {
  const core = mkdtempSync(path.join(os.tmpdir(), 'am-agent-core-'));
  t.after(() => rm(core, { recursive: true, force: true }));
  mkdirSync(path.join(core, 'skills', 'plan'), { recursive: true });
  writeFileSync(path.join(core, 'skills', 'plan', 'SKILL.md'), '---\nmodel: sonnet\neffort: low\n---\nRequest: $ARGUMENTS\nRun `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-opinion.mjs" <brief file>`\n');
  const repo = makeRepo(t);
  const r = await run(repo, ['start', 'plan', 'demo'], { core: coreAt(core) });
  assert.equal(r.json.error, null, r.json.error);
  assert.deepEqual([r.json.model, r.json.effort], [fm('stage-plan').model, fm('stage-plan').effort], 'the stage agent of this plugin');
  const slashed = (p) => p.split(path.sep).join('/');
  const skill = read(repo.dir, r.json.skill);
  assert.equal(skill, `Request: Read the request in .am/demo/request.md (slug demo)\nRun \`node "${slashed(core)}/scripts/codex-opinion.mjs" <brief file>\`\n`);
  const rules = read(repo.dir, r.json.rules);
  assert.ok(rules.includes(`\`node "${slashed(OWN)}/scripts/claude-opinion.mjs" <brief file>\``) && !rules.includes(slashed(core)), 'claude-opinion of this plugin');
  assert.equal(JSON.parse(read(repo.dir, `.am/demo/${AGENT_RECORD}`)).core, core);

  const none = makeRepo(t);
  const f = await run(none, ['start', 'plan', 'demo'], { core: () => ({ error: 'The am plugin is not installed: run x.' }) });
  assert.equal(f.code, 0);
  assert.deepEqual(f.json, { ...Object.fromEntries(KEYS.map((k) => [k, null])), error: 'the am plugin cannot be used: The am plugin is not installed: run x.' });
  for (const name of [AGENT_RECORD, 'skill-plan.md', 'rules-plan.md', 'progress.jsonl']) assert.ok(!existsSync(path.join(none.dir, '.am', 'demo', name)), name);
});

/** Another task whose stage works in its own worktree now (stage.json says so). */
function inWorktreeStage(dir, slug = 'a', stage = 'do') {
  taskEvents(dir, slug, [{ ev: 'start', text: 's', pid: OTHER, stage }]);
  writeFileSync(path.join(dir, '.am', slug, AGENT_RECORD), JSON.stringify({ pid: OTHER, runId: 'x-000000', stage, slug, inWorktree: true, t: Date.now() }));
}
/** Another task's merge, open in the original folder: its branch changes b.txt, and its worktree.json names the commit. */
function otherMerge({ dir, git, root }, slug = 'a') {
  git(dir, 'switch', '-q', '-c', `feat/${slug}`);
  writeFileSync(path.join(dir, 'b.txt'), `${slug}\n`);
  git(dir, 'commit', '-q', '-am', `feat: ${slug}`);
  const tip = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', tip);
  mkdirSync(path.join(dir, '.am', slug), { recursive: true });
  writeFileSync(path.join(dir, '.am', slug, 'worktree.json'), JSON.stringify({ slug, mode: 'worktree', original: root, created: true, tasks: { [slug]: { mode: 'worktree', state: 'merged', branchCommit: tip, base: git(dir, 'rev-parse', 'HEAD') } }, closed: null }));
  return tip;
}

test('start --worktree: a stage in the worktree starts while another task works in its own', async (t) => {
  const { repo, dir, tree } = gitRepo(t);
  const p1 = unplanned(dir, 1);
  assert.equal((await tree('open', p1)).state, 'open');
  writeFileSync(path.join(dir, '.am', p1, 'plan.md'), SMALL);
  inWorktreeStage(dir);
  const r = await run(repo, ['start', 'do', p1, '--part', '--worktree']);
  assert.deepEqual([r.json.wait, r.json.error, r.json.agent], [null, null, 'am-auto:stage-do']);
});

test('start: while another task\'s merge is open in this folder a stage of the folder waits, though no stage runs', async (t) => {
  const g = gitRepo(t);
  otherMerge(g);
  const r = await run(g.repo, ['start', 'commit', 'demo']);
  assert.match(String(r.json.wait), /waiting for another run of this repository: a \(its merge is open in this folder\)/);
  assert.ok(!existsSync(path.join(g.dir, '.am', 'demo', AGENT_RECORD)));
});

test('start: a folder stage waits for another folder stage, not for one in a worktree; the wait line says where it waits', async (t) => {
  const repo = makeRepo(t);
  const { dir } = repo;
  taskEvents(dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'check' }]);
  assert.match((await run(repo, ['start', 'plan', 'demo'])).json.wait, /a \(check stage running\)/);
  assert.deepEqual(events(dir).map((e) => [e.ev, e.stage, e.place]), [['note', 'wait', 'folder']]);
  inWorktreeStage(dir);
  assert.equal((await run(repo, ['start', 'plan', 'demo'])).json.agent, 'am-auto:stage-plan');
  assert.equal(events(dir).at(-1).ev, 'start');
  // While the lock is held the place of a --worktree stage is not known yet; once it is, a new line says so.
  const other = makeRepo(t, { plan: SMALL });
  const notes = () => events(other.dir).map((e) => [e.stage, e.place]);
  const lock = path.join(other.dir, '.am', '.admission.lock');
  writeFileSync(lock, JSON.stringify({ pid: OTHER, t: Date.now() }));
  mkdirSync(path.join(other.dir, '.am', 'demo-p1'));
  writeFileSync(path.join(other.dir, '.am', 'demo-p1', 'request.md'), 'Part 1 of 2 of .am/demo/plan.md: x');
  inWorktreeStage(other.dir, 'demo-p1', 'check');
  const stageWorktree = async () => ({ worktree: 'w', merge: false, inWorktree: true });
  const going = run(other, ['start', 'do', 'demo', '--worktree'], { stageWorktree, waitMs: 60000 });
  await until(() => events(other.dir).length === 1);
  assert.deepEqual(notes(), [['wait', 'unknown']]);
  rmSync(lock);
  await until(() => events(other.dir).length === 2);
  assert.deepEqual(notes(), [['wait', 'unknown'], ['wait', 'worktree']]);
  taskEvents(other.dir, 'demo-p1', []);
  assert.equal((await going).json.error, null);
  assert.deepEqual(notes().length, 3, 'a line only when something changed');
  // A commit stage always works in the folder.
  const commit = makeRepo(t, { plan: SMALL });
  writeFileSync(path.join(commit.dir, '.am', '.admission.lock'), JSON.stringify({ pid: OTHER, t: Date.now() }));
  await run(commit, ['start', 'commit', 'demo', '--worktree']);
  assert.deepEqual(events(commit.dir).map((e) => e.place), ['folder']);
});

test('start: it waits for another task\'s merge and goes on once that is committed; its own merge does not hold it', async (t) => {
  const g = gitRepo(t);
  const { repo, dir, git } = g;
  otherMerge(g);
  let ended = false;
  const going = run(repo, ['start', 'commit', 'demo'], { waitMs: 60000 }).finally(() => (ended = true));
  await until(() => events(dir).length === 1);
  assert.deepEqual([events(dir)[0].stage, events(dir)[0].place, ended], ['wait-merge', 'folder', false]);
  git(dir, 'commit', '-q', '-m', 'merge a');
  const r = await going;
  assert.equal(r.json.agent, 'am-auto:stage-commit');
  await run(repo, ['end', 'demo', r.json.runId, 'COMMITTED']);
  // Its own merge.
  const own = gitRepo(t);
  otherMerge(own, 'demo');
  for (const stage of ['check', 'commit']) {
    const s = await run(own.repo, ['start', stage, 'demo', '--worktree']);
    assert.deepEqual([s.json.error, s.json.wait], [null, null], stage);
    await run(own.repo, ['end', 'demo', s.json.runId, stage === 'check' ? 'NOTE' : 'COMMITTED']);
  }
});

test('start: a merge whose task shows no activity is an error only after the whole wait and the settle time', async (t) => {
  const g = gitRepo(t);
  const { repo, dir } = g;
  otherMerge(g);
  const rec = path.join(dir, '.am', 'a', 'worktree.json');
  const quiet = () => {
    const old = new Date(Date.now() - AGENT_STALE_MS - 60000);
    utimesSync(rec, old, old);
  };
  quiet();
  const began = Date.now();
  const r = await run(repo, ['start', 'commit', 'demo'], { waitMs: 300 });
  assert.match(r.json.error, /^the merge of a is open in this folder and a has shown no activity for 21 minutes/);
  assert.equal(r.json.wait, null);
  assert.ok(Date.now() - began >= 290, 'not before the wait is over');
  assert.ok(!existsSync(path.join(dir, '.am', 'demo', AGENT_RECORD)));
  assert.match((await run(repo, ['start', 'commit', 'demo'], { settleMs: 60000 })).json.wait, /its merge is open/);
  // It moves again while this one waits.
  const going = run(repo, ['start', 'commit', 'demo'], { waitMs: 1000 });
  await new Promise((done) => setTimeout(done, 100));
  utimesSync(rec, new Date(), new Date());
  const again = await going;
  assert.deepEqual([again.json.error, /its merge is open in this folder\)/.test(again.json.wait)], [null, true]);
});

test('start --worktree: a worktree error ends it before any wait, and an exception releases the lock', async (t) => {
  const repo = makeRepo(t, { plan: SMALL });
  taskEvents(repo.dir, 'a', [{ ev: 'start', text: 's', pid: OTHER, stage: 'do' }]);
  let looks = 0;
  const r = await run(repo, ['start', 'do', 'demo', '--worktree'], { stageWorktree: async () => ({ error: `no ${++looks}` }) });
  assert.deepEqual([r.json.error, r.json.wait, looks, events(repo.dir)], ['no 1', null, 1, []]);
  // The run ID maker throws inside the lock.
  taskEvents(repo.dir, 'a', []);
  const boom = () => {
    throw new Error('boom');
  };
  await assert.rejects(run(repo, ['start', 'do', 'demo'], { newRunId: boom }), /boom/);
  assert.ok(!existsSync(path.join(repo.dir, '.am', '.admission.lock')));
});

test('end: only the open stage of the same runId, once, under the lock; an unknown status is failed', async (t) => {
  const repo = makeRepo(t);
  const { runId } = (await run(repo, ['start', 'plan', 'demo'])).json;
  const wrong = await run(repo, ['end', 'demo', 'r0-000000', 'READY']);
  assert.deepEqual(wrong.json, { ended: false, status: null, reason: `runId r0-000000 is not the stage's runId ${runId}` });
  assert.deepEqual(events(repo.dir).map((e) => e.ev), ['start']);
  // Another holder of the start lock: nothing is read or written.
  const lock = path.join(repo.dir, '.am', '.admission.lock');
  writeFileSync(lock, JSON.stringify({ pid: OTHER, t: Date.now() }));
  const recFile = path.join(repo.dir, '.am', 'demo', AGENT_RECORD);
  const before = [readFileSync(recFile), readFileSync(path.join(repo.dir, '.am', 'demo', 'progress.jsonl'))];
  const busy = await run(repo, ['end', 'demo', runId, 'READY']);
  assert.equal(busy.json.ended, false);
  assert.match(busy.json.reason, /^busy: the start lock is held \(pid 103\)/);
  assert.deepEqual([readFileSync(recFile), readFileSync(path.join(repo.dir, '.am', 'demo', 'progress.jsonl'))], before);
  writeFileSync(lock, JSON.stringify({ pid: DEAD, t: Date.now() }));
  const ok = await run(repo, ['end', 'demo', runId, 'READY'], { now: () => JSON.parse(readFileSync(recFile, 'utf8')).t + 3 * 60000 });
  assert.deepEqual(ok.json, { ended: true, status: 'READY', reason: '' });
  const ev = events(repo.dir).at(-1);
  assert.deepEqual({ ...ev, t: 0 }, { t: 0, ev: 'end', text: 'plan stage ended', stage: 'plan', status: 'READY', min: 3 });
  const rec = JSON.parse(readFileSync(recFile, 'utf8'));
  assert.equal(rec.status, 'READY');
  assert.ok(Number.isFinite(rec.ended));
  assert.equal(rec.core, AM, 'the core folder stays after end');
  const twice = await run(repo, ['end', 'demo', runId, 'READY']);
  assert.deepEqual(twice.json, { ended: false, status: 'READY', reason: `the stage of runId ${runId} has already ended` });
  assert.equal(events(repo.dir).filter((e) => e.ev === 'end').length, 1);
  assert.ok(!existsSync(lock), 'the dead holder\'s lock was taken and released');
  // A status the stage cannot give ends it failed; BLOCKED is valid in every stage.
  const next = (await run(repo, ['start', 'plan', 'demo'])).json.runId;
  const odd = await run(repo, ['end', 'demo', next, 'DONE']);
  assert.deepEqual(odd.json, { ended: true, status: 'failed', reason: 'the stage gave an unknown status: DONE' });
  assert.equal(events(repo.dir).at(-1).status, 'failed');
  const third = (await run(repo, ['start', 'plan', 'demo'])).json.runId;
  assert.equal((await run(repo, ['end', 'demo', third, 'BLOCKED'])).json.status, 'BLOCKED');
  assert.deepEqual((await run(makeRepo(t), ['end', 'demo', 'x', 'READY'])).json, { ended: false, status: null, reason: `no readable .am/demo/${AGENT_RECORD}` });
  assert.equal((await run(repo, ['end', 'demo', 'x'])).code, 1);
});

const CARD = [
  '**What is decided**: 화면에 무엇을 보일지',
  '',
  '```sh',
  'echo "$HOME" $& `x`',
  '```',
  '1. A - 그대로 (추천)',
  '2. B - 바꿈',
];
const planWith = (cards, eol = '\n') => ['# 계획', '## 결정', '- 앞의 결정 (자동 결정)', ...cards.flatMap((c) => [CARD_OPEN, ...c, CARD_END, '']), '## 단계', '1. a', ''].join(eol);

test('card and answer: the cards and the answer as written, plan.md unchanged outside them', async (t) => {
  const repo = makeRepo(t, { plan: planWith([CARD]) });
  const c = await run(repo, ['card', 'demo']);
  assert.equal(c.code, 0);
  assert.equal(c.out, `${CARD.join('\n')}\n`);
  const reply = '- B 로 해 주세요.\n  `$1` 과 "따옴표" 그대로\n\n```\n$& code\n```\n';
  writeFileSync(path.join(repo.dir, '.am', 'demo', 'answer.txt'), reply);
  const a = await run(repo, ['answer', 'demo', '.am/demo/answer.txt']);
  assert.equal(a.code, 0, a.err);
  assert.deepEqual(a.json, { answered: 1 });
  const after = read(repo.dir, '.am/demo/plan.md');
  const expected = planWith([]).replace('\n## 단계', `\n${[CARD_ANSWERED, ...CARD, ANSWER_LINE, ...reply.replace(/\n+$/, '').split('\n'), CARD_END, ''].join('\n')}\n## 단계`.replaceAll('$', '$$$$'));
  assert.equal(after, expected);
  assert.ok(!after.includes('OPEN'));
  assert.equal((await run(repo, ['card', 'demo'])).code, 2, 'no open card left');
  assert.equal((await run(repo, ['answer', 'demo', '.am/demo/answer.txt'])).code, 2);
  assert.equal(read(repo.dir, '.am/demo/plan.md'), expected);
});

test('card and answer: CRLF, two cards, no card, unmatched marks, bad answers, an open stage', async (t) => {
  const two = [['첫 카드', '1. A'], ['둘째 카드', '1. X']];
  const crlf = makeRepo(t, { plan: planWith(two, '\r\n') });
  assert.equal((await run(crlf, ['card', 'demo'])).out, '첫 카드\n1. A\n\n둘째 카드\n1. X\n');
  writeFileSync(path.join(crlf.dir, 'a.md'), 'A 와 X\r\n둘째 줄\r\n');
  assert.deepEqual((await run(crlf, ['answer', 'demo', 'a.md'])).json, { answered: 2 });
  const card = (lines) => [CARD_ANSWERED, ...lines, ANSWER_LINE, 'A 와 X', '둘째 줄', CARD_END, ''];
  assert.equal(read(crlf.dir, '.am/demo/plan.md'), ['# 계획', '## 결정', '- 앞의 결정 (자동 결정)', ...card(two[0]), ...card(two[1]), '## 단계', '1. a', ''].join('\r\n'));
  // No card at all, a card with no end, an end with no card.
  assert.equal((await run(makeRepo(t, { plan: SMALL }), ['card', 'demo'])).code, 2);
  for (const text of [`${CARD_OPEN}\nq\n`, `q\n${CARD_END}\n`, `${CARD_OPEN}\n${CARD_OPEN}\n${CARD_END}\n`]) {
    const repo = makeRepo(t, { plan: text });
    writeFileSync(path.join(repo.dir, 'a.md'), 'A');
    const c = await run(repo, ['card', 'demo']);
    assert.equal(c.code, 1, text);
    assert.match(c.err, /plan\.md: line \d+/);
    assert.equal((await run(repo, ['answer', 'demo', 'a.md'])).code, 1, text);
    assert.equal(read(repo.dir, '.am/demo/plan.md'), text);
  }
  assert.equal((await run(makeRepo(t), ['card', 'demo'])).code, 1, 'no plan.md');
  // Answers that cannot be used leave plan.md as it is.
  const repo = makeRepo(t, { plan: planWith([CARD]) });
  const plan = read(repo.dir, '.am/demo/plan.md');
  for (const [text, re] of [['  \n', /is empty/], [`A\n  ${CARD_END}\n`, /starts with <!-- am:card/], ['x'.repeat(MAX_ANSWER_BYTES + 1), /larger than/]]) {
    writeFileSync(path.join(repo.dir, 'a.md'), text);
    const r = await run(repo, ['answer', 'demo', 'a.md']);
    assert.equal(r.code, 1);
    assert.match(r.err, re);
  }
  assert.equal((await run(repo, ['answer', 'demo', 'missing.md'])).code, 1);
  // While a stage of the task is open no answer is written.
  writeFileSync(path.join(repo.dir, 'a.md'), 'A');
  const { runId } = (await run(repo, ['start', 'do', 'demo'])).json;
  const open = await run(repo, ['answer', 'demo', 'a.md']);
  assert.equal(open.code, 1);
  assert.match(open.err, /still open/);
  assert.equal(read(repo.dir, '.am/demo/plan.md'), plan);
  await run(repo, ['end', 'demo', runId, 'NEEDS_DECISION']);
  assert.equal((await run(repo, ['answer', 'demo', 'a.md'])).code, 0);
  assert.equal(findCards(read(repo.dir, '.am/demo/plan.md')).cards[0].answered, true);
});

test('start: the user models file - none, stage and default keys, broken, not an alias', async (t) => {
  const write = (repo, data) => {
    mkdirSync(path.join(repo.cfg, 'am'), { recursive: true });
    writeFileSync(path.join(repo.cfg, 'am', 'models.json'), typeof data === 'string' ? data : JSON.stringify(data));
  };
  const none = makeRepo(t, { plan: SMALL });
  const n = (await run(none, ['start', 'do', 'demo'])).json;
  assert.deepEqual([n.model, n.effort, n.note], [fm('stage-do').model, fm('stage-do').effort, null]);
  const set = makeRepo(t, { plan: SMALL });
  write(set, { model: { do: 'sonnet', plan: 'haiku' }, effort: { default: 'low' } });
  const s = (await run(set, ['start', 'do', 'demo'])).json;
  assert.deepEqual([s.model, s.effort, s.note], ['sonnet', 'low', null]);
  const broken = makeRepo(t, { plan: SMALL });
  write(broken, '{ not json');
  const b = (await run(broken, ['start', 'do', 'demo'])).json;
  assert.match(b.error, /the user model settings cannot be used .*not valid JSON/);
  assert.ok(!existsSync(path.join(broken.dir, '.am', 'demo', AGENT_RECORD)));
  assert.ok(!existsSync(path.join(broken.dir, '.am', 'demo', 'rules-do.md')));
  assert.deepEqual(events(broken.dir), []);
  const full = makeRepo(t, { plan: SMALL });
  write(full, { model: { default: 'claude-opus-4-5' }, effort: { check: 'max' } });
  const f = (await run(full, ['start', 'check', 'demo'])).json;
  assert.equal(f.model, fm('stage-check').model);
  assert.equal(f.effort, 'max');
  assert.match(f.note, /model "claude-opus-4-5" in .*models\.json is not one of opus, sonnet, haiku, fable; the stage agent's \w+ is used/);
  assert.equal(f.error, null);
});

test('start: a session that runs an am-auto from the cache other than the enabled install gets a note and goes on', async (t) => {
  // A cached copy of am-auto inside the repo's config folder stands for the running one (only its agents are read).
  const cachedOwn = (repo) => {
    const root = path.join(repo.cfg, 'plugins', 'cache', 'am-workflow', 'am-auto', '0.1.8');
    cpSync(path.join(OWN, 'agents'), path.join(root, 'agents'), { recursive: true });
    return root;
  };
  const entry = (installPath, fields = {}) => ({ id: 'am-auto@am-workflow', enabled: true, installPath, ...fields });
  const newer = path.join(os.tmpdir(), 'am-auto-0.9.9');
  const STALE = /this session runs am-auto from .+0\.1\.8, but the installed am-auto is .*am-auto-0\.9\.9: the plugin was updated after this session started, so open a new Claude Code session to use the update$/;
  const start = async (plugins, { dev = false, models = null, same = false } = {}) => {
    const repo = makeRepo(t, { plan: SMALL });
    const ownRoot = dev ? OWN : cachedOwn(repo);
    if (models) {
      mkdirSync(path.join(repo.cfg, 'am'), { recursive: true });
      writeFileSync(path.join(repo.cfg, 'am', 'models.json'), JSON.stringify(models));
    }
    const list = same ? [entry(process.platform === 'win32' ? ownRoot.toUpperCase() : ownRoot)] : plugins;
    let calls = 0;
    const r = await run(repo, ['start', 'do', 'demo'], { ownRoot, plugins: () => (calls++, list) });
    assert.equal(r.json.error, null);
    assert.ok(existsSync(path.join(repo.dir, '.am', 'demo', AGENT_RECORD)), 'the stage still starts');
    return { note: r.json.note, calls };
  };
  const other = await start([entry(newer)]);
  assert.match(other.note, STALE);
  assert.match(other.note, /^this session/);
  assert.equal(other.calls, 1);
  // The same folder (any case on Windows), a disabled entry, only am, a failed list: no note.
  assert.equal((await start(null, { same: true })).note, null);
  assert.equal((await start([entry(newer, { enabled: false })])).note, null);
  assert.equal((await start([{ id: 'am@am-workflow', enabled: true, installPath: newer }])).note, null);
  assert.equal((await start(null)).note, null);
  // A development copy (outside the cache) never reads the list.
  const dev = await start([entry(newer)], { dev: true });
  assert.deepEqual([dev.note, dev.calls], [null, 0]);
  // With the model note both are given, the model note first.
  const both = await start([entry(newer)], { models: { model: { default: 'claude-opus-4-5' } } });
  assert.match(both.note, /^model "claude-opus-4-5" in .*models\.json is not one of .*; this session runs am-auto from /);
  assert.match(both.note, STALE);
});

test('main: with no core given the default lookup runs, and the plugin list is read at most once', async (t) => {
  const repo = makeRepo(t, { plan: SMALL });
  const root = path.join(repo.cfg, 'plugins', 'cache', 'am-workflow', 'am-auto', '0.1.8');
  cpSync(path.join(OWN, 'agents'), path.join(root, 'agents'), { recursive: true });
  let calls = 0;
  const plugins = () => (calls++, [{ id: 'am@am-workflow', enabled: true, installPath: AM }, { id: 'am-auto@am-workflow', enabled: true, installPath: path.join(os.tmpdir(), 'am-auto-0.9.9') }]);
  // core: null leaves the default lookup; in this repository it finds the development sibling plugin/ without the list.
  const r = (await run(repo, ['start', 'do', 'demo'], { ownRoot: root, core: null, plugins })).json;
  assert.equal(r.error, null);
  assert.match(r.note, /^this session runs am-auto from /);
  assert.equal(calls, 1);
});

// ------------------------------------------------------------------ dispatch, claim, outcome, wait, close

const T1 = 201;
const T2 = 202;
const T3 = 203;
const aliveRelay = (pid) => aliveOnly(pid) || [T1, T2, T3].includes(pid);
const DKEYS = ['dispatchId', 'target', 'resume', 'done', 'none', 'error', 'claimed'];
const FLOW = `${OWN.split(path.sep).join('/')}/flow/relay-part.md`;

/** A repository whose task demo has a plan and a part demo-p<k> for each k (request and plan). */
function makeParts(t, ks = [1]) {
  const repo = makeRepo(t, { plan: SMALL });
  for (const k of ks) {
    mkdirSync(path.join(repo.dir, '.am', `demo-p${k}`), { recursive: true });
    writeFileSync(path.join(repo.dir, '.am', `demo-p${k}`, 'request.md'), `Part ${k} of 2 of .am/demo/plan.md: steps`);
    writeFileSync(path.join(repo.dir, '.am', `demo-p${k}`, 'plan.md'), SMALL);
  }
  return repo;
}
/** A background session row of `claude agents --json`. */
const bgRow = (dir, id, name, fields = {}) => ({ kind: 'background', status: 'busy', id, name, cwd: dir, sessionId: `s-${id}`, pid: T2, ...fields });
let dids = 0;
const relay = (repo, argv, opts = {}) => run(repo, argv, { alive: aliveRelay, newDispatchId: () => `d${++dids}-abcdef`, relayWaitMs: 60, relayPollMs: 10, launchConfirmMs: 50, claimWaitMs: 20, ...opts });
const dispatchFile = (dir, part = 'demo-p1') => path.join(dir, '.am', part, 'dispatch.json');
const readD = (dir, part) => JSON.parse(readFileSync(dispatchFile(dir, part), 'utf8'));
const writeD = (dir, part, fields) => writeFileSync(dispatchFile(dir, part), JSON.stringify({ id: 'x1-abcdef', part, target: { bgId: 'b-A', name: 'A', sessionId: 's-A', pid: T1 }, driver: { pid: LIVE, sessionId: null }, push: false, t: Date.now(), state: 'open', claimedBy: null, claimedAt: null, reason: null, outcome: null, ...fields }));
/** A partProgress of a claimed part, and of one nobody claimed. */
const claimedP = (fields = {}) => ({ claimed: true, minutes: 0, stage: null, stageMinutes: null, fix: null, ended: [], steps: null, waiting: false, ...fields });
const NOT_CLAIMED = claimedP({ claimed: false, minutes: null });
const COMMIT_END = { stage: 'commit', status: 'COMMITTED', min: null };
const asPid = (pid) => ({ env: { CLAUDE_PID: String(pid) } });

/**
 * Fake claude commands: launchSession (the result of `result(args, bgId)`, else a launch line for bgId b<n>, after
 * `effect(args)`), listAgents (`list(launched)`, else the launched sessions and `extra`) and stopSession. calls records
 * each call in order and whether the start lock file existed at that moment.
 */
function fakes(repo, { result = null, effect = null, list = null, extra = [] } = {}) {
  const lockFile = path.join(repo.dir, '.am', '.admission.lock');
  const calls = { launch: [], stop: [], order: [], locked: [] };
  const launched = [];
  const seen = (what) => {
    calls.order.push(what);
    calls.locked.push(existsSync(lockFile));
  };
  const opts = {
    launchSession: async (a) => {
      seen('launch');
      calls.launch.push(a);
      const bg = `b${calls.launch.length}`;
      if (effect) effect(a);
      launched.push(bgRow(repo.dir, bg, a.name));
      return result ? result(a, bg) : { code: 0, stdout: `Session launched\nbackgrounded · ${bg} · ${a.name}\n`, stderr: '' };
    },
    listAgents: async () => {
      seen('list');
      return list ? list(launched) : { code: 0, stdout: JSON.stringify([...launched, ...extra]), stderr: '' };
    },
    stopSession: async (a) => {
      seen(`stop ${a.id}`);
      calls.stop.push(a.id);
      return { code: 0, stdout: '', stderr: '' };
    },
    removeSession: async (a) => {
      seen(`rm ${a.id}`);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { calls, opts };
}

test('launchEnv, parseLaunched, isRelayName and parseAgents', () => {
  const env = { ...Object.fromEntries(PARENT_SESSION_VARS.map((k) => [k, 'x'])), CLAUDE_CONFIG_DIR: 'c', CLAUDE_CODE_GIT_BASH_PATH: 'g', PATH: 'p', CLAUDE_CODE_OTHER: 'o' };
  const before = { ...env };
  assert.equal(PARENT_SESSION_VARS.length, 12);
  assert.deepEqual(launchEnv(env), { CLAUDE_CONFIG_DIR: 'c', CLAUDE_CODE_GIT_BASH_PATH: 'g', PATH: 'p', CLAUDE_CODE_OTHER: 'o' });
  assert.deepEqual(env, before, 'the input is not changed');
  assert.deepEqual(parseLaunched('backgrounded · ab12 · am-relay-demo-p1-x1-abcdef\n'), { id: 'ab12', name: 'am-relay-demo-p1-x1-abcdef' });
  assert.deepEqual(parseLaunched('Starting\r\n  backgrounded   ·  ab12  ·   n1  \r\nmore'), { id: 'ab12', name: 'n1' });
  for (const bad of ['', 'backgrounded ab12 n1', 'launched · ab12 · n1', undefined]) assert.equal(parseLaunched(bad), null, String(bad));
  assert.equal(relayName('demo-p1', 'x1-abcdef'), 'am-relay-demo-p1-x1-abcdef');
  assert.ok(isRelayName('am-relay-demo-p1-x1-abcdef', 'demo-p1'));
  assert.ok(!isRelayName('am-relay-demo-p10-x1-abcdef', 'demo-p1'), 'p1 does not take p10');
  assert.ok(isRelayName('am-relay-demo-p10-x1-abcdef', 'demo-p10'));
  for (const bad of ['am-relay-demo-p1-', 'am-relay-demo-p1-bad', 'xam-relay-demo-p1-x1-abcdef', null]) assert.ok(!isRelayName(bad, 'demo-p1'), String(bad));
  assert.deepEqual(parseAgents('[1]'), { rows: [1] });
  assert.deepEqual(parseAgents('{"agents":[1],"n":2}'), { rows: [1] });
  assert.match(parseAgents('{"a":[],"b":[]}').error, /not a list/);
  assert.match(parseAgents('nope').error, /not JSON/);
});

test('dispatch: launches a background session for the part outside the lock and joins its target to dispatch.json', async (t) => {
  const repo = makeParts(t);
  const f = fakes(repo);
  const r = await relay(repo, ['dispatch', 'demo-p1', '--push'], { ...f.opts, env: { CLAUDE_PID: String(LIVE), CLAUDE_CODE_SESSION_ID: 'drv' } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(r.json), DKEYS);
  const id = r.json.dispatchId;
  assert.match(id, /^[a-z0-9]+-[a-f0-9]{6}$/);
  const name = `am-relay-demo-p1-${id}`;
  assert.equal(f.calls.launch.length, 1);
  const call = f.calls.launch[0];
  assert.equal(call.name, name);
  assert.equal(call.cwd, repo.dir);
  assert.equal(call.prompt, relayMessage({ cwd: repo.dir, ownRoot: OWN, part: 'demo-p1', id, push: true }));
  assert.equal(call.prompt, [`am-auto relay request: run part demo-p1 of ${repo.dir}, dispatch ${id}`, `Repository root: ${repo.dir}`, `Flow file: ${FLOW}`, 'Part: demo-p1', `Dispatch: ${id}`, 'Push: yes', 'Read the flow file and follow it for this part. Do not reply to the sender.'].join('; '));
  assert.ok(!/[\n"]/.test(call.prompt), 'one line, no double quote');
  assert.deepEqual([call.permissionMode, call.model], [null, RELAY_SESSION_MODEL]);
  assert.deepEqual(r.json.target, { bgId: 'b1', name, sessionId: 's-b1', pid: T2 });
  assert.deepEqual([r.json.resume, r.json.done, r.json.none, r.json.error], [false, null, null, null]);
  const d = readD(repo.dir, 'demo-p1');
  assert.deepEqual({ ...d, t: 0 }, { id, part: 'demo-p1', target: r.json.target, driver: { pid: LIVE, sessionId: 'drv' }, mode: null, push: true, t: 0, state: 'open', claimedBy: null, claimedAt: null, reason: null, outcome: null });
  assert.deepEqual(f.calls.order, ['launch', 'list']);
  assert.ok(f.calls.locked.every((x) => !x), 'no claude command runs under the lock');
  assert.ok(!existsSync(path.join(repo.dir, '.am', '.admission.lock')), 'the lock is released');
  // An open dispatch that nobody claimed is replaced: its session is stopped before the launch, and its id no longer claims.
  const g = fakes(repo);
  const again = await relay(repo, ['dispatch', 'demo-p1'], g.opts);
  assert.notEqual(again.json.dispatchId, id);
  assert.match(g.calls.launch[0].prompt, /; Push: no; /);
  assert.deepEqual(g.calls.order, ['stop b1', 'launch', 'list']);
  assert.equal((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.claimed, false);
  // Arguments and the part.
  assert.equal((await relay(repo, ['dispatch', 'Demo-p1'])).code, 1);
  assert.equal((await relay(repo, ['dispatch', 'demo-p1', '--fix'])).code, 1);
  const h = fakes(repo);
  assert.match((await relay(repo, ['dispatch', 'demo'], h.opts)).json.error, /--part needs a part slug/);
  assert.match((await relay(repo, ['dispatch', 'demo-p1'], { ...h.opts, env: { CLAUDE_PID: undefined } })).json.error, /CLAUDE_PID is not a process ID/);
  assert.deepEqual(h.calls.order, []);
});

test('dispatch: resume a live claim, done after a commit end, a new dispatch after any other end', async (t) => {
  const repo = makeParts(t);
  const f = fakes(repo);
  const go = () => relay(repo, ['dispatch', 'demo-p1'], f.opts);
  const first = (await go()).json;
  assert.deepEqual((await relay(repo, ['claim', 'demo-p1', first.dispatchId], asPid(OTHER))).json, { claimed: true, reason: '' });
  const calls = f.calls.order.length;
  const before = readFileSync(dispatchFile(repo.dir));
  const resumed = (await go()).json;
  assert.deepEqual(resumed, { dispatchId: first.dispatchId, target: first.target, resume: true, done: null, none: null, error: null, claimed: true });
  assert.deepEqual(readFileSync(dispatchFile(repo.dir)), before, 'nothing written');
  // A recorded commit end: done, nothing written.
  assert.deepEqual((await relay(repo, ['outcome', 'demo-p1', first.dispatchId, 'COMMITTED', 'commit'], asPid(OTHER))).json, { recorded: true, reason: '' });
  const ended = readFileSync(dispatchFile(repo.dir));
  const done = (await go()).json;
  assert.deepEqual(done.done, { status: 'COMMITTED', stage: 'commit' });
  assert.deepEqual([done.dispatchId, done.none], [first.dispatchId, null]);
  assert.deepEqual(readFileSync(dispatchFile(repo.dir)), ended);
  // A claim whose session died after the commit stage ended NOTHING: done; an end before the claim does not count.
  const claimedAt = Date.now() - 60000;
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt });
  taskEvents(repo.dir, 'demo-p1', [{ ev: 'end', text: 'e', stage: 'commit', status: 'NOTHING' }]);
  assert.deepEqual((await go()).json.done, { status: 'NOTHING', stage: 'commit' });
  assert.equal(f.calls.order.length, calls, 'resume and done run no claude command');
  writeFileSync(path.join(repo.dir, '.am', 'demo-p1', 'progress.jsonl'), `${JSON.stringify({ t: new Date(claimedAt - 1000).toISOString(), ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED' })}\n`);
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt });
  const fresh = (await go()).json;
  assert.equal(fresh.done, null);
  assert.equal(readD(repo.dir, 'demo-p1').state, 'open', 'a new dispatch');
  // The dead claim's session is stopped first, and the first launch's session (still listed) after the launch holds.
  assert.deepEqual(f.calls.order.slice(calls), ['stop b-A', 'launch', 'list', 'stop b1']);
  // NEEDS_DECISION, BLOCKED or unable: a new dispatch and a new launch.
  for (const [status, stage] of [['NEEDS_DECISION', 'plan'], ['BLOCKED', 'do'], ['unable', null]]) {
    const launches = f.calls.launch.length;
    writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status, stage, t: 1 } });
    const n = (await go()).json;
    assert.ok(n.dispatchId && n.dispatchId !== 'x1-abcdef' && n.target && n.done === null, status);
    assert.equal(readD(repo.dir, 'demo-p1').state, 'open');
    assert.equal(f.calls.launch.length, launches + 1, status);
  }
});

test('dispatch and wait: a dead claim whose part the parent\'s open worktree.json records committed is done', async (t) => {
  const repo = makeParts(t);
  const f = fakes(repo, { list: () => ({ code: 0, stdout: '[]', stderr: '' }) });
  const id = 'x1-abcdef';
  const record = (fields, task = {}) => writeFileSync(path.join(repo.dir, '.am', 'demo', 'worktree.json'), JSON.stringify({ slug: 'demo', mode: 'worktree', tasks: { 'demo-p1': { mode: 'worktree', state: 'committed', base: 'b1', branchCommit: 'c1', ...task } }, closed: null, ...fields }));
  const dead = () => writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt: Date.now() - 60000 });
  record({});
  dead();
  const calls = f.calls.order.length;
  assert.deepEqual((await relay(repo, ['dispatch', 'demo-p1'], f.opts)).json.done, { status: 'COMMITTED', stage: 'commit' });
  assert.equal(f.calls.order.length, calls, 'done runs no claude command');
  assert.equal(readD(repo.dir, 'demo-p1').state, 'claimed', 'nothing written');
  assert.deepEqual((await relay(repo, ['wait', 'demo-p1', id], f.opts)).json, { state: 'ended', status: 'COMMITTED', stage: 'commit', reason: null, dispatchId: id, progress: claimedP({ minutes: 1 }) });
  // The branch commit is its base: nothing was committed.
  record({}, { branchCommit: 'b1' });
  dead();
  assert.deepEqual((await relay(repo, ['dispatch', 'demo-p1'], f.opts)).json.done, { status: 'NOTHING', stage: 'commit' });
  // A commit end in progress wins over the record.
  taskEvents(repo.dir, 'demo-p1', [{ ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED' }]);
  dead();
  assert.deepEqual((await relay(repo, ['dispatch', 'demo-p1'], f.opts)).json.done, { status: 'COMMITTED', stage: 'commit' });
  rmSync(path.join(repo.dir, '.am', 'demo-p1', 'progress.jsonl'));
  // A closed record, another state or no entry: not done, a new dispatch.
  for (const [fields, task] of [[{ closed: Date.now() }, {}], [{}, { state: 'merged' }], [{ tasks: {} }, {}]]) {
    record(fields, task);
    dead();
    const n = (await relay(repo, ['dispatch', 'demo-p1'], f.opts)).json;
    assert.equal(n.done, null, JSON.stringify([fields, task]));
    assert.equal(readD(repo.dir, 'demo-p1').state, 'closed', 'the launch was not listed, so the new dispatch closed');
  }
});

test('dispatch: a launch that fails or is not listed closes the dispatch and stops the session it knows', async (t) => {
  const fail = { code: 0, stdout: '', stderr: '' };
  for (const [opts, re, stops] of [
    [{ result: () => ({ ...fail, code: null, spawnError: 'spawn claude ENOENT' }) }, /^launch failed: spawn claude ENOENT$/, []],
    [{ result: () => ({ ...fail, code: 1, stderr: 'boom\nmore' }) }, /^launch failed: ended with code 1: boom$/, []],
    [{ result: () => ({ ...fail, code: null, timedOut: true }) }, /^launch failed: did not end within 60 seconds$/, []],
    [{ result: () => ({ ...fail, stdout: 'hello\nthere' }) }, /^launch failed: the output is not understood: hello$/, []],
    [{ result: () => ({ ...fail, stdout: 'backgrounded · zz · another-name' }) }, /^launch failed: the output is not understood: backgrounded · zz · another-name; the launched session was stopped$/, ['zz']],
    [{ list: () => ({ code: 0, stdout: '[]' }) }, /^launch failed: session b1 is not in claude agents --json \(no such row\); the launched session was stopped$/, ['b1']],
    [{ list: () => ({ code: 1, stdout: '', stderr: 'list boom' }) }, /^launch failed: session b1 is not in claude agents --json \(claude agents --json ended with code 1: list boom\); the launched session was stopped$/, ['b1']],
    [{ list: () => ({ code: 0, stdout: 'nope' }) }, /\(the output is not JSON\); the launched session was stopped$/, ['b1']],
  ]) {
    const repo = makeParts(t);
    const f = fakes(repo, opts);
    const r = await relay(repo, ['dispatch', 'demo-p1'], f.opts);
    assert.match(r.json.none, re);
    assert.deepEqual(Object.keys(r.json), DKEYS);
    assert.deepEqual([r.json.dispatchId, r.json.target, r.json.error], [null, null, null]);
    const d = readD(repo.dir, 'demo-p1');
    assert.equal(d.state, 'closed');
    assert.match(d.reason, /^launch failed: /);
    assert.ok(!d.reason.includes('was stopped'), d.reason);
    assert.deepEqual(f.calls.stop, stops, String(re));
    assert.ok(f.calls.locked.every((x) => !x));
  }
  // A session listed in another folder or under another name is not the launched one.
  const repo = makeParts(t);
  const other = mkdtempSync(path.join(os.tmpdir(), 'am-agent-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  const f = fakes(repo, { list: (launched) => ({ code: 0, stdout: JSON.stringify([{ ...launched[0], cwd: other }, { ...launched[0], name: 'x' }]) }) });
  assert.match((await relay(repo, ['dispatch', 'demo-p1'], f.opts)).json.none, /no such row/);
  assert.ok(f.calls.order.filter((c) => c === 'list').length > 1, 'the list is read again until launchConfirmMs');
});

test('dispatch: only a launch that holds stops the other relay sessions of this part in this folder', async (t) => {
  const other = mkdtempSync(path.join(os.tmpdir(), 'am-agent-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  const extraOf = (dir) => [
    bgRow(dir, 's1', 'am-relay-demo-p1-x9-abcdef'),
    bgRow(dir, 's2', 'am-relay-demo-p10-x9-abcdef'),
    bgRow(dir, 's3', 'am-relay-demo-p2-x9-abcdef'),
    bgRow(other, 's4', 'am-relay-demo-p1-x9-abcdef'),
    bgRow(dir, 's5', 'am-relay-demo-p1-x8-abcdef', { kind: 'interactive' }),
    bgRow(dir, 's6', 'plain'),
  ];
  const repo = makeParts(t);
  writeD(repo.dir, 'demo-p1', { target: { bgId: 'old', name: 'am-relay-demo-p1-x1-abcdef', sessionId: null, pid: null } });
  const f = fakes(repo, { extra: extraOf(repo.dir) });
  const r = await relay(repo, ['dispatch', 'demo-p1'], f.opts);
  assert.equal(r.json.target.bgId, 'b1');
  assert.deepEqual(f.calls.order, ['stop old', 'launch', 'list', 'stop s1']);
  // A failed launch stops only its own session.
  const failed = makeParts(t);
  const g = fakes(failed, { list: () => ({ code: 0, stdout: JSON.stringify(extraOf(failed.dir)) }) });
  assert.match((await relay(failed, ['dispatch', 'demo-p1'], g.opts)).json.none, /^launch failed: /);
  assert.deepEqual(g.calls.stop, ['b1']);
});

test('dispatch: a claim, a newer dispatch or a held lock while the session launches', async (t) => {
  // Claimed by the launched session before the target joined: the claim stays, the target joins.
  const repo = makeParts(t);
  const claimed = fakes(repo, { effect: () => writeFileSync(dispatchFile(repo.dir), JSON.stringify({ ...readD(repo.dir, 'demo-p1'), state: 'claimed', claimedBy: OTHER, claimedAt: 5 })) });
  const r = await relay(repo, ['dispatch', 'demo-p1'], claimed.opts);
  assert.equal(r.json.none, null, r.json.none);
  const d = readD(repo.dir, 'demo-p1');
  assert.deepEqual([d.id, d.state, d.claimedBy, d.claimedAt], [r.json.dispatchId, 'claimed', OTHER, 5]);
  assert.deepEqual(d.target, r.json.target);
  assert.equal(d.target.bgId, 'b1');
  // Claimed, but the session was not listed in time: still the part's session, kept.
  const late = makeParts(t);
  const lf = fakes(late, { effect: () => writeFileSync(dispatchFile(late.dir), JSON.stringify({ ...readD(late.dir, 'demo-p1'), state: 'claimed', claimedBy: OTHER, claimedAt: 5 })), list: () => ({ code: 0, stdout: '[]' }) });
  const lr = await relay(late, ['dispatch', 'demo-p1'], lf.opts);
  assert.deepEqual([lr.json.none, lr.json.target], [null, { bgId: 'b1', name: `am-relay-demo-p1-${lr.json.dispatchId}`, sessionId: null, pid: null }]);
  assert.deepEqual([readD(late.dir, 'demo-p1').state, lf.calls.stop], ['claimed', []]);
  // A newer dispatch replaced it: the launched session is stopped and the newer record is left alone.
  const newer = makeParts(t);
  const nf = fakes(newer, { effect: () => writeD(newer.dir, 'demo-p1', { id: 'x2-abcdef' }) });
  const nr = await relay(newer, ['dispatch', 'demo-p1'], nf.opts);
  assert.match(nr.json.none, /^superseded: .*; the launched session was stopped$/);
  assert.deepEqual(nf.calls.stop, ['b1']);
  const kept = readD(newer.dir, 'demo-p1');
  assert.deepEqual([kept.id, kept.state, kept.target.bgId], ['x2-abcdef', 'open', 'b-A']);
  // Another holder of the start lock after the launch: the session is stopped.
  const held = makeParts(t);
  const lockFile = path.join(held.dir, '.am', '.admission.lock');
  t.after(() => rmSync(lockFile, { force: true }));
  const hf = fakes(held, { effect: () => writeFileSync(lockFile, JSON.stringify({ pid: OTHER, t: Date.now() })) });
  const hr = await relay(held, ['dispatch', 'demo-p1'], hf.opts);
  assert.match(hr.json.none, /^busy: the start lock is held \(pid 103\).*; the launched session was stopped$/);
  assert.deepEqual(hf.calls.stop, ['b1']);
  rmSync(lockFile, { force: true });
});

test('dispatch: the default commands run the claude command (--bg, agents --json, stop) without the parent session variables; close', async (t) => {
  const repo = makeParts(t);
  const log = path.join(repo.dir, 'fake-log.jsonl');
  const fake = path.join(repo.dir, 'fake-claude.mjs');
  writeFileSync(fake, [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    `const log = ${JSON.stringify(log)};`,
    'const a = process.argv.slice(2);',
    `const vars = ${JSON.stringify([...PARENT_SESSION_VARS, 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH'])};`,
    "if (a[0] === '--bg') {",
    '  appendFileSync(log, JSON.stringify({ argv: a, env: vars.filter((k) => process.env[k] !== undefined) }) + "\\n");',
    "  process.stdout.write('backgrounded · fb1 · ' + a[2] + '\\n');",
    "} else if (a.join(' ') === 'agents --json') {",
    "  const last = JSON.parse(readFileSync(log, 'utf8').trim().split('\\n').filter((l) => l.includes('\"argv\":[\"--bg\"')).at(-1));",
    `  process.stdout.write(JSON.stringify([{ kind: 'background', id: 'fb1', name: last.argv[2], cwd: ${JSON.stringify(repo.dir)}, sessionId: 's-fb1', pid: ${T2} }]));`,
    "} else if (a[0] === 'stop') appendFileSync(log, JSON.stringify({ stop: a }) + '\\n');",
    '',
  ].join('\n'));
  const env = { CLAUDE_PID: String(LIVE), CLAUDE_CODE_SESSION_ID: 'drv', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_GIT_BASH_PATH: 'g', PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const real = await relay(repo, ['dispatch', 'demo-p1'], { claude: [process.execPath, fake], env });
  const id = real.json.dispatchId;
  assert.deepEqual(real.json.target, { bgId: 'fb1', name: `am-relay-demo-p1-${id}`, sessionId: 's-fb1', pid: T2 }, JSON.stringify(real.json));
  const lines = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const [launched] = lines();
  const models = ['--model', RELAY_SESSION_MODEL.model, '--effort', RELAY_SESSION_MODEL.effort];
  const settings = ['--settings', path.join(OWN, 'scripts', 'relay-session-settings.json')];
  assert.deepEqual(launched.argv, ['--bg', '-n', `am-relay-demo-p1-${id}`, ...settings, ...models, relayMessage({ cwd: repo.dir, ownRoot: OWN, part: 'demo-p1', id, push: false })]);
  assert.deepEqual(launched.env.sort(), ['CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR'], 'the parent session variables are left out');
  // A second dispatch stops the first one's session with `stop <bgId>`; the driver's recorded mode goes to --permission-mode.
  writeFileSync(path.join(repo.dir, '.am', 'demo-p1', 'driver-mode.json'), JSON.stringify({ mode: 'bypassPermissions', sessionId: 'drv', t: Date.now() }));
  const second = await relay(repo, ['dispatch', 'demo-p1'], { claude: [process.execPath, fake], env });
  assert.equal(second.json.target?.bgId, 'fb1');
  const sid2 = second.json.dispatchId;
  assert.deepEqual(lines().filter((l) => l.argv).at(-1).argv, ['--bg', '-n', `am-relay-demo-p1-${sid2}`, ...settings, '--permission-mode', 'bypassPermissions', ...models, relayMessage({ cwd: repo.dir, ownRoot: OWN, part: 'demo-p1', id: sid2, push: false })]);
  assert.deepEqual(lines().filter((l) => l.stop).map((l) => l.stop), [['stop', 'fb1']]);
  // close: only the open dispatch of that id.
  const sid = second.json.dispatchId;
  assert.deepEqual((await relay(repo, ['close', 'demo-p1', 'x9-abcdef', 'send failed'])).json, { closed: false, reason: `dispatch x9-abcdef is not the dispatch of demo-p1 (${sid})` });
  assert.deepEqual((await relay(repo, ['close', 'demo-p1', sid, 'send failed'])).json, { closed: true, reason: 'send failed' });
  assert.deepEqual([readD(repo.dir, 'demo-p1').state, readD(repo.dir, 'demo-p1').reason], ['closed', 'send failed']);
  assert.equal((await relay(repo, ['close', 'demo-p1', sid, 'again'])).json.closed, false);
  assert.equal((await relay(repo, ['close', 'demo-p1', sid])).code, 1);
});

test('dispatch: claimed says whether the launched session claimed the part while it looked, and looking writes nothing', async (t) => {
  assert.equal(CLAIM_WAIT_MS, 60000);
  const lockOf = (repo) => path.join(repo.dir, '.am', '.admission.lock');
  // Runs a dispatch that looks for up to claimWaitMs; `during` runs once the target has joined, after its first look.
  const go = async (during, { claimWaitMs = 5000, fake = {} } = {}) => {
    const repo = makeParts(t);
    const f = fakes(repo, fake);
    let seen = null;
    const timer = setInterval(() => {
      let d = null;
      try {
        d = readD(repo.dir, 'demo-p1');
      } catch {}
      if (!d?.target) return;
      clearInterval(timer);
      seen = { text: readFileSync(dispatchFile(repo.dir), 'utf8'), locked: existsSync(lockOf(repo)) };
      during?.(repo, d);
    }, 5);
    const began = Date.now();
    try {
      const { json } = await relay(repo, ['dispatch', 'demo-p1'], { ...f.opts, claimWaitMs });
      return { repo, json, seen, ms: Date.now() - began };
    } finally {
      clearInterval(timer);
    }
  };
  const put = (fields) => (repo, d) => writeFileSync(dispatchFile(repo.dir), JSON.stringify({ ...d, ...fields }));
  for (const [what, during, claimed] of [
    ['claimed', put({ state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() }), true],
    ['ended at once', put({ state: 'ended', claimedBy: OTHER, claimedAt: 1, outcome: { status: 'unable', stage: null, t: 2 } }), true],
    ['closed', put({ state: 'closed', reason: 'x' }), false],
    ['another id', put({ id: 'x9-abcdef' }), false],
    ['no record', (repo) => rmSync(dispatchFile(repo.dir)), false],
    ['unreadable for a moment, then claimed', (repo, d) => {
      writeFileSync(dispatchFile(repo.dir), '{');
      setTimeout(() => put({ state: 'claimed', claimedBy: OTHER, claimedAt: 1 })(repo, d), 50);
    }, true],
  ]) {
    const r = await go(during);
    assert.deepEqual([r.json.claimed, r.json.none, r.json.error], [claimed, null, null], what);
    assert.ok(r.json.dispatchId && r.json.target, what);
    assert.equal(r.seen.locked, false, `${what}: no lock while it looks`);
    assert.ok(r.ms < 4000, `${what}: ends at once (${r.ms} ms)`);
  }
  // The launched process is dead: no use waiting. The record is left open for wait to close.
  const dead = await go(null, { fake: { list: (launched) => ({ code: 0, stdout: JSON.stringify([{ ...launched[0], pid: DEAD }]), stderr: '' }) } });
  assert.equal(dead.json.claimed, false);
  assert.ok(dead.ms < 4000);
  assert.equal(readD(dead.repo.dir, 'demo-p1').state, 'open');
  // Nobody claims it in time: false, and the record is as it was.
  const late = await go(null, { claimWaitMs: 100 });
  assert.equal(late.json.claimed, false);
  assert.ok(late.ms >= 90);
  assert.equal(late.seen.locked, false);
  assert.equal(readFileSync(dispatchFile(late.repo.dir), 'utf8'), late.seen.text);
  // Resume is claimed; done, a failed launch and an error launched nothing.
  const repo = makeParts(t);
  const f = fakes(repo, { result: () => ({ code: 1, stdout: '', stderr: 'boom' }) });
  const plain = async (argv = ['dispatch', 'demo-p1']) => (await relay(repo, argv, f.opts)).json;
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  const resumed = await plain();
  assert.deepEqual([resumed.resume, resumed.claimed], [true, true]);
  writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 } });
  const done = await plain();
  assert.deepEqual([done.done?.status, done.claimed], ['COMMITTED', null]);
  writeD(repo.dir, 'demo-p1', { state: 'closed' });
  const failed = await plain();
  assert.match(failed.none, /^launch failed: /);
  assert.equal(failed.claimed, null);
  const error = await plain(['dispatch', 'demo']);
  assert.ok(error.error);
  assert.equal(error.claimed, null);
});

test('RELAY_SETTINGS: the plugin file a launched session gets with --settings turns off only the bg isolation guard', () => {
  assert.equal(RELAY_SETTINGS, path.join(OWN, 'scripts', 'relay-session-settings.json'));
  assert.deepEqual(JSON.parse(readFileSync(RELAY_SETTINGS, 'utf8')), { worktree: { bgIsolation: 'none' } });
});

test("dispatch: the driver's recorded permission mode", async (t) => {
  const modeFile = (dir) => path.join(dir, '.am', 'demo-p1', 'driver-mode.json');
  const env = { CLAUDE_PID: String(LIVE), CLAUDE_CODE_SESSION_ID: 'drv' };
  const go = async (record, runEnv = env) => {
    const repo = makeParts(t);
    if (record !== undefined) writeFileSync(modeFile(repo.dir), typeof record === 'string' ? record : JSON.stringify(record));
    const f = fakes(repo);
    const r = await relay(repo, ['dispatch', 'demo-p1'], { ...f.opts, env: runEnv });
    assert.equal(r.code, 0, r.err);
    return { repo, f, r, d: readD(repo.dir, 'demo-p1') };
  };
  const usable = await go({ mode: 'acceptEdits', sessionId: 'drv', t: Date.now() });
  assert.equal(usable.f.calls.launch[0].permissionMode, 'acceptEdits');
  assert.deepEqual(usable.f.calls.launch[0].model, RELAY_SESSION_MODEL);
  assert.equal(usable.d.mode, 'acceptEdits');
  assert.equal(existsSync(modeFile(usable.repo.dir)), false, 'removed once read');
  for (const [what, record, runEnv] of [
    ['11 minutes old', { mode: 'acceptEdits', sessionId: 'drv', t: Date.now() - 11 * 60000 }],
    ['from the future', { mode: 'acceptEdits', sessionId: 'drv', t: Date.now() + 60000 }],
    ['another session', { mode: 'acceptEdits', sessionId: 'other', t: Date.now() }],
    ['no session id', { mode: 'acceptEdits', sessionId: 'drv', t: Date.now() }, { CLAUDE_PID: String(LIVE) }],
    ['default mode', { mode: 'default', sessionId: 'drv', t: Date.now() }],
    ['not JSON', 'nope'],
  ]) {
    const g = await go(record, runEnv);
    assert.equal(g.f.calls.launch[0].permissionMode, null, what);
    assert.equal(g.d.mode, null, what);
    assert.equal(existsSync(modeFile(g.repo.dir)), false, what);
  }
  // The resume and done ways do not read it.
  const repo = makeParts(t);
  const f = fakes(repo);
  const first = (await relay(repo, ['dispatch', 'demo-p1'], { ...f.opts, env })).json;
  assert.equal((await relay(repo, ['claim', 'demo-p1', first.dispatchId], asPid(OTHER))).json.claimed, true);
  writeFileSync(modeFile(repo.dir), JSON.stringify({ mode: 'auto', sessionId: 'drv', t: Date.now() }));
  assert.equal((await relay(repo, ['dispatch', 'demo-p1'], { ...f.opts, env })).json.resume, true);
  assert.equal(existsSync(modeFile(repo.dir)), true, 'resume leaves it');
  await relay(repo, ['outcome', 'demo-p1', first.dispatchId, 'COMMITTED', 'commit'], asPid(OTHER));
  assert.ok((await relay(repo, ['dispatch', 'demo-p1'], { ...f.opts, env })).json.done);
  assert.equal(existsSync(modeFile(repo.dir)), true, 'done leaves it');
});

test('mode: the mode the hook has just recorded for this session, else null', async (t) => {
  const repo = makeParts(t);
  const file = path.join(repo.dir, '.am', 'demo-p1', 'driver-mode.json');
  const env = { CLAUDE_PID: String(LIVE), CLAUDE_CODE_SESSION_ID: 'drv' };
  const mode = (runEnv = env, part = 'demo-p1') => relay(repo, ['mode', part], { env: runEnv });
  writeFileSync(file, JSON.stringify({ mode: 'auto', sessionId: 'drv', t: Date.now() }));
  let r = await mode();
  assert.deepEqual([r.code, r.json], [0, { ok: true, mode: 'auto' }]);
  assert.equal(existsSync(file), true, 'kept for dispatch');
  for (const [what, text, runEnv] of [
    ['61 seconds old', JSON.stringify({ mode: 'auto', sessionId: 'drv', t: Date.now() - 61000 })],
    ['another session', JSON.stringify({ mode: 'auto', sessionId: 'other', t: Date.now() })],
    ['no session id', JSON.stringify({ mode: 'auto', sessionId: 'drv', t: Date.now() }), { CLAUDE_PID: String(LIVE) }],
    ['not JSON', 'nope'],
  ]) {
    writeFileSync(file, text);
    r = await mode(runEnv);
    assert.deepEqual([r.code, r.json], [0, { ok: true, mode: null }], what);
    assert.equal(existsSync(file), false, what);
  }
  // No file, no folder: nothing is created.
  assert.deepEqual((await mode()).json, { ok: true, mode: null });
  assert.equal(existsSync(file), false);
  assert.deepEqual((await mode(env, 'demo-p9')).json, { ok: true, mode: null });
  assert.equal(existsSync(path.join(repo.dir, '.am', 'demo-p9')), false);
  assert.equal((await relay(repo, ['mode', 'Demo-p1'])).code, 1);
  assert.equal((await relay(repo, ['mode', 'demo-p1', 'extra'])).code, 1);
  assert.equal((await relay(repo, ['mode'])).code, 1);
});

test('claim and outcome: only the open dispatch, by the claiming session, once', async (t) => {
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  writeD(repo.dir, 'demo-p1', { state: 'closed', reason: 'gone: x' });
  assert.match((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.reason, /is closed \(gone: x\)/);
  writeD(repo.dir, 'demo-p1', {});
  assert.match((await relay(repo, ['claim', 'demo-p1', 'x2-abcdef'], asPid(OTHER))).json.reason, /is not the dispatch of demo-p1/);
  assert.match((await relay(repo, ['outcome', 'demo-p1', id, 'COMMITTED', 'commit'], asPid(OTHER))).json.reason, /is open, not claimed/);
  const c = await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER));
  assert.deepEqual(c.json, { claimed: true, reason: '' });
  const d = readD(repo.dir, 'demo-p1');
  assert.deepEqual([d.state, d.claimedBy, Number.isFinite(d.claimedAt)], ['claimed', OTHER, true]);
  assert.equal((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.claimed, true, 'the same session again');
  assert.deepEqual((await relay(repo, ['claim', 'demo-p1', id], asPid(LIVE))).json, { claimed: false, reason: `dispatch ${id} is claimed by pid ${OTHER}` });
  assert.match((await relay(repo, ['outcome', 'demo-p1', id, 'COMMITTED', 'commit'], asPid(LIVE))).json.reason, /claimed by pid 103, not this session \(pid 101\)/);
  assert.deepEqual((await relay(repo, ['outcome', 'demo-p1', id, 'NEEDS_DECISION', 'plan'], asPid(OTHER))).json, { recorded: true, reason: '' });
  assert.equal(readD(repo.dir, 'demo-p1').outcome.status, 'NEEDS_DECISION');
  assert.equal(readD(repo.dir, 'demo-p1').state, 'ended');
  assert.match((await relay(repo, ['outcome', 'demo-p1', id, 'COMMITTED', 'commit'], asPid(OTHER))).json.reason, /has already ended/);
  assert.match((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.reason, /is ended/);
  // unable has no stage; a status the stage cannot give is a usage error.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  assert.deepEqual((await relay(repo, ['outcome', 'demo-p1', id, 'unable', '-'], asPid(OTHER))).json, { recorded: true, reason: '' });
  assert.deepEqual({ ...readD(repo.dir, 'demo-p1').outcome, t: 0 }, { status: 'unable', stage: null, t: 0 });
  for (const bad of [['DONE', 'commit'], ['unable', 'do'], ['READY', '-'], ['READY', 'handover']]) assert.equal((await relay(repo, ['outcome', 'demo-p1', id, ...bad], asPid(OTHER))).code, 1, bad.join(' '));
  assert.equal((await relay(repo, ['claim', 'demo-p1', 'bad'])).code, 1);
  // Busy: nothing written.
  writeD(repo.dir, 'demo-p1', {});
  writeFileSync(path.join(repo.dir, '.am', '.admission.lock'), JSON.stringify({ pid: OTHER, t: Date.now() }));
  assert.match((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.reason, /^busy: the start lock is held \(pid 103\)/);
  assert.equal(readD(repo.dir, 'demo-p1').state, 'open');
});

test('start: a part another session claimed refuses other starts at once; --dispatch only for its claimer', async (t) => {
  assert.deepEqual(startArgs(['do', 'demo-p1', '--part', '--dispatch', 'x1-abcdef', '--push']), { stage: 'do', slug: 'demo-p1', push: true, fix: false, part: true, worktree: false, dispatch: 'x1-abcdef' });
  for (const bad of [['do', 'demo', '--dispatch'], ['do', 'demo', '--dispatch', 'bad'], ['do', 'demo', '--dispatch', 'x1-abcdef', '--dispatch', 'x1-abcdef']]) assert.equal(startArgs(bad), null, bad.join(' '));
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  const plain = await relay(repo, ['start', 'do', 'demo-p1', '--part']);
  assert.equal(plain.json.error, `part demo-p1 is being run by session A (dispatch ${id}); no other run starts its stages while that session holds it`);
  assert.equal(plain.json.wait, null, 'refused, not waited for');
  const otherPid = await relay(repo, ['start', 'do', 'demo-p1', '--part', '--dispatch', id]);
  assert.match(otherPid.json.error, /claimed by pid 103, not this session \(pid 101\)/);
  assert.match((await relay(repo, ['start', 'do', 'demo-p1', '--part', '--dispatch', 'x2-abcdef'], asPid(OTHER))).json.error, /the dispatch of demo-p1 is x1-abcdef now/);
  assert.ok(!existsSync(path.join(repo.dir, '.am', 'demo-p1', AGENT_RECORD)));
  assert.deepEqual(events(repo.dir, 'demo-p1'), []);
  assert.ok(!existsSync(path.join(repo.dir, '.am', '.admission.lock')), 'the lock is released');
  const ok = await relay(repo, ['start', 'do', 'demo-p1', '--part', '--dispatch', id], asPid(OTHER));
  assert.equal(ok.json.error, null, ok.json.error);
  assert.equal(ok.json.agent, 'am-auto:stage-do');
  assert.equal(JSON.parse(read(repo.dir, `.am/demo-p1/${AGENT_RECORD}`)).pid, OTHER);
  await relay(repo, ['end', 'demo-p1', ok.json.runId, 'DONE'], asPid(OTHER));
  for (const state of ['closed', 'ended', 'open']) {
    writeD(repo.dir, 'demo-p1', { state, claimedBy: state === 'open' ? null : OTHER });
    assert.match((await relay(repo, ['start', 'check', 'demo-p1', '--part', '--dispatch', id], asPid(OTHER))).json.error, new RegExp(`the dispatch is ${state}, not claimed`));
  }
  // A dead claim no longer holds a start without --dispatch.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt: Date.now() });
  assert.equal((await relay(repo, ['start', 'check', 'demo-p1', '--part'])).json.error, null);
});

test('wait: ended, closed, gone, unclaimed, stale, running and superseded', async (t) => {
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  // The default target has a bgId: without fakes wait would run the real claude.
  const f = fakes(repo, { list: () => ({ code: 0, stdout: '[]', stderr: '' }) });
  const w = async (o = {}) => (await relay(repo, ['wait', 'demo-p1', id], { ...f.opts, ...o })).json;
  writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 } });
  assert.deepEqual(await w(), { state: 'ended', status: 'COMMITTED', stage: 'commit', reason: null, dispatchId: id, progress: NOT_CLAIMED });
  writeD(repo.dir, 'demo-p1', { state: 'closed', reason: 'send failed' });
  assert.deepEqual(await w(), { state: 'closed', status: null, stage: null, reason: 'send failed', dispatchId: id, progress: null });
  // The claimer died after the commit stage ended: ended, nothing written.
  const claimedAt = Date.now() - 60000;
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt });
  taskEvents(repo.dir, 'demo-p1', [{ ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED' }]);
  assert.deepEqual(await w(), { state: 'ended', status: 'COMMITTED', stage: 'commit', reason: null, dispatchId: id, progress: claimedP({ minutes: 1, ended: [COMMIT_END] }) });
  assert.equal(readD(repo.dir, 'demo-p1').state, 'claimed');
  // Gone: the claimer, or before a claim the target, is not running; the dispatch is closed.
  rmSync(path.join(repo.dir, '.am', 'demo-p1', 'progress.jsonl'));
  const gone = await w();
  assert.equal(gone.state, 'gone');
  assert.deepEqual([gone.dispatchId, gone.progress], [id, null]);
  assert.match(gone.reason, /the session that claimed it \(pid 102\) is not running/);
  assert.deepEqual([readD(repo.dir, 'demo-p1').state, readD(repo.dir, 'demo-p1').reason], ['closed', `gone: ${gone.reason}`]);
  assert.equal((await relay(repo, ['claim', 'demo-p1', id], asPid(OTHER))).json.claimed, false, 'a closed dispatch is not claimed');
  writeD(repo.dir, 'demo-p1', { target: { name: 'A', sessionId: 's-A', pid: DEAD } });
  assert.match((await w()).reason, /the target session \(pid 102\) is not running/);
  // Unclaimed for claimMs.
  writeD(repo.dir, 'demo-p1', { t: Date.now() - 5000 });
  assert.equal((await w({ claimMs: 1000 })).state, 'unclaimed');
  assert.match(readD(repo.dir, 'demo-p1').reason, /^unclaimed: /);
  // Stale: claimed by a live session but nothing touched for agentStaleMs.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  const old = new Date(Date.now() - AGENT_STALE_MS - 60000);
  utimesSync(dispatchFile(repo.dir), old, old);
  assert.equal((await w()).state, 'stale');
  assert.match((await relay(repo, ['start', 'do', 'demo-p1', '--part', '--dispatch', id], asPid(OTHER))).json.error, /the dispatch is closed, not claimed/);
  // A stage that started while wait waited for the lock keeps the claim: staleness is checked again under the lock.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  utimesSync(dispatchFile(repo.dir), old, old);
  const lockFile = path.join(repo.dir, '.am', '.admission.lock');
  const stageFile = path.join(repo.dir, '.am', 'demo-p1', AGENT_RECORD);
  writeFileSync(lockFile, JSON.stringify({ pid: OTHER, t: Date.now() }));
  setTimeout(() => {
    writeFileSync(stageFile, '{}');
    rmSync(lockFile);
  }, 100);
  assert.equal((await w({ lockWaitMs: 2000, relayWaitMs: 600 })).state, 'running');
  assert.equal(readD(repo.dir, 'demo-p1').state, 'claimed', 'not closed');
  rmSync(stageFile);
  // Running: a live claim past the wait.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  const began = Date.now();
  assert.deepEqual(await w({ relayWaitMs: 100 }), { state: 'running', status: null, stage: null, reason: null, dispatchId: id, progress: claimedP({ activity: null }) });
  assert.ok(Date.now() - began >= 90);
  // An open dispatch whose target is alive, within claimMs: running too.
  writeD(repo.dir, 'demo-p1', {});
  assert.deepEqual(await w(), { state: 'running', status: null, stage: null, reason: 'not claimed yet', dispatchId: id, progress: { ...NOT_CLAIMED, activity: null } });
  // Superseded: another id, or no record.
  writeD(repo.dir, 'demo-p1', { id: 'x2-abcdef' });
  assert.deepEqual(await w(), { state: 'closed', status: null, stage: null, reason: 'superseded', dispatchId: id, progress: null });
  assert.equal(readD(repo.dir, 'demo-p1').state, 'open', 'the newer dispatch is left alone');
  rmSync(dispatchFile(repo.dir));
  assert.equal((await w()).reason, 'superseded');
  // An unreadable record is looked at again.
  writeFileSync(dispatchFile(repo.dir), '{');
  assert.deepEqual(await w(), { state: 'running', status: null, stage: null, reason: null, dispatchId: id, progress: null });
  assert.equal((await relay(repo, ['wait', 'demo-p1'])).code, 1);
});

test('partProgress: computed from the records of this claim only, and nothing is written', (t) => {
  const repo = makeParts(t);
  const dir = path.join(repo.dir, '.am', 'demo-p1');
  const MIN = 60000;
  const at = Date.now();
  const claimedAt = at - 42.5 * MIN;
  const d = { state: 'claimed', claimedBy: OTHER, claimedAt };
  const iso = (min) => new Date(at - min * MIN).toISOString();
  const news = (...lines) => taskEvents(repo.dir, 'demo-p1', lines);
  const stage = (fields) => writeFileSync(path.join(dir, AGENT_RECORD), typeof fields === 'string' ? fields : JSON.stringify({ pid: OTHER, fix: false, ...fields }));
  const end = (min, name, status) => ({ t: iso(min), ev: 'end', text: 'e', stage: name, status, min: 7 });
  const start = (min, name) => ({ t: iso(min), ev: 'start', text: 's', stage: name, pid: OTHER });
  writeFileSync(path.join(dir, 'plan.md'), '## 단계\n1. 첫 단계 (완료)\n2. 둘째  단계\n3. 셋째\n## 확인\n1. x (완료)\n');
  assert.equal(partProgress(dir, null, at), null);
  assert.deepEqual(partProgress(dir, { state: 'open', claimedAt: null }, at), NOT_CLAIMED);
  // Claimed, no event file and no stage record yet.
  assert.deepEqual(partProgress(dir, d, at), claimedP({ minutes: 42 }));
  assert.equal(partProgress(dir, d, claimedAt - MIN).minutes, 0, 'never below 0');
  // Planning.
  news(start(40, 'plan'));
  stage({ stage: 'plan', t: at - 40 * MIN });
  assert.deepEqual(partProgress(dir, d, at), claimedP({ minutes: 42, stage: 'plan', stageMinutes: 40, fix: false }));
  // Implementing: the steps of its plan.
  const planned = { stage: 'plan', status: 'READY', min: 7 };
  news(start(40, 'plan'), end(30, 'plan', 'READY'), start(29.5, 'do'));
  stage({ stage: 'do', t: at - 29.5 * MIN });
  const doing = claimedP({ minutes: 42, stage: 'do', stageMinutes: 29, fix: false, ended: [planned], steps: { done: 1, total: 3, next: '둘째 단계' } });
  assert.deepEqual(partProgress(dir, d, at), doing);
  // Only read: the same files with the same times.
  const files = () => readdirSync(dir).sort().map((f) => [f, statSync(path.join(dir, f)).mtimeMs]);
  writeD(repo.dir, 'demo-p1', d);
  const before = files();
  assert.deepEqual(partProgress(dir, readD(repo.dir, 'demo-p1'), at), doing);
  assert.deepEqual(files(), before);
  // A fix run has no step count.
  stage({ stage: 'do', fix: true, t: at - 2 * MIN });
  assert.deepEqual(partProgress(dir, d, at), { ...doing, stageMinutes: 2, fix: true, steps: null });
  // Between stages; a broken record and one of an earlier try are no stage either.
  const between = { ...doing, stage: null, stageMinutes: null, fix: null, steps: null };
  for (const rec of [{ stage: 'do', t: at - 2 * MIN, ended: at - MIN }, '{', 'null', { stage: 'do', t: claimedAt - 1 }]) {
    stage(rec);
    assert.deepEqual(partProgress(dir, d, at), between, JSON.stringify(rec));
  }
  // The ends of an earlier try are left out; the last line being a wait note means it waits for another run.
  const wait = { t: iso(1), ev: 'note', text: 'w', stage: 'wait' };
  news(end(50, 'do', 'BLOCKED'), end(30, 'plan', 'READY'), wait);
  assert.deepEqual(partProgress(dir, d, at), { ...between, waiting: true });
  news(end(30, 'plan', 'READY'), { ...wait, stage: 'wait-merge', place: 'folder' });
  assert.equal(partProgress(dir, d, at).waiting, true, 'it waits for another task\'s merge');
  news(end(30, 'plan', 'READY'), wait, start(0.5, 'do'));
  assert.equal(partProgress(dir, d, at).waiting, false);
  news({ ...wait, t: iso(50) });
  assert.deepEqual(partProgress(dir, d, at), { ...between, ended: [] }, 'a wait note before the claim');
  // No plan.md: no steps. An event file that cannot be read: unknown.
  stage({ stage: 'do', t: at - MIN });
  rmSync(path.join(dir, 'plan.md'));
  assert.deepEqual([partProgress(dir, d, at).stage, partProgress(dir, d, at).steps], ['do', null]);
  rmSync(path.join(dir, 'progress.jsonl'));
  mkdirSync(path.join(dir, 'progress.jsonl'));
  const unread = partProgress(dir, d, at);
  assert.deepEqual([unread.ended, unread.waiting, unread.minutes], [null, null, 42]);
});

test('start --dispatch: the status file of the stage before is removed and the rules ask for a new one; without it both stay', async (t) => {
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  const now = path.join(repo.dir, '.am', 'demo-p1', NOW_FILE);
  const start = async (...args) => {
    const r = await relay(repo, ['start', 'do', 'demo-p1', '--part', ...args], asPid(OTHER));
    assert.equal(r.json.error, null);
    const rules = read(repo.dir, r.json.rules);
    await relay(repo, ['end', 'demo-p1', r.json.runId, 'DONE'], asPid(OTHER));
    return { rules, plain: (news) => agentRules('do', 'demo-p1', { part: true, owner: 'demo', runId: r.json.runId, ownRoot: OWN, news }) };
  };
  writeFileSync(now, '앞 단계의 글');
  const alone = await start();
  assert.equal(alone.rules, alone.plain(false));
  assert.equal(readFileSync(now, 'utf8'), '앞 단계의 글');
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  const handed = await start('--dispatch', id);
  assert.equal(handed.rules, handed.plain(true));
  assert.notEqual(handed.rules, handed.plain(false));
  assert.ok(!existsSync(now));
  // 지우지 못해도(폴더) 단계는 시작한다.
  mkdirSync(path.join(now, 'x'), { recursive: true });
  await start('--dispatch', id);
});

const MIN = 60000;
/** An open do stage of demo-p1 (claimed 30 minutes ago, started 20 ago) and its agent's transcript under the config folder. */
function openStage(t) {
  const repo = makeParts(t);
  const dir = path.join(repo.dir, '.am', 'demo-p1');
  const at = Date.now();
  const d = { state: 'claimed', claimedBy: OTHER, claimedAt: at - 30 * MIN, target: { bgId: 'b-A', name: relayName('demo-p1', 'x1-abcdef'), sessionId: 's-A', pid: T1 } };
  writeFileSync(path.join(dir, AGENT_RECORD), JSON.stringify({ pid: OTHER, runId: 'r1-abcdef', stage: 'do', fix: false, t: at - 20 * MIN }));
  writeFileSync(path.join(dir, 'stage-claim.json'), JSON.stringify({ runId: 'r1-abcdef', agentId: 'a1' }));
  const file = path.join(repo.cfg, 'projects', 'C--x', 's-A', 'subagents', 'agent-a1.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.join(repo.cfg, 'projects', 'another'));
  const ago = (min) => new Date(at - min * MIN).toISOString();
  const env = { CLAUDE_CONFIG_DIR: repo.cfg };
  return {
    repo, dir, at, d, file, env,
    look: (o = {}, record = d) => partActivity(dir, record, at, { env, ...o }),
    /** The file's lines: a string as it is, an entry as JSON. */
    log: (...lines) => writeFileSync(file, lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join('')),
    say: (min, text) => ({ type: 'assistant', timestamp: ago(min), message: { id: `m${min}`, content: [{ type: 'text', text }] } }),
    call: (min, id, name, input, message = `m-${id}`) => ({ type: 'assistant', timestamp: ago(min), message: { id: message, content: [{ type: 'tool_use', id, name, input }] } }),
    answer: (min, id) => ({ type: 'user', timestamp: ago(min), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }),
  };
}
const NOTHING_SEEN = { recent: [], pending: null, lastMinutes: null };

test('partActivity: the status file counts only when written since the stage started', (t) => {
  const s = openStage(t);
  const now = path.join(s.dir, NOW_FILE);
  const put = (text, min) => {
    writeFileSync(now, text);
    const when = new Date(s.at - min * MIN);
    utimesSync(now, when, when);
  };
  assert.deepEqual(s.look(), { status: null, ...NOTHING_SEEN }, 'no status and no transcript yet');
  put('원인을 찾는 중입니다.\n\n  드물게 납니다.\n', 3);
  assert.deepEqual(s.look().status, { text: '원인을 찾는 중입니다. 드물게 납니다.', minutes: 3 });
  put('가'.repeat(400), 3);
  assert.equal([...s.look().status.text].length, 300);
  put('앞 단계의 글', 21);
  assert.equal(s.look().status, null);
  put(' \n', 3);
  assert.equal(s.look().status, null);
  // 맡지 않았거나, 열린 단계가 없거나, 다른 실행을 기다리는 동안은 통째로 null.
  put('글', 3);
  assert.equal(s.look({}, null), null);
  assert.equal(s.look({}, { state: 'open', claimedAt: null }), null);
  taskEvents(s.repo.dir, 'demo-p1', [{ ev: 'note', text: 'w', stage: 'wait' }]);
  assert.equal(s.look(), null);
  taskEvents(s.repo.dir, 'demo-p1', [{ ev: 'start', text: 's', stage: 'do', pid: OTHER }]);
  assert.equal(s.look().status.text, '글');
  const rec = JSON.parse(readFileSync(path.join(s.dir, AGENT_RECORD), 'utf8'));
  writeFileSync(path.join(s.dir, AGENT_RECORD), JSON.stringify({ ...rec, ended: s.at }));
  assert.equal(s.look(), null);
});

test('partActivity: the last texts and calls of the stage agent, the call with no result yet, and nothing is written', (t) => {
  const s = openStage(t);
  s.log(
    s.say(19, '맨 앞의 글'),
    s.call(18, 'c0', 'Bash', { command: 'x', description: '오래된 것' }),
    s.answer(18, 'c0'),
    s.call(12, 'c1', 'Read', { file_path: 'a' }),
    s.call(11, 'c2', 'Grep', { pattern: 'a' }),
    '{"broken',
    s.call(10, 'n1', 'Write', { file_path: 'C:\\r\\.am\\demo-p1\\now.md', content: 'x' }),
    s.call(9, 'c3', 'Glob', { pattern: 'a' }),
    s.answer(9, 'c3'),
    s.call(8, 'c4', 'Edit', { file_path: 'C:\\r\\src\\a.mjs' }),
    s.call(7, 'c5', 'Edit', { file_path: 'C:/r/src/a.mjs' }),
    s.call(6, 'c6', 'Bash', { command: `cd "C:/r/.claude/worktrees/demo" && node --test ${'x'.repeat(200)}` }),
    s.call(5, 'c7', 'Agent', { description: 'review the change', prompt: 'p' }),
    s.answer(5, 'c7'),
    s.call(4, 'c8', 'Bash', { command: 'npm test', description: '게임을\n여러 번 돌려 봄' }),
  );
  const files = () => [path.join(s.dir, AGENT_RECORD), path.join(s.dir, 'stage-claim.json'), s.file].map((f) => statSync(f).mtimeMs);
  const names = readdirSync(s.dir).sort();
  const before = files();
  const got = s.look();
  assert.deepEqual(got.recent.map((r) => [r.minutes, r.what.slice(0, 24)]), [[4, 'ran: 게임을 여러 번 돌려 봄'], [5, 'subagent: review the cha'], [6, 'command: node --test xxx'], [7, 'edited a.mjs'], [9, 'read or searched files']]);
  assert.equal([...got.recent[2].what].length, 120);
  assert.deepEqual([got.pending, got.lastMinutes], [{ minutes: 4, what: 'ran: 게임을 여러 번 돌려 봄' }, 4]);
  assert.deepEqual([files(), readdirSync(s.dir).sort()], [before, names]);
  // 답이 기록되면 pending 이 아니다. 한 메시지에서 함께 부른 것은 아직 답이 없는 것을 본다.
  s.log(s.call(4, 'c8', 'Bash', { command: 'npm test' }), s.answer(1, 'c8'));
  assert.deepEqual([s.look().pending, s.look().lastMinutes], [null, 1]);
  s.log(s.call(9, 'old', 'Bash', { command: 'lost' }), s.call(4, 'p1', 'Bash', { command: 'long' }, 'm'), s.call(4, 'p2', 'Bash', { command: 'short' }, 'm'), s.answer(3, 'p2'), s.say(2, '글'));
  assert.deepEqual(s.look().pending, { minutes: 4, what: 'command: long' });
  s.log(s.call(4, 'n1', 'Write', { file_path: '/r/.am/demo-p1/now.md' }));
  assert.deepEqual([s.look().pending, s.look().recent, s.look().lastMinutes], [null, [], 4]);
});

test('partActivity: only the end of a large transcript is read, and a last line longer than that leaves the file time', (t) => {
  const s = openStage(t);
  const filler = s.answer(15, 'x'.repeat(1024 * 1024));
  s.log(s.say(19, '맨 앞의 글'), filler, filler, filler, filler, filler, s.say(2, '맨 끝의 글'));
  assert.ok(statSync(s.file).size > TRANSCRIPT_TAIL_BYTES);
  assert.deepEqual(s.look(), { status: null, recent: [{ minutes: 2, what: 'said: 맨 끝의 글' }], pending: null, lastMinutes: 2 });
  s.log(s.say(19, '맨 앞의 글'), s.answer(3, 'x'.repeat(TRANSCRIPT_TAIL_BYTES + 10)));
  const when = new Date(s.at - 3 * MIN);
  utimesSync(s.file, when, when);
  assert.deepEqual(s.look(), { status: null, recent: [], pending: null, lastMinutes: 3 });
});

test('partActivity: the transcript of this stage\'s agent only, by plain IDs', (t) => {
  const s = openStage(t);
  s.log(s.say(2, '글'));
  const seen = (o, d) => s.look(o, d).recent.length;
  assert.equal(seen(), 1);
  const noId = { ...s.d, target: { ...s.d.target, sessionId: null } };
  assert.deepEqual(s.look({}, noId), { status: null, ...NOTHING_SEEN });
  assert.equal(seen({ sessionId: 's-A' }, noId), 1, 'the ID the session list gave');
  assert.equal(seen({ sessionId: 's-B' }), 1, 'the target\'s own ID first');
  for (const bad of ['../C--x/s-A', 's-A/.', '', 7]) assert.equal(seen({}, { ...s.d, target: { ...s.d.target, sessionId: bad } }), 0, String(bad));
  const claimFile = path.join(s.dir, 'stage-claim.json');
  for (const text of [JSON.stringify({ runId: 'r0-abcdef', agentId: 'a1' }), JSON.stringify({ runId: 'r1-abcdef', agentId: '../a1' }), '{', 'null']) {
    writeFileSync(claimFile, text);
    assert.deepEqual(s.look(), { status: null, ...NOTHING_SEEN }, text);
  }
  rmSync(claimFile);
  assert.equal(seen(), 0);
  rmSync(path.join(s.repo.cfg, 'projects'), { recursive: true });
  assert.equal(seen(), 0);
});

test('wait: running tells what the open stage does, with the session ID of the list when the target has none', async (t) => {
  const s = openStage(t);
  const id = 'x1-abcdef';
  s.log(s.call(4, 'c1', 'Bash', { command: 'npm test', description: '시험' }));
  const rows = [bgRow(s.repo.dir, 'b-A', relayName('demo-p1', id), { state: 'working', sessionId: 's-A' })];
  const w = async (target) => {
    writeD(s.repo.dir, 'demo-p1', { ...s.d, target });
    return (await relay(s.repo, ['wait', 'demo-p1', id], { listAgents: listSeq([rows]), stopSession: noCall, removeSession: noCall })).json;
  };
  for (const target of [s.d.target, { ...s.d.target, sessionId: null }]) {
    const r = await w(target);
    assert.deepEqual([r.state, r.progress.stage], ['running', 'do']);
    assert.deepEqual(r.progress.activity.pending, { minutes: 4, what: 'ran: 시험' });
  }
});

test('wait: started once it sees an open dispatch claimed, and progress in running, started and ended', async (t) => {
  assert.equal(RELAY_WAIT_MS, 5 * 60000);
  assert.ok(RELAY_WAIT_MS > 2 * RELAY_LIST_MS, 'one wait can read the session list twice');
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  // The launched session is listed and works, so a wait that wrongly released it would stop it.
  const f = fakes(repo, { list: () => ({ code: 0, stdout: JSON.stringify([bgRow(repo.dir, 'b-A', relayName('demo-p1', id), { state: 'working' })]), stderr: '' }) });
  const w = async (o = {}) => (await relay(repo, ['wait', 'demo-p1', id], { ...f.opts, ...o })).json;
  const text =() => readFileSync(dispatchFile(repo.dir), 'utf8');
  // Open, then claimed while it looks: started, the record as the claim left it, no session stopped.
  writeD(repo.dir, 'demo-p1', {});
  let claimedText = null;
  setTimeout(() => {
    writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
    claimedText = text();
  }, 50);
  const began = Date.now();
  assert.deepEqual(await w({ relayWaitMs: 5000 }), { state: 'started', status: null, stage: null, reason: null, dispatchId: id, progress: claimedP() });
  assert.ok(Date.now() - began < 4000);
  assert.equal(text(), claimedText);
  assert.deepEqual(f.calls.stop, []);
  // The next wait sees it claimed from the start: running.
  const next = await w();
  assert.deepEqual([next.state, next.reason, next.progress.claimed], ['running', null, true]);
  // Open for too long, but claimed while the closing waited for the lock: started all the same.
  writeD(repo.dir, 'demo-p1', { t: Date.now() - 20 * 60000 });
  const lockFile = path.join(repo.dir, '.am', '.admission.lock');
  writeFileSync(lockFile, JSON.stringify({ pid: OTHER, t: Date.now() }));
  setTimeout(() => {
    writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
    rmSync(lockFile);
  }, 100);
  assert.equal((await w({ relayWaitMs: 5000 })).state, 'started');
  // Open, then already ended: ended, not started.
  writeD(repo.dir, 'demo-p1', {});
  setTimeout(() => writeD(repo.dir, 'demo-p1', { state: 'ended', claimedBy: OTHER, claimedAt: 1000, outcome: { status: 'BLOCKED', stage: 'plan', t: 2000 } }), 50);
  assert.deepEqual(await w({ relayWaitMs: 5000 }), { state: 'ended', status: 'BLOCKED', stage: 'plan', reason: null, dispatchId: id, progress: claimedP() });
  // The minutes of an ended part stop at its outcome, or at its last end: a later wait gives the same.
  const at = Date.now();
  const later = { now: () => Date.now() + 60 * 60000 };
  const outcome = { status: 'COMMITTED', stage: 'commit', t: at - 7 * 60000 };
  writeD(repo.dir, 'demo-p1', { state: 'ended', claimedBy: OTHER, claimedAt: at - 10 * 60000, outcome });
  assert.equal((await w()).progress.minutes, 3);
  assert.equal((await w(later)).progress.minutes, 3);
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: DEAD, claimedAt: at - 10 * 60000 });
  taskEvents(repo.dir, 'demo-p1', [{ t: new Date(at - 5 * 60000).toISOString(), ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED', min: 1 }]);
  for (const o of [{}, later]) {
    const r = await w(o);
    assert.deepEqual([r.state, r.progress.minutes, r.progress.ended], ['ended', 5, [{ stage: 'commit', status: 'COMMITTED', min: 1 }]]);
  }
});

/** A fake listAgents that returns the lists of seq in turn (an array of rows, or a failed run), then the last again. */
function listSeq(seq, effect = null) {
  let i = 0;
  return async () => {
    const v = seq[Math.min(i++, seq.length - 1)];
    if (effect) effect(i);
    return Array.isArray(v) ? { code: 0, stdout: JSON.stringify(v), stderr: '' } : v;
  };
}
const noCall = async () => ({ code: 0, stdout: '', stderr: '' });

test('wait: blocked and gone from claude agents --json', async (t) => {
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  const name = relayName('demo-p1', id);
  const row = (fields = {}) => bgRow(repo.dir, 'b-A', name, fields);
  const blocked = [row({ state: 'blocked' })];
  const working = [row({ state: 'working' })];
  const done = [row({ state: 'done' })];
  const FAIL = { code: 1, stdout: '', stderr: 'no' };
  const unseen = { target: { bgId: 'b-A', name, sessionId: null, pid: null } };
  const claimed = (fields = {}) => writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now(), ...fields });
  const w = async (seq, o = {}) => (await relay(repo, ['wait', 'demo-p1', id], { listAgents: listSeq(seq, o.effect), stopSession: noCall, removeSession: noCall, relayListMs: 20, relayPollMs: 5, relayWaitMs: 300, ...o })).json;
  const stageFile = path.join(repo.dir, '.am', 'demo-p1', AGENT_RECORD);
  // Blocked once, then working: running, the record still claimed.
  claimed();
  assert.equal((await w([blocked, working])).state, 'running');
  assert.equal(readD(repo.dir, 'demo-p1').state, 'claimed');
  // Blocked on two lists with nothing recorded: closed as blocked.
  const b = await w([blocked]);
  assert.equal(b.state, 'blocked');
  assert.match(b.reason, /the launched session b-A waits in claude agents --json \(state blocked\) and nothing was recorded for 0 seconds/);
  assert.deepEqual([readD(repo.dir, 'demo-p1').state, readD(repo.dir, 'demo-p1').reason.startsWith('blocked: ')], ['closed', true]);
  // Blocked, but the stage records something between the lists: running.
  claimed();
  writeFileSync(stageFile, JSON.stringify({ pid: OTHER, stage: 'do' }));
  const moved = (n) => {
    const at = new Date(Date.now() + n * 1000);
    utimesSync(stageFile, at, at);
  };
  assert.equal((await w([blocked], { effect: moved })).state, 'running');
  rmSync(stageFile);
  // Listed, then no longer listed: gone. Never listed (no sessionId or pid in the target): running.
  claimed(unseen);
  const g = await w([working, []]);
  assert.equal(g.state, 'gone');
  assert.match(g.reason, /no longer in claude agents/);
  claimed(unseen);
  assert.equal((await w([[]])).state, 'running');
  // A target with a sessionId was listed by dispatch: missing from the first list is gone.
  claimed();
  assert.equal((await w([[]])).state, 'gone');
  // Done with no stage record: gone; done while a stage is open (no ended): running.
  claimed();
  const dn = await w([done]);
  assert.equal(dn.state, 'gone');
  assert.match(dn.reason, /done with no outcome/);
  claimed();
  writeFileSync(stageFile, JSON.stringify({ pid: OTHER, stage: 'do' }));
  assert.equal((await w([done])).state, 'running');
  rmSync(stageFile);
  // A failed list: running; and it starts the count again.
  claimed();
  assert.equal((await w([FAIL])).state, 'running');
  assert.equal((await w([blocked, FAIL, blocked, working])).state, 'running');
  assert.equal(readD(repo.dir, 'demo-p1').state, 'claimed');
  // The commit stage ended while the list shows the session blocked or done: ended, the record left claimed and not written.
  for (const seq of [[blocked], [done]]) {
    claimed({ claimedAt: Date.now() - 60000 });
    taskEvents(repo.dir, 'demo-p1', [{ ev: 'end', text: 'e', stage: 'commit', status: 'COMMITTED' }]);
    const old = new Date(Date.now() - 5000);
    utimesSync(dispatchFile(repo.dir), old, old);
    assert.deepEqual(await w(seq), { state: 'ended', status: 'COMMITTED', stage: 'commit', reason: null, dispatchId: id, progress: claimedP({ minutes: 1, ended: [COMMIT_END] }) });
    const d = readD(repo.dir, 'demo-p1');
    assert.equal(d.state, 'claimed');
    assert.equal(d.released, undefined);
    rmSync(path.join(repo.dir, '.am', 'demo-p1', 'progress.jsonl'));
  }
});

test('wait: stops or removes the launched session when it ends', async (t) => {
  const repo = makeParts(t);
  const id = 'x1-abcdef';
  const name = relayName('demo-p1', id);
  let rows = [bgRow(repo.dir, 'b-A', name)];
  const f = fakes(repo, { list: () => ({ code: 0, stdout: JSON.stringify(rows), stderr: '' }) });
  const w = async (o = {}) => (await relay(repo, ['wait', 'demo-p1', id], { ...f.opts, ...o })).json;
  const take = () => f.calls.order.splice(0).filter((c) => c !== 'list');
  const rel = () => {
    const { t: when, ...r } = readD(repo.dir, 'demo-p1').released;
    assert.ok(Number.isFinite(when));
    return r;
  };
  // A part that ended well or waits for the user: stopped and removed.
  for (const [status, stage] of [['COMMITTED', 'commit'], ['NOTHING', 'commit'], ['NEEDS_DECISION', 'plan'], ['unable', null]]) {
    writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status, stage, t: 1 } });
    assert.equal((await w()).status, status);
    assert.deepEqual(take(), ['stop b-A', 'rm b-A'], status);
    assert.deepEqual(rel(), { action: 'rm', stopped: true, removed: true, done: true, note: '' });
  }
  // Any other end: stopped only, left in the list.
  const stopOnly = { action: 'stop', stopped: true, removed: false, done: true, note: '' };
  writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'BLOCKED', stage: 'do', t: 1 } });
  await w();
  assert.deepEqual(take(), ['stop b-A']);
  assert.deepEqual(rel(), stopOnly);
  writeD(repo.dir, 'demo-p1', { t: Date.now() - 5000 });
  assert.equal((await w({ claimMs: 1000 })).state, 'unclaimed');
  assert.deepEqual(take(), ['stop b-A']);
  assert.deepEqual(rel(), stopOnly);
  rows = [bgRow(repo.dir, 'b-A', name, { state: 'blocked' })];
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  assert.equal((await w({ relayListMs: 20, relayPollMs: 5, relayWaitMs: 300 })).state, 'blocked');
  assert.deepEqual(take(), ['stop b-A']);
  assert.deepEqual(rel(), stopOnly);
  rows = [bgRow(repo.dir, 'b-A', name)];
  // Superseded: nothing is called and the newer record is left as it is.
  writeD(repo.dir, 'demo-p1', { id: 'x2-abcdef', state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 } });
  const newer = read(repo.dir, '.am/demo-p1/dispatch.json');
  assert.equal((await w()).reason, 'superseded');
  assert.deepEqual(take(), []);
  assert.equal(read(repo.dir, '.am/demo-p1/dispatch.json'), newer);
  // Running: nothing is stopped.
  writeD(repo.dir, 'demo-p1', { state: 'claimed', claimedBy: OTHER, claimedAt: Date.now() });
  assert.equal((await w()).state, 'running');
  assert.deepEqual(take(), []);
  // A row of another name, or of the same name in another folder, is not this dispatch's session.
  for (const r of [bgRow(repo.dir, 'b-A', 'other-name'), bgRow(path.join(repo.dir, 'elsewhere'), 'b-A', name)]) {
    rows = [r];
    writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 } });
    await w();
    assert.deepEqual(take(), []);
    assert.deepEqual(rel(), { action: 'rm', stopped: false, removed: false, done: true, note: `not this dispatch's session (${r.name})` });
  }
  rows = [bgRow(repo.dir, 'b-A', name)];
  // A record already released is not released again.
  writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 }, released: { action: 'rm', stopped: true, removed: true, done: true, note: '', t: 1 } });
  await w();
  assert.deepEqual(f.calls.order.splice(0), []);
  // No time left: nothing is called and done stays false; the next wait does it.
  writeD(repo.dir, 'demo-p1', { state: 'ended', outcome: { status: 'COMMITTED', stage: 'commit', t: 1 } });
  await w({ relayWaitMs: 0, relaySlackMs: 0 });
  assert.deepEqual(f.calls.order.splice(0), []);
  assert.deepEqual(rel(), { action: 'rm', stopped: false, removed: false, done: false, note: 'no time left' });
  await w();
  assert.deepEqual(take(), ['stop b-A', 'rm b-A']);
  assert.equal(rel().done, true);
  // Every claude command ran outside the start lock.
  assert.ok(f.calls.locked.length > 0);
  assert.ok(f.calls.locked.every((l) => !l));
});
