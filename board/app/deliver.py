"""답을 Claude 세션에 전하는 순서.

1) hc(Herdr) 가 설정돼 있고 실행 파일이 있으면: 글 쓴 터미널 → 같은 패키지의 claude-code 터미널에 hc send.
2) 이 글에 게시판이 띄운 세션 기록이 있으면: 바쁘면 그대로 두고(끝날 때 list 로 새 답을 봄), 멈춰 있으면 알리고,
   쉬거나 끝났으면 멈춘 뒤 그 대화를 `claude --bg --resume` 으로 이어 띄운다.
3) 기록이 없고 글에 Claude 세션 id(UUID)가 있으면 그 대화를 이어 띄운다.
4) 그것도 없거나 실패하면 새 세션: hc 가 있으면 hc run, 없으면 `claude --bg` (패키지 폴더에서).
결과는 {ok, to, how, steps}.
"""
import json
import os
import re
import shutil
import time
from pathlib import Path

import boardlib as B

# auto/scripts/agent-stage.mjs 의 PARENT_SESSION_VARS 와 같은 목록, 같은 순서 (시험이 맞춰 봄)
PARENT_SESSION_VARS = ["CLAUDE_PID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_CHILD_NOTES_DIR",
                       "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED",
                       "CLAUDE_EFFORT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SSE_PORT"]
SETTINGS = B.HERE / "bg-settings.json"   # 백그라운드 세션이 격리 worktree 로 옮겨지지 않고 패키지 폴더에서 일하게
LAUNCH_S = 60
LIST_S = 30
BLOCKED_NOTE = "권한 확인에서 멈춤 — claude agents 에서 그 세션을 열어 허용"
COPY_NOTE = "열린 세션의 사본으로 이어짐 — 대화가 둘로 갈림"


def launch_env(env=None):
    """띄울 세션의 환경: 게시판을 띄운 세션의 변수(PARENT_SESSION_VARS)와 HC_TERMINAL_ID 를 뺀 사본."""
    out = dict(os.environ if env is None else env)
    for k in [*PARENT_SESSION_VARS, "HC_TERMINAL_ID"]:
        out.pop(k, None)
    return out


def find_claude():
    """PATH 의 claude — 절대 경로일 때만."""
    f = shutil.which("claude")
    return f if f and os.path.isabs(f) else None


def clean(s):
    """hc send 로 넣을 한 줄: 따옴표·% ·줄바꿈 없음 (hc 가 .cmd 면 cmd.exe 를 지나므로)."""
    return re.sub(r"[\"'`%\r\n]+", " ", s).strip()


def parse_launched(out):
    """`claude --bg` 출력의 `backgrounded · <id> · <name>` 줄 → (id, name), 없으면 None."""
    m = re.search(r"^\s*backgrounded\s*·\s*([^\s·]+)\s*·\s*([^\s·]+)\s*$", out or "", re.M)
    return (m.group(1), m.group(2)) if m else None


def parse_agents(out):
    """`claude agents --json` 출력의 세션 행 목록 (배열 또는 배열 하나 든 객체), 읽지 못하면 None."""
    try:
        v = json.loads((out or "").strip())
    except Exception:
        return None
    if isinstance(v, list):
        return [r for r in v if isinstance(r, dict)]
    arrays = [x for x in v.values() if isinstance(x, list)] if isinstance(v, dict) else []
    return [r for r in arrays[0] if isinstance(r, dict)] if len(arrays) == 1 else None


def list_rows(claude):
    r = B.run(claude, ["agents", "--json"], env=launch_env(), timeout_s=LIST_S)
    if r["why"] or r["code"] != 0:
        return None
    return parse_agents(r["out"])


def row_of(rows, bg_id):
    return next((r for r in rows or [] if r.get("id") == bg_id), None)


def busy(row):
    return (row or {}).get("status") == "busy"


def blocked(row):
    return (row or {}).get("state") == "blocked"


def launch_args():
    a = B.CFG.get("launchArgs") or []
    return [str(x) for x in a] if isinstance(a, list) else []


# ───────── 띄운 세션 기록 (PC 별, <board>/sessions/) ─────────
def record_file(post_file):
    return B.HOME / "sessions" / f"{B.post_key(post_file)}.json"


def read_record(post_file):
    try:
        d = json.loads(record_file(post_file).read_text(encoding="utf-8"))
        return d if isinstance(d, dict) and d.get("bgId") else None
    except Exception:
        return None


def write_record(post, post_file, bg_id, name, session_id):
    f = record_file(post_file)
    f.parent.mkdir(parents=True, exist_ok=True)
    B.write_atomic(f, json.dumps({"post": post["id"], "file": str(Path(post_file).resolve()), "bgId": bg_id,
                                  "name": name, "sessionId": session_id, "t": B.now("%Y-%m-%d %H:%M:%S")},
                                 ensure_ascii=False, indent=2))


# ───────── hc ─────────
def hc_target(pkg, post, steps):
    """hc 로 닿을 터미널 (글 쓴 터미널 → 같은 패키지의 claude-code 터미널), 없으면 (None, '')."""
    live = B.sessions()
    want = (post.get("session") or {}).get("hc")
    if want and any(t["address"] == want for t in live):
        return want, "글 쓴 세션"
    if want:
        steps.append(f"글 쓴 세션 {want} 꺼짐")
    same = [t for t in live if t.get("agent") == "claude-code" and B.norm(t.get("cwd", "")) == B.norm(pkg.base)]
    same.sort(key=lambda t: 0 if B.state_of(t) in ("done", "idle") else 1)
    if same:
        return same[0]["address"], "같은 패키지의 다른 세션"
    return None, ""


def hc_send(target, how, msg, steps):
    """hc send 뒤 작업 시작 확인. 보내지 못하면 None."""
    code, out, err = B.hc("send", target, msg, timeout=90)
    if code != 0:
        steps.append(f"알림 실패 ({target}): {err or out}")
        return None
    # 실제로 받아서 일을 시작했는지 확인 (Enter 는 자동으로 보내지 않음)
    state = ""
    for _ in range(8):
        time.sleep(1.5)
        g = B.hc_json("get", target)
        state = B.state_of(g)
        if state == "working":
            break
    ok = state == "working"
    steps.append("받은 세션이 작업 시작" if ok else f"알림은 넣었지만 작업 시작 확인 안 됨 (상태: {state or '알 수 없음'}) — 그 세션 화면 확인 필요")
    return {"ok": ok, "to": target, "how": how, "steps": steps}


def hc_launch(pkg, steps):
    name = f"board-{pkg.ascii}-{B.now('%H%M%S')}"
    code, out, err = B.hc("run", "--bg", "--name", name, "--cwd", str(pkg.base), "claude", *launch_args(),
                          timeout=60, env=launch_env())
    if code != 0:
        steps.append(f"새 세션 실행 실패: {err or out}")
        return None
    addr = None
    try:
        addr = json.loads(out).get("address")
    except Exception:
        m = re.search(r"\b(t[0-9a-z]+)\b", out)
        addr = m.group(1) if m else name
    steps.append(f"새 세션 {addr} 띄움 ({pkg.base})")
    B.hc("wait", addr, timeout=200)       # 준비(대기 상태)될 때까지
    return addr


# ───────── claude --bg ─────────
def request_line(pkg, post, ans_file):
    """백그라운드 세션에 줄 고정 영어 한 줄 (사용자 글 내용은 넣지 않음; 따옴표·% 없음)."""
    pid = post["id"]
    tool = (B.HERE / "board_post.py").as_posix()
    ans = Path(ans_file).resolve().as_posix()
    pf = B.post_file(pkg, pid).resolve().as_posix()
    return (f"Board answer for post {pid}: read the answer file {ans} and the post file {pf} and continue the work, "
            f"run python {tool} read {pid} after reading, and before you end your turn run python {tool} list "
            f"and handle any unread answer.")


def bg_name(pkg):
    return f"board-{re.sub(r'[^A-Za-z0-9-]', '-', pkg.ascii)}-{B.now('%H%M%S')}"


def claude_launch(claude, pkg, post, post_file, ans_file, resume, steps, confirm_s, poll_s, watch_s):
    """claude --bg 로 띄우고 확인. 띄우지 못하면 None (resume 이었으면 부른 쪽이 새 세션으로 넘어감)."""
    what = "이어 띄우기" if resume else "새 세션 띄우기"
    name = bg_name(pkg)
    args = ["--bg", "-n", name, *(["--resume", resume] if resume else []), "--settings", str(SETTINGS),
            *launch_args(), request_line(pkg, post, ans_file)]
    r = B.run(claude, args, cwd=pkg.base, env=launch_env(), timeout_s=LAUNCH_S)
    if r["why"]:
        steps.append(f"{what} 못 함: {r['why']}")
        return None
    if r["code"] != 0:
        why = r["err"] or r["out"] or f"exit {r['code']}"
        steps.append(f"{what} 실패: {why[:300]}")
        return None
    got = parse_launched(r["out"])
    if not got or got[1] != name:
        steps.append(f"{what} 출력을 알아보지 못함: {(r['out'].splitlines() or [''])[0][:200]}")
        return None
    bg_id = got[0]
    # 목록에 id·이름이 같은 행이 나올 때까지 (띄운 직후에는 조금 늦게 나올 수 있음)
    end = time.monotonic() + confirm_s
    row = None
    while True:
        row = row_of(list_rows(claude), bg_id)
        if row and row.get("name") == name:
            break
        row = None
        if time.monotonic() >= end:
            break
        time.sleep(poll_s)
    if not row:
        steps.append(f"{what}: {bg_id} 가 claude agents 에 보이지 않음")
        return None
    sid = row.get("sessionId") if B.is_uuid(row.get("sessionId")) else (resume or "")
    # backgrounded 줄은 세션 이름(패키지 ascii)을 담으므로 "copy" 는 그 밖의 줄에서만 찾음
    notes = "\n".join(l for l in r["out"].splitlines() if not re.match(r"^\s*backgrounded\s*·", l))
    copy = bool(resume) and ("copy" in notes.lower() or (B.is_uuid(row.get("sessionId")) and row["sessionId"].lower() != resume.lower()))
    write_record(post, post_file, bg_id, name, sid)
    steps.append(f"{'이어 띄운' if resume else '새로 띄운'} 세션 {name} ({pkg.base})")
    # 작업 시작 지켜보기: busy 면 됨, blocked 두 번 연속이면 권한 확인에서 멈춤
    end = time.monotonic() + watch_s
    stuck = 0
    ok = None
    while True:
        if busy(row) and not blocked(row):
            ok = True
            steps.append("띄운 세션이 작업 시작")
            break
        if blocked(row):
            stuck += 1
            if stuck >= 2:
                ok = False
                steps.append(BLOCKED_NOTE)
                break
        else:
            stuck = 0
        if (row or {}).get("state") == "done":
            ok = True
            steps.append("띄운 세션이 이미 차례를 끝냄")
            break
        if time.monotonic() >= end:
            ok = False
            steps.append(f"띄운 세션의 작업 시작 확인 안 됨 (상태: {(row or {}).get('status') or (row or {}).get('state') or '알 수 없음'}) — claude agents 에서 확인 필요")
            break
        time.sleep(poll_s)
        row = row_of(list_rows(claude), bg_id) or row
    if copy:
        steps.append(COPY_NOTE)
    return {"ok": ok, "to": name, "how": "이어 띄운 세션" if resume else "새로 띄운 세션", "steps": steps}


def stop_idle(claude, row, stop_s, poll_s, steps):
    """쉬고 있는 기록된 세션을 멈추고 사라지거나 done 이 될 때까지. 그 사이 바빠지면 그 행을 돌려줌."""
    bg_id = row["id"]
    again = row_of(list_rows(claude), bg_id)
    if again and (busy(again) or blocked(again)):
        return again
    if again and again.get("state") != "done":
        r = B.run(claude, ["stop", bg_id], env=launch_env(), timeout_s=LIST_S)
        if r["why"] or r["code"] != 0:
            steps.append(f"앞서 띄운 세션 {bg_id} 멈추기 실패: {r['why'] or r['err'] or r['out']}"[:300])
        end = time.monotonic() + stop_s
        while True:
            now = row_of(list_rows(claude), bg_id)
            if not now or now.get("state") == "done":
                break
            if time.monotonic() >= end:
                steps.append(f"앞서 띄운 세션 {bg_id} 가 {stop_s}초 안에 멈추지 않음")
                break
            time.sleep(poll_s)
    return None


def deliver(pkg, post, ans_file, *, confirm_s=15, poll_s=1.5, watch_s=8, stop_s=10):
    steps = []
    post_file = B.post_file(pkg, post["id"])   # 옛 폴더의 글이면 그 자리 (기록 키가 글 자리를 따름)
    hc_on = bool(B.CFG.get("hc")) and Path(B.CFG["hc"]).is_file()

    # 1) hc 터미널
    if hc_on:
        target, how = hc_target(pkg, post, steps)
        if target:
            res = hc_send(target, how, hc_message(pkg, post, ans_file), steps)
            if res:
                return res

    claude = find_claude()
    resume = None
    # 2) 이 글에 게시판이 띄운 세션
    rec = read_record(post_file)
    if rec and claude:
        rows = list_rows(claude)
        row = row_of(rows, rec["bgId"])
        if row and blocked(row):
            steps.append("앞서 띄운 세션이 " + BLOCKED_NOTE)
            return {"ok": False, "to": rec.get("name") or rec["bgId"], "how": "앞서 띄운 세션", "steps": steps}
        if row and not busy(row):
            now = stop_idle(claude, row, stop_s, poll_s, steps)
            if now:
                row = now
                if blocked(row):
                    steps.append("앞서 띄운 세션이 " + BLOCKED_NOTE)
                    return {"ok": False, "to": rec.get("name") or rec["bgId"], "how": "앞서 띄운 세션", "steps": steps}
        if row and busy(row):
            steps.append("그 세션이 끝날 때 새 답을 확인함")
            return {"ok": True, "to": rec.get("name") or rec["bgId"], "how": "이미 처리 중인 세션", "steps": steps}
        sid = (row or {}).get("sessionId")
        resume = sid if B.is_uuid(sid) else (rec.get("sessionId") if B.is_uuid(rec.get("sessionId")) else None)
    # 3) 글에 적힌 Claude 세션 (UUID 일 때만)
    elif B.is_uuid((post.get("session") or {}).get("claude")):
        resume = post["session"]["claude"]

    if resume and claude:
        res = claude_launch(claude, pkg, post, post_file, ans_file, resume, steps, confirm_s, poll_s, watch_s)
        if res:
            return res

    # 4) 새 세션
    if hc_on:
        addr = hc_launch(pkg, steps)
        if addr:
            return hc_send(addr, "새로 띄운 세션", hc_message(pkg, post, ans_file), steps) or \
                {"ok": False, "to": addr, "how": "새로 띄운 세션", "steps": steps}
    if not claude:
        steps.append("claude 를 찾지 못함 — 답 파일만 저장됨")
        return {"ok": False, "to": "", "how": "세션 없음", "steps": steps}
    res = claude_launch(claude, pkg, post, post_file, ans_file, None, steps, confirm_s, poll_s, watch_s)
    if res:
        return res
    steps.append("새 세션 띄우기 실패 — 답 파일만 저장됨")
    return {"ok": False, "to": "", "how": "세션 없음", "steps": steps}


def hc_message(pkg, post, ans_file):
    rel_ans = B.rel(pkg.root, ans_file)
    rel_post = B.rel(pkg.root, B.post_file(pkg, post["id"]))
    return clean(f"[게시판 답] {post.get('title', '')} — 오너 답이 왔습니다. "
                 f"답 파일 {pkg.root.as_posix()}/{rel_ans} 과 글 파일 {rel_post} 을 읽고 이어서 진행하세요. "
                 f"읽은 뒤 python {B.HERE.as_posix()}/board_post.py read {post['id']}")
