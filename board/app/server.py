"""AD 통합 게시판 서버 — http://127.0.0.1:8770  (파이썬 기본 기능만, 이 PC 안에서만 열림)

GET  /                 게시판 화면
GET  /api/posts        모든 패키지의 글 + 답 상태 + 켜진 세션
GET  /files/<n>/<경로>  저장소(roots[n]) 안 파일 읽기 전용
POST /api/reveal       저장소 안 파일 위치를 탐색기로 열기 (파일 선택된 채로)
POST /api/answer       답·첨부 저장 → 세션에 알림 (deliver.py: hc 터미널 → 글 쓴 Claude 세션 이어 띄우기 → 새 세션)
GET  /api/info         앱 폴더·버전·pid·포트 (같은 출처만; 설치 스크립트가 켜진 서버를 알아봄)
POST /api/stop         전달 중인 답을 기다린 뒤 서버를 끔 (같은 출처 JSON 만)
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
import deliver as D

LOCK = threading.Lock()
POST_LOCKS = {}                       # 글 키 → 그 글의 답 저장·전달을 하나씩 (사전은 LOCK 으로 보호)
REQUEST = re.compile(r"[A-Za-z0-9-]{8,64}")
LOG = B.HOME / "server.log"
PID_FILE = B.HOME / "server.pid"
STOP_WAIT_S = 90                      # 끄기 요청 뒤 전달 중인 답을 기다리는 최대 시간
STOPPING = threading.Event()
ACTIVE = 0                            # 전달 중인 답 수 (LOCK 으로 보호)
SERVER = None


def log(msg):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{B.now('%Y-%m-%d %H:%M:%S')} {msg}\n")


# ───────── 답 저장 ─────────
SAFE = re.compile(r"[^0-9A-Za-z._-]+")
DEVICES = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
NAME_MAX = 120


def safe_name(raw, default="attachment.png"):
    """첨부 이름 정리: 마지막 부분만, 영문·숫자·._- 만, 끝의 점·공백 없음, 120자, 장치 이름 피함."""
    name = re.split(r"[\\/]", str(raw or ""))[-1]
    name = SAFE.sub("_", name).rstrip(". ")
    if not name:                          # 빈 이름, ".", ".." 는 여기서 비게 됨
        name = default
    stem, ext = os.path.splitext(name)
    if not re.search(r"[0-9A-Za-z]", stem):   # 한글뿐인 이름처럼 줄기에 영문·숫자가 없으면
        name = "attachment" + ext if ext else default
        stem, ext = os.path.splitext(name)
    if len(ext) > 20:                     # 확장자가 지나치게 길면 이름의 일부로 본다
        stem, ext = name, ""
    if len(name) > NAME_MAX:
        name = (stem[:NAME_MAX - len(ext)].rstrip(". ") or "attachment") + ext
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


def save_answer(pkg, post, body, rid=None):
    pid = post["id"]
    pkg.answers.mkdir(parents=True, exist_ok=True)
    n = B.next_answer_n(pkg, pid)          # 옛 답 폴더의 답까지 세어 번호가 겹치지 않게
    stem = f"{pid}_answer" if n == 1 else f"{pid}_answer_{n}"
    att_dir = pkg.answers / (f"{pid}_attachments" if n == 1 else f"{pid}_{n}_attachments")
    if not inside(pkg.answers, pkg.answers / f"{stem}.md") or not inside(pkg.answers, att_dir):
        raise ValueError(f"글번호가 답 폴더 밖을 가리킴: {pid}")
    saved = []
    for a in body.get("attachments", []):
        att_dir.mkdir(parents=True, exist_ok=True)
        f = write_new(att_dir, safe_name(a.get("name")), base64.b64decode(a["data"]))
        saved.append((a.get("slot", ""), B.rel(pkg.root, f)))
    lines = [f"# 게시판 답 — {post.get('title', '')}", "",
             f"- 글번호: {pid}",
             f"- 글: {B.rel(pkg.root, B.post_file(pkg, pid))}",
             f"- 답한 시각: {B.now()} 오너",
             *([f"- 요청: {rid}"] if rid else []),
             "- 보낸 곳: (보내는 중)",
             "- 읽음:", "", "## 답", "", body.get("text", "").strip(), ""]
    if saved:
        lines += ["## 첨부 파일", ""] + [f"- {s.upper() if s else ''} `{p}`" for s, p in saved] + [""]
    f = pkg.answers / f"{stem}.md"
    f.write_text("\n".join(lines), encoding="utf-8")
    return f


def earlier_answer(pkg, post, rid):
    """같은 요청 id 로 이미 저장된 답이면 그 답의 결과, 아니면 None. 머리말(## 답 앞)에서만 찾는다."""
    for f in B.answer_files(pkg, post["id"]):
        head = re.split(r"^## 답\s*$", f.read_text(encoding="utf-8"), maxsplit=1, flags=re.M)[0]
        if B.header_value(head, "요청") != rid:
            continue
        sent = B.header_value(head, "보낸 곳")
        res = {"to": "", "how": "이미 받은 요청", "saved": B.rel(pkg.root, f)}
        if sent.startswith("완료 ·"):
            return {**res, "ok": True, "to": sent[len("완료 ·"):].strip(), "steps": [f"같은 요청이 이미 처리됨: {sent}"]}
        if sent.startswith("실패 ·"):
            return {**res, "ok": False, "steps": [f"같은 요청이 이미 처리됨: {sent}"]}
        return {**res, "ok": False, "steps": ["앞서 보낸 처리가 끝나지 않음 — 확인 필요"]}
    return None


def post_lock(post_file):
    key = B.post_key(post_file)
    with LOCK:
        return POST_LOCKS.setdefault(key, threading.Lock())


def answer(body):
    """답 저장과 전달 — 같은 글은 하나씩. 같은 요청 id 가 다시 오면 저장·전달 없이 앞 결과를 돌려줌."""
    rid = body.get("request")
    _, f, post = B.find_post(body.get("id"))
    if not post:
        return {"ok": False, "error": "글을 찾지 못함"}, 404
    with post_lock(f):
        pkg, _, post = B.find_post(body.get("id"))
        if not post:
            return {"ok": False, "error": "글을 찾지 못함"}, 404
        if rid:
            prev = earlier_answer(pkg, post, rid)
            if prev:
                log(f"답 {post['id']} 같은 요청 {rid} → {prev}")
                return prev, 200
        ans = save_answer(pkg, post, body, rid)
        try:
            res = D.deliver(pkg, post, ans)
        except Exception as e:
            log("전달 오류 " + traceback.format_exc())
            res = {"ok": False, "to": "", "how": "전달 오류", "steps": [f"전달 중 오류: {e}"]}
        if res["ok"]:
            sent = f"완료 · {res.get('to') or '없음'} ({res['how']}) {B.now()}"
        else:
            sent = f"실패 · {(res.get('steps') or [res['how']])[-1]} {B.now()}"
        B.set_header(ans, "보낸 곳", sent)
        res["saved"] = B.rel(pkg.root, ans)
        log(f"답 {post['id']} → {res}")
        return res, 200


def tracked_answer(body):
    """answer() 를 전달 중 답 수에 넣어 부름. 꺼지는 중이면 받지 않는다 (확인과 셈은 한 잠금 안에서)."""
    global ACTIVE
    with LOCK:
        if STOPPING.is_set():
            return {"ok": False, "error": "서버가 꺼지는 중"}, 503
        ACTIVE += 1
    try:
        return answer(body)
    finally:
        with LOCK:
            ACTIVE -= 1


def info():
    """설치 스크립트가 이 서버를 알아보는 값: 앱 폴더, 설치 버전, pid, 포트."""
    version = None
    try:
        version = json.loads((B.HERE / "install.json").read_text(encoding="utf-8")).get("version")
    except Exception:
        pass
    return {"app": str(B.HERE), "version": version, "pid": os.getpid(), "port": SERVER.server_address[1] if SERVER else None}


def stop_later(wait_s=STOP_WAIT_S):
    """전달 중인 답이 끝나거나 wait_s 가 지나면 서버를 끈다. 처리기 스레드에서 shutdown 을 바로 부르면 멈추므로 새 스레드에서."""
    def run():
        end = time.monotonic() + wait_s
        while time.monotonic() < end:
            with LOCK:
                if ACTIVE == 0:
                    break
            time.sleep(0.2)
        log("서버 끄기 요청 처리")
        SERVER.shutdown()
    threading.Thread(target=run, daemon=True).start()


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
            if path == "/api/info":
                return self.send_json(info())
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
            if self.path not in ("/api/answer", "/api/reveal", "/api/stop"):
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
            if self.path == "/api/stop":
                first = not STOPPING.is_set()
                STOPPING.set()
                self.send_json({"ok": True})
                if first:
                    stop_later()
                return

            rid = body.get("request")
            # 요청 id 는 머리말 한 줄에 들어가므로 정해진 글자만
            if rid is not None and not (isinstance(rid, str) and REQUEST.fullmatch(rid)):
                return self.send_json({"ok": False, "error": "요청 id 형식이 아님"}, 400)
            res, code = tracked_answer(body)
            self.send_json(res, code)
        except Exception as e:
            log("POST 오류 " + traceback.format_exc())
            self.send_json({"ok": False, "error": str(e)}, 500)


def remove_pid_file():
    """server.pid 가 이 프로세스의 것일 때만 지운다 (다른 서버가 새로 쓴 것은 둠)."""
    try:
        if json.loads(PID_FILE.read_text(encoding="utf-8")).get("pid") == os.getpid():
            PID_FILE.unlink()
    except Exception:
        pass


def main():
    global SERVER
    port = int(B.CFG.get("port", 8770))
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    SERVER = srv
    B.write_atomic(PID_FILE, json.dumps({"pid": os.getpid(), "port": port, "app": str(B.HERE),
                                         "started": B.now("%Y-%m-%d %H:%M:%S")}, ensure_ascii=False))
    log(f"서버 시작 http://127.0.0.1:{port}")
    if sys.stdout:  # pythonw(창 없음)에는 stdout 이 없음
        print(f"게시판: http://127.0.0.1:{port}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        remove_pid_file()
        log("서버 꺼짐")


if __name__ == "__main__":
    sys.exit(main())
