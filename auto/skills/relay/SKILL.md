---
name: relay
description: "am-auto:agent 처럼 요청 하나를 계획 → 구현 → 점검 → 커밋까지 중간 질문 없이 단계 에이전트로 이어 가되, 구현이 2회 이상인 큰 작업은 부분마다 새 백그라운드 Claude Code 세션을 띄워 차례로 맡깁니다. 미리 열어 둘 세션은 없고, 이 세션에는 단계와 부분마다 한 줄만 남습니다. 기존 slug 를 주면 남은 곳부터 이어 가며, 맨 앞에 push 를 붙이면 push 까지 합니다."
argument-hint: "[push] <만들거나 고칠 내용 | 기존 slug>"
disable-model-invocation: true
model: opus
effort: medium
---

# am-auto:relay

Request: $ARGUMENTS

<!-- am:common:start -->
## Working with the user
- Reply in the user's language. Lead with a one-line conclusion, then what changes in terms the user sees (screen, behavior, data), then what the user needs to do and the next step.
- Keep file paths, line numbers and internal labels in the files you write, not in chat. Use plain words that fit the reader; avoid heavy analogies.
- Ask only what only the user can decide: what they will see or feel, what is in or out of scope, and choices that are hard to undo. Ask at most 3 questions at a time.
- Every other technical choice is settled by a second opinion, not by your own recommendation. A technical choice is a design or implementation decision with two or more workable options that differ in structure, behavior or cost; where only one option is sensible, just take it.
  1. Settle your own pick first and keep it out of the brief.
  2. Write every pending choice in one brief: the goal, the user's decisions and other fixed constraints, questions still waiting for the user's answer, the paths involved, and each choice with its options in neutral wording.
  3. Codex, in Claude Code only: save the brief as a new file `opinion-<round>.md` under `.am/` (in the plan's folder when there is one; a new `.am/` folder also gets a `.gitignore` containing `*` unless `git check-ignore -q .am` succeeds) and, if `${CLAUDE_PLUGIN_ROOT}/scripts/codex-opinion.mjs` exists, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-opinion.mjs" <brief file>` from the repository root with a 10-minute timeout. It prints Codex's answer to the brief; exit code 2 means Codex is not installed. Then send the brief to the am:second-opinion subagent; when Codex is not installed (exit code 2), send it at once to two of them, Claude 1 and Claude 2, each Agent call's prompt adding one line that names which of the two it is. If the first line of the script's output is `Claude reviewer: model <model>, effort <effort> …`, pass that model and effort as the Agent call's `model` and `effort`; otherwise do not override the ones pinned in its definition (both calls when there are two).
     Background sessions instead of the subagent: only when a person is in this session to answer (not in a subagent, not while running without stops, not when your instructions say no human is present) and `${CLAUDE_PLUGIN_ROOT}/scripts/claude-opinion.mjs` exists, each Claude reviewer is a background Claude session that script starts. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/claude-opinion.mjs" <brief file> --bg` from the repository root with a 10-minute timeout; with two Claude reviewers add `--as 1` and `--as 2`, start both with `run_in_background`, and go on only after reading both outputs, ending your turn while one is missing. It prints `Claude session: <id>` and the answer under `Claude's answer:`. Exit code 2 or 3 means no session could be used: the subagent takes that reviewer's place for the rest of this brief's rounds (a later brief tries `--bg` again); exit code 1 is that reviewer's failure. Later rounds add `--session=<id>` with the id from that reviewer's previous `Claude session: <id>` line, or no `--session` when that line was missing. The `Claude reviewer:` line applies only to the subagent. Codex: under the same person condition, later rounds pass `--resume=<id>` after the brief file with the id from the previous run's `Codex session: <id>` line, or no `--resume` when that line was missing; a resume that fails is that round's Codex failure.
  4. With both answers, send each choice they split on back to both, for at most 2 more rounds: a new brief with the original brief's content for those choices plus both picks and reasons from the last round, labelled Claude and Codex (Claude 1 and Claude 2 without Codex, each told again which one it is). A choice still split after that goes to the user as a decision card (rules below) that gives both picks and reasons. If one reviewer fails, in any round, the other's answer stands.
  5. Apply the agreed picks, not yours. A user decision always wins over a pick.
  6. List each under "Defaults applied": choice - one-line reason (second opinion), written (second opinion, Codex agreed) when Codex and Claude agreed or (second opinion, Claude reviewers agreed) when Claude 1 and Claude 2 agreed, and naming a reviewer that failed, adding your own pick when it differed; keep these marks in English in a plan of any language.
  7. Reopen a settled choice only when a user decision, including one given later, conflicts with it, a fact the brief left out changes it, or it proves unworkable (a failed check or a review finding). Send that choice back through steps 2-4 with the new fact, never to the user as a question unless the reviewers stay split, and update its line; do not swap in your own pick.
  If neither reviewer can answer (a tool without the subagent, or errors), apply your own pick and mark the line (no second opinion).
- Explain every question as a decision card first, written for someone who has seen neither this conversation nor the code:
  1. What is being decided, in one sentence, with no code names, file names or internal IDs.
  2. Why it must be decided now: how things are today and what stays blocked without an answer.
  3. For each option (2-4, your recommendation first): what the user will see or experience if they pick it, and its cost.
  4. Your recommendation and the one-sentence reason.
  5. Whether it is easy to change later or hard to undo.
  Before asking, check that a reader holding only the card could choose; if not, rewrite it. Put the card in the chat, then ask with a structured question tool if one exists (each option's description says what changes; for a screen decision, add a small text mockup as the option preview), otherwise as numbered options.
- Never edit or revert changes you did not make (the user's or another session's). Mention them only if they block the work.
- Refer to other am skills by name, e.g. "the am:check skill"; the slash or $ prefix differs per tool.
<!-- am:common:end -->

## How this skill runs
Read `${CLAUDE_PLUGIN_ROOT}/flow/run.md` (if the placeholder was not replaced, `flow/run.md` under the plugin root, the folder two levels above this SKILL.md) and follow its rules and Steps, with the Request above as its request and this skill's `${CLAUDE_PLUGIN_ROOT}` wherever that file names it (inside the four skill files of its step 2, the folder that step names). If it cannot be read, change no file and stop. Read `${CLAUDE_PLUGIN_ROOT}/flow/parts.md` the same way (if the placeholder was not replaced, `flow/parts.md` under the plugin root) and follow it too; the `## Parts` section below adds to its loop. These additions apply:
- Read `${CLAUDE_PLUGIN_ROOT}/flow/stage-agents.md` the same way (if the placeholder was not replaced, `flow/stage-agents.md` under the plugin root) and follow its stage agents section; a Scale of 1 implementation run follows it as it is.
- If the plan's Change log has a `Hand-over:` line (with stage agents: `.am/<slug>/progress.jsonl` holds a `stage: "handover"` event, `"stage":"handover"`), stop and tell the user that an earlier am-auto version handed this task to am-orchestrator: continue it with the am-orchestrator run skill and an empty request, and when the run is done merge its branch yourself into the start branch that line names, since the run skill never merges.
- Read "a fresh session" for each stage as "a fresh stage agent"; "run this skill again" means the am-auto:relay skill.

## Parts
- The plan stage writes the `## Parts` section; in the single-session flow write it yourself.
- Loop start: find the first Part line with no done line by Grep `^- Part [0-9]+ done: `.
- Loop step 3: hand the part to a new background session that the relay agent launches. First run `node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-stage.mjs" mode <slug>-p<k>` from the repository root (it lets the launched session take this session's permission mode; go on whatever it prints), then call the Agent tool with `subagent_type` `am-auto:relay-part` and exactly this prompt: `part <slug>-p<k>; push <yes|no>; script ${CLAUDE_PLUGIN_ROOT}/scripts/agent-stage.mjs` (`yes` in push mode; if the placeholder was not replaced, the `scripts/agent-stage.mjs` under the plugin root). Wait for its result (its completion notice when it runs in the background) and do nothing else meanwhile; a message another session sends meanwhile is not that result, so ignore it. Act on the result's last line `AM_RELAY: <state> <status|-> <stage|-> <dispatchId|->`:
  - `ended` with `COMMITTED` or `NOTHING`: loop step 4.
  - `ended` with `NEEDS_DECISION`: in this session, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-stage.mjs" card <slug>-p<k>`, ask and run `node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-stage.mjs" answer <slug>-p<k> <that file>` as `flow/stage-agents.md` says for `NEEDS_DECISION`, then loop step 3 again. `card` ending with exit code 2 (no open card) goes to loop step 3 again, once; a second time stops. This session never runs the part's stage itself here.
  - `ended` with `unable`, or `none`: stop, and tell the user why (after `none` its reason, after `unable` that the launched session could not run stage agents) and that this skill with the parent slug continues the task.
  - `running`: tell the user in one line that the part still runs, and make the same call again.
  - Anything else (`ended` with another status; `closed`, `gone`, `unclaimed`, `stale`, `blocked` or `error`; no such line): stop, and tell the user the stage from the line, or that it is unknown when `-`, and the status or the reason, that the launched session, if one is left, stays in the `claude agents` list, where `claude attach` shows how it stopped (after `blocked` it waited on a question such as a permission prompt), and that this skill with the parent slug continues the task.
- Loop step 4: log the part with exactly this command from the repository root; an exit code other than 0 stops: `node -e 'const fs=require("fs"),[f,l]=process.argv.slice(1),t=fs.readFileSync(f,"utf8"),n=t.includes("\r\n")?"\r\n":"\n",a=t.split(n);if(a.includes(l))process.exit(0);const c=a.indexOf("## Change log");if(c<0)process.exit(1);let i=a.findIndex((x,j)=>j>c&&x.startsWith("## "));if(i<0)i=a.length;while(i>c+1&&a[i-1]==="")i--;a.splice(i,0,l);fs.writeFileSync(f,a.join(n))' .am/<slug>/plan.md '- Part <k> done: <slug>-p<k>'`
- In the single-session flow, run the same loop in this session with the am:plan, am:do, am:check and am:commit skills.
- When every part is done, reply by step 7 with each part's check verdict and commits, reading each part folder's `check.md` and `commits.md` only then. If you stopped, the way to continue is this skill with the parent slug (`push <slug>` in push mode).
