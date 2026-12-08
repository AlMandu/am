"""세션(AD)이 게시판에 글을 쓰고 답을 확인하는 도구.

  python <board>/app/board_post.py new <초안.json>     글 올리기 (양식 검사 · 글번호·시각·세션 주소 자동)
  python <board>/app/board_post.py list [--all]        이 패키지의 안 읽은 답 (--all: 전체 패키지)
  python <board>/app/board_post.py read <글번호>        답 읽음 표시
  python <board>/app/board_post.py check <초안.json>   양식 검사만
  (<board> 는 <CLAUDE_CONFIG_DIR 또는 ~/.claude>/am/board — 설정 board.json 이 있는 폴더)

초안 JSON (채울 것만):
  {"kind": "질문|확인|결과", "title": "...", "summary": "...",
   "facts": ["근거 한 줄 — 경로는 `백틱`으로"],
   "images": [{"label": "...", "path": "저장소 기준 경로"}],
   "questions": [{"q": "...", "why": "...", "type": "radio|check",
                  "opts": [{"v": "보기", "d": "설명", "rec": true}]}]}
  --pkg <이름>     패키지를 직접 지정 (기본: 지금 폴더로 판단)
  --session <t>   답 받을 세션 주소 (기본: $HC_TERMINAL_ID)
"""
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import boardlib as B  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def die(msg):
    print(f"오류: {msg}", file=sys.stderr)
    sys.exit(1)


def which_pkg(args):
    if args.pkg:
        p = B.pkg_by_label(args.pkg)
        if not p:
            die(f"패키지 '{args.pkg}' 없음. 있는 것: {', '.join(x.label for x in B.packages())}")
        return p
    p = B.pkg_for_cwd(os.getcwd())
    if not p:
        die("지금 폴더가 어느 패키지인지 모름 — --pkg 로 지정")
    return p


def validate(d, pkg):
    errs = []
    if d.get("kind") not in ("질문", "확인", "결과"):
        errs.append("kind 는 질문 / 확인 / 결과 중 하나")
    if not str(d.get("title", "")).strip():
        errs.append("title 비어 있음")
    if not str(d.get("summary", "")).strip():
        errs.append("summary 비어 있음")
    qs = d.get("questions", [])
    if d.get("kind") in ("질문", "확인") and not qs:
        errs.append(f"{d.get('kind')} 글에는 questions 가 1개 이상 필요")
    if d.get("kind") == "결과" and qs:
        errs.append("결과 글에는 questions 를 넣지 않음 (답할 것이 있으면 확인/질문)")
    for i, q in enumerate(qs, 1):
        if not q.get("q"):
            errs.append(f"Q{i}: q 비어 있음")
        if q.get("type", "radio") not in ("radio", "check"):
            errs.append(f"Q{i}: type 은 radio / check")
        opts = q.get("opts", [])
        if len(opts) < 2:
            errs.append(f"Q{i}: 보기 2개 이상")
        if q.get("type", "radio") == "radio" and sum(1 for o in opts if o.get("rec")) > 1:
            errs.append(f"Q{i}: radio 인데 추천이 2개 이상")
        if not any(o.get("rec") for o in opts):
            errs.append(f"Q{i}: AD 추천(rec: true) 없음")
    for im in d.get("images", []) + [im for q in qs for im in q.get("images", [])]:
        if not (pkg.root / im.get("path", "")).is_file():
            errs.append(f"이미지 없음: {im.get('path')} (저장소 {pkg.root} 기준 경로)")
    return errs


def cmd_new(args, check_only=False):
    pkg = which_pkg(args)
    try:
        d = json.loads(Path(args.file).read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        die(f"초안 JSON 문법 오류 — {e.lineno}줄 {e.colno}칸: {e.msg} (경로의 \ 는 / 로 쓰기)")
    d.setdefault("facts", [])
    d.setdefault("images", [])
    d.setdefault("questions", [])
    errs = validate(d, pkg)
    if errs:
        die("양식 오류\n  - " + "\n  - ".join(errs))
    if check_only:
        print("양식 통과")
        return
    base = f"{pkg.ascii}-{B.now('%Y%m%d-%H%M')}"
    pkg.posts.mkdir(parents=True, exist_ok=True)
    pid, n = base, 2
    while (pkg.posts / f"{pid}.json").exists():
        pid, n = f"{base}-{n}", n + 1
    post = {"id": pid, "kind": d["kind"], "time": B.now(), "author": d.get("author", "AD"),
            "session": {"hc": args.session or os.environ.get("HC_TERMINAL_ID", ""),
                        "claude": os.environ.get("CLAUDE_CODE_SESSION_ID", ""), "cwd": os.getcwd()},
            "title": d["title"], "summary": d["summary"], "facts": d["facts"],
            "images": d["images"], "questions": d["questions"]}
    f = pkg.posts / f"{pid}.json"
    f.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"올림: {pkg.label} · {pid}\n파일: {f}\n게시판: http://127.0.0.1:{B.CFG.get('port', 8770)}")
    if not post["session"]["hc"] and not post["session"]["claude"]:
        print("주의: 세션 주소(HC_TERMINAL_ID, CLAUDE_CODE_SESSION_ID) 없음 — 답은 같은 패키지 세션 또는 새 세션으로 감")


def cmd_list(args):
    pkgs = B.packages() if args.all else [which_pkg(args)]
    found = 0
    for p in pkgs:
        if not p.posts.is_dir():
            continue
        for f in sorted(p.posts.glob("*.json")):
            d = json.loads(f.read_text(encoding="utf-8"))
            for a in B.answer_infos(p, d["id"]):
                if not a["read"]:
                    found += 1
                    print(f"[안 읽은 답] {p.label} · {d['id']} · {d.get('title', '')}\n  답 파일: {p.root / a['file']}")
    if not found:
        print("안 읽은 답 없음")


def cmd_read(args):
    pkg, _, post = B.find_post(args.id)
    if not post:
        die(f"글 {args.id} 없음")
    fs = B.answer_files(pkg, args.id)
    if not fs:
        die(f"글 {args.id} 에 답 없음")
    for f in fs:
        if not B.header_value(f.read_text(encoding="utf-8"), "읽음"):
            B.set_header(f, "읽음", f"{B.now()} {os.environ.get('HC_TERMINAL_ID', '')}".strip())
            print(f"읽음 표시: {f}")


def main():
    ap = argparse.ArgumentParser(description="AD 통합 게시판 글쓰기·답 확인")
    sp = ap.add_subparsers(dest="cmd", required=True)
    for name in ("new", "check"):
        a = sp.add_parser(name)
        a.add_argument("file")
        a.add_argument("--pkg")
        a.add_argument("--session")
    a = sp.add_parser("list")
    a.add_argument("--all", action="store_true")
    a.add_argument("--pkg")
    a = sp.add_parser("read")
    a.add_argument("id")
    args = ap.parse_args()
    if args.cmd == "new":
        cmd_new(args)
    elif args.cmd == "check":
        cmd_new(args, check_only=True)
    elif args.cmd == "list":
        cmd_list(args)
    elif args.cmd == "read":
        cmd_read(args)


if __name__ == "__main__":
    main()
