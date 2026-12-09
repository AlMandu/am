"""AD 통합 게시판 서버 — http://127.0.0.1:8770  (파이썬 기본 기능만, 이 PC 안에서만 열림)

GET  /                 게시판 화면
GET  /api/posts        모든 패키지의 글 + 답 상태 + 켜진 세션
GET  /files/<n>/<경로>  저장소(roots[n]) 안 파일 읽기 전용
POST /api/reveal       저장소 안 파일 위치를 탐색기로 열기 (파일 선택된 채로)
POST /api/answer       답·첨부 저장 → 세션에 알림 (deliver.py: hc 터미널 → 글 쓴 Claude 세션 이어 띄우기 → 새 세션)
GET  /api/info         앱 폴더·버전·pid·포트 (같은 출처만; 설치 스크립트가 켜진 서버를 알아봄)
GET  /api/events       글 폴더가 바뀌면 "changed" 를 보내는 스트림 (열린 페이지가 없으면 서버가 기본 브라우저로 게시판을 엶)
POST /api/stop         전달 중인 답을 기다린 뒤 서버를 끔 (같은 출처 JSON 만)
"""
import base64
import json
import mimetypes
import os
import queue
import re
import select
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import webbrowser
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

# 글 폴더 감지와 자동 열기 상태 — 모두 LOCK 으로 보호, 시각은 time.monotonic()
STREAMS = set()                       # 열린 /api/events 스트림마다 대기열 하나
BASE = None                           # 마지막으로 알린 글 폴더 모습 (scan_posts 결과)
LAST_SCAN = None                      # 직전 훑기 결과 (두 번 같아야 쓰기가 끝난 것으로 봄)
PENDING = False                       # 알리거나 열어야 할 바뀜이 남아 있음
LAST_DROP = None                      # 마지막 스트림이 끊긴 시각
LAST_NOTIFY = None                    # 스트림에 마지막으로 알린 시각
LAST_OPEN = None                      # 마지막으로 브라우저를 연 시각
ATTACHED_SINCE_OPEN = False           # 마지막으로 연 뒤 스트림이 붙은 적 있음
PAUSED = False                        # 연 창이 붙지 않아 자동 열기를 멈춤 (스트림이 붙으면 풀림)
AUTO_OPEN = True                      # board.json 의 autoOpen (시작 때 한 번 읽음)
HEARTBEAT_S = 15                      # 스트림에 아무것도 안 보낸 채 이만큼 지나면 주석 줄
GRACE_S = 5                           # 마지막 스트림이 끊긴 뒤 열기를 미루는 시간
STREAM_TIMEOUT_S = 10                 # 스트림 쓰기가 막혔을 때 끝내는 시간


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


# ───────── 글 폴더 감지·자동 열기 ─────────
def scan_posts(prev=None):
    """글 폴더마다 *.json 의 (이름, 수정 시각, 크기) 집합. {폴더 경로: frozenset}.
    prev 에 있던 폴더가 보이지 않게 되면(공유 폴더 끊김 등) 그 항목을 그대로 이어 쓴다. 루트를 못 읽으면 예외."""
    out = {}
    for pkg in B.packages():
        for d in pkg.post_dirs:
            if not d.is_dir():
                continue
            items = set()
            for f in d.glob("*.json"):
                try:
                    st = f.stat()
                except FileNotFoundError:   # 훑는 사이 지워진 글
                    continue
                items.add((f.name, st.st_mtime_ns, st.st_size))
            out[str(d)] = frozenset(items)
    for k, v in (prev or {}).items():
        if k not in out and not Path(k).is_dir():
            out[k] = v
    return out


def default_open(url):
    """기본 브라우저로 url 을 연다. 브라우저가 앱 폴더를 작업 폴더로 물고 있으면 install 이 앱 폴더를 바꾸지 못하므로 홈 폴더에서 연다."""
    if os.name == "nt":
        try:
            os.startfile(url, cwd=str(Path.home()))
        except TypeError:   # 3.10 미만은 cwd 를 받지 못함
            os.chdir(Path.home())
            webbrowser.open(url)
    else:
        webbrowser.open(url)


def decide(now, url, open_url, cooldown_s, grace_s, connect_s):
    """바뀜이 남아 있으면 열린 스트림에 알리거나, 페이지가 없으면 브라우저를 연다. 훑기 스레드에서만 부른다."""
    global PENDING, LAST_NOTIFY, LAST_OPEN, ATTACHED_SINCE_OPEN, PAUSED
    paused = go = False
    with LOCK:
        if LAST_OPEN is not None and not ATTACHED_SINCE_OPEN and not PAUSED and now - LAST_OPEN >= connect_s:
            PAUSED = paused = True
        if PENDING:
            if STREAMS:
                for q in STREAMS:
                    q.put(1)
                LAST_NOTIFY = now
                PENDING = False
            elif not AUTO_OPEN or STOPPING.is_set() or PAUSED:
                PENDING = False
            elif LAST_DROP is not None and now - LAST_DROP < grace_s:
                pass                     # 새로고침 중일 수 있으니 유예가 끝난 뒤 다시 판단
            elif LAST_OPEN is not None and now - LAST_OPEN < cooldown_s and not ATTACHED_SINCE_OPEN:
                PENDING = False          # 막 연 창이 아직 뜨는 중
            else:
                LAST_OPEN = now
                ATTACHED_SINCE_OPEN = False
                PENDING = False
                go = True
    if paused:
        log(f"자동 열기 멈춤 — 연 창이 {connect_s}초 안에 붙지 않음")
    if go:
        try:
            open_url(url)
            log(f"자동 열기 {url}")
        except Exception as e:
            log(f"자동 열기 실패 {url} {e}")


def watch(url, open_url, scan_s, cooldown_s, grace_s, connect_s):
    """scan_s 마다 글 폴더를 훑고, 기준과 다르고 직전 훑기와 같으면 바뀜으로 본 뒤 열기 판단."""
    global BASE, LAST_SCAN, PENDING
    last_error = None
    while True:
        time.sleep(scan_s)
        try:
            with LOCK:
                base = BASE
            try:
                cur = scan_posts(base)
                last_error = None
            except Exception as e:
                cur = None
                if str(e) != last_error:   # 같은 오류가 이어지면 한 번만 남김
                    last_error = str(e)
                    log(f"글 폴더 훑기 오류 {e}")
            if cur is not None:
                with LOCK:
                    if BASE is None:
                        BASE = cur
                    elif cur != BASE and cur == LAST_SCAN:
                        BASE = cur
                        PENDING = True
                    LAST_SCAN = cur
            decide(time.monotonic(), url, open_url, cooldown_s, grace_s, connect_s)
        except Exception:
            log("훑기 스레드 오류 " + traceback.format_exc())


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
            if path == "/api/events":
                return self.events()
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

    def events(self):
        """글 폴더가 바뀌면 "changed" 를 보내는 스트림. 헤더를 먼저 보내므로 오류 응답은 하지 않는다."""
        global ATTACHED_SINCE_OPEN, PAUSED, LAST_DROP, PENDING
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if STOPPING.is_set():   # 오류 응답을 받은 EventSource 는 다시 붙지 않으므로 200 으로 답하고 바로 닫음
            return
        q = queue.SimpleQueue()
        with LOCK:
            STREAMS.add(q)
            ATTACHED_SINCE_OPEN = True
            PAUSED = False
        try:
            conn = self.connection
            conn.settimeout(STREAM_TIMEOUT_S)   # 막힌 쓰기가 영원히 "페이지 있음"으로 남지 않게
            last = time.monotonic()
            while not STOPPING.is_set():
                ready, _, _ = select.select([conn], [], [], 0.5)
                if ready:   # 닫힌 탭은 읽을 수 있는데 빈 값으로 보임
                    if conn.recv(1, socket.MSG_PEEK) == b"":
                        break
                    conn.recv(4096)   # 들어온 군더더기는 버려 select 가 계속 깨어나지 않게
                sent = False
                while True:
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        break
                    # EventSource 는 data 줄이 없는 이벤트를 넘기지 않음
                    self.wfile.write(b"event: changed\ndata: 1\n\n")
                    sent = True
                now = time.monotonic()
                if sent:
                    last = now
                elif now - last >= HEARTBEAT_S:
                    self.wfile.write(b": ping\n\n")
                    last = now
        except OSError:
            pass   # 끊긴 연결·막힌 쓰기(timeout)는 조용히 끝냄
        except Exception:
            log("스트림 오류 " + traceback.format_exc())
        finally:
            with LOCK:
                STREAMS.discard(q)
                if not STREAMS:
                    now = time.monotonic()
                    LAST_DROP = now
                    if LAST_NOTIFY is not None and now - LAST_NOTIFY < GRACE_S:
                        PENDING = True   # 알린 페이지가 바로 닫혔으면 유예 끝에 다시 판단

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


def main(open_url=default_open, scan_s=1.0, heartbeat_s=15, cooldown_s=30, grace_s=5, connect_s=20):
    """open_url 과 대기값은 시험이 바꿔 넣는다 (가짜 opener, 짧은 대기)."""
    global SERVER, BASE, LAST_SCAN, AUTO_OPEN, HEARTBEAT_S, GRACE_S
    port = int(B.CFG.get("port", 8770))
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    SERVER = srv
    AUTO_OPEN = B.CFG.get("autoOpen") is not False
    HEARTBEAT_S = heartbeat_s
    GRACE_S = grace_s
    B.write_atomic(PID_FILE, json.dumps({"pid": os.getpid(), "port": port, "app": str(B.HERE),
                                         "started": B.now("%Y-%m-%d %H:%M:%S")}, ensure_ascii=False))
    log(f"서버 시작 http://127.0.0.1:{port}")
    # 시작 때의 글 폴더 모습이 기준 — 시작만으로는 알리지도 열지도 않음
    try:
        BASE = LAST_SCAN = scan_posts()
    except Exception as e:
        log(f"글 폴더 훑기 오류 {e}")
    url = f"http://127.0.0.1:{port}/"
    threading.Thread(target=watch, args=(url, open_url, scan_s, cooldown_s, grace_s, connect_s), daemon=True).start()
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
