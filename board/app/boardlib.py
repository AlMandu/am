"""게시판 공용 — 설정, 패키지 찾기, 글·답 파일 읽기, hc(Herdr) 호출.

글  : <패키지>/피드백/Board/글/<글번호>.json   (공통 글: <루트>/Board/글/)
답  : <패키지>/피드백/Board/답/<글번호>_답.md  (+ <글번호>_첨부/)
"""
import datetime
import json
import os
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOME = HERE.parent                       # 설정·기록 폴더 (<board>, 앱 폴더의 부모)
CFG = json.loads((HOME / "board.json").read_text(encoding="utf-8"))
COMMON = "공통"


def now(fmt="%Y-%m-%d %H:%M"):
    return datetime.datetime.now().strftime(fmt)


def norm(p):
    return os.path.normcase(os.path.normpath(str(p)))


# ───────── 패키지 ─────────
class Pkg:
    def __init__(self, label, root_idx, root, base, data):
        self.label = label          # 탭 이름 (무기, 배경 …)
        self.root_idx = root_idx    # board.json roots 의 번호
        self.root = Path(root)      # 저장소 루트 (이미지 경로 기준)
        self.base = Path(base)      # 세션이 도는 폴더 (패키지 폴더 / 공통은 루트)
        self.data = Path(data)      # 글·답 폴더의 부모 (…/피드백/Board 또는 …/Board)

    @property
    def posts(self):
        return self.data / "글"

    @property
    def answers(self):
        return self.data / "답"

    @property
    def ascii(self):
        return CFG.get("ascii", {}).get(self.label, "pkg")


def packages():
    out = []
    for i, r in enumerate(CFG["roots"]):
        root = Path(r["path"])
        out.append(Pkg(COMMON, i, root, root, root / r.get("common", "Board")))
        pre = r.get("packages", "AD_Codex_")
        for d in sorted(root.iterdir()):
            if d.is_dir() and d.name.startswith(pre):
                name = d.name[len(pre):]
                label = CFG.get("labels", {}).get(name, name)
                out.append(Pkg(label, i, root, d, d / "피드백" / "Board"))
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
def load_posts():
    res = []
    for p in packages():
        if not p.posts.is_dir():
            continue
        for f in sorted(p.posts.glob("*.json")):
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


def find_post(pid):
    pid = str(pid or "")
    # 글번호는 글 폴더 안의 파일 이름일 뿐 경로로 잇지 않는다
    if not pid or pid in (".", "..") or re.search(r"[\\/:\x00-\x1f]", pid):
        return None, None, None
    for p in packages():
        f = p.posts / f"{pid}.json"
        if f.resolve().parent == p.posts.resolve() and f.is_file():
            return p, f, json.loads(f.read_text(encoding="utf-8"))
    return None, None, None


ANS_RE = re.compile(r"^(?P<id>.+?)_답(?:_(?P<n>\d+))?\.md$")


def answer_files(pkg, pid):
    if not pkg.answers.is_dir():
        return []
    fs = []
    for f in pkg.answers.glob(f"{pid}_답*.md"):
        m = ANS_RE.match(f.name)
        if m and m.group("id") == pid:
            fs.append((int(m.group("n") or 1), f))
    return [f for _, f in sorted(fs)]


def header_value(text, key):
    m = re.search(rf"^- {re.escape(key)}:[ \t]*(.*)$", text, re.M)
    return m.group(1).strip() if m else ""


def set_header(path, key, value):
    t = Path(path).read_text(encoding="utf-8")
    t2, n = re.subn(rf"^- {re.escape(key)}:.*$", f"- {key}: {value}", t, count=1, flags=re.M)
    if n:
        Path(path).write_text(t2, encoding="utf-8")


def answer_infos(pkg, pid):
    out = []
    for f in answer_files(pkg, pid):
        t = f.read_text(encoding="utf-8")
        out.append({"file": rel(pkg.root, f), "time": header_value(t, "답한 시각"),
                    "sent": header_value(t, "보낸 곳"), "read": header_value(t, "읽음"), "text": t})
    return out


def rel(root, path):
    return Path(path).resolve().relative_to(Path(root).resolve()).as_posix()


# ───────── hc (Herdr) ─────────
def hc(*args, timeout=30):
    if not CFG.get("hc"):                # hc 는 설정에 있을 때만 씀
        return 1, "", "hc 설정 없음"
    r = subprocess.run([CFG["hc"], *args], capture_output=True, timeout=timeout,
                       encoding="utf-8", errors="replace",
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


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
