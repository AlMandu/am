---
name: board
description: "AD 통합 게시판을 이 PC 에 설치하고(처음 설정 질문 포함) 켜고 끄고 상태를 보여 주며, 설정을 바꾸고 adboard:// 링크를 등록합니다. 옛 board.json 을 가져올 수 있습니다. 파이썬이 필요하고 Claude Code 전용입니다."
argument-hint: "[설치|켜기|끄기|상태|설정|링크|링크해제]"
disable-model-invocation: true
model: sonnet
effort: medium
---

# am-board:board

Argument: $ARGUMENTS
If you are not Claude Code (for example Codex): answer exactly one line, `이 스킬은 Claude Code 전용입니다.`, and stop; read and change nothing.

Sets up and runs the AD board on this PC for one person. Modes: **상태** (default), **설치**, **켜기**, **끄기**, **설정**, **링크**, **링크해제**. With no argument, pick the mode from what the user said in this conversation; when nothing points to one, use 상태.

## Always
- Do everything only through `node "${CLAUDE_PLUGIN_ROOT}/scripts/board-setup.mjs" <command>` (call it `setup`). Never edit board.json or the app folder by hand.
- Pass on every output line in plain Korean. On exit code 1, explain its line and stop that mode; exit code 2 means you called it wrongly, so fix the call.
- Exception: when `setup config show` prints the stored settings and then ends with 1 (one key fails the check), do not stop, unless that key is not one of the config keys (set and unset refuse it; then explain the line and stop). Ask with AskUserQuestion whether to set that line's key again (for roots, keep the shown entries and change only the failing value; `common` takes only ASCII letters, digits, `.`, `_`, `-`) or to unset it, fix only that key, run `setup config show` again and go on.
<!-- am:shared:ask:start -->
- Ask with AskUserQuestion, one question at a time, as a pick from options; put your recommendation first and end its label with "(추천)".
- Show every result, evidence or settings file or folder one per line as a Markdown link: text is the absolute path as Windows writes it, target is its `file:///` URI with `/` separators and percent-encoded spaces and non-ASCII (`[<absolute path>](file:///<encoded path>)`).
<!-- am:shared:ask:end -->
- Wrap a value the user gave in double quotes and a JSON value in single quotes. Refuse a value that holds `"`, `` ` ``, `$` or a line break, and ask again.
- Never end a process yourself; only `setup stop` does that. Never remove an old link registration, a startup item or a settings folder: only pass on what the script reports.

## 상태 (default)
`setup status`. When the app line says it is not installed, recommend 설치. When the versions differ, recommend 설치 again.

## 설치
1. `setup status`, then `setup config show`.
2. When there are no settings yet:
   1. Ask whether an old board.json exists. If so, ask its absolute path and run `setup config import "<path>"`. When it refuses because settings already exist, ask whether to replace them, then add `--replace`. When the imported settings hold launchArgs, show them and ask whether to keep them (step 2.3 otherwise).
   2. Without an old file, ask where the board's folder is, options: "기본 폴더 <the default folder status named> (추천)" (install makes it and writes it, nothing to run now) / "직접 지정". For 직접 지정, ask for the absolute folder that holds the AD packages and run `setup config set roots '[{"path":"<folder>"}]'`, writing every `\` of the folder as `/`: a `\` breaks the JSON. A folder that does not exist is refused: ask the user to make it first, then ask again; never install before this succeeds. The package prefix defaults to `AD_Codex_` and the shared folder to `Board`; ask about them only when the user says theirs differ, then add `"packages"` or `"common"` to that entry (`"common"` takes only ASCII letters, digits, `.`, `_` and `-`).
   3. Permission mode of the sessions an answer wakes up, options in this order:
      - `auto` (추천): safe actions go ahead, only risky ones stop. If this account cannot use it, delivery fails; then pick another here.
      - `acceptEdits`: only file edits go ahead; nearly every command stops for approval.
      - `bypassPermissions`: asks nothing; risky, since anyone who can write a board post can make the session run it.
      - 지정 안 함.
      Run `setup config set launchArgs '["--permission-mode","auto"]'` with the chosen mode in place of `auto`, or `setup config unset launchArgs` for 지정 안 함.
   Never ask about hc (Herdr): install finds and checks it itself when the settings have none.
3. When status said our server is on, ask whether to stop it and install again; on no, stop here.
4. `setup stop` (only when it was on), `setup install`, `setup start`.
5. On Windows, ask whether to register the adboard:// link (it changes the user registry); on yes, `setup link`.

## 켜기
`setup start`.

## 끄기
`setup stop`.

## 설정
`setup config show`. Change only the keys the user names, with `setup config set <key> <value>` or `setup config unset <key>`. When the port changes, ask whether to apply it now: `setup stop`, `setup install`, `setup start`. When autoOpen changes, ask whether to apply it now: `setup stop`, `setup start` (no install needed).

## 링크 / 링크해제
Windows only: `setup link` or `setup unlink`. Elsewhere, say it is for Windows only.

## When start fails
- Python not found: ask the absolute path of python, `setup config set python "<path>"`, then `setup start` again.
- The port is used by an old or another server: tell the user to close that server themselves, or to pick another port with `setup config set port <number>` (then install and start again). Do not close it.

## Report
- One-line conclusion and the address `http://127.0.0.1:<port>`.
- The commands AD sessions use to write, with the absolute app folder from `setup status` in place of `<app>`: `python "<app>/board_post.py" new <draft.json>`, `python "<app>/board_post.py" list`, `python "<app>/board_post.py" read <post number>`.
- Every old registration line that install or link reported.
- When install said it wrote no hc, its reason and each of its `Herdr 없이 쓸 때` lines in plain words, and that installing Herdr and running 설치 again picks it up.
- One line: if company rule documents name the old board path, replace it with the new one.
- One line: after updating the am-board plugin, run 설치 again.
