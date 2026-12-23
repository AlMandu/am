#!/usr/bin/env node
// 테스트용 가짜 claude. 모델 대신 프롬프트 모양을 보고, 각 단계가 남겨야 할 파일과 커밋을 만든다.
// 시나리오(FAKE_SCENARIO 가 가리키는 JSON)로 단계별 결과를 순서대로 지정할 수 있다:
//   { "plan": { "<slug>": ["NEEDS_DECISION", "READY"] }, "check": { "<slug>": ["BLOCK", "NOTE"] },
//     "implement": { "<slug>": ["CRASH", "DONE"] }, "breakGate": ["<slug>"], "split": ["<fixture>", ...],
//     "answer": { "<slug>": ["TOO_BIG"] }, "opinions": ["<slug>"], "searches": ["<slug>"] }
// "searches" 에 적은 작업의 계획 세션과, CRASH 로 끝나는 구현 세션은 .am/<slug>/web-searches.md 에 Antigravity 검색어 줄을 적는다.
// "snapshotLock": true 면 split 세션이 그 순간의 lock.json 과 current 를 fake-split-lock.json·fake-split-current.txt 로 복사해 둔다.
// "leaveChild": ["implement"] 처럼 단계 이름을 적으면 그 단계 세션이 표준 입출력을 잇지 않은 자식을 남기고 끝난다
// (같은 프로세스 그룹, pid 는 fake-left-<단계>.pid). 오케스트레이터가 세션이 남긴 프로세스를 끄는지 보는 테스트용.
// "slowSplit": <ms> 면 split 세션이 fake-slow-split.pid 에 자기 pid 를 쓰고 그만큼 기다린 뒤 보통처럼 끝난다(따라가기 테스트).
// 동시 진행: 단계가 끝날 때마다 "<단계>:<slug>" 표시를 남기고, "waitFor": { "implement:t01-a": "plan:t03-c" } 처럼
// 그 단계를 시작하기 전에 다른 작업의 표시를 기다린다(함께 돌지 않으면 기다리다 실패한다).
// 별도 작업 공간(git worktree)에서 불려도 카운터·호출 기록·표시는 원래 저장소의 .orchestrator 에 둔다.
// 원래 저장소 경로는 FAKE_MAIN_REPO(테스트의 makeRepo 가 넣는다)로 받고, 없을 때만 git rev-parse --git-common-dir 로 찾는다.
// FAKE_CLAUDE_OPINION(ok|fail|empty|hang|orphan)이 있으면 claude-opinion.mjs 용 2차 의견 세션처럼 군다: stdin 을 읽고
// FAKE_CLAUDE_OPINION_LOG 에 { argv, stdin, mcp, env } 한 줄을 남기고, ok 는 FAKE_CLAUDE_ANSWER 를 출력하고, hang·orphan 은 FAKE_CLAUDE_PID 에 pid 를 쓰고 기다린다.
// `plugin list --json` 은 FAKE_PLUGIN_LIST 를 그대로 출력하고(없으면 모르는 명령으로 실패), 호출 기록에 남기지 않는다.
// `-p /usage`(reviewers.mjs)는 FAKE_CLAUDE_USAGE 를 그대로 출력하고(없으면 여유 있는 사용량), 'hang' 이면 멈추고 'fail' 이면 실패한다.
// 받은 { tool, pid, cwd, argv, claudecode } 는 FAKE_USAGE_LOG 에 한 줄로 남기고, 아래의 단계 세션 기록은 건드리지 않는다.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.290 (fake)\n');
  process.exit(0);
}
if (argv[0] === '-p' && argv[1] === '/usage') await usageReply(process.env.FAKE_CLAUDE_USAGE);
if (process.env.FAKE_CLAUDE_OPINION) await opinion(process.env.FAKE_CLAUDE_OPINION);
if (argv[0] === 'plugin' && argv[1] === 'list') {
  if (process.env.FAKE_PLUGIN_LIST === undefined) {
    process.stderr.write('error: unknown command \'plugin\'\n');
    process.exit(1);
  }
  process.stdout.write(process.env.FAKE_PLUGIN_LIST);
  process.exit(0);
}
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const cwd = process.cwd();
const scenario = process.env.FAKE_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_SCENARIO, 'utf8')) : {};
const mainRepo = process.env.FAKE_MAIN_REPO || path.dirname(path.resolve(cwd, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim()));
const stateDir = path.join(mainRepo, '.orchestrator');
mkdirSync(stateDir, { recursive: true });
const counterFile = path.join(stateDir, 'fake-counters.json');
const counters = existsSync(counterFile) ? JSON.parse(readFileSync(counterFile, 'utf8')) : {};
const nth = (key) => {
  counters[key] = (counters[key] || 0) + 1;
  // 함께 도는 가짜 세션이 쓰는 도중의 빈 파일을 읽지 않도록 임시 파일에 쓰고 이름을 바꾼다
  const tmp = `${counterFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(counters));
  renameSync(tmp, counterFile);
  return counters[key];
};
/** 시나리오에 적힌 결과를 호출 순서대로 꺼낸다. 다 쓰면 마지막 값을 계속 쓴다. */
const pick = (kind, key, fallback) => {
  const list = kind === 'split' ? scenario.split : scenario[kind]?.[key];
  if (!list) return fallback;
  return list[Math.min(nth(`${kind}:${key}`), list.length) - 1];
};
const write = (file, text) => {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
};
const gitc = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
/** 지시받은 대로 Antigravity 검색어 줄을 작업 폴더에 이어 적는다. 옮겨지면 안 되는 다른 글도 한 줄 섞는다. */
const noteSearches = (slug, ...lines) => {
  if ((scenario.searches || []).includes(slug)) appendFileSync(path.join(cwd, `.am/${slug}/web-searches.md`), `${lines.join('\n')}\n`);
};
/** 세션이 게이트(빌드)를 돌리는 상황: 저장소의 gate-check.js 를 실행한다. 실패해도 넘어간다. */
const runBuild = () => {
  try {
    execFileSync(process.execPath, ['gate-check.js'], { cwd, stdio: 'ignore' });
  } catch {
    /* 게이트 실패는 여기서 중요하지 않다 */
  }
};

let prompt = flag('-p') || '';
const session = flag('--resume') || randomUUID();
appendFileSync(path.join(stateDir, 'fake-calls.jsonl'), `${JSON.stringify({ prompt, argv, cwd, cache5m: process.env.FORCE_PROMPT_CACHING_5M ?? null })}\n`);
const markFile = (key) => path.join(stateDir, `fake-mark-${key.replace(':', '-')}`);
let marked = null; // 이 호출이 끝나며 남길 "<단계>:<slug>" 표시
const waitFor = async (phase, slug) => {
  const key = scenario.waitFor?.[`${phase}:${slug}`];
  if (!key) return;
  for (let i = 0; i < 300 && !existsSync(markFile(key)); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  if (!existsSync(markFile(key))) {
    process.stderr.write(`fake claude: ${phase}:${slug} waited too long for ${key}\n`);
    process.exit(1);
  }
};

if (flag('--output-format') === 'stream-json') {
  // doctor 의 시험 호출: 세션 시작 정보(init)와 답(result)을 한 줄씩 낸다
  const root = process.env.FAKE_PLUGIN_ROOT || '';
  const amLoaded = !process.env.FAKE_AM_NOT_INSTALLED || argv.includes('--plugin-dir'); // 설치돼 있지 않으면 --plugin-dir 을 줘야 실린다
  const commands = process.env.FAKE_NO_SLASH || !amLoaded ? ['help'] : ['am:plan', 'am:check', 'am:commit', ...(existsSync(path.join(root, 'skills', 'do', 'SKILL.md')) ? ['am:do'] : [])];
  const init = { type: 'system', subtype: 'init', session_id: session, slash_commands: commands, plugins: amLoaded ? [{ name: 'am', path: flag('--plugin-dir') || root }] : [] };
  const result = process.env.FAKE_NOT_LOGGED_IN ? { type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: session } : { type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: session };
  process.stdout.write(`${JSON.stringify(init)}\n${JSON.stringify(result)}\n`);
  process.exit(result.is_error ? 1 : 0);
}

// inline 방식: 채워진 SKILL.md 를 읽어 같은 뜻의 슬래시 호출로 바꾼다
let m = /^Follow the instructions in (\S+) exactly/.exec(prompt);
if (m) {
  const body = readFileSync(path.resolve(cwd, m[1]), 'utf8');
  const skill = /skill-(\w+)\.md$/.exec(m[1])[1];
  const args = /^(?:Request|Target|Notes|Plan): (.*)$/m.exec(body)[1];
  if (body.includes('$ARGUMENTS') || body.includes('${CLAUDE_PLUGIN_ROOT}') || body.startsWith('---')) throw new Error('skill file was not expanded');
  prompt = `/am:${skill} ${args}`.trim();
}

let text = 'OK';
let denials = [];
if ((m = /^Split the design document (\S+) into tasks and write (\S+)\.$/.exec(prompt))) {
  if (scenario.snapshotLock) {
    copyFileSync(path.join(stateDir, 'lock.json'), path.join(stateDir, 'fake-split-lock.json'));
    const current = path.join(stateDir, 'current');
    writeFileSync(path.join(stateDir, 'fake-split-current.txt'), existsSync(current) ? readFileSync(current, 'utf8') : '');
  }
  if (scenario.slowSplit) {
    writeFileSync(path.join(stateDir, 'fake-slow-split.pid'), String(process.pid));
    await new Promise((resolve) => setTimeout(resolve, scenario.slowSplit));
  }
  copyFileSync(pick('split', 'x', process.env.FAKE_TASKS), path.join(cwd, m[2]));
  text = 'Wrote the task list.\nORCH_STATUS: DONE';
} else if ((m = /^tasks\.json failed validation\. Read \S+, fix (\S+), and stop/.exec(prompt))) {
  copyFileSync(pick('split', 'x', process.env.FAKE_TASKS), path.join(cwd, m[1]));
  text = 'Fixed.\nORCH_STATUS: DONE';
} else if ((m = /^\/am:plan Plan task (\S+) described in (\S+) \(slug ([a-z0-9-]+)\)$/.exec(prompt))) {
  const slug = m[3];
  if (!existsSync(path.join(cwd, m[2]))) throw new Error('brief missing');
  await waitFor('plan', slug);
  marked = `plan:${slug}`;
  const outcome = pick('plan', slug, 'READY');
  noteSearches(slug, 'Antigravity web search: node fs rename', 'other text that must not reach the report', 'Antigravity may have run web searches that are not shown here.');
  if (outcome === 'TOO_BIG') {
    write(`.am/${slug}/split.json`, JSON.stringify({ reason: 'too many files', tasks: [
      { key: 'core', title: `${slug} core`, goal: 'core part', files: ['src/**'], acceptance: ['gate passes'], dependsOn: [], size: 'S' },
      { key: 'ui', title: `${slug} ui`, goal: 'ui part', files: ['src/**'], acceptance: ['gate passes'], dependsOn: ['core'], size: 'S' },
    ] }));
  } else if (outcome === 'NOSAVE') {
    // 계획은 세웠지만 Write 와 Bash 가 권한 규칙에 걸려 파일로 남기지 못한 상황
    denials = [{ tool_name: 'Write', tool_input: { file_path: `/elsewhere/${slug}/plan.md` } }, { tool_name: 'Bash', tool_input: { command: `cat > .am/${slug}/plan.md <<EOF` } }];
  } else if (outcome === 'STRAY') {
    write('stray.txt', 'plan phase must not do this\n');
    write(`.am/${slug}/plan.md`, '# plan\n');
  } else write(`.am/${slug}/plan.md`, `# ${slug}\n## Decisions\n${outcome === 'NEEDS_DECISION' ? 'OPEN: which screen first?\n' : 'Defaults applied: none\n'}${(scenario.autoDecide || []).includes(slug) ? '- 첫 화면은 목록으로 한다 - 지금 화면과 가장 비슷함 (자동 결정)\n' : ''}${(scenario.opinions || []).includes(slug) ? '- C1 저장 방식: 파일 - 이유 (second opinion, Codex agreed)\n- C2 로그 위치: 실행 폴더 - 이유 (no second opinion)\n' : ''}## Steps\n1. write the file. Check: gate\n`);
  if (outcome === 'NOSAVE') text = `# ${slug}\n(plan body that could not be saved)\nORCH_STATUS: NEEDS_DECISION`;
  else text = `${outcome === 'NEEDS_DECISION' ? 'Decision card: which screen first? 1) list 2) detail\n' : ''}ORCH_STATUS: ${outcome === 'STRAY' ? 'READY' : outcome}`;
} else if ((m = /^The plan was not saved: \.am\/([a-z0-9-]+)\/plan\.md does not exist/.exec(prompt))) {
  if (!flag('--resume')) throw new Error('plan save retry must resume the plan session');
  if (scenario.planSave === 'FAIL') {
    denials = [{ tool_name: 'Write', tool_input: { file_path: `/elsewhere/${m[1]}/plan.md` } }];
    text = 'Still refused.\nORCH_STATUS: NEEDS_DECISION';
  } else {
    write(`.am/${m[1]}/plan.md`, `# ${m[1]}\n## Steps\n1. write the file. Check: gate\n`);
    text = 'Saved.\nORCH_STATUS: READY';
  }
} else if ((m = /^The user answered the open decisions in \.am\/([a-z0-9-]+)\/answers\.md/.exec(prompt))) {
  const answers = readFileSync(path.join(cwd, `.am/${m[1]}/answers.md`), 'utf8');
  appendFileSync(path.join(cwd, `.am/${m[1]}/plan.md`), `## Decisions (answered)\n${answers}\n`);
  const outcome = pick('answer', m[1], 'READY');
  text = `Recorded.\nORCH_STATUS: ${outcome}`;
} else if ((m = /^\/am:(?:do|plan) ([a-z0-9-]+)$/.exec(prompt))) {
  const slug = m[1];
  await waitFor('implement', slug);
  marked = `implement:${slug}`;
  const outcome = pick('implement', slug, 'DONE');
  if (scenario.snapshotReport) {
    // 세션이 도는 동안의 보고서를 남겨, 진행 중 표시를 확인할 수 있게 한다
    const runs = path.join(stateDir, 'runs', readFileSync(path.join(stateDir, 'current'), 'utf8').trim());
    copyFileSync(path.join(runs, 'report.md'), path.join(stateDir, 'report-during-implement.md'));
  }
  if (outcome === 'SLOW') {
    writeFileSync(path.join(stateDir, 'fake-slow.pid'), String(process.pid));
    writeFileSync(path.join(stateDir, `fake-slow-${slug}.pid`), String(process.pid));
    await new Promise((resolve) => setTimeout(resolve, 60000)); // 오래 걸리는 세션
  }
  if (outcome === 'CRASH') {
    write(`src/${slug}.txt`, 'half done\n');
    noteSearches(slug, 'Antigravity web search: node fs rename', 'Antigravity web search: windows file lock'); // 앞 세션의 줄을 다시 적고 새 줄을 더함
    process.stderr.write('usage limit reached\n');
    process.exit(1);
  }
  if (outcome === 'BLOCKED') write(`src/${slug}.txt`, 'partial\n');
  if (outcome === 'DONE') {
    write(`src/${slug}.txt`, `implemented ${slug}\n`);
    if ((scenario.breakGate || []).includes(slug) && nth(`break:${slug}`) === 1) write('BROKEN', slug);
    if ((scenario.breakGateAlways || []).includes(slug)) write('BROKEN', slug);
    if ((scenario.breakSlow || []).includes(slug) && nth(`slow:${slug}`) === 1) write('SLOW_BROKEN', slug); // 느린(비차단) 검사만 깨뜨림
    for (const f of scenario.extraFiles || []) write(f, 'extra\n'); // 예상 파일 밖의 변경
    if ((scenario.editVolatile || []).includes(slug)) write('settings.asset', 'prefilter: 0\nshadows: on\n'); // 작업이 설정 파일을 실제로 고침
    if ((scenario.conflictFile || []).includes(slug)) write('shared.txt', `from ${slug}\n`); // 함께 도는 작업끼리 같은 파일을 만듦
  }
  text = `ORCH_STATUS: ${outcome}`;
} else if ((m = /^\/am:check ([a-z0-9-]+)$/.exec(prompt))) {
  const slug = m[1];
  marked = `check:${slug}`;
  if (scenario.checkRunsGate) runBuild(); // am:check 가 세션 안에서 게이트를 돌림
  if (scenario.checkAddsIntent) gitc('add', '-N', '.'); // 새 파일이 diff 에 보이도록 점검 세션이 흔히 하는 일
  let verdict = pick('check', slug, 'NOTE');
  if (existsSync(path.join(cwd, 'BROKEN')) && verdict !== 'SILENT') verdict = 'BLOCK';
  const shown = verdict === 'SILENT' || verdict === 'FILEONLY' ? 'NOTE' : verdict;
  write(`.am/${slug}/check.md`, `판정: ${shown}\n게이트: ${shown === 'BLOCK' ? 'fail' : 'pass'}\n사람 확인: ${slug} 화면에서 버튼을 누르면 값이 보인다\n`);
  text = verdict === 'SILENT' || verdict === 'FILEONLY' ? 'checked.' : `ORCH_VERDICT: ${verdict}`;
  if (verdict === 'FILEONLY') writeFileSync(path.join(stateDir, 'fake-mute'), '1');
} else if ((m = /^am:check blocked this task\. Read \.am\/([a-z0-9-]+)\/check\.md and (\S+),/.exec(prompt))) {
  if (!flag('--resume')) throw new Error('fix must resume the implement session');
  if (!existsSync(path.resolve(cwd, m[2]))) throw new Error('gate.json missing');
  if (!(scenario.breakGateAlways || []).includes(m[1])) rmSync(path.join(cwd, 'BROKEN'), { force: true });
  rmSync(path.join(cwd, 'SLOW_BROKEN'), { force: true });
  appendFileSync(path.join(cwd, `src/${m[1]}.txt`), 'fixed\n');
  text = 'ORCH_STATUS: DONE';
} else if ((m = /^\/am:commit task (\S+) ([a-z0-9-]+)$/.exec(prompt))) {
  await waitFor('commit', m[2]);
  marked = `commit:${m[2]}`;
  const outcome = pick('commit', m[2], 'COMMITTED');
  if (outcome === 'COMMITTED') {
    gitc('add', '-A');
    gitc('commit', '-q', '-m', `feat(${m[2]}): fake commit`);
  }
  if (outcome === 'RESTORE') {
    // 점검이 빌드 산출물이라고 적은 파일은 커밋하지 않고 되돌린 뒤, 나머지를 커밋한다
    gitc('restore', '--', 'settings.asset');
    gitc('add', '-A');
    gitc('commit', '-q', '-m', `feat(${m[2]}): fake commit`);
  }
  if (outcome === 'REJECT') gitc('add', '-A'); // 스테이징까지 했지만 저장소의 pre-commit 훅이 커밋을 거부함
  if (outcome === 'LEAVE') {
    gitc('add', 'src'); // 설정 파일은 "이 작업의 것이 아니다"라며 남겨 둠
    gitc('commit', '-q', '-m', `feat(${m[2]}): fake commit`);
  }
  if (scenario.commitRunsGate && outcome !== 'BLOCKED') runBuild(); // 커밋 게이트 훅의 빌드가 파일을 다시 씀
  if (outcome === 'DENIED') {
    gitc('add', '-A'); // 스테이징까지는 됐고 커밋 명령만 권한 규칙에 걸린 상황
    denials = [{ tool_name: 'Bash', tool_input: { command: 'git -C /somewhere commit -m "x" | tail -20' } }];
  }
  if (outcome === 'REJECT') text = 'The pre-commit hook rejected the commit:\nR1 MODULE.md must change together with src/ (no history line)\nORCH_STATUS: BLOCKED';
  else if (outcome === 'RESTORE') text = 'Left out build output.\nORCH_RESTORED: settings.asset\nORCH_STATUS: COMMITTED';
  else text = `ORCH_STATUS: ${outcome === 'DENIED' ? 'BLOCKED' : outcome === 'LEAVE' ? 'COMMITTED' : outcome}`;
} else if ((m = /^The commit for this task did not go through\. Read (\S+) for what the commit session reported/.exec(prompt))) {
  if (!flag('--resume')) throw new Error('the fix must resume the implement session');
  if (!readFileSync(path.resolve(cwd, m[1]), 'utf8').includes('R1 MODULE.md')) throw new Error('hook output was not handed over');
  appendFileSync(path.join(cwd, 'MODULE.md'), '- history: fixed after the hook rejected the commit\n');
  text = 'Added the history line.\nORCH_STATUS: DONE';
} else if (/^Some of your commands were refused by the permission rules/.test(prompt)) {
  if (!flag('--resume')) throw new Error('commit retry must resume the commit session');
  const outcome = scenario.commitRetry || 'COMMITTED';
  if (outcome === 'COMMITTED') gitc('commit', '-q', '-m', 'feat: fake commit after retry');
  else denials = [{ tool_name: 'Bash', tool_input: { command: 'git -C /somewhere commit -m "x"' } }];
  text = `ORCH_STATUS: ${outcome === 'COMMITTED' ? 'COMMITTED' : 'BLOCKED'}`;
} else if ((m = /^Reply with exactly one line and nothing else: (\w+): (\w+)/.exec(prompt))) {
  text = existsSync(path.join(stateDir, 'fake-mute')) ? 'sorry' : `${m[1]}: ${m[2] === 'BLOCK' ? 'NOTE' : m[2]}`;
} else throw new Error(`fake claude: unknown prompt: ${prompt}`);

if (marked) writeFileSync(markFile(marked), '1');
const phase = marked?.split(':')[0];
if (phase && (scenario.leaveChild || []).includes(phase)) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  child.unref();
  writeFileSync(path.join(stateDir, `fake-left-${phase}.pid`), String(child.pid));
}
process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: session, total_cost_usd: 0.01, num_turns: 3, permission_denials: denials })}\n`);

/** `/usage` 의 답. 끝나거나 영원히 기다린다. */
async function usageReply(usage) {
  if (process.env.FAKE_USAGE_LOG) appendFileSync(process.env.FAKE_USAGE_LOG, `${JSON.stringify({ tool: 'claude', pid: process.pid, cwd: process.cwd(), argv, claudecode: process.env.CLAUDECODE ?? null })}\n`);
  process.stderr.write('account secret-account\n');
  if (usage === 'fail') process.exit(1);
  if (usage === 'hang') {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.stdout.write(usage ?? JSON.stringify({ type: 'result', local_command: 'usage', result: 'Account: secret-account\n\nCurrent session: 3% used\n', session_id: 'secret-account' }));
  process.exit(0);
}

/** claude-opinion.mjs 용 2차 의견 세션. 끝나거나 영원히 기다리며, 아래의 단계 세션 처리로는 돌아가지 않는다. */
async function opinion(mode) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  for await (const d of process.stdin) stdin += d;
  const at = argv.indexOf('--mcp-config');
  const mcp = at >= 0 && existsSync(argv[at + 1]) ? readFileSync(argv[at + 1], 'utf8') : null;
  const { DISABLE_AUTOUPDATER = null, FORCE_PROMPT_CACHING_5M = null, AM_HANDOVER_OWNER = null } = process.env;
  if (process.env.FAKE_CLAUDE_OPINION_LOG) {
    appendFileSync(process.env.FAKE_CLAUDE_OPINION_LOG, `${JSON.stringify({ argv, stdin, mcp, env: { DISABLE_AUTOUPDATER, FORCE_PROMPT_CACHING_5M, AM_HANDOVER_OWNER } })}\n`);
  }
  process.stderr.write('[fake] reading files...\n');
  if (mode === 'fail') {
    process.stderr.write('error: not logged in\n');
    process.exit(1);
  }
  if (mode === 'empty') process.exit(0);
  if (mode === 'hang' || mode === 'orphan') {
    let pid = process.pid;
    if (mode === 'orphan') {
      // 표준 출력·오류를 물려받은 손자를 다른 프로세스 그룹에 띄워, 그룹째 끄는 killTree 가 놓치게 한다.
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
      child.unref();
      pid = child.pid;
    }
    if (process.env.FAKE_CLAUDE_PID) writeFileSync(process.env.FAKE_CLAUDE_PID, String(pid));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.stdout.write(`${process.env.FAKE_CLAUDE_ANSWER || 'Choice 1: A\nWhy: fake.\nRisk: none'}\n`);
  process.exit(0);
}
