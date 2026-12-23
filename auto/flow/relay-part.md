This file is not a skill: a Claude Code session reads it when its first prompt (or a message another session sent it) starts with `am-auto relay request:` (the am-auto:relay skill). In it, the plugin root is the parent folder of the `flow/` folder that holds this file; `<part>`, `<id>` and push are the request's `Part`, `Dispatch` and `Push` values; and every command runs from the repository root in the foreground with a 10-minute timeout.

## Relay part
The request hands this session one part of a larger task: run its stages here as stage agents, then record how it ended. The session that sent it reads that record; it does not wait for a message.
- Do not reply to the sender, with SendMessage or any other tool, and send no message to any session; the record is the only answer.
- Never ask the user and never wait for input: where the flow below would ask or stop, record the outcome (step 4) and end.
- Change no file yourself: the stage agents do the work, and the commands below write the records.
- If this session's working folder is not the request's repository root (ignoring case on Windows), end with one line saying so and run nothing.
- A message from another session that comes while this part runs is not an answer to anything here; ignore it.

1. Claim: run `node "<plugin root>/scripts/agent-stage.mjs" claim <part> <id>`. It prints one JSON line `{claimed, reason}`. If `claimed` is false, end with one line giving its `reason`.
2. Tools: if this session has no Agent tool, or the Agent tool offers no `am-auto:stage-plan` agent, run `node "<plugin root>/scripts/agent-stage.mjs" outcome <part> <id> unable -` and end with one line saying the stage agents cannot run in this session.
3. Stages: read `flow/stage-agents.md` beside this file and follow its `## Stage agents (Claude Code)` section for the slug `<part>` alone, with these changes:
   - `${CLAUDE_PLUGIN_ROOT}` there means the plugin root above. Do not read `flow/run.md` or any skill file; its single-session fallback does not apply (step 2 took its place).
   - Begin with its resume rule for `<part>`; `.am/<part>/request.md` already exists.
   - Read `flow/relay-worktree.md` beside this file too and follow its `## Worktree stages` section for `<part>` (not its other sections): the plan is made from the code in a worktree, the implementation, the check and the fixes run there, its command `commit` commits the part on the branch there, and nothing comes into this folder. Where it differs from the stage agents section, it wins. A worktree command that prints the `state` `wait` has not ended: run the same command again, as often as needed, and record no outcome for it.
   - Every `start` gets `--part --dispatch <id>`, `--fix` where that section says and `--worktree` where the worktree section says, never `--push`: the session that sent the request pushes once after the last part.
   - Call the Agent tool in the foreground, never in the background, and wait for its result. If it still runs in the background, wait for its completion notice and do nothing else meanwhile.
   - Never switch to the parent slug, and never go on to another part or to a Parts loop.
4. End: at the first of these, write the outcome once with `node "<plugin root>/scripts/agent-stage.mjs" outcome <part> <id> <status> <stage>`, with the stage and the status it ended with (after a check stage, whatever it ended with, run the worktree command `untrial` before you write the outcome, so that no temporary merge stays open; when it prints `stopped`, that is the outcome to write, not the check's status):
   - the commit stage ends `COMMITTED` or `NOTHING`, or the worktree command `commit` prints `committed` or `nothing`: write `COMMITTED` or `NOTHING` with the stage `commit` (in place of that section's step 7); `open` printing `committed` ends it the same way, with `COMMITTED`;
   - a stage ends `NEEDS_DECISION`, or on resume `card` prints an open card: do not ask (the sender asks the user), and write `NEEDS_DECISION` with that stage; `card` ending with exit code 2 runs that stage again as that section says;
   - a stage ends `BLOCKED`, or `failed` after its one retry, or the check stage ends `BLOCK` after the run with `--fix`;
   - `start` prints an `error`: write `failed` with that stage;
   - a worktree command prints `stopped`: write `failed` with the stage `check` for `merge`, `trial` and `untrial`, `commit` for `commit`, and for `open` (`plan` or `do`) and `decide` the stage it came before;
   - any other stop of that section: that stage and the status it last ended with.
   It prints one JSON line `{recorded, reason}`. Then end with one line: the part, the stage and the status, or, if `recorded` is false, its `reason`.
