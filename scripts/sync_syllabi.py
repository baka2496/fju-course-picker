#!/usr/bin/env python3
"""
Sync official FJU course syllabi (descriptions & exact grading percentages)
from `travellerlink.fju.edu.tw/Outline/api` into `data/courses.db`, then
rebuild frontend bundles.

Fetches ONLY public official syllabus data:
- OutlineMaintain/CourseInfoAndBook (course objectives / description / norms / books)
- OutlineMaintain/CourseMethods (exact grading breakdown percentages + explanation)

Supports resumable syncing, polite throttling, and automatic rate-limit backoff.

Usage:
  py scripts/sync_syllabi.py 115-2
  py scripts/sync_syllabi.py 115-2 --all-daytime
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sqlite3
import ssl
import sys
import threading
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import sync_semester  # noqa: E402

OUTLINE_BASE = "https://travellerlink.fju.edu.tw/Outline/api/OutlineMaintain"

SHORT_METHOD_NAMES = {
    "書面報告(含小組或個人)": "書面報告",
    "口頭報告(含小組或個人)": "口頭報告",
    "心得或作業撰寫": "作業心得",
    "課堂上實作演練": "實作演練",
    "隨堂考(小考)": "小考",
    "個案分析報告撰寫": "個案分析",
    "面試或口試": "口試",
    "自評與小組互評": "自評互評",
    "專業團體之證照檢定": "證照檢定",
    "學生表現側寫報告": "側寫報告",
    "課堂之前測": "課堂前測",
}
BIG_EXAM_METHODS = {"期中考", "期末考"}
ALL_EXAM_METHODS = {"期中考", "期末考", "隨堂考(小考)"}
REPORT_METHODS = {"書面報告(含小組或個人)", "口頭報告(含小組或個人)", "專題發表", "個案分析報告撰寫"}


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


_rate_lock = threading.Lock()
_next_allowed_time = 0.0


def _polite_wait(min_interval: float) -> None:
    global _next_allowed_time
    with _rate_lock:
        now = time.monotonic()
        wait = _next_allowed_time - now
        if wait > 0:
            _next_allowed_time += min_interval
        else:
            _next_allowed_time = now + min_interval
            wait = 0.0
    if wait > 0:
        time.sleep(wait)


def _backoff_global(seconds: float) -> None:
    global _next_allowed_time
    with _rate_lock:
        target = time.monotonic() + seconds
        if target > _next_allowed_time:
            _next_allowed_time = target


def _fetch_outline_json(endpoint: str, params: dict[str, Any], min_interval: float, retries: int = 6) -> Any:
    ctx = _ssl_context()
    qs = urllib.parse.urlencode(params)
    url = f"{OUTLINE_BASE}/{endpoint}?{qs}"
    headers = {
        "Accept": "application/json",
        "User-Agent": "fju-course-picker/1.0 (official public outline reader)",
    }
    for attempt in range(retries):
        _polite_wait(min_interval)
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=20, context=ctx) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except (urllib.error.URLError, TimeoutError):
            if attempt == retries - 1:
                return None
            time.sleep(1.2 * (attempt + 1))
            continue

        if "超過使用配額" in raw:
            wait = min(3.0 * (attempt + 1), 15.0)
            _backoff_global(wait)
            time.sleep(wait)
            continue

        try:
            parsed = json.loads(raw)
            return parsed.get("result") if isinstance(parsed, dict) else parsed
        except json.JSONDecodeError:
            if attempt == retries - 1:
                return None
            time.sleep(1.0 * (attempt + 1))
    return None


def _clean_text(text: Any) -> str:
    if not text:
        return ""
    s = str(text).replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n{2,}", "\n", s)
    return s.strip()


def _cjk_count(text: str) -> int:
    return sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")


def _truncate_clean(text: str, max_len: int = 135) -> str:
    one_line = re.sub(r"\s+", " ", text).strip()
    if len(one_line) <= max_len:
        return one_line
    cut = one_line[:max_len]
    for sep in ("。", "；", "！", "？", ". ", "、", "，", " "):
        idx = cut.rfind(sep)
        if idx >= max_len * 0.55:
            return cut[: idx + (1 if sep in "。；！？" else 0)].rstrip("，、 ") + "…"
    return cut.rstrip() + "…"


def fetch_one_syllabus(
    sem_id: str, hy: int, ht: int, jon_sn: int, ava_sn: int, min_interval: float
) -> dict[str, Any]:
    params = {
        "jonCouSn": str(jon_sn),
        "avaCouSn": str(ava_sn),
        "hy": str(hy),
        "ht": str(ht),
        "lcid": "1028",
    }
    info = _fetch_outline_json("CourseInfoAndBook", params, min_interval) or {}
    methods = _fetch_outline_json("CourseMethods", params, min_interval) or []

    obj = _clean_text(info.get("obj") if isinstance(info, dict) else "")
    other = _clean_text(info.get("other") if isinstance(info, dict) else "")
    norms = _clean_text(info.get("norms") if isinstance(info, dict) else "")
    book = _clean_text(info.get("book") if isinstance(info, dict) else "")

    # Prefer rich Chinese description over English when both exist
    if _cjk_count(obj) >= 12:
        obj_zh = obj
        obj_en = other if _cjk_count(other) < 8 else ""
    elif _cjk_count(other) >= 12:
        obj_zh = other
        obj_en = obj
    else:
        obj_zh = obj or other
        obj_en = other if obj and other != obj else ""

    summary = _truncate_clean(obj_zh or obj_en, 135)

    grading_items: list[dict[str, Any]] = []
    teaching_items: list[dict[str, Any]] = []
    grading_explain = ""
    big_exam_pct = 0
    all_exam_pct = 0
    report_pct = 0
    participate_pct = 0

    if isinstance(methods, list):
        for grp in methods:
            if not isinstance(grp, dict):
                continue
            mtype = grp.get("mType")
            details = grp.get("methodsDetails") or []
            if mtype == 2:
                grading_explain = _clean_text(grp.get("explain"))
                for d in details:
                    pct = int(round(float(d.get("percent") or 0)))
                    if pct <= 0:
                        continue
                    raw_name = str(d.get("methodName") or "").strip()
                    short_name = SHORT_METHOD_NAMES.get(raw_name, raw_name)
                    grading_items.append({"name": short_name, "raw": raw_name, "pct": pct})
                    if raw_name in BIG_EXAM_METHODS:
                        big_exam_pct += pct
                    if raw_name in ALL_EXAM_METHODS:
                        all_exam_pct += pct
                    if raw_name in REPORT_METHODS:
                        report_pct += pct
                    if raw_name == "課堂參與":
                        participate_pct += pct
            elif mtype == 1:
                for d in details:
                    pct = int(round(float(d.get("percent") or 0)))
                    if pct > 0:
                        teaching_items.append({"name": str(d.get("methodName") or "").strip(), "pct": pct})

    grading_items.sort(key=lambda x: -x["pct"])
    grading_text = "・".join(f"{x['name']} {x['pct']}%" for x in grading_items)
    has_outline = 1 if (summary or grading_items or grading_explain) else 0

    return {
        "sem_id": sem_id,
        "jon_cou_sn": jon_sn,
        "ava_cou_sn": ava_sn,
        "obj_zh": obj_zh,
        "obj_en": obj_en,
        "summary": summary,
        "grading_json": json.dumps(
            [{"name": x["name"], "pct": x["pct"]} for x in grading_items],
            ensure_ascii=False,
            separators=(",", ":"),
        ),
        "grading_text": grading_text,
        "grading_explain": grading_explain,
        "teaching_json": json.dumps(teaching_items, ensure_ascii=False, separators=(",", ":")),
        "big_exam_pct": big_exam_pct,
        "all_exam_pct": all_exam_pct,
        "report_pct": report_pct,
        "participate_pct": participate_pct,
        "norms": norms,
        "book": book,
        "has_outline": has_outline,
        "fetched_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
    }


def init_syllabi_table(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS syllabi (
            sem_id TEXT NOT NULL,
            jon_cou_sn INTEGER NOT NULL,
            ava_cou_sn INTEGER NOT NULL,
            obj_zh TEXT NOT NULL,
            obj_en TEXT NOT NULL,
            summary TEXT NOT NULL,
            grading_json TEXT NOT NULL,
            grading_text TEXT NOT NULL,
            grading_explain TEXT NOT NULL,
            teaching_json TEXT NOT NULL,
            big_exam_pct INTEGER NOT NULL,
            all_exam_pct INTEGER NOT NULL,
            report_pct INTEGER NOT NULL,
            participate_pct INTEGER NOT NULL,
            norms TEXT NOT NULL,
            book TEXT NOT NULL,
            has_outline INTEGER NOT NULL,
            fetched_at TEXT NOT NULL,
            PRIMARY KEY (sem_id, jon_cou_sn)
        );
        CREATE INDEX IF NOT EXISTS idx_syllabi_sem ON syllabi(sem_id);
        """
    )


def select_target_courses(
    conn: sqlite3.Connection,
    sem_id: str,
    *,
    major_dpt: str = "1R",
    sibling_dpts: tuple[str, ...] = ("56",),
    grade: int = 3,
    include_all_daytime: bool = False,
) -> list[tuple[int, int, int, str]]:
    """Return prioritized list of (priority, jon_cou_sn, ava_cou_sn, label)."""
    rows = conn.execute(
        """
        SELECT code, main_code, ava_cou_sn, jon_cou_sn, dpt_no, req_sel, kind_name,
               ss_year, sb_year, name, slots_json
        FROM courses
        WHERE sem_id = ? AND ava_div = 'D' AND jon_cou_sn > 0
        """,
        (sem_id,),
    ).fetchall()

    targets: dict[int, tuple[int, int, int, str]] = {}
    for code, main_code, ava_sn, jon_sn, dpt, req_sel, kind, ymin, ymax, name, slots_j in rows:
        mc = main_code or code
        is_own_req = (dpt == major_dpt and req_sel == "R") or (dpt == "ET" and f"ET{major_dpt}" in code)
        is_dept = dpt == major_dpt or dpt in sibling_dpts
        is_im = dpt == "74" or (len(mc) >= 3 and mc[1:3] == "74")
        is_ge = req_sel == "G" or dpt in ("NT", "PT", "ST", "DT")
        is_core = dpt in ("AT", "CT", "FT")

        if not include_all_daytime and not (is_own_req or is_dept or is_im or is_ge or is_core):
            continue

        # Exclude unaddable except own major grade-matched required
        if not (is_own_req and (ymin == 0 or ymin <= grade <= ymax)):
            if "拒加" in kind:
                continue
            if (ymin > 0 and grade < ymin) or (ymax > 0 and grade > ymax):
                continue

        if is_own_req:
            prio = 1
        elif is_dept:
            prio = 2
        elif is_im:
            prio = 3
        elif is_ge:
            prio = 4
        elif is_core:
            prio = 5
        else:
            prio = 6

        # Prioritize non-D1 courses ahead of D1 courses within each bucket
        slots = json.loads(slots_j)
        if any(p == 0 for _, p in slots):
            prio += 10

        prev = targets.get(jon_sn)
        if prev is None or prio < prev[0]:
            targets[jon_sn] = (prio, jon_sn, ava_sn, f"{code} {name}")

    return sorted(targets.values(), key=lambda x: (x[0], x[1]))


def upsert_batch(conn: sqlite3.Connection, batch: list[dict[str, Any]]) -> None:
    if not batch:
        return
    with conn:
        conn.executemany(
            """
            INSERT OR REPLACE INTO syllabi (
                sem_id, jon_cou_sn, ava_cou_sn, obj_zh, obj_en, summary,
                grading_json, grading_text, grading_explain, teaching_json,
                big_exam_pct, all_exam_pct, report_pct, participate_pct,
                norms, book, has_outline, fetched_at
            ) VALUES (
                :sem_id, :jon_cou_sn, :ava_cou_sn, :obj_zh, :obj_en, :summary,
                :grading_json, :grading_text, :grading_explain, :teaching_json,
                :big_exam_pct, :all_exam_pct, :report_pct, :participate_pct,
                :norms, :book, :has_outline, :fetched_at
            )
            """,
            batch,
        )


def sync_syllabi(
    sem_id: str,
    *,
    resume: bool = True,
    workers: int = 3,
    min_interval: float = 0.16,
    limit: int = 0,
    include_all_daytime: bool = False,
) -> dict[str, int]:
    hy, ht = sync_semester.parse_sem_arg(sem_id)
    conn = sqlite3.connect(sync_semester.DB_PATH)
    try:
        sync_semester.init_db(conn)
        init_syllabi_table(conn)

        targets = select_target_courses(conn, sem_id, include_all_daytime=include_all_daytime)
        existing: set[int] = set()
        if resume:
            existing = {
                r[0]
                for r in conn.execute("SELECT jon_cou_sn FROM syllabi WHERE sem_id = ?", (sem_id,)).fetchall()
            }

        todo = [t for t in targets if t[1] not in existing]
        if limit > 0:
            todo = todo[:limit]

        print(
            f"[大綱同步 {sem_id}] 範圍共 {len(targets)} 門，已快取 {len(existing)} 門，本次待抓 {len(todo)} 門（workers={workers}）",
            flush=True,
        )

        done = 0
        with_data = 0
        pending_batch: list[dict[str, Any]] = []
        t0 = time.monotonic()

        with ThreadPoolExecutor(max_workers=workers) as pool:
            futs = {
                pool.submit(fetch_one_syllabus, sem_id, hy, ht, jon_sn, ava_sn, min_interval): label
                for _, jon_sn, ava_sn, label in todo
            }
            for fut in as_completed(futs):
                row = fut.result()
                pending_batch.append(row)
                done += 1
                if row["has_outline"]:
                    with_data += 1
                if len(pending_batch) >= 15:
                    upsert_batch(conn, pending_batch)
                    pending_batch.clear()
                if done % 40 == 0 or done == len(todo):
                    elapsed = time.monotonic() - t0
                    rate = done / max(elapsed, 0.1)
                    eta = (len(todo) - done) / max(rate, 0.01)
                    print(
                        f"  進度 {done}/{len(todo)}（有大綱 {with_data} 門｜{rate:.1f} 門/秒｜剩約 {eta:.0f}s）",
                        flush=True,
                    )

        upsert_batch(conn, pending_batch)
        sync_semester.export_static_bundles(conn)
        print(f"[完成] {sem_id} 官方大綱同步完畢，已重新匯出前端資料檔。", flush=True)
        return {"totalTargets": len(targets), "fetched": done, "withOutline": with_data}
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="同步輔大官方課程大綱（課程簡介與精確配分比例）至 SQLite")
    parser.add_argument("semester", help="學期代碼，例如 115-2")
    parser.add_argument("--no-resume", action="store_true", help="忽略已快取資料，全部重抓")
    parser.add_argument("--workers", type=int, default=3, help="並發執行緒數（預設 3）")
    parser.add_argument("--interval", type=float, default=0.16, help="全域最小請求間隔秒數（預設 0.16）")
    parser.add_argument("--limit", type=int, default=0, help="限制本次最多抓取筆數（0 表示全部）")
    parser.add_argument("--all-daytime", action="store_true", help="抓取全校日間部全部可選課（不只 5 大分類）")
    args = parser.parse_args()

    sync_syllabi(
        args.semester,
        resume=not args.no_resume,
        workers=args.workers,
        min_interval=args.interval,
        limit=args.limit,
        include_all_daytime=args.all_daytime,
    )


if __name__ == "__main__":
    main()
