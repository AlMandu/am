// Run: node --test tests/sessions.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LIST_AGENTS_MS, LIST_FAILED, NEWS_MAX, NONE_RUNNING, collect, gitWorktrees, main, render, shortNews } from '../auto/scripts/sessions.mjs';
import { hhmm } from '../auto/scripts/stage.mjs';

const T0 = Date.parse('2026-10-08T00:00:00.000Z');
const LIVE = 4242;
const DEAD = 999;
const alive = (pid) => pid === LIVE;
const host = () => 'testhost';
const iso = (min) => new Date(T0 - min * 60000).toISOString();
const NONE = '지금 돌고 있는 am 세션이 없습니다.\n';

const bases = [];
after(() => {
  let first;
  for (const base of bases) {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    } catch (err) {
      first ??= err;
    }
  }
  if (first) throw first;
});

// A temporary PC: a working tree `repo`, a record folder `sessions`, and the options collect takes.
function makePc() {
  const base = mkdtempSync(path.join(tmpdir(), 'am-sessions-'));
  bases.push(base);
  const repo = path.join(base, 'repo');
  const sessions = path.join(base, 'sessions');
  mkdirSync(path.join(repo, '.am'), { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const opts = { cwd: repo, now: () => T0, alive, host, worktrees: () => ({ root: repo, list: [] }), dir: sessions };
  return { base, repo, sessions, opts };
}

// A task folder: worker record (with its mtime minutes before T0), events, plan.md, compaction record.
function task(repo, slug, { worker = null, workerAgeMin = 0, events = [], plan = null, compact = false } = {}) {
  const dir = path.join(repo, '.am', slug);
  mkdirSync(dir, { recursive: true });
  if (worker) {
    const file = path.join(dir, 'stage-worker.json');
    writeFileSync(file, JSON.stringify({ push: false, fix: false, ...worker }));
    const at = new Date(T0 - workerAgeMin * 60000);
    utimesSync(file, at, at);
  }
  if (events.length) writeFileSync(path.join(dir, 'progress.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  if (plan !== null) writeFileSync(path.join(dir, 'plan.md'), plan);
  if (compact) writeFileSync(path.join(dir, 'compact-pending.json'), '{}');
  return dir;
}

// A record in the record folder, touched minutes before T0.
function record(sessions, name, data, ageMin = 0) {
  const file = path.join(sessions, name);
  writeFileSync(file, `${JSON.stringify(data)}\n`);
  const at = new Date(T0 - ageMin * 60000);
  utimesSync(file, at, at);
}

const report = (opts) => render(collect(opts), opts);

// A part handed to a session relay launched: dispatch.json, stage.json, progress.jsonl (each touched `ages` minutes before T0) and plan.md.
function relayPart(repo, slug, { dispatch = {}, stage = null, events = [], plan = null, ages = {} } = {}) {
  const dir = task(repo, slug, { events, plan });
  if (dispatch) writeFileSync(path.join(dir, 'dispatch.json'), JSON.stringify({ id: 'd1', part: slug, state: 'claimed', claimedBy: LIVE, claimedAt: T0 - 14 * 60000, t: T0 - 15 * 60000, ...dispatch }));
  if (stage) writeFileSync(path.join(dir, 'stage.json'), JSON.stringify({ stage: 'do', t: T0 - 9 * 60000, ...stage }));
  for (const [name, min] of Object.entries({ 'dispatch.json': 14, 'stage.json': 1, 'progress.jsonl': 1, ...ages })) {
    const at = new Date(T0 - min * 60000);
    if (existsSync(path.join(dir, name))) utimesSync(path.join(dir, name), at, at);
  }
  return dir;
}
// A stand-in for listAgents: the list names a session in each folder.
const agents = (cwds) => async () => ({ code: 0, stdout: JSON.stringify(cwds.map((cwd, i) => ({ id: `a${i}`, cwd }))), stderr: '', timedOut: false, spawnError: null });
const PLAN_2_OF_5 = '# p\n## Steps\n1. one (done)\n2. two (done)\n3. three\n4. four\n5. five\n';

// The am-orchestrator files of a working tree: lock.json (touched minutes before T0), worker.json and the run's files.
function orch(repo, { lock, worker = null, run = 'R1', tasks = null, state = null, events = [], lockAgeMin = 0 }) {
  const dir = path.join(repo, '.orchestrator');
  mkdirSync(path.join(dir, 'worker'), { recursive: true });
  const lockPath = path.join(dir, 'lock.json');
  writeFileSync(lockPath, JSON.stringify({ command: 'run', startedAt: iso(20), ...lock }));
  const at = new Date(T0 - lockAgeMin * 60000);
  utimesSync(lockPath, at, at);
  if (worker) writeFileSync(path.join(dir, 'worker', 'worker.json'), JSON.stringify({ command: 'run', args: [], startedAt: iso(20), ...worker }));
  const runDir = path.join(dir, 'runs', run);
  mkdirSync(runDir, { recursive: true });
  if (tasks) writeFileSync(path.join(runDir, 'tasks.json'), JSON.stringify({ tasks }));
  if (state) writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(state));
  if (events.length) writeFileSync(path.join(runDir, 'progress.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return dir;
}

const TASKS = [
  { id: 'T01', title: 'first task' },
  { id: 'T02', title: 'second task' },
  { id: 'T03', title: 'third task' },
];
const RUN_EVENTS = [
  { t: iso(5), ev: 'step', text: 'implement started', task: 'T01' },
  { t: iso(3), ev: 'step', text: 'check started', task: 'T02' },
  { t: iso(1), ev: 'step', text: 'tests running', task: 'T01' },
];
const LEASE = { pid: LIVE, run: 'R1', leaseMs: 5 * 60000 };
// A session record (`.gate` when gate) of the live pid: phase, where, started minutes before T0.
const orchRecord = (sessions, repo, n, phase, where, min, gate = false) =>
  record(sessions, `testhost~${LIVE}~${n}${gate ? '.gate' : ''}.json`, { pid: LIVE, host: 'test host', repo, phase, where, startedAt: iso(min) });

test('(a) a do stage: elapsed from its start, done steps, latest news; its .gate record adds no second line', () => {
  const { repo, sessions, opts } = makePc();
  const dir = task(repo, 't1', {
    worker: { pid: LIVE, t: T0 - 4 * 60000, stage: 'do' },
    events: [
      { t: iso(3), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' },
      { t: iso(1), ev: 'step', text: 'tests running' },
    ],
    plan: '# p\n## Steps\n1. one (done)\n2. two (완료)\n3. three\n',
  });
  record(sessions, `testhost~${LIVE}~1.gate.json`, { pid: LIVE, host: 'test host', repo, phase: 'am:auto do', where: dir, startedAt: iso(4) });
  assert.equal(
    report(opts),
    `세션 보고 (${hhmm(T0)})\n${repo} (현재 작업 트리)\n  am-auto:multi 작업 t1 — 구현 단계 세션, 3분째 · 2단계 완료 · 마지막 소식: tests running (1분 전)\n`,
  );
});

test('(b) a hand-over shows no done count and the run news; a fix run shows its role', () => {
  const { repo, opts } = makePc();
  task(repo, 'h1', {
    worker: { pid: LIVE, t: T0 - 10 * 60000, stage: 'do' },
    events: [
      { t: iso(9), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' },
      { t: iso(9), ev: 'note', text: 'handed to the am-orchestrator run skill', stage: 'handover' },
      { t: iso(2), ev: 'step', text: 'implement started', src: 'run' },
    ],
    plan: '1. one (done)\n',
  });
  task(repo, 'f1', {
    worker: { pid: LIVE, t: T0 - 5 * 60000, stage: 'do', fix: true },
    events: [{ t: iso(5), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' }],
  });
  const lines = report(opts).split('\n');
  assert.ok(lines.includes('  am-auto:multi 작업 h1 — 인계 단계 세션, 9분째 · 마지막 소식: implement started (2분 전)'), lines.join('\n'));
  assert.ok(lines.includes('  am-auto:multi 작업 f1 — 수정 단계 세션, 5분째 · 마지막 소식: stage do started (5분 전)'), lines.join('\n'));
});

test('(c) a worker with no start since its record waits; a stage runner .gate record with no worker has its own line', () => {
  const { repo, sessions, opts } = makePc();
  task(repo, 'w1', {
    worker: { pid: LIVE, t: T0 - 2 * 60000, stage: 'plan' },
    events: [{ t: iso(30), ev: 'start', text: 'stage plan started', pid: 7, stage: 'plan' }],
  });
  task(repo, 'w2', { worker: { pid: LIVE, t: T0 - 4 * 60000, stage: 'check' } });
  record(sessions, `testhost~${LIVE}~2.gate.json`, { pid: LIVE, repo, phase: 'am:auto check', where: path.join(repo, '.am', 'g1'), startedAt: iso(7) });
  const lines = report(opts).split('\n');
  assert.ok(lines.includes('  am-auto:multi 작업 w1 — 계획 단계 대기 중, 2분째 · 마지막 소식: stage plan started (30분 전)'), lines.join('\n'));
  assert.ok(lines.includes('  am-auto:multi 작업 w2 — 점검 단계 대기 중, 4분째'), lines.join('\n'));
  assert.ok(lines.includes('  am-auto:multi 작업 g1 — 점검 단계 세션, 7분째'), lines.join('\n'));
});

test('a task line names the skill that runs it: am-auto:one when the worker record has a solo owner, else am-auto:multi', () => {
  const { repo, sessions, opts } = makePc();
  task(repo, 's1', {
    worker: { pid: LIVE, t: T0 - 2 * 60000, stage: 'do', solo: 's1' },
    events: [{ t: iso(2), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' }],
  });
  // A .gate-only line reads the task's record as it is, live or not.
  task(repo, 'g2', { worker: { pid: DEAD, t: T0 - 3 * 60000, stage: 'check', solo: 'g2' } });
  record(sessions, `testhost~${LIVE}~4.gate.json`, { pid: LIVE, repo, phase: 'am:auto check', where: path.join(repo, '.am', 'g2'), startedAt: iso(3) });
  record(sessions, `testhost~${LIVE}~5.gate.json`, { pid: LIVE, repo, phase: 'am:auto check', where: path.join(repo, '.am', 'g3'), startedAt: iso(5) });
  const lines = report(opts).split('\n');
  assert.ok(lines.includes('  am-auto:one 작업 s1 — 구현 단계 세션, 2분째 · 마지막 소식: stage do started (2분 전)'), lines.join('\n'));
  assert.ok(lines.includes('  am-auto:one 작업 g2 — 점검 단계 세션, 3분째'), lines.join('\n'));
  assert.ok(lines.includes('  am-auto:multi 작업 g3 — 점검 단계 세션, 5분째'), lines.join('\n'));
});

test('(d) dead or stale workers and .gate records are left out', () => {
  const { repo, sessions, opts } = makePc();
  const start = (pid) => [{ t: iso(3), ev: 'start', text: 'stage do started', pid, stage: 'do' }];
  task(repo, 'dead', { worker: { pid: DEAD, t: T0 - 3 * 60000, stage: 'do' }, events: start(DEAD) });
  task(repo, 'stale', { worker: { pid: LIVE, t: T0 - 9 * 60000, stage: 'do' }, workerAgeMin: 6, events: start(LIVE) });
  record(sessions, `testhost~${DEAD}~1.gate.json`, { pid: DEAD, repo, phase: 'am:auto do', where: path.join(repo, '.am', 'g-dead'), startedAt: iso(3) });
  record(sessions, `testhost~${LIVE}~3.gate.json`, { pid: LIVE, repo, phase: 'am:auto do', where: path.join(repo, '.am', 'g-stale'), startedAt: iso(9) }, 6);
  assert.equal(report(opts), NONE);
});

test('(e) a compaction in progress shows the compaction role', () => {
  const { repo, opts } = makePc();
  task(repo, 'c1', {
    worker: { pid: LIVE, t: T0 - 1 * 60000, stage: 'do' },
    events: [{ t: iso(1), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' }],
    plan: '1. one (done)\n',
    compact: true,
  });
  assert.match(report(opts), /^ {2}am-auto:multi 작업 c1 — 압축 단계 세션, 1분째 · 마지막 소식: stage do started \(1분 전\)$/m);
});

test('(f) nothing running: exactly one line, also with no record folder', () => {
  const { base, opts } = makePc();
  assert.equal(report(opts), NONE);
  assert.equal(report({ ...opts, dir: path.join(base, 'missing') }), NONE);
});

test('(g) a live record of another host adds neither a line nor a working tree', () => {
  const { base, sessions, opts } = makePc();
  const other = path.join(base, 'other');
  mkdirSync(path.join(other, '.am'), { recursive: true });
  task(other, 'o1', { worker: { pid: LIVE, t: T0 - 60000, stage: 'do' }, events: [{ t: iso(1), ev: 'start', text: 's', pid: LIVE, stage: 'do' }] });
  record(sessions, `otherhost~${LIVE}~1.gate.json`, { pid: LIVE, repo: other, phase: 'am:auto do', where: path.join(other, '.am', 'o1'), startedAt: iso(1) });
  record(sessions, `otherhost~${LIVE}~2.json`, { pid: LIVE, repo: other, phase: 'implement' });
  const snap = collect(opts);
  assert.equal(snap.trees.length, 1);
  assert.equal(render(snap, opts), NONE);
});

test('(b) orchestrator hand-over: the run goes under the am-auto:multi task whose worker owns it, with its running tasks', () => {
  const { repo, sessions, opts } = makePc();
  task(repo, 'h2', {
    worker: { pid: LIVE, t: T0 - 10 * 60000, stage: 'do' },
    events: [
      { t: iso(9), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' },
      { t: iso(9), ev: 'note', text: 'handed to the am-orchestrator run skill', stage: 'handover' },
    ],
  });
  orch(repo, {
    lock: LEASE,
    worker: { pid: LIVE, owner: LIVE },
    tasks: TASKS,
    state: { tasks: { T01: { status: 'planned', running: 'implement' }, T02: { status: 'implemented', running: 'check' }, T03: { status: 'pending' } } },
    events: RUN_EVENTS,
  });
  orchRecord(sessions, repo, 1, 'implement', '.orchestrator/runs/R1/T01', 4);
  assert.equal(
    report(opts),
    [
      `세션 보고 (${hhmm(T0)})`,
      `${repo} (현재 작업 트리)`,
      '  am-auto:multi 작업 h2 — 인계 단계 세션, 9분째 · 마지막 소식: handed to the am-orchestrator run skill (9분 전)',
      '    └ 인계: am-orchestrator 실행 R1',
      '      T01 first task — 구현 세션, 4분째 · 마지막 소식: tests running (1분 전)',
      '      T02 second task — 점검 단계 대기 중 · 마지막 소식: check started (3분 전)',
      '',
    ].join('\n'),
  );
});

test('(c) a run the user started goes straight under its working tree, also with no am-auto:multi task; a split session', () => {
  const { repo, sessions, opts } = makePc();
  orch(repo, { lock: LEASE, worker: { pid: LIVE }, tasks: TASKS, events: [{ t: iso(2), ev: 'note', text: 'splitting the design' }] });
  orchRecord(sessions, repo, 1, 'split', '.orchestrator/runs/R1/_split', 6);
  assert.equal(
    report(opts),
    [`세션 보고 (${hhmm(T0)})`, `${repo} (현재 작업 트리)`, '  am-orchestrator 실행 R1', '    작업 나누기 세션, 6분째 · 마지막 소식: splitting the design (2분 전)', ''].join('\n'),
  );
  // An owner that is no live am-auto:multi task's worker keeps the run under its tree, after the tree's tasks.
  task(repo, 'w9', { worker: { pid: LIVE, t: T0 - 60000, stage: 'plan' } });
  orch(repo, { lock: LEASE, worker: { pid: LIVE, owner: 77 }, tasks: TASKS, state: { tasks: { T03: { running: 'commit' } } } });
  const lines = report(opts).split('\n');
  assert.deepEqual(lines.slice(2, 5), ['  am-auto:multi 작업 w9 — 계획 단계 대기 중, 1분째', '  am-orchestrator 실행 R1', '    작업 나누기 세션, 6분째 · 마지막 소식: splitting the design (2분 전)']);
  assert.ok(lines.includes('    T03 third task — 커밋 단계 대기 중'), lines.join('\n'));
});

test('(d) a dead or lapsed lock shows nothing, even with a stale running task; a lock with no lease keeps the pid rule', () => {
  const state = { tasks: { T01: { running: 'implement' } } };
  for (const [lock, lockAgeMin] of [
    [{ ...LEASE, pid: DEAD }, 0],
    [LEASE, 6],
  ]) {
    const { repo, sessions, opts } = makePc();
    orch(repo, { lock, worker: { pid: lock.pid }, tasks: TASKS, state, lockAgeMin });
    orchRecord(sessions, repo, 1, 'implement', '.orchestrator/runs/R1/T01', 4);
    assert.equal(report(opts), NONE);
  }
  const { repo, opts } = makePc();
  orch(repo, { lock: { pid: LIVE, run: 'R1' }, tasks: TASKS, state, lockAgeMin: 60 });
  assert.match(report(opts), /^ {4}T01 first task — 구현 단계 대기 중$/m);
});

test('a live run with nothing under it is getting the next task ready; a lock with no run names its command', () => {
  const { repo, opts } = makePc();
  orch(repo, { lock: LEASE, tasks: TASKS, state: { tasks: { T01: { status: 'done' } } } });
  assert.match(report(opts), /^ {2}am-orchestrator 실행 R1 · 다음 작업 준비 중$/m);
  orch(repo, { lock: { pid: LIVE, command: 'doctor', leaseMs: 5 * 60000 } });
  assert.match(report(opts), /^ {2}am-orchestrator doctor 명령 · 다음 작업 준비 중$/m);
});

test('gates, workspace setup and an answer session', () => {
  const { repo, sessions, opts } = makePc();
  orch(repo, { lock: LEASE, tasks: TASKS, state: { tasks: { T01: { running: 'check' } } }, events: RUN_EVENTS });
  orchRecord(sessions, repo, 1, 'gate', repo, 2, true);
  orchRecord(sessions, repo, 2, 'worktreeSetup', path.join(repo, '.orchestrator', 'worktrees', 'T02'), 3, true);
  orchRecord(sessions, repo, 3, 'answer', '.orchestrator/runs/R1/T03', 1);
  let lines = report(opts).split('\n');
  assert.deepEqual(lines.slice(2), [
    '  am-orchestrator 실행 R1',
    '    T01 first task — 게이트 확인 중, 2분째 · 마지막 소식: tests running (1분 전)',
    '    T03 third task — 답 반영 세션, 1분째',
    '    작업 공간 준비 중, 3분째',
    '',
  ]);
  // Two running tasks in the main tree: the gate cannot be told apart and gets its own line.
  orch(repo, { lock: LEASE, tasks: TASKS, state: { tasks: { T01: { running: 'check' }, T02: { running: 'check', worktree: '' } } } });
  lines = report(opts).split('\n');
  assert.ok(lines.includes('    게이트 확인 중, 2분째'), lines.join('\n'));
  assert.ok(lines.includes('    T01 first task — 점검 단계 대기 중 · 마지막 소식: tests running (1분 전)'), lines.join('\n'));
  // A task in its own workspace takes the gate whose where is that folder.
  orch(repo, { lock: LEASE, tasks: TASKS, state: { tasks: { T01: { running: 'check' }, T02: { running: 'check', worktree: '.orchestrator/worktrees/T02' } } } });
  orchRecord(sessions, repo, 1, 'gate', path.join(repo, '.orchestrator', 'worktrees', 'T02'), 2, true);
  lines = report(opts).split('\n');
  assert.ok(lines.includes('    T02 second task — 게이트 확인 중, 2분째 · 마지막 소식: check started (3분 전)'), lines.join('\n'));
});

test('records of another pid do not attach, and a run name with .. reads no run files', () => {
  const { repo, sessions, opts } = makePc();
  orch(repo, { lock: LEASE, tasks: TASKS, state: { tasks: { T01: { running: 'implement' } } } });
  record(sessions, `testhost~5151~1.json`, { pid: 5151, repo, phase: 'implement', where: '.orchestrator/runs/R1/T01', startedAt: iso(4) });
  const live = (pid) => pid === LIVE || pid === 5151;
  assert.match(report({ ...opts, alive: live }), /^ {4}T01 first task — 구현 단계 대기 중$/m);
  const outside = path.join(repo, '.orchestrator', 'x');
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'tasks.json'), JSON.stringify({ tasks: TASKS }));
  writeFileSync(path.join(outside, 'state.json'), JSON.stringify({ tasks: { T01: { running: 'implement' } } }));
  orch(repo, { lock: { ...LEASE, run: '../x' } });
  assert.equal(report(opts).split('\n').slice(2).join('\n'), '  am-orchestrator run 명령 · 다음 작업 준비 중\n');
});

// Every file under a folder: path, content and mtime.
function listing(root) {
  const out = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else out.push(`${p}\t${statSync(p).mtimeMs}\t${readFileSync(p, 'utf8')}`);
    }
  };
  walk(root);
  return out.sort();
}

test('(h) read-only: collect, render and main change no file', async () => {
  const { base, repo, sessions, opts } = makePc();
  const dir = task(repo, 'r1', {
    worker: { pid: LIVE, t: T0 - 4 * 60000, stage: 'do' },
    events: [{ t: iso(3), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' }],
    plan: '1. one (done)\n',
    compact: true,
  });
  record(sessions, `testhost~${LIVE}~1.gate.json`, { pid: LIVE, repo, phase: 'am:auto do', where: dir, startedAt: iso(4) });
  record(sessions, `testhost~${DEAD}~1.gate.json`, { pid: DEAD, repo, phase: 'am:auto do', where: dir, startedAt: iso(4) });
  orch(repo, { lock: LEASE, worker: { pid: LIVE, owner: LIVE }, tasks: TASKS, state: { tasks: { T01: { running: 'implement' } } }, events: RUN_EVENTS });
  orchRecord(sessions, repo, 2, 'implement', '.orchestrator/runs/R1/T01', 4);
  orchRecord(sessions, repo, 3, 'gate', repo, 1, true);
  relayPart(repo, 'r2-p1', { stage: {}, events: [{ t: iso(9), ev: 'start', text: 'stage do started', pid: LIVE, stage: 'do' }], plan: PLAN_2_OF_5 });
  relayPart(repo, 'r2-p2', { dispatch: { state: 'open', target: { pid: LIVE }, t: T0 - 60000 } });
  const before = listing(base);
  render(collect(opts), opts);
  let text = '';
  assert.equal(await main([], { ...opts, listAgents: agents([repo]), out: { write: (s) => (text += s) } }), 0);
  assert.match(text, /r1 — 압축 단계 세션/);
  assert.match(text, /r2-p1 \(relay 가 띄운 세션\) — 구현 단계/);
  assert.match(text, /r2-p2 \(relay 가 띄운 세션\) — 시작 대기 중/);
  assert.match(text, /└ 인계: am-orchestrator 실행 R1\n {6}T01 first task — 게이트 확인 중/);
  assert.deepEqual(listing(base), before);
});

test('working trees: one entry per folder however it is named, this one first', () => {
  const { base, repo, sessions, opts } = makePc();
  const other = path.join(base, 'other');
  mkdirSync(other);
  record(sessions, `testhost~${LIVE}~1.json`, { pid: LIVE, repo: realpathSync(repo), phase: 'implement' });
  const snap = collect({ ...opts, worktrees: () => ({ root: repo, list: [other, repo, `${repo}${path.sep}`] }) });
  assert.deepEqual(
    snap.trees.map((t) => [t.path, t.current]),
    [
      [repo, true],
      [other, false],
    ],
  );
});

test('a failing worktree lookup still reports the current folder', () => {
  const { repo, opts } = makePc();
  task(repo, 'x1', { worker: { pid: LIVE, t: T0 - 60000, stage: 'commit' }, events: [{ t: iso(1), ev: 'start', text: 's', pid: LIVE, stage: 'commit' }] });
  const throwing = () => {
    throw new Error('no git');
  };
  for (const worktrees of [throwing, () => ({}), () => null]) {
    assert.match(report({ ...opts, worktrees }), /^ {2}am-auto:multi 작업 x1 — 커밋 단계 세션, 1분째/m);
  }
  const { root, list } = gitWorktrees(path.join(repo, '.am'));
  assert.equal(typeof root, 'string');
  assert.ok(Array.isArray(list));
});

test('a part relay handed to a launched session: its stage, minutes, done steps and last record', () => {
  const { repo, opts } = makePc();
  relayPart(repo, 'demo-p2', { stage: {}, plan: PLAN_2_OF_5 });
  assert.equal(
    report(opts),
    `세션 보고 (${hhmm(T0)})\n${repo} (현재 작업 트리)\n  am-auto 작업 demo-p2 (relay 가 띄운 세션) — 구현 단계, 9분째 · 2단계 완료 · 마지막 기록 1분 전\n`,
  );
});

const relayLine = (slug, what) => `  am-auto 작업 ${slug} (relay 가 띄운 세션) — ${what}`;

test('the kinds of a relay part line: a stage, a fix, between stages, waiting for another run, waiting to start', () => {
  const { repo, opts } = makePc();
  relayPart(repo, 'k1', { stage: { stage: 'check', t: T0 - 3 * 60000 }, plan: PLAN_2_OF_5 });
  relayPart(repo, 'k2', { stage: { fix: true, t: T0 - 2 * 60000 }, plan: PLAN_2_OF_5 });
  relayPart(repo, 'k3', { stage: { ended: T0 - 60000, status: 'DONE' } });
  relayPart(repo, 'k4', { stage: { ended: T0 - 60000 }, events: [{ t: iso(4), ev: 'note', text: 'waiting for other', stage: 'wait' }], ages: { 'stage.json': 6, 'progress.jsonl': 4 } });
  relayPart(repo, 'k5', { dispatch: { state: 'open', claimedBy: null, claimedAt: null, target: { pid: LIVE }, t: T0 - 60000 } });
  relayPart(repo, 'k6', { dispatch: { state: 'open', claimedBy: null, claimedAt: null, target: { bgId: 'x', pid: null }, t: T0 - 15 * 60000 } });
  // A stage record from before the claim is an earlier try's.
  relayPart(repo, 'k7', { stage: { t: T0 - 20 * 60000 } });
  assert.deepEqual(report(opts).split('\n').slice(2, -1), [
    relayLine('k1', '점검 단계, 3분째 · 마지막 기록 1분 전'),
    relayLine('k2', '수정 단계, 2분째 · 마지막 기록 1분 전'),
    relayLine('k3', '다음 단계 준비 중 · 마지막 기록 1분 전'),
    relayLine('k4', '다른 실행이 끝나기를 기다리는 중 · 마지막 기록 4분 전'),
    relayLine('k5', '시작 대기 중, 1분째'),
    relayLine('k6', '시작 대기 중, 15분째'),
    relayLine('k7', '다음 단계 준비 중 · 마지막 기록 1분 전'),
  ]);
});

test('relay parts that do not run are left out, and so is a task with only a stage.json', () => {
  const { repo, opts } = makePc();
  const open = { state: 'open', claimedBy: null, claimedAt: null, target: { pid: LIVE }, t: T0 - 60000 };
  relayPart(repo, 'n1', { dispatch: { state: 'ended' }, stage: {} });
  relayPart(repo, 'n2', { dispatch: { state: 'closed' }, stage: {} });
  relayPart(repo, 'n3', { dispatch: { claimedBy: DEAD }, stage: {} });
  relayPart(repo, 'n4', { stage: {}, ages: { 'dispatch.json': 30, 'stage.json': 21 } });
  relayPart(repo, 'n5', { dispatch: { ...open, t: T0 - 16 * 60000 } });
  relayPart(repo, 'n6', { dispatch: { ...open, target: null } });
  relayPart(repo, 'n7', { dispatch: { ...open, target: { pid: DEAD } } });
  relayPart(repo, 'n8', { dispatch: { ...open, t: 'soon' } });
  relayPart(repo, 'n9', { dispatch: null, stage: {}, plan: PLAN_2_OF_5 });
  writeFileSync(path.join(relayPart(repo, 'n10', { stage: {} }), 'dispatch.json'), '{"state":');
  assert.equal(report(opts), NONE);
});

test('the last record of a long stage is its latest file change, not its latest news', () => {
  const { repo, opts } = makePc();
  relayPart(repo, 'l1', { stage: { t: T0 - 12 * 60000 }, events: [{ t: iso(18), ev: 'start', text: 'stage do started', stage: 'do' }], ages: { 'progress.jsonl': 18, 'stage.json': 1 } });
  assert.equal(report(opts).split('\n')[2], relayLine('l1', '구현 단계, 12분째 · 마지막 기록 1분 전'));
});

test('a relay part of another repository is found by the folder of a listed session, once and at the repository root', async () => {
  const { base, repo, opts } = makePc();
  const other = path.join(base, 'other');
  const sub = path.join(other, 'src', 'deep');
  mkdirSync(sub, { recursive: true });
  for (const r of [repo, other]) mkdirSync(path.join(r, '.git'));
  mkdirSync(path.join(repo, 'src'));
  relayPart(repo, 'here-p1', { stage: {} });
  relayPart(other, 'there-p1', { stage: {} });
  let text = '';
  let asked;
  const list = async (args) => {
    asked = args;
    return agents([sub, other, repo, path.join(repo, 'src'), null, 7])();
  };
  assert.equal(await main([], { ...opts, claude: ['fake'], listAgents: list, out: { write: (s) => (text += s) } }), 0);
  assert.deepEqual([asked.claude, asked.cwd, asked.timeoutMs], [['fake'], repo, LIST_AGENTS_MS]);
  assert.deepEqual(text.split('\n').slice(1, -1), [
    `${repo} (현재 작업 트리)`,
    relayLine('here-p1', '구현 단계, 9분째 · 마지막 기록 1분 전'),
    other,
    relayLine('there-p1', '구현 단계, 9분째 · 마지막 기록 1분 전'),
  ]);
  // collect alone reads no list.
  assert.equal(collect(opts).trees.length, 1);
  assert.equal(collect({ ...opts, agentFolders: [null, 7, '', sub] }).trees.length, 2);
});

test('a task with a stage session line gets no relay line, and an orchestrator run never goes under a relay line', () => {
  const { repo, opts } = makePc();
  relayPart(repo, 'both', { stage: {} });
  task(repo, 'both', { worker: { pid: LIVE, t: T0 - 60000, stage: 'plan' } });
  assert.deepEqual(report(opts).split('\n').slice(2, -1), ['  am-auto:multi 작업 both — 계획 단계 대기 중, 1분째']);
  const pc = makePc();
  relayPart(pc.repo, 'p1', { stage: {} });
  orch(pc.repo, { lock: LEASE, worker: { pid: LIVE, owner: LIVE }, tasks: TASKS });
  assert.deepEqual(report(pc.opts).split('\n').slice(2, -1), [relayLine('p1', '구현 단계, 9분째 · 마지막 기록 1분 전'), '  am-orchestrator 실행 R1 · 다음 작업 준비 중']);
});

test('a session list that cannot be read adds one last line; the rest of the report and the exit code stay', async () => {
  const { repo, opts } = makePc();
  const empty = makePc();
  relayPart(repo, 'f1', { stage: {} });
  const ok = { code: 0, stdout: '[]', stderr: '', timedOut: false, spawnError: null };
  const run = async (o, listAgents) => {
    let text = '';
    assert.equal(await main([], { ...o, listAgents, out: { write: (s) => (text += s) } }), 0);
    return text;
  };
  const failures = {
    spawnError: async () => ({ ...ok, code: null, spawnError: 'ENOENT' }),
    timedOut: async () => ({ ...ok, timedOut: true }),
    code: async () => ({ ...ok, code: 1 }),
    'not JSON': async () => ({ ...ok, stdout: 'hello' }),
    thrown: async () => {
      throw new Error('boom');
    },
  };
  for (const [name, list] of Object.entries(failures)) {
    assert.equal(await run(opts, list), `${report(opts)}${LIST_FAILED}\n`, name);
    assert.equal(await run(empty.opts, list), `${NONE}${LIST_FAILED}\n`, name);
  }
  assert.equal(await run(opts, async () => ok), report(opts));
  assert.equal(LIST_FAILED, '다른 저장소에서 도는 relay 세션은 확인하지 못했습니다(claude agents 목록을 읽지 못함).');
  assert.equal(`${NONE_RUNNING}\n`, NONE);
});

test('long news is put on one line and cut', () => {
  assert.equal(shortNews('a  b\n c'), 'a b c');
  assert.equal(shortNews('x'.repeat(NEWS_MAX)), 'x'.repeat(NEWS_MAX));
  assert.equal(shortNews('x'.repeat(NEWS_MAX + 5)), `${'x'.repeat(NEWS_MAX)}…`);
  assert.equal(NEWS_MAX, 120);
});

test('any argument prints the usage line and returns 1, with no look at the session list', async () => {
  let text = '';
  const listAgents = () => assert.fail('the list was read');
  assert.equal(await main(['x'], { listAgents, out: { write: (s) => (text += s) } }), 1);
  assert.equal(text, 'usage: node sessions.mjs\n');
});
