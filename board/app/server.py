"""AD 통합 게시판 서버 — http://127.0.0.1:8770  (파이썬 기본 기능만, 이 PC 안에서만 열림)

GET  /                 게시판 화면
GET  /api/posts        모든 패키지의 글 + 답 상태 + 켜진 세션
GET  /files/<n>/<경로>  저장소(roots[n]) 안 파일 읽기 전용
POST /api/reveal       저장소 안 파일 위치를 탐색기로 열기 (파일 선택된 채로)
POST /api/answer       답·첨부 저장 → 글 쓴 세션에 알림 (꺼져 있으면 같은 패키지 세션 → 새 세션)
"""
import base64
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import boardlib as B

LOCK = threading.Lock()
LOG = B.HOME / "server.log"


def log(msg):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{B.now('%Y-%m-%d %H:%M:%S')} {msg}\n")


# ───────── 답 저장 ─────────
SAFE = re.compile(r"[^0-9A-Za-z가-힣._-]+")
DEVICES = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
NAME_MAX = 120


def safe_name(raw, default="첨부.png"):
    """첨부 이름 정리: 마지막 부분만, 허용 문자만, 끝의 점·공백 없음, 120자, 장치 이름 피함."""
    name = re.split(r"[\\/]", str(raw or ""))[-1]
    name = SAFE.sub("_", name).rstrip(". ")
    if not name:                          # 빈 이름, ".", ".." 는 여기서 비게 됨
        name = default
    stem, ext = os.path.splitext(name)
    if len(ext) > 20:                     # 확장자가 지나치게 길면 이름의 일부로 본다
        stem, ext = name, ""
    if len(name) > NAME_MAX:
        name = (stem[:NAME_MAX - len(ext)].rstrip(". ") or "첨부") + ext
    if name.split(".")[0].upper() in DEVICES:
        name = "_" + name
    return name


def inside(folder, path):
    """path 가 resolve 뒤에도 folder 바로 아래인지."""
    return Path(path).resolve().parent == Path(folder).resolve()


def write_new(folder, name, data):
    """같은 이름(대소문자 무시)이 있으면 _2, _3 … 을 붙이고, 덮어쓰지 않는다."""
    stem, ext = os.path.splitext(name)
    n = 1
    while True:
        cand = name if n == 1 else f"{stem}_{n}{ext}"
        n += 1
        taken = {p.name.lower() for p in folder.iterdir()}
        if cand.lower() in taken:
            continue
        f = folder / cand
        if not inside(folder, f):
            raise ValueError(f"첨부 폴더 밖 경로: {cand}")
        try:
            with open(f, "xb") as o:
                o.write(data)
            return f
        except FileExistsError:
            continue


def save_answer(pkg, post, body):
    pid = post["id"]
    pkg.answers.mkdir(parents=True, exist_ok=True)
    n = len(B.answer_files(pkg, pid)) + 1
    stem = f"{pid}_답" if n == 1 else f"{pid}_답_{n}"
    att_dir = pkg.answers / (f"{pid}_첨부" if n == 1 else f"{pid}_{n}_첨부")
    if not inside(pkg.answers, pkg.answers / f"{stem}.md") or not inside(pkg.answers, att_dir):
        raise ValueError(f"글번호가 답 폴더 밖을 가리킴: {pid}")
    saved = []
    for a in body.get("attachments", []):
        att_dir.mkdir(parents=True, exist_ok=True)
        f = write_new(att_dir, safe_name(a.get("name")), base64.b64decode(a["data"]))
        saved.append((a.get("slot", ""), B.rel(pkg.root, f)))
    lines = [f"# 게시판 답 — {post.get('title', '')}", "",
             f"- 글번호: {pid}",
             f"- 글: {B.rel(pkg.root, pkg.posts / (pid + '.json'))}",
             f"- 답한 시각: {B.now()} 오너",
             "- 보낸 곳: (보내는 중)",
             "- 읽음:", "", "## 답", "", body.get("text", "").strip(), ""]
    if saved:
        lines += ["## 첨부 파일", ""] + [f"- {s.upper() if s else ''} `{p}`" for s, p in saved] + [""]
    f = pkg.answers / f"{stem}.md"
    f.write_text("\n".join(lines), encoding="utf-8")
    return f


# ───────── 세션에 알림 ─────────
def clean(s):
    return re.sub(r"[\"'`\r\n]+", " ", s).strip()


def notify(pkg, post, ans_file):
    rel_ans = B.rel(pkg.root, ans_file)
    rel_post = B.rel(pkg.root, pkg.posts / (post["id"] + ".json"))
    msg = clean(f"[게시판 답] {post.get('title', '')} — 오너 답이 왔습니다. "
                f"답 파일 {pkg.root.as_posix()}/{rel_ans} 과 글 파일 {rel_post} 을 읽고 이어서 진행하세요. "
                f"읽은 뒤 python {B.HERE.as_posix()}/board_post.py read {post['id']}")
    live = B.sessions()
    want = (post.get("session") or {}).get("hc")
    steps = []

    target, how = None, ""
    if want and any(t["address"] == want for t in live):
        target, how = want, "글 쓴 세션"
    else:
        if want:
            steps.append(f"글 쓴 세션 {want} 꺼짐")
        same = [t for t in live if t.get("agent") == "claude-code" and B.norm(t.get("cwd", "")) == B.norm(pkg.base)]
        same.sort(key=lambda t: 0 if B.state_of(t) in ("done", "idle") else 1)
        if same:
            target, how = same[0]["address"], "같은 패키지의 다른 세션"
        else:
            target, how = launch(pkg, steps), "새로 띄운 세션"
    if not target:
        return {"ok": False, "to": "", "how": "세션 없음", "steps": steps + ["새 세션 띄우기 실패 — 답 파일만 저장됨"]}

    code, out, err = B.hc("send", target, msg, timeout=90)
    if code != 0:
        return {"ok": False, "to": target, "how": how, "steps": steps + [f"알림 실패: {err or out}"]}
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


def launch(pkg, steps):
    name = f"board-{pkg.ascii}-{B.now('%H%M%S')}"
    code, out, err = B.hc("run", "--bg", "--name", name, "--cwd", str(pkg.base), *B.CFG.get("launch", []), timeout=60)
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


# ───────── HTTP ─────────
MAX_BODY = 100 * 1024 * 1024   # 첨부를 base64 로 한 번에 받으므로 넉넉히; 다른 출처는 아래 검사가 먼저 막음


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")   # 모든 응답에 한 곳에서
        # 다른 사이트가 게시판을 iframe 에 넣어 누르게 하지 못하도록
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        super().end_headers()

    def refused(self, method, path):
        """다른 웹페이지가 브라우저를 거쳐 보낸 요청이면 거절 이유, 아니면 None."""
        port = self.server.server_address[1]
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            return "이 PC 의 게시판 주소로 온 요청이 아님"
        site = self.headers.get("Sec-Fetch-Site")
        if site is not None and site.strip().lower() not in ("same-origin", "none"):
            # 파일로 연 board.html 이 쓰는 두 가지만 예외: 서버 확인 스크립트와 게시판으로 이동
            # 이동은 창 전체로 여는 것만 (iframe 안으로 여는 것은 아님)
            dest = (self.headers.get("Sec-Fetch-Dest") or "document").strip().lower()
            navigate = (self.headers.get("Sec-Fetch-Mode") or "").strip().lower() == "navigate" and dest == "document"
            if not (method == "GET" and (path == "/ping.js" or (path == "/" and navigate))):
                return "다른 사이트에서 온 요청"
        if method == "POST":
            origin = self.headers.get("Origin")
            if origin is not None and origin.strip().lower() not in (f"http://127.0.0.1:{port}", f"http://localhost:{port}"):
                return "다른 출처에서 온 요청"
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":
                return "JSON 요청만 받음"
        return None

    def send_json(self, obj, code=200):
        b = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def send_file(self, path, ctype=None):
        b = Path(path).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype or mimetypes.guess_type(str(path))[0] or "application/octet-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        try:
            u = urllib.parse.urlparse(self.path)
            path = urllib.parse.unquote(u.path)
            why = self.refused("GET", u.path)
            if why:
                return self.send_json({"error": why}, 403)
            if path in ("/", "/index.html"):
                return self.send_file(B.HERE / "board.html", "text/html; charset=utf-8")
            if path == "/ping.js":   # board.html 을 파일로 열었을 때 서버가 켜져 있는지 확인용
                b = b"window.BOARD_UP = 1;"
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                return self.wfile.write(b)
            if path == "/api/posts":
                live = B.sessions()
                return self.send_json({
                    "now": B.now(),
                    "packages": [p.label for p in B.packages()],
                    "posts": B.load_posts(),
                    "sessions": [{"address": t["address"], "agent": t.get("agent"), "cwd": t.get("cwd"),
                                  "state": B.state_of(t)} for t in live]})
            if path.startswith("/files/"):
                _, _, idx, rest = path.split("/", 3)
                root = Path(B.CFG["roots"][int(idx)]["path"]).resolve()
                f = (root / rest).resolve()
                if root not in f.parents or not f.is_file():
                    return self.send_json({"error": "없는 파일"}, 404)
                return self.send_file(f)
            self.send_json({"error": "없는 주소"}, 404)
        except Exception as e:
            log("GET 오류 " + traceback.format_exc())
            self.send_json({"error": str(e)}, 500)

    def reveal(self, body):
        """탐색기를 열고 그 파일을 선택해 둔다. 저장소(roots) 안 경로만 허용."""
        root = Path(B.CFG["roots"][int(body.get("root") or 0)]["path"]).resolve()
        f = (root / str(body["path"]).replace("\\", "/")).resolve()
        if root not in f.parents or not f.exists():
            return self.send_json({"ok": False, "error": "없는 파일"}, 404)
        subprocess.Popen(["explorer", "/select,", str(f)])
        log(f"위치 열기 {f}")
        return self.send_json({"ok": True})

    def do_POST(self):
        try:
            why = self.refused("POST", urllib.parse.urlparse(self.path).path)
            if why:
                return self.send_json({"error": why}, 403)
            if self.path not in ("/api/answer", "/api/reveal"):
                return self.send_json({"error": "없는 주소"}, 404)
            cl = (self.headers.get("Content-Length") or "").strip()
            if not re.fullmatch(r"[0-9]+", cl):
                return self.send_json({"error": "본문 길이(Content-Length)가 없음"}, 411)
            n = int(cl)
            if n > MAX_BODY:   # 읽기 전에 거절
                return self.send_json({"error": f"요청이 너무 큼 (최대 {MAX_BODY // (1024 * 1024)} MB)"}, 413)
            body = json.loads(self.rfile.read(n).decode("utf-8"))
            if self.path == "/api/reveal":
                return self.reveal(body)
            with LOCK:
                pkg, _, post = B.find_post(body["id"])
                if not post:
                    return self.send_json({"ok": False, "error": "글을 찾지 못함"}, 404)
                ans = save_answer(pkg, post, body)
            res = notify(pkg, post, ans)
            B.set_header(ans, "보낸 곳", f"{res.get('to') or '없음'} ({res['how']}) {B.now()}")
            res["saved"] = B.rel(pkg.root, ans)
            log(f"답 {post['id']} → {res}")
            self.send_json(res)
        except Exception as e:
            log("POST 오류 " + traceback.format_exc())
            self.send_json({"ok": False, "error": str(e)}, 500)


def main():
    port = int(B.CFG.get("port", 8770))
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    log(f"서버 시작 http://127.0.0.1:{port}")
    if sys.stdout:  # pythonw(창 없음)에는 stdout 이 없음
        print(f"게시판: http://127.0.0.1:{port}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
