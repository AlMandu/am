"""게시판 공용 — 설정, 패키지 찾기, 글·답 파일 읽기, hc(Herdr) 호출.

글  : <패키지>/Board/post/<글번호>.json        (공통 글: <루트>/<common>/post/)
답  : <패키지>/Board/answer/<글번호>_answer.md (+ <글번호>_attachments/; 둘째부터 _answer_<n>.md, <글번호>_<n>_attachments/)
옛 폴더 <패키지>/피드백/Board/글, 답 (공통은 <루트>/<common>/글, 답) 은 읽기만 한다 — 그 글·답도 보이고 답할 수 있지만
새 글·답은 늘 새 폴더에 쓴다.
"""
import contextlib
import datetime
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

if os.name == "nt":
    import msvcrt
else:
    import fcntl

HERE = Path(__file__).resolve().parent
HOME = HERE.parent                       # 설정·기록 폴더 (<board>, 앱 폴더의 부모)
CFG = json.loads((HOME / "board.json").read_text(encoding="utf-8"))
COMMON = "공통"
# 옛 글·답 폴더 이름 — 읽기만 하고 새로 만들거나 쓰지 않는다
OLD_POSTS = "글"
OLD_ANSWERS = "답"


def now(fmt="%Y-%m-%d %H:%M"):
    return datetime.datetime.now().strftime(fmt)


def norm(p):
    return os.path.normcase(os.path.normpath(str(p)))


UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def is_uuid(s):
    """Claude 세션 id 모양인지 (글 파일은 누구나 고칠 수 있으므로 실행 인자로 쓰기 전에 확인)."""
    return isinstance(s, str) and bool(UUID.match(s))


def _key(path):
    return hashlib.sha1(norm(Path(path).resolve()).encode("utf-8")).hexdigest()[:16]


def post_key(f):
    """글 파일마다의 고정 키 — 정규화한 절대 경로의 sha1 앞 16자 (roots 순서가 바뀌어도 그대로)."""
    return _key(f)


# ───────── 머리말 잠금·원자적 쓰기 ─────────
@contextlib.contextmanager
def header_lock(path, wait_s=10, step_s=0.1):
    """파일 하나의 머리말 고침을 한 번에 하나만. <board>/locks/ 의 고정 잠금 파일에 OS 잠금을 건다
    (프로세스가 죽으면 OS 가 풀어 줌). wait_s 안에 못 잡으면 TimeoutError."""
    d = HOME / "locks"
    d.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(d / f"{_key(path)}.lock"), os.O_RDWR | os.O_CREAT, 0o644)
    try:
        end = time.monotonic() + wait_s
        while True:
            try:
                if os.name == "nt":
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= end:
                    raise TimeoutError(f"머리말 잠금을 {wait_s}초 안에 잡지 못함: {path}")
                time.sleep(step_s)
        try:
            yield
        finally:
            if os.name == "nt":
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def write_atomic(path, text, tries=10, step_s=0.1):
    """같은 폴더의 임시 파일에 쓰고 바꿔 넣는다. Windows 에서 누가 잠깐 읽고 있으면 PermissionError 라 몇 번 다시."""
    path = Path(path)
    fd, tmp = tempfile.mkstemp(prefix=".board-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:   # 줄 끝은 Path.write_text 와 같게
            f.write(text)
        for i in range(tries):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if i == tries - 1:
                    raise
                time.sleep(step_s)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ───────── 패키지 ─────────
class Pkg:
    def __init__(self, label, root_idx, root, base, data, old):
        self.label = label          # 탭 이름 (무기, 배경 …)
        self.root_idx = root_idx    # board.json roots 의 번호
        self.root = Path(root)      # 저장소 루트 (이미지 경로 기준)
        self.base = Path(base)      # 세션이 도는 폴더 (패키지 폴더 / 공통은 루트)
        self.data = Path(data)      # 새 글·답 폴더의 부모 (<패키지>/Board 또는 <루트>/<common>)
        self.old = Path(old)        # 옛 글·답 폴더의 부모 (<패키지>/피드백/Board, 공통은 data 와 같음)

    @property
    def posts(self):
        return self.data / "post"

    @property
    def answers(self):
        return self.data / "answer"

    @property
    def post_dirs(self):
        """글을 찾는 폴더 — 새 폴더 먼저, 옛 폴더는 읽기만."""
        return [self.posts, self.old / OLD_POSTS]

    @property
    def answer_dirs(self):
        """답을 찾는 폴더 — 새 폴더 먼저, 옛 폴더는 읽기만."""
        return [self.answers, self.old / OLD_ANSWERS]

    @property
    def ascii(self):
        return CFG.get("ascii", {}).get(self.label, "pkg")


def packages():
    out = []
    for i, r in enumerate(CFG["roots"]):
        root = Path(r["path"])
        common = root / r.get("common", "Board")
        out.append(Pkg(COMMON, i, root, root, common, common))
        pre = r.get("packages", "AD_Codex_")
        for d in sorted(root.iterdir()):
            if d.is_dir() and d.name.startswith(pre):
                name = d.name[len(pre):]
                label = CFG.get("labels", {}).get(name, name)
                out.append(Pkg(label, i, root, d, d / "Board", d / "피드백" / "Board"))
    order = CFG.get("order", [])
    out.sort(key=lambda p: (order.index(p.label) if p.label in order else len(order), p.label))
    return out


def pkg_by_label(label):
    for p in packages():
        if p.label == label:
            return p
    return None


def pkg_for_cwd(cwd):
    """폴더 안에서 도는 세션이 어느 패키지인지 (가장 깊게 맞는 것)."""
    c = norm(cwd)
    best = None
    for p in packages():
        b = norm(p.base)
        if c == b or c.startswith(b + os.sep):
            if best is None or len(b) > len(norm(best.base)):
                best = p
    return best


# ───────── 글·답 ─────────
def post_files(pkg):
    """두 글 폴더의 글 파일 — 같은 글번호는 새 폴더 것 하나만, 글번호 순."""
    seen = {}
    for d in pkg.post_dirs:
        if not d.is_dir():
            continue
        for f in d.glob("*.json"):
            seen.setdefault(f.stem, f)
    return [seen[k] for k in sorted(seen)]


def load_posts():
    res = []
    for p in packages():
        for f in post_files(p):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except Exception as e:  # 깨진 글은 목록에 오류로 표시
                d = {"id": f.stem, "kind": "결과", "title": f"(글 파일 읽기 실패) {f.name}", "summary": str(e), "time": ""}
            d["pkg"] = p.label
            d["_root"] = p.root_idx
            d["_file"] = rel(p.root, f)
            d["answers"] = answer_infos(p, d.get("id", f.stem))
            res.append(d)
    return res


def _valid_pid(pid):
    # 글번호는 글 폴더 안의 파일 이름일 뿐 경로로 잇지 않는다
    return bool(pid) and pid not in (".", "..") and not re.search(r"[\\/:\x00-\x1f]", pid)


def _existing_post(pkg, pid):
    """pkg 의 글 폴더(새 폴더 먼저)에서 글번호 pid 의 글 파일, 없으면 None. find_post 와 post_file 이 같이 쓴다."""
    if not _valid_pid(pid):
        return None
    for d in pkg.post_dirs:
        f = d / f"{pid}.json"
        if f.resolve().parent == d.resolve() and f.is_file():
            return f
    return None


def find_post(pid):
    pid = str(pid or "")
    if not _valid_pid(pid):
        return None, None, None
    for p in packages():
        f = _existing_post(p, pid)
        if f:
            return p, f, json.loads(f.read_text(encoding="utf-8"))
    return None, None, None


def post_file(pkg, pid):
    """글 파일 경로 — 있는 곳(새 폴더 먼저, 옛 폴더), 없으면 새 폴더 자리. 기록·잠금 키와 답 머리말이 이 경로를 쓴다."""
    pid = str(pid or "")
    return _existing_post(pkg, pid) or pkg.posts / f"{pid}.json"


ANS_RE = re.compile(r"^(?P<id>.+?)_(?:답|answer)(?:_(?P<n>\d+))?\.md$")


def _answers_numbered(pkg, pid):
    fs = []
    for d in pkg.answer_dirs:
        if not d.is_dir():
            continue
        for f in d.glob(f"{pid}_*.md"):
            m = ANS_RE.match(f.name)
            if m and m.group("id") == pid:
                fs.append((int(m.group("n") or 1), f))
    return sorted(fs)


def answer_files(pkg, pid):
    """두 답 폴더(새·옛)의 답 파일 — (번호, 경로) 순."""
    return [f for _, f in _answers_numbered(pkg, pid)]


def next_answer_n(pkg, pid):
    """다음 답 번호 — 두 답 폴더의 가장 큰 번호 + 1 (없으면 1)."""
    fs = _answers_numbered(pkg, pid)
    return max(n for n, _ in fs) + 1 if fs else 1


def header_value(text, key):
    m = re.search(rf"^- {re.escape(key)}:[ \t]*(.*)$", text, re.M)
    return m.group(1).strip() if m else ""


def set_header(path, key, value):
    """머리말 한 줄 고침 — 서버와 세션(board_post.py read)이 같은 답 파일을 동시에 고치므로 잠금 안에서 원자적으로."""
    line = f"- {key}: " + re.sub(r"[\r\n]+", " ", str(value))
    with header_lock(path):
        t = Path(path).read_text(encoding="utf-8")
        # 값에 \ 가 들어 있어도 그대로 (치환 문자열로 해석하지 않음)
        t2, n = re.subn(rf"^- {re.escape(key)}:.*$", lambda _m: line, t, count=1, flags=re.M)
        if n:
            write_atomic(path, t2)


def answer_infos(pkg, pid):
    out = []
    for f in answer_files(pkg, pid):
        t = f.read_text(encoding="utf-8")
        out.append({"file": rel(pkg.root, f), "time": header_value(t, "답한 시각"),
                    "sent": header_value(t, "보낸 곳"), "read": header_value(t, "읽음"), "text": t})
    return out


def rel(root, path):
    return Path(path).resolve().relative_to(Path(root).resolve()).as_posix()


# ───────── 실행기 ─────────
def needs_cmd(exe):
    """Windows 의 .cmd/.bat 은 cmd.exe 를 거쳐야 돎."""
    return os.name == "nt" and Path(str(exe)).suffix.lower() in (".cmd", ".bat")


def cmd_refusal(args):
    """cmd.exe 가 그대로 넘기지 못하는 인자면 그 까닭, 아니면 None."""
    for a in args:
        if "%" in a or '"' in a or "\r" in a or "\n" in a:
            return f'cmd.exe 를 지날 수 없는 글자(% " 줄바꿈)가 든 인자: {a[:80]}'
        if a.endswith("\\"):
            return f"\\ 로 끝나는 인자는 cmd.exe 를 지날 수 없음: {a[:80]}"
    return None


def run(exe, args, cwd=None, env=None, timeout_s=30):
    """프로그램 하나를 돌려 {code, out, err, why}. 출력은 파이프가 아니라 임시 파일로 받고 프로세스 끝만 기다린다
    (띄운 백그라운드 세션이 파이프를 물고 있어도 멈추지 않게). why 는 돌리지 못한 까닭(거절·없음·시간 초과)."""
    args = [str(a) for a in args]
    if needs_cmd(exe):
        why = cmd_refusal([str(exe), *args])
        if why:
            return {"code": None, "out": "", "err": "", "why": why}
        line = " ".join(f'"{a}"' for a in [str(exe), *args])
        cmd = f'"{os.environ.get("COMSPEC", "cmd.exe")}" /d /v:off /s /c "{line}"'
    else:
        cmd = [str(exe), *args]
    with tempfile.TemporaryFile() as o, tempfile.TemporaryFile() as e:
        try:
            p = subprocess.Popen(cmd, cwd=None if cwd is None else str(cwd), env=env,
                                 stdin=subprocess.DEVNULL, stdout=o, stderr=e,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except OSError as x:
            return {"code": None, "out": "", "err": "", "why": f"실행 못 함: {x}"}
        why = None
        try:
            code = p.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            p.kill()
            code = p.wait()
            why = f"{timeout_s}초 안에 끝나지 않음"
        o.seek(0)
        e.seek(0)
        out = o.read().decode("utf-8", errors="replace").strip()
        err = e.read().decode("utf-8", errors="replace").strip()
    return {"code": code, "out": out, "err": err, "why": why}


# ───────── hc (Herdr) ─────────
def hc(*args, timeout=30, env=None):
    if not CFG.get("hc"):                # hc 는 설정에 있을 때만 씀
        return 1, "", "hc 설정 없음"
    r = run(CFG["hc"], args, env=env, timeout_s=timeout)
    if r["why"]:
        return 1, r["out"], r["why"]
    return r["code"], r["out"], r["err"]


def hc_json(*args, timeout=30):
    code, out, err = hc(*args, timeout=timeout)
    try:
        return json.loads(out)
    except Exception:
        return {"_error": err or out, "_code": code}


def state_of(t):
    """hc ls 는 status 가 글자("done"), hc get 은 {"state": …} — 둘 다 받음."""
    st = (t or {}).get("status")
    return st.get("state", "") if isinstance(st, dict) else (st or "")


def sessions():
    d = hc_json("ls")
    return [t for t in d.get("terminals", []) if t.get("state") == "live"] if isinstance(d, dict) else []
