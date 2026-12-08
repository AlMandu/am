---
name: worktree
description: "am:plan 으로 만든 계획을 새 워크트리에서 실행할 준비를 합니다. 새 워크트리를 만들어서 위 내용을 am:do 로 실행할 준비해줘, 경로는 .claude/worktrees/ 내부로 라고 하던 일을 한 번에 합니다: .claude/worktrees/<slug> 에 feature/<slug> 브랜치 워크트리를 만들고, 계획 폴더와 게이트 설정을 옮기고, 기준 게이트를 한 번 돌려 보고하며, Claude Code 에서는 세션을 그 폴더로 옮깁니다. close 를 주면 작업 기록을 원래 폴더로 되돌리고 워크트리를 지웁니다(브랜치는 남기고 합치지 않음)."
argument-hint: "[slug | close [slug]]"
model: opus
effort: medium
---

# am-util:worktree

Argument: $ARGUMENTS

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

## Steps
Run every git command one per call and never `cd`; run the main checkout's commands as `git -C <root> …` when it is not the current folder, and the worktree's as `git -C <wt> …`. Never rewrite history, push, merge, rebase or force anything, and never delete a branch. If a step fails midway, do not remove what was already made: report how far it got and what is left. An argument starting with `close` runs `## Close` instead.
1. Slug: the argument, else the slug used in this conversation, else ask. `<orig>`, the original folder, is `git rev-parse --show-toplevel`. `<root>`, the main checkout, is the folder above `git rev-parse --path-format=absolute --git-common-dir`; if it differs from `<orig>` (this folder is already a linked worktree), say so: the new worktree goes under `<root>`, everything else uses `<orig>`. Stop if `<orig>/.am/<slug>/plan.md` does not exist (suggest the am:plan skill). `<wt>` is `<root>/.claude/worktrees/<slug>`.
2. Checks: if `git worktree list` shows `<wt>` or the branch `feature/<slug>`, or `git rev-parse --verify --quiet refs/heads/feature/<slug>` succeeds (a branch left by an earlier close), stop and report it. If `git -C <root> check-ignore -q .claude/worktrees/x` fails, append the line `/.claude/worktrees/` to `info/exclude` under that absolute `--git-common-dir` folder (local only, nothing tracked changes).
3. Note `git -C <orig> rev-parse HEAD` as `<start>`, the start commit, and `git -C <orig> symbolic-ref --short HEAD` as the start branch; if that fails (detached HEAD) or is not the default branch, put it in the report. Create, from `<root>`: `git worktree add -b feature/<slug> .claude/worktrees/<slug> <start>`.
4. Copy the plan folder, as numbered sub-steps:
   1. If `<wt>/.am/<slug>/` already exists, stop and report it.
   2. If `git -C <wt> check-ignore -q .am` fails, first create `<wt>/.am/.gitignore` containing `*`.
   3. Copy only the top-level files of `<orig>/.am/<slug>/` (no subfolders) into `<wt>/.am/<slug>/`.
   4. List the file names of the source and the target and compare them; put any difference in the report.
   5. Do the same for every other `.am/<name>/` folder that plan.md names (for example a parent plan).
   6. If `am-gate.json` exists in `<orig>` and not in `<wt>`, copy it. If `git -C <wt> status --porcelain -- am-gate.json` then shows `??`, note "am-gate.json copied untracked" for step 7.
5. Project setup: follow any worktree preparation the project's CLAUDE.md, AGENTS.md or your memory gives (for example generated project files). Without one, list ignored folders that exist only in `<orig>` and that the gate seems to need (dependencies, build caches) as "not moved" in the report; do not copy them.
6. Baseline gate, once, without fixing anything: `node "${CLAUDE_PLUGIN_ROOT}/hooks/gate.mjs" --run --json --cwd <wt>` with a 10-minute timeout. If the placeholder was not replaced, the plugin root is the folder two levels above this SKILL.md. Read `status`: `pass`; `fail` with the failing command and the tail of its output; `unconfigured` in one line (no am-gate.json); `error` or `bypassed` with its reason.
7. Append one line under `## Change log` of `<wt>/.am/<slug>/plan.md`: the date, the worktree path, `feature/<slug>`, the start commit, `original folder: <orig>` (absolute), the baseline gate result, and the note of step 4.6 if any. The Close steps read this line.
8. Move the session: in Claude Code call the EnterWorktree tool with `path` set to the absolute path of `<wt>`; if it is missing or fails, tell the user to open a new session in that folder. In Codex, tell the user to open a new session in that folder.
9. Report:
   - The worktree path, its branch and start commit, and the start branch when step 3 noted it.
   - The files copied and the name comparison of step 4; what step 5 did or listed as not moved.
   - The baseline gate result.
   - That uncommitted changes of the original folder did not follow (the count of `git -C <orig> status --porcelain` lines).
   - What cannot be done from here (for example an editor still open on the original folder).
   - Next: the am:do skill, or the am-auto:relay skill, with `<slug>` in the new session; when done, this skill with `close`.

## Close
1. Slug: the argument after `close`, else `<slug>` when the current folder is `<root>/.claude/worktrees/<slug>`, else ask. `<root>` is the folder above `git rev-parse --path-format=absolute --git-common-dir`. Stop if `git worktree list` does not show `<wt>`. `<orig>` is the `original folder:` of the prepare line in the Change log of `<wt>/.am/<slug>/plan.md` (`<root>` when no line names one); stop and report if `git -C <orig> rev-parse --show-toplevel` does not print that folder. In Codex, if the current folder is inside `<wt>`, tell the user to run this skill again from `<orig>` and stop.
2. If `git -C <wt> status --porcelain` is not empty, stop and report those changes; nothing is removed. One exception: when the prepare line says "am-gate.json copied untracked", the line `?? am-gate.json` alone does not stop if `git diff --no-index --quiet` of the `am-gate.json` in `<orig>` and the one in `<wt>` exits 0 (still the copy); step 6 deletes that file.
3. If `git -C <orig> merge-base --is-ancestor feature/<slug> HEAD` succeeds, tell that the branch has no commits the original folder's branch lacks (none made, or already merged); otherwise that it is not merged. Merge nothing; to merge, the am-util:land skill.
4. Bring the work record back from `<wt>/.am/<slug>/` (top-level files only) to `<orig>/.am/<slug>/`:
   1. If `<orig>/.am/` does not exist and `git -C <orig> check-ignore -q .am` fails, first create `<orig>/.am/.gitignore` containing `*`.
   2. For each file in both folders, `git diff --no-index --stat <orig>/.am/<slug>/<file> <wt>/.am/<slug>/<file>` (exit code 1 means they differ).
   3. If any differ, show the list with each summary and ask the user before overwriting them (the original folder's `.am/` is outside git; an overwritten edit cannot be recovered). Copy only what the user approves.
   4. Copy files that exist only in the worktree without asking. Never delete a file that exists only in `<orig>`.
5. In Claude Code, if this session is inside `<wt>`, call the ExitWorktree tool with `action: keep`; if it is missing or fails, tell the user to run this skill again from `<orig>` and stop (Windows cannot delete a folder a session is still in).
6. Delete the `am-gate.json` of `<wt>` if step 2 excepted it. From `<root>` (add `-C <root>` when the current folder is not `<root>`): `git worktree remove .claude/worktrees/<slug>`. If git refuses, report why; force the removal only after the user approves it.
7. Keep `feature/<slug>` and report: the files brought back, overwritten and skipped, the result of step 3, and that the branch remains.
