#!/usr/bin/env python3
"""
Local companion server for the reusable FJU Course Picker website.

Pure Python standard library (zero external dependencies):
- Serves the static course-picking website at http://127.0.0.1:8765
- Exposes POST /api/sync to pull ANY new semester directly from FJU SIS into
  SQLite (`data/courses.db`) and regenerate frontend JSON/JS bundles on the fly
- Exposes GET /api/fju-sis/grades to optionally pull already-passed courses from
  an already-logged-in local FJU-SIS-MCP (`fjusis`) installation without storing
  any passwords or writing personal data to disk/git.

Usage:
  py server.py
  py server.py --port 8765 --open
"""
from __future__ import annotations

import argparse
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import urllib.parse
import webbrowser

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))

import sync_semester  # noqa: E402
import sync_syllabi  # noqa: E402


def _find_fjusis() -> str | None:
    return shutil.which("fjusis")


def _run_fjusis_json(args: list[str]) -> tuple[bool, object]:
    exe = _find_fjusis()
    if not exe:
        return False, "本機 PATH 找不到 `fjusis`（FJU-SIS-MCP）指令；請先安裝並執行 `fjusis login`，或改用手動貼上 `fjusis grades --json` 輸出。"
    try:
        proc = subprocess.run(
            [exe, *args, "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=25,
            check=False,
        )
    except Exception as exc:
        return False, f"執行 fjusis 失敗：{exc}"

    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    if proc.returncode != 0:
        return False, err or out or f"fjusis 回傳錯誤碼 {proc.returncode}（請確認是否已執行 `fjusis login`）"
    try:
        return True, json.loads(out)
    except json.JSONDecodeError:
        return False, f"fjusis 輸出無法解析為 JSON：{out[:200]}"


class CoursePickerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, format: str, *args) -> None:
        sys.stderr.write(f"[server] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: int, payload: object) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "mode": "local-server",
                    "dbExists": sync_semester.DB_PATH.exists(),
                    "fjusisAvailable": _find_fjusis() is not None,
                },
            )
            return

        if parsed.path == "/api/semesters":
            manifest_file = sync_semester.DATA_DIR / "manifest.json"
            if manifest_file.exists():
                self._send_json(HTTPStatus.OK, json.loads(manifest_file.read_text(encoding="utf-8")))
            else:
                self._send_json(HTTPStatus.OK, {"semesters": [], "defaultSemester": ""})
            return

        if parsed.path == "/api/fju-sis/grades":
            ok, data = _run_fjusis_json(["grades"])
            if not ok:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": data})
                return
            whoami_ok, whoami = _run_fjusis_json(["whoami"])
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "grades": data,
                    "whoami": whoami if whoami_ok else None,
                },
            )
            return

        if parsed.path == "/api/db/query":
            qs = urllib.parse.parse_qs(parsed.query)
            sem = (qs.get("sem") or [""])[0].strip()
            q = (qs.get("q") or [""])[0].strip()
            limit = min(max(int((qs.get("limit") or ["50"])[0]), 1), 200)
            if not sync_semester.DB_PATH.exists():
                self._send_json(HTTPStatus.OK, {"rows": []})
                return
            conn = sqlite3.connect(sync_semester.DB_PATH)
            conn.row_factory = sqlite3.Row
            try:
                like = f"%{q}%"
                rows = conn.execute(
                    """
                    SELECT sem_id, code, main_code, ava_div, dpt_no, dept_name,
                           name, credit, req_sel_abr, teacher, time_text, room, cap, ext_cap
                    FROM courses
                    WHERE (? = '' OR sem_id = ?)
                      AND (? = '' OR name LIKE ? OR teacher LIKE ? OR code LIKE ? OR dept_name LIKE ?)
                    LIMIT ?
                    """,
                    (sem, sem, q, like, like, like, like, limit),
                ).fetchall()
                self._send_json(HTTPStatus.OK, {"rows": [dict(r) for r in rows]})
            finally:
                conn.close()
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/sync":
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                sem_str = str(body.get("semester") or "").strip()
                hy, ht = sync_semester.parse_sem_arg(sem_str)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
                return

            try:
                manifest = sync_semester.sync_semesters([(hy, ht)])
                sem_id = f"{hy}-{ht}"
                if body.get("withSyllabi", True):
                    sync_syllabi.sync_syllabi(sem_id, resume=True)
                    manifest = json.loads((sync_semester.DATA_DIR / "manifest.json").read_text(encoding="utf-8"))
                synced = next((s for s in manifest["semesters"] if s["semId"] == sem_id), None)
                self._send_json(HTTPStatus.OK, {"ok": True, "synced": synced, "manifest": manifest})
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Unknown endpoint"})


def main() -> None:
    parser = argparse.ArgumentParser(description="啟動輔大可重複使用排課網站本機伺服器")
    parser.add_argument("--host", default="127.0.0.1", help="監聽位址（預設僅本機 127.0.0.1）")
    parser.add_argument("--port", type=int, default=8765, help="埠號（預設 8765）")
    parser.add_argument("--open", action="store_true", help="啟動後自動開啟瀏覽器")
    args = parser.parse_args()

    httpd = ThreadingHTTPServer((args.host, args.port), CoursePickerHandler)
    url = f"http://{args.host}:{args.port}/"
    print(f"選課居（輔大排課網站）已啟動：{url}")
    print("按 Ctrl+C 停止伺服器。")
    if args.open:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止伺服器。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
