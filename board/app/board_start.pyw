"""게시판 서버 켜기 (창 없음) — 이미 켜져 있으면 아무것도 하지 않는다.

- board.html 을 파일로 열었는데 서버가 꺼져 있으면 `adboard://start` 링크로 이 파일이 실행된다.
- 링크 등록(한 번만): python <board>/app/board_start.pyw --install
- 등록 지우기:         python <board>/app/board_start.pyw --uninstall
- <board> 는 <CLAUDE_CONFIG_DIR 또는 ~/.claude>/am/board — 설정 board.json 과 server.log 가 있는 폴더.
"""
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOME = HERE.parent                       # 설정·기록 폴더 (<board>, 앱 폴더의 부모)
DEFAULT_PORT = 8770


def port():
    """설정의 포트 — 쓸 때 읽음 (--install 은 설정 전에도 돎). 설정이 없거나 깨지면 8770."""
    try:
        return int(json.loads((HOME / "board.json").read_text(encoding="utf-8")).get("port", DEFAULT_PORT))
    except Exception:
        return DEFAULT_PORT

SCHEME = "adboard"


def pythonw():
    exe = Path(sys.executable)
    w = exe.with_name("pythonw.exe")
    return str(w if w.exists() else exe)


def is_up():
    try:
        with socket.create_connection(("127.0.0.1", port()), timeout=0.5):
            return True
    except OSError:
        return False


def start():
    if is_up():
        return
    env = dict(os.environ)
    env.pop("HC_TERMINAL_ID", None)          # 서버 알림이 특정 세션 이름으로 가지 않게
    if os.name == "nt":
        flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED_PROCESS | NEW_PROCESS_GROUP | CREATE_NO_WINDOW
        detach = {"creationflags": flags}
    else:
        detach = {"start_new_session": True}
    subprocess.Popen([pythonw(), str(HERE / "server.py")], cwd=str(HERE), env=env, close_fds=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **detach)


def install():
    import winreg
    cmd = f'"{pythonw()}" "{HERE / "board_start.pyw"}" "%1"'
    base = rf"Software\Classes\{SCHEME}"
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base) as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:AD 게시판 서버 켜기")
        winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base + r"\shell\open\command") as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, cmd)
    print("등록:", SCHEME + "://  →", cmd)


def uninstall():
    import winreg
    base = rf"Software\Classes\{SCHEME}"
    for sub in (r"\shell\open\command", r"\shell\open", r"\shell", ""):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, base + sub)
        except FileNotFoundError:
            pass
    print("지움:", SCHEME + "://")


if __name__ == "__main__":
    a = sys.argv[1:]
    if "--install" in a:
        install()
    elif "--uninstall" in a:
        uninstall()
    else:
        start()
