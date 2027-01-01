#!/usr/bin/env python3
"""
FJU Course Database & Semester Sync Script.

Fetches ALL courses of any FJU semester from the official public FJU SIS API
(same endpoint as FJU-SIS-MCP: travellerlink.fju.edu.tw), stores them in a
master SQLite database (`data/courses.db`), and exports fast static JSON & JS
bundles (`data/manifest.json`, `data/manifest.js`, `data/semesters/<sem>.json`,
`data/semesters/<sem>.js`) so the course-picking website works on both HTTP(S)
and direct `file://` opening.

Usage:
  python scripts/sync_semester.py 115-2
  python scripts/sync_semester.py 115-2 115-1
  python scripts/sync_semester.py --rebuild-only
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import ssl
import sys
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
SEM_DIR = DATA_DIR / "semesters"
DB_PATH = DATA_DIR / "courses.db"
NOTES_PATH = DATA_DIR / "curated_notes.json"
REVIEWS_PATH = DATA_DIR / "teacher_reviews.json"

API_BASE = "https://travellerlink.fju.edu.tw"
BASICS_PATH = "/FjuCourse/api/CourseStudent/CourseStudentQueryByBasics"
SCO_TYP_SEMESTER = "100"
DEFAULT_LCID = 1028
PAGE_SIZE = 1000
POLITE_DELAY_SEC = 0.45

PERIOD_INDEX = {
    "D1": 0, "D2": 1, "D3": 2, "D4": 3, "DN": 4,
    "D5": 5, "D6": 6, "D7": 7, "D8": 8,
    "E0": 9, "E1": 10, "E2": 11, "E3": 12, "E4": 13,
}
PERIOD_ORDER = list(PERIOD_INDEX.keys())
WEEK_LABELS = {"1": "一", "2": "二", "3": "三", "4": "四", "5": "五", "6": "六", "7": "日"}
DIV_LABELS = {"D": "日間部", "C": "進修部", "G": "碩博班", "T": "在職專班"}


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    # Python 3.13+ enables VERIFY_X509_STRICT, which rejects FJU's cert chain
    # (same workaround used in baka2496/FJU-SIS-MCP).
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


def _fetch_json(url: str, *, retries: int = 5) -> Any:
    ctx = _ssl_context()
    headers = {
        "Accept": "application/json",
        "User-Agent": "fju-course-picker/1.0 (compatible with FJU-SIS-MCP)",
    }
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except (urllib.error.URLError, TimeoutError) as exc:
            if attempt == retries - 1:
                raise RuntimeError(f"無法連線至輔大開課系統：{exc}") from exc
            wait = 1.5 * (attempt + 1)
            print(f"  [重試 {attempt + 1}/{retries}] 連線錯誤，等待 {wait:.1f}s...", file=sys.stderr)
            time.sleep(wait)
            continue

        if "超過使用配額" in raw:
            wait = 2.5 * (attempt + 1)
            print(f"  [限流退避 {attempt + 1}/{retries}] 輔大 API 配額暫滿，等待 {wait:.1f}s...", file=sys.stderr)
            time.sleep(wait)
            continue

        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            if attempt == retries - 1:
                raise RuntimeError(f"輔大開課 API 回傳非 JSON：{raw[:200]}") from exc
            time.sleep(1.5 * (attempt + 1))

    raise RuntimeError("超過重試次數，仍無法取得輔大開課資料（可能暫時限流，請稍後再試）")


def _try_fju_sis_client():
    """Optionally use installed FJU-SIS-MCP (`fju_sis`) client if available."""
    try:
        from fju_sis.client import FjuSisClient  # type: ignore
        return FjuSisClient()
    except Exception:
        return None


def fetch_semester_courses(hy: int, ht: int) -> tuple[list[dict[str, Any]], str]:
    """Fetch every course for (hy, ht) politely using pageSize=1000."""
    sis_client = _try_fju_sis_client()
    source_name = "fju-sis-mcp" if sis_client is not None else "travellerlink-api"

    def fetch_page(page_num: int) -> dict[str, Any]:
        if sis_client is not None:
            res = sis_client.search_courses(
                hy=hy, ht=ht, page=page_num, page_size=PAGE_SIZE, lcid=DEFAULT_LCID
            )
            return res
        params = urllib.parse.urlencode({
            "Hy": str(hy),
            "Ht": str(ht),
            "ScoTyp": SCO_TYP_SEMESTER,
            "lcid": str(DEFAULT_LCID),
            "pageNumber": str(page_num),
            "pageSize": str(PAGE_SIZE),
            "rowsPerPage": str(PAGE_SIZE),
        })
        payload = _fetch_json(f"{API_BASE}{BASICS_PATH}?{params}")
        if isinstance(payload, dict) and isinstance(payload.get("result"), dict):
            return payload["result"]
        return payload if isinstance(payload, dict) else {"result": []}

    first = fetch_page(1)
    total_expected = int(first.get("totalItemCount") or 0)
    total_pages = int(first.get("totalPages") or 1)
    rows = list(first.get("result") or [])
    print(f"[{hy}-{ht}] 第 1/{total_pages} 頁（共預期 {total_expected} 門課，來源：{source_name}）")

    for p in range(2, total_pages + 1):
        time.sleep(POLITE_DELAY_SEC)
        page_res = fetch_page(p)
        batch = list(page_res.get("result") or [])
        rows.extend(batch)
        print(f"[{hy}-{ht}] 第 {p}/{total_pages} 頁（累計 {len(rows)} 門）")

    return rows, source_name


def parse_schedule(seq_list: list[dict[str, Any]] | None) -> tuple[list[list[int]], str, str]:
    """Extract normalized [[dayIdx, periodIdx], ...], human timeText, and rooms."""
    slot_set: set[tuple[int, int]] = set()
    by_day: dict[int, list[int]] = {}
    rooms: list[str] = []

    for item in seq_list or []:
        room = str(item.get("romNO") or "").strip()
        if room and room not in rooms:
            rooms.append(room)

        wek = str(item.get("couWek") or "").strip()
        if wek not in WEEK_LABELS:
            continue
        day_idx = int(wek) - 1  # 0=Mon .. 6=Sun
        sec_str = str(item.get("section") or "")
        for token in sec_str.split(","):
            tok = token.strip().upper()
            if tok in PERIOD_INDEX:
                p_idx = PERIOD_INDEX[tok]
                slot_set.add((day_idx, p_idx))
                by_day.setdefault(day_idx, [])
                if p_idx not in by_day[day_idx]:
                    by_day[day_idx].append(p_idx)

    slots = sorted([d, p] for d, p in slot_set)

    # Build clean human-readable timeText (e.g. "一 D2–D4" or "二 DN–D6")
    day_parts: list[str] = []
    for d in sorted(by_day.keys()):
        p_list = sorted(by_day[d])
        w_label = WEEK_LABELS[str(d + 1)]
        # Group contiguous period indices
        runs: list[str] = []
        start = prev = p_list[0]
        for p in p_list[1:]:
            if p == prev + 1:
                prev = p
            else:
                runs.append(
                    PERIOD_ORDER[start] if start == prev else f"{PERIOD_ORDER[start]}–{PERIOD_ORDER[prev]}"
                )
                start = prev = p
        runs.append(
            PERIOD_ORDER[start] if start == prev else f"{PERIOD_ORDER[start]}–{PERIOD_ORDER[prev]}"
        )
        day_parts.append(f"{w_label} {'、'.join(runs)}")

    time_text = "／".join(day_parts) if day_parts else "不佔時段"
    rooms_text = "／".join(rooms) if rooms else "教室未定"
    return slots, time_text, rooms_text


def normalize_course(sem_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    ava_no = str(raw.get("avaNO") or "").strip()
    j_ava_no = str(raw.get("jAvaNO") or ava_no).strip()
    ava_cou_sn = int(raw.get("avaCouSn") or 0)
    jon_cou_sn = int(raw.get("jonCouSn") or 0)
    # Unique stable row key: prefer jAvaNO; append couSn only if missing
    code = j_ava_no or ava_no or f"SN{ava_cou_sn}_{jon_cou_sn}"

    slots, time_text, rooms_text = parse_schedule(raw.get("seqList"))

    # Collect all co-teachers cleanly
    teachers: list[str] = []
    main_tch = str(raw.get("tchCNa") or "").strip()
    if main_tch:
        teachers.append(main_tch)
    for t in raw.get("tchList") or []:
        t_name = str(t.get("tchCNa") or "").strip()
        if t_name and t_name not in teachers:
            teachers.append(t_name)
    teacher_text = "／".join(teachers) if teachers else "教師未定"

    credit_val = raw.get("credit")
    try:
        credit_f = float(credit_val or 0)
        credit = int(credit_f) if credit_f.is_integer() else round(credit_f, 1)
    except (ValueError, TypeError):
        credit = 0

    return {
        "sem_id": sem_id,
        "code": code,
        "main_code": ava_no or code,
        "ava_cou_sn": ava_cou_sn,
        "jon_cou_sn": jon_cou_sn,
        "ava_div": str(raw.get("avaDiv") or "").strip(),
        "dpt_no": str(raw.get("dptNO") or "").strip(),
        "gro_no": str(raw.get("groNO") or "").strip(),
        "dept_name": str(raw.get("avaDptCNa") or "").strip(),
        "sbj_no": str(raw.get("sbjNO") or "").strip(),
        "name": str(raw.get("couCNa") or "").strip(),
        "name_en": str(raw.get("couENa") or "").strip(),
        "credit": credit,
        "req_sel": str(raw.get("reqSel") or "").strip(),
        "req_sel_abr": str(raw.get("reqSelAbr") or "").strip(),
        "term": int(raw.get("term") or 0),
        "term_name": str(raw.get("termCNa") or "").strip(),
        "teacher": teacher_text,
        "teacher_skill": str(raw.get("tchSkill") or "").strip(),
        "lang": str(raw.get("teaLangCNa") or "").strip(),
        "ss_year": int(raw.get("ssYear") or 0),
        "sb_year": int(raw.get("sbYear") or 0),
        "cap": int(raw.get("totNum") or 0),
        "ext_cap": int(raw.get("outNum") or 0),
        "kind": str(raw.get("kind") or "").strip(),
        "kind_name": str(raw.get("couKindCNa") or "").strip(),
        "priority": str(raw.get("assignPriorityCNa") or "").strip(),
        "auth_code": str(raw.get("authCodeTag") or "").strip(),
        "ge_group": str(raw.get("gGroupCNa") or "").strip(),
        "ge_field": str(raw.get("gDptCNa") or "").strip(),
        "note": str(raw.get("avaNote") or "").strip(),
        "slots": slots,
        "time_text": time_text,
        "room": rooms_text,
    }


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS semesters (
            sem_id TEXT PRIMARY KEY,
            hy INTEGER NOT NULL,
            ht INTEGER NOT NULL,
            label TEXT NOT NULL,
            total_courses INTEGER NOT NULL,
            day_courses INTEGER NOT NULL,
            synced_at TEXT NOT NULL,
            source TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS courses (
            sem_id TEXT NOT NULL,
            code TEXT NOT NULL,
            main_code TEXT NOT NULL,
            ava_cou_sn INTEGER NOT NULL,
            jon_cou_sn INTEGER NOT NULL,
            ava_div TEXT NOT NULL,
            dpt_no TEXT NOT NULL,
            gro_no TEXT NOT NULL,
            dept_name TEXT NOT NULL,
            sbj_no TEXT NOT NULL,
            name TEXT NOT NULL,
            name_en TEXT NOT NULL,
            credit REAL NOT NULL,
            req_sel TEXT NOT NULL,
            req_sel_abr TEXT NOT NULL,
            term INTEGER NOT NULL,
            term_name TEXT NOT NULL,
            teacher TEXT NOT NULL,
            teacher_skill TEXT NOT NULL,
            lang TEXT NOT NULL,
            ss_year INTEGER NOT NULL,
            sb_year INTEGER NOT NULL,
            cap INTEGER NOT NULL,
            ext_cap INTEGER NOT NULL,
            kind TEXT NOT NULL,
            kind_name TEXT NOT NULL,
            priority TEXT NOT NULL,
            auth_code TEXT NOT NULL,
            ge_group TEXT NOT NULL,
            ge_field TEXT NOT NULL,
            note TEXT NOT NULL,
            slots_json TEXT NOT NULL,
            time_text TEXT NOT NULL,
            room TEXT NOT NULL,
            PRIMARY KEY (sem_id, code, ava_cou_sn, jon_cou_sn)
        );

        CREATE INDEX IF NOT EXISTS idx_courses_sem_div ON courses(sem_id, ava_div);
        CREATE INDEX IF NOT EXISTS idx_courses_sem_dpt ON courses(sem_id, dpt_no);
        CREATE INDEX IF NOT EXISTS idx_courses_sem_req ON courses(sem_id, req_sel);
        CREATE INDEX IF NOT EXISTS idx_courses_sem_name ON courses(sem_id, name);
        CREATE INDEX IF NOT EXISTS idx_courses_sem_code ON courses(sem_id, code);
        """
    )


def save_semester_to_db(
    conn: sqlite3.Connection,
    hy: int,
    ht: int,
    courses: list[dict[str, Any]],
    source: str,
) -> dict[str, Any]:
    sem_id = f"{hy}-{ht}"
    synced_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    day_count = sum(1 for c in courses if c["ava_div"] == "D")
    label = f"{hy} 學年度第 {ht} 學期"

    # Deduplicate rows if API pagination ever repeats an identical (code, ava_cou_sn, jon_cou_sn)
    seen: set[tuple[str, int, int]] = set()
    unique_courses: list[dict[str, Any]] = []
    for c in courses:
        key = (c["code"], c["ava_cou_sn"], c["jon_cou_sn"])
        if key in seen:
            continue
        seen.add(key)
        unique_courses.append(c)

    with conn:
        conn.execute("DELETE FROM courses WHERE sem_id = ?", (sem_id,))
        conn.executemany(
            """
            INSERT INTO courses (
                sem_id, code, main_code, ava_cou_sn, jon_cou_sn,
                ava_div, dpt_no, gro_no, dept_name, sbj_no,
                name, name_en, credit, req_sel, req_sel_abr,
                term, term_name, teacher, teacher_skill, lang,
                ss_year, sb_year, cap, ext_cap, kind,
                kind_name, priority, auth_code, ge_group, ge_field,
                note, slots_json, time_text, room
            ) VALUES (
                :sem_id, :code, :main_code, :ava_cou_sn, :jon_cou_sn,
                :ava_div, :dpt_no, :gro_no, :dept_name, :sbj_no,
                :name, :name_en, :credit, :req_sel, :req_sel_abr,
                :term, :term_name, :teacher, :teacher_skill, :lang,
                :ss_year, :sb_year, :cap, :ext_cap, :kind,
                :kind_name, :priority, :auth_code, :ge_group, :ge_field,
                :note, :slots_json, :time_text, :room
            )
            """,
            [
                {**c, "slots_json": json.dumps(c["slots"], separators=(",", ":"))}
                for c in unique_courses
            ],
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO semesters (
                sem_id, hy, ht, label, total_courses, day_courses, synced_at, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (sem_id, hy, ht, label, len(unique_courses), day_count, synced_at, source),
        )

    return {
        "semId": sem_id,
        "hy": hy,
        "ht": ht,
        "label": label,
        "totalCourses": len(unique_courses),
        "dayCourses": day_count,
        "syncedAt": synced_at,
        "source": source,
    }


def load_curated_notes() -> dict[str, dict[str, dict[str, str]]]:
    if not NOTES_PATH.exists():
        return {}
    return json.loads(NOTES_PATH.read_text(encoding="utf-8"))


def load_teacher_reviews() -> dict[str, Any]:
    if not REVIEWS_PATH.exists():
        return {"byTeacher": {}, "byCourseTeacher": {}}
    return json.loads(REVIEWS_PATH.read_text(encoding="utf-8"))


def match_teacher_review(
    reviews: dict[str, Any], teacher: str, course_name: str, code: str
) -> dict[str, Any] | None:
    by_ct = reviews.get("byCourseTeacher") or {}
    by_t = reviews.get("byTeacher") or {}

    if code in by_ct:
        return by_ct[code]

    # Try exact course+teacher key or primary teacher name
    primary_tch = teacher.split("／")[0].strip()
    norm_name = course_name.replace("（", "(").replace("）", ")").strip()
    for key in (f"{norm_name}|{primary_tch}", f"{course_name}|{primary_tch}", f"{course_name}|{teacher}"):
        if key in by_ct:
            return by_ct[key]

    if primary_tch in by_t:
        return by_t[primary_tch]
    return None


def export_static_bundles(conn: sqlite3.Connection) -> dict[str, Any]:
    """Export compact JSON & file://-compatible JS bundles from SQLite."""
    SEM_DIR.mkdir(parents=True, exist_ok=True)
    curated_all = load_curated_notes()
    reviews_all = load_teacher_reviews()

    # Check if syllabi table exists
    has_syllabi_table = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='syllabi'"
        ).fetchone()
    )

    sem_rows = conn.execute(
        "SELECT sem_id, hy, ht, label, total_courses, day_courses, synced_at, source "
        "FROM semesters ORDER BY hy DESC, ht DESC"
    ).fetchall()

    semesters_meta: list[dict[str, Any]] = []
    for row in sem_rows:
        sem_id, hy, ht, label, total_courses, day_courses, synced_at, source = row
        sem_notes = curated_all.get(sem_id, {})

        syllabi_map: dict[int, tuple[Any, ...]] = {}
        if has_syllabi_table:
            for sr in conn.execute(
                """
                SELECT jon_cou_sn, summary, obj_zh, grading_json, grading_text, grading_explain,
                       big_exam_pct, all_exam_pct, report_pct, participate_pct,
                       norms, book, has_outline
                FROM syllabi WHERE sem_id = ?
                """,
                (sem_id,),
            ).fetchall():
                syllabi_map[sr[0]] = sr

        course_rows = conn.execute(
            """
            SELECT code, main_code, ava_cou_sn, jon_cou_sn,
                   ava_div, dpt_no, gro_no, dept_name, sbj_no,
                   name, name_en, credit, req_sel, req_sel_abr,
                   term, term_name, teacher, teacher_skill, lang,
                   ss_year, sb_year, cap, ext_cap, kind,
                   kind_name, priority, auth_code, ge_group, ge_field,
                   note, slots_json, time_text, room
            FROM courses
            WHERE sem_id = ?
            ORDER BY ava_div, dpt_no, code
            """,
            (sem_id,),
        ).fetchall()

        # Build department list and compact course objects
        dept_counts: dict[str, dict[str, Any]] = {}
        compact_courses: list[dict[str, Any]] = []
        seen_codes: dict[str, int] = {}

        for r in course_rows:
            (
                code, main_code, ava_cou_sn, jon_cou_sn,
                ava_div, dpt_no, gro_no, dept_name, sbj_no,
                name, name_en, credit, req_sel, req_sel_abr,
                term, term_name, teacher, teacher_skill, lang,
                ss_year, sb_year, cap, ext_cap, kind,
                kind_name, priority, auth_code, ge_group, ge_field,
                note, slots_json, time_text, room,
            ) = r

            # Guarantee unique frontend id even if a code ever appears twice
            cnt = seen_codes.get(code, 0) + 1
            seen_codes[code] = cnt
            cid = code if cnt == 1 else f"{code}#{cnt}"

            credit_num = int(credit) if float(credit).is_integer() else round(float(credit), 1)
            slots = json.loads(slots_json)

            # Attach curated notes strictly by exact registration code so DK cross-listed
            # fee-bearing sections never inherit the regular department section's notes
            curated = sem_notes.get(code)
            syl = syllabi_map.get(jon_cou_sn)
            rev = match_teacher_review(reviews_all, teacher, name, code)

            item: dict[str, Any] = {
                "id": cid,
                "code": code,
                "div": ava_div,
                "dpt": dpt_no,
                "deptName": dept_name,
                "sbj": sbj_no,
                "name": name,
                "cr": credit_num,
                "reqSel": req_sel,
                "reqAbr": req_sel_abr,
                "term": term_name,
                "teacher": teacher,
                "yMin": ss_year,
                "yMax": sb_year,
                "cap": cap,
                "extCap": ext_cap,
                "kind": kind_name,
                "slots": slots,
                "timeText": time_text,
                "room": room,
            }
            if main_code and main_code != code:
                item["mainCode"] = main_code
            if lang and lang != "中文":
                item["lang"] = lang
            if priority:
                item["prio"] = priority
            if ge_group:
                item["geGroup"] = ge_group
            if ge_field:
                item["geField"] = ge_field
            if note:
                item["note"] = note
            if teacher_skill:
                item["skill"] = teacher_skill
            if auth_code and auth_code != "否":
                item["auth"] = auth_code

            if syl:
                (
                    _,
                    syl_summary,
                    syl_obj_zh,
                    syl_grading_json,
                    syl_grading_text,
                    syl_grading_explain,
                    syl_big_exam_pct,
                    syl_all_exam_pct,
                    syl_report_pct,
                    syl_part_pct,
                    syl_norms,
                    syl_book,
                    syl_has_outline,
                ) = syl
                item["sylStatus"] = "ok" if syl_has_outline else "empty"
                if syl_summary:
                    item["sylSummary"] = syl_summary
                if syl_obj_zh and syl_obj_zh != syl_summary:
                    item["sylFull"] = syl_obj_zh[:600]
                if syl_grading_text:
                    item["grading"] = syl_grading_text
                try:
                    g_parsed = json.loads(syl_grading_json) if syl_grading_json else []
                    if g_parsed:
                        item["gItems"] = [[x["name"], x["pct"]] for x in g_parsed]
                except Exception:
                    pass
                if syl_grading_explain:
                    item["gradingExplain"] = syl_grading_explain[:360]
                if syl_has_outline:
                    item["examPct"] = syl_big_exam_pct
                    item["allExamPct"] = syl_all_exam_pct
                    item["reportPct"] = syl_report_pct
                if syl_norms:
                    item["norms"] = syl_norms[:220]
                if syl_book:
                    item["book"] = syl_book[:180]

            if rev:
                item["sweet"] = rev.get("sweetness", "未確認")
                if rev.get("workload"):
                    item["load"] = rev["workload"]
                if rev.get("summary"):
                    item["review"] = rev["summary"]
                if rev.get("source"):
                    item["reviewSrc"] = rev["source"]

            if curated:
                item["shortWhat"] = curated.get("shortWhat", "")
                item["shortGrade"] = curated.get("shortGrade", "")
                item["detail"] = curated.get("detail", "")

            compact_courses.append(item)

            if dpt_no:
                entry = dept_counts.setdefault(
                    dpt_no, {"dpt": dpt_no, "names": {}, "count": 0, "dayCount": 0}
                )
                entry["count"] += 1
                if ava_div == "D":
                    entry["dayCount"] += 1
                # Strip trailing grade digit/class (e.g. "資管三甲" -> "資管") for cleaner label tally
                base_name = dept_name.rstrip("一二三四五六七甲乙丙丁AB ") or dept_name
                entry["names"][base_name] = entry["names"].get(base_name, 0) + 1

        departments = []
        for dpt_no, info in dept_counts.items():
            best_name = max(info["names"].items(), key=lambda kv: kv[1])[0]
            departments.append({
                "dpt": dpt_no,
                "label": best_name,
                "count": info["count"],
                "dayCount": info["dayCount"],
            })
        departments.sort(key=lambda d: (-d["dayCount"], d["dpt"]))

        sem_payload = {
            "semId": sem_id,
            "hy": hy,
            "ht": ht,
            "label": label,
            "totalCourses": len(compact_courses),
            "dayCourses": day_courses,
            "syncedAt": synced_at,
            "source": source,
            "departments": departments,
            "courses": compact_courses,
        }

        json_text = json.dumps(sem_payload, ensure_ascii=False, separators=(",", ":"))
        (SEM_DIR / f"{sem_id}.js").write_text(
            f"window.__FJU_SEMESTERS__ = window.__FJU_SEMESTERS__ || {{}};\n"
            f"window.__FJU_SEMESTERS__[{json.dumps(sem_id)}] = {json_text};\n",
            encoding="utf-8",
        )

        semesters_meta.append({
            "semId": sem_id,
            "hy": hy,
            "ht": ht,
            "label": label,
            "totalCourses": len(compact_courses),
            "dayCourses": day_courses,
            "syncedAt": synced_at,
            "source": source,
            "curatedCount": sum(1 for c in compact_courses if "shortWhat" in c),
        })

    manifest = {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "defaultSemester": semesters_meta[0]["semId"] if semesters_meta else "",
        "semesters": semesters_meta,
    }
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2)
    (DATA_DIR / "manifest.json").write_text(manifest_text + "\n", encoding="utf-8")
    (DATA_DIR / "manifest.js").write_text(
        f"window.__FJU_MANIFEST__ = {json.dumps(manifest, ensure_ascii=False, separators=(',', ':'))};\n",
        encoding="utf-8",
    )
    return manifest


def parse_sem_arg(raw: str) -> tuple[int, int]:
    cleaned = raw.strip().replace("/", "-")
    parts = cleaned.split("-")
    if len(parts) != 2 or not parts[0].isdigit() or parts[1] not in ("1", "2"):
        raise argparse.ArgumentTypeError(f"學期格式須為 <學年>-<1或2>，例如 115-2，收到：{raw}")
    hy, ht = int(parts[0]), int(parts[1])
    if hy < 100 or hy > 150:
        raise argparse.ArgumentTypeError(f"學年度超出合理範圍：{hy}")
    return hy, ht


def sync_semesters(sem_list: list[tuple[int, int]], *, rebuild_only: bool = False) -> dict[str, Any]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    try:
        init_db(conn)
        if not rebuild_only:
            for idx, (hy, ht) in enumerate(sem_list):
                if idx > 0:
                    time.sleep(0.8)
                raw_rows, source = fetch_semester_courses(hy, ht)
                sem_id = f"{hy}-{ht}"
                normalized = [normalize_course(sem_id, r) for r in raw_rows]
                meta = save_semester_to_db(conn, hy, ht, normalized, source)
                print(
                    f"[完成] {meta['semId']} 已存入 SQLite：{meta['totalCourses']} 門（日間部 {meta['dayCourses']} 門）"
                )
        manifest = export_static_bundles(conn)
        print(
            f"[匯出完成] manifest 含 {len(manifest['semesters'])} 個學期 -> "
            f"{', '.join(s['semId'] for s in manifest['semesters'])}"
        )
        return manifest
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="同步輔大各學期全校開課至 SQLite 資料庫並輸出前端資料檔")
    parser.add_argument(
        "semesters",
        nargs="*",
        type=parse_sem_arg,
        help="要同步的學期列表（例如：115-2 115-1）",
    )
    parser.add_argument(
        "--rebuild-only",
        action="store_true",
        help="不連網，僅從現有 data/courses.db 重新產生 JSON/JS 前端檔",
    )
    args = parser.parse_args()

    if not args.rebuild_only and not args.semesters:
        parser.error("請至少指定一個學期（例如 115-2），或加上 --rebuild-only")

    sync_semesters(args.semesters, rebuild_only=args.rebuild_only)


if __name__ == "__main__":
    main()
