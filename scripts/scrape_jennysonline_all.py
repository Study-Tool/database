#!/usr/bin/env python3
"""Scrape, sanitize, deduplicate, and cross-reference Jenny's Online 'AMAES ALL Answers' sheet.

Outputs:
  - database/data/jennysonline/_uncategorized.json  (net-new uncategorized questions)
  - database/data/jennysonline/_crossref.json       (cross-reference agreement/conflict map for existing courses)
"""

from __future__ import annotations

import argparse
import csv
import html
import json
import re
import sys
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from urllib.request import Request, urlopen

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
DATA_DIR = ROOT_DIR / "data"
JENNY_DIR = DATA_DIR / "jennysonline"

sys.path.insert(0, str(SCRIPT_DIR))
import generate_manifest as gm  # noqa: E402
import merge_contributions as mc  # noqa: E402

BLOGGER_PAGE_URL = "https://jennysonline.blogspot.com/p/ama-online-lms-all-answers.html"
DEFAULT_SHEET_CSV_URL = (
    "https://docs.google.com/spreadsheets/d/e/"
    "2PACX-1vTfsDxrtADkSmMAAZdP0TYmFgMKCXyWuZqlvCyiO-lJAdPvJj_WkOJV73D-tARioexc2wsiChW9rcQZ"
    "/pub?gid=0&single=true&output=csv"
)
USER_AGENT = "AMAES-Study-Guide-Refresh/1.0 (public study-guide archive indexer)"

WHITESPACE_RE = re.compile(r"\s+")
ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\ufeff\u2060]")
HTML_TAG_RE = re.compile(r"<(?:br\s*/?|/?(?:p|div|span|b|i|u|strong|em|sub|sup|input|font|code|pre)\b[^>]*)>", re.IGNORECASE)
ANSWER_PREFIX_RE = re.compile(r"^(?:correct\s+)?answers?\s*:\s*", re.IGNORECASE)
QUESTION_PREFIX_RE = re.compile(r"^questions?\s*:\s*", re.IGNORECASE)
CORRECT_ANSWER_IS_RE = re.compile(r"\s*the\s+correct\s+answer\s+is\s*:?\s*", re.IGNORECASE)
SINGLE_OPTION_PREFIX_RE = re.compile(r"^(?:[a-d]\.\s+|[1-2]\.\s+)", re.IGNORECASE)
MULTIPART_MARKER_RE = re.compile(r"\([a-d]\).*\([b-d]\)", re.IGNORECASE)
EXCEL_DATE_RE = re.compile(
    r"^(?:\d{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|"
    r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2})$",
    re.IGNORECASE,
)
MOJIBAKE_HINT_RE = re.compile(r"(?:â€|Ã[\x80-\xbf]|Â[\xa0-\xbf]|Î[\x80-\xbf]|Ð[\x80-\xbf]|Ñ[\x80-\xbf])")
TRAILING_CORRECT_RE = re.compile(r"\s+correct\s*$", re.IGNORECASE)

CYRILLIC_TO_LATIN = str.maketrans({
    "\u0410": "A", "\u0430": "a",
    "\u0412": "B",
    "\u0421": "C", "\u0441": "c",
    "\u0415": "E", "\u0435": "e",
    "\u041d": "H",
    "\u0406": "I", "\u0456": "i",
    "\u041a": "K", "\u043a": "k",
    "\u041c": "M",
    "\u041e": "O", "\u043e": "o",
    "\u0420": "P", "\u0440": "p",
    "\u0422": "T",
    "\u0425": "X", "\u0445": "x",
    "\u0443": "y",
})


def repair_mojibake(text: str) -> str:
    """Safely recover UTF-8 bytes mis-decoded as cp1252/latin-1 and fold Cyrillic homoglyphs."""
    if not text:
        return ""
    out = text
    if MOJIBAKE_HINT_RE.search(out):
        for enc in ("cp1252", "latin-1"):
            try:
                fixed = out.encode(enc).decode("utf-8")
                if fixed and fixed != out:
                    out = fixed
                    break
            except (UnicodeEncodeError, UnicodeDecodeError):
                continue
    # Fold stray Cyrillic homoglyphs when embedded in predominantly Latin text
    if any("\u0400" <= ch <= "\u04ff" for ch in out):
        latin_count = sum(1 for ch in out if ("A" <= ch <= "Z") or ("a" <= ch <= "z"))
        if latin_count >= 3:
            out = out.translate(CYRILLIC_TO_LATIN)
    return out


def sanitize_cell(raw: str, is_answer: bool = False) -> str:
    if not isinstance(raw, str):
        return ""
    s = raw.replace("\r\n", "\n").replace("\r", "\n")
    s = s.replace("\xa0", " ")
    s = ZERO_WIDTH_RE.sub("", s)
    s = html.unescape(s)
    s = HTML_TAG_RE.sub(" ", s)
    s = repair_mojibake(s)
    # Remove any lingering C1 control chars (0x80-0x9f) that break rendering
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", "", s)
    # Apply safe QP decoding & UI badge cleanup from merge_contributions
    s = mc.clean_text(s)
    if is_answer:
        s = ANSWER_PREFIX_RE.sub("", s).strip()
        s = CORRECT_ANSWER_IS_RE.sub("", s).strip()
        if not MULTIPART_MARKER_RE.search(s):
            s = SINGLE_OPTION_PREFIX_RE.sub("", s).strip()
    else:
        s = QUESTION_PREFIX_RE.sub("", s).strip()
    s = WHITESPACE_RE.sub(" ", s).strip()
    return s


def norm_key(text: str) -> str:
    return WHITESPACE_RE.sub(" ", str(text or "").strip().lower())


def norm_answer_for_compare(text: str) -> str:
    s = norm_key(text)
    s = TRAILING_CORRECT_RE.sub("", s).strip()
    s = s.rstrip(".")
    return s


def is_confirmed_inverted_pair(raw_a: str, raw_b: str) -> bool:
    """Detect rows where Col A is clearly a full question and Col B is a short answer."""
    a = raw_a.strip()
    b = raw_b.strip()
    if a.endswith("?") and len(a) >= 35 and len(b) <= 30 and not b.endswith("?"):
        # Exclude legitimate question-form answers where Col B describes a question
        if not re.search(r"\banswers?\s+the\s+question\b|\basks?\b", b, re.IGNORECASE):
            return True
    return False


def load_existing_course_index(data_dir: Path) -> dict[str, list[dict]]:
    """Build normalized question -> list of course records across data/*.json and data/amauoed/*.json."""
    by_q: dict[str, list[dict]] = {}
    disabled_codes: set[str] = set()

    for root_path in sorted(data_dir.glob("*.json")):
        if root_path.name == "manifest.json":
            continue
        try:
            data = json.loads(root_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        code = str(data.get("subjectCode") or root_path.stem).strip().upper()
        if data.get("answerSharingDisabled"):
            disabled_codes.add(code)
            continue
        for q in data.get("questions", []) or []:
            if not isinstance(q, dict):
                continue
            if str(q.get("source") or "").strip().lower() == "anomaly_demoted":
                continue
            q_text = str(q.get("question") or "").strip()
            ans_text = gm.get_answer_text(q)
            if not q_text or not ans_text:
                continue
            key = norm_key(q_text)
            by_q.setdefault(key, []).append({
                "code": code,
                "answer": ans_text,
                "verified": q.get("verified") is not False,
                "tier": "verified" if q.get("verified") is not False else "community",
            })

    ama_dir = data_dir / "amauoed"
    if ama_dir.exists():
        for ama_path in sorted(ama_dir.glob("*.json")):
            try:
                data = json.loads(ama_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            code = str(data.get("subjectCode") or ama_path.stem).strip().upper()
            if code in disabled_codes or data.get("answerSharingDisabled"):
                continue
            for q in data.get("questions", []) or []:
                if not isinstance(q, dict):
                    continue
                q_text = str(q.get("question") or "").strip()
                ans_text = gm.get_answer_text(q)
                if not q_text or not ans_text:
                    continue
                key = norm_key(q_text)
                existing_codes = {r["code"] for r in by_q.get(key, ())}
                if code in existing_codes:
                    continue
                by_q.setdefault(key, []).append({
                    "code": code,
                    "answer": ans_text,
                    "verified": False,
                    "tier": "amauoed",
                })

    return by_q


def process_csv_text(
    csv_text: str,
    existing_index: dict[str, list[dict]],
    source_url: str = BLOGGER_PAGE_URL,
) -> tuple[dict, dict]:
    raw_rows = 0
    dropped_empty = 0
    dropped_identical = 0
    dropped_prompt_leak = 0
    swapped_inverted = 0
    valid_rows = 0

    grouped: dict[str, dict] = {}

    for row in csv.reader(StringIO(csv_text, newline="")):
        raw_rows += 1
        if len(row) < 2:
            dropped_empty += 1
            continue
        raw_a = row[0] if isinstance(row[0], str) else ""
        raw_b = row[1] if isinstance(row[1], str) else ""
        if not raw_a.strip() or not raw_b.strip():
            dropped_empty += 1
            continue

        if is_confirmed_inverted_pair(raw_a, raw_b):
            raw_a, raw_b = raw_b, raw_a
            swapped_inverted += 1

        is_truncated = len(raw_b.strip()) == 255
        clean_a = sanitize_cell(raw_a, is_answer=True)
        clean_q = sanitize_cell(raw_b, is_answer=False)

        if not clean_a or not clean_q:
            dropped_empty += 1
            continue
        if norm_key(clean_a) == norm_key(clean_q):
            dropped_identical += 1
            continue
        if mc.is_ui_artifact_choice(clean_a) or mc.is_ui_artifact_choice(clean_q):
            dropped_prompt_leak += 1
            continue

        valid_rows += 1
        q_key = norm_key(clean_q)
        a_norm = norm_answer_for_compare(clean_a)
        is_excel_date = bool(EXCEL_DATE_RE.match(clean_a))

        bucket = grouped.get(q_key)
        if bucket is None:
            grouped[q_key] = {
                "question": clean_q,
                "answer": clean_a,
                "answersByNorm": {a_norm: clean_a},
                "truncated": is_truncated,
                "excelDateSuspect": is_excel_date,
                "count": 1,
            }
        else:
            bucket["count"] += 1
            if is_truncated:
                bucket["truncated"] = True
            if is_excel_date:
                bucket["excelDateSuspect"] = True
            if a_norm not in bucket["answersByNorm"]:
                bucket["answersByNorm"][a_norm] = clean_a
            # Prefer a longer non-truncated question spelling if available
            if len(clean_q) > len(bucket["question"]) and not is_truncated:
                bucket["question"] = clean_q

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    crossref_entries: dict[str, dict] = {}
    uncategorized_questions: list[dict] = []

    agree_count = 0
    conflict_count = 0
    internal_conflict_groups = 0
    truncated_uncat = 0
    excel_date_uncat = 0

    for q_key in sorted(grouped.keys()):
        bucket = grouped[q_key]
        answers_map = bucket["answersByNorm"]
        is_internal_conflict = len(answers_map) > 1
        if is_internal_conflict:
            internal_conflict_groups += 1

        primary_answer = bucket["answer"]
        alt_answers = [v for k, v in answers_map.items() if v != primary_answer]

        db_matches = existing_index.get(q_key)
        if db_matches:
            codes = sorted({m["code"] for m in db_matches})
            # Check agreement against highest-trust (verified first) DB answers
            db_verified = [m for m in db_matches if m["verified"]]
            check_pool = db_verified if db_verified else db_matches
            db_norm_answers = {norm_answer_for_compare(m["answer"]) for m in check_pool}
            jenny_norm_answers = set(answers_map.keys())
            agrees = bool(db_norm_answers & jenny_norm_answers) and not is_internal_conflict
            status = "agree" if agrees else "conflict"
            if status == "agree":
                agree_count += 1
            else:
                conflict_count += 1

            xref_item: dict = {
                "courses": codes,
                "status": status,
                "jennyAnswer": primary_answer,
            }
            if is_internal_conflict:
                xref_item["conflicted"] = True
                xref_item["alternateAnswers"] = alt_answers
            if bucket["truncated"]:
                xref_item["truncated"] = True
            crossref_entries[q_key] = xref_item
        else:
            q_obj: dict = {
                "question": bucket["question"],
                "answer": primary_answer,
                "verified": False,
                "source": "jennysonline_global",
                "evidenceType": "uncategorized_fallback",
            }
            if bucket["truncated"]:
                q_obj["truncated"] = True
                truncated_uncat += 1
            if is_internal_conflict:
                q_obj["conflicted"] = True
                q_obj["alternateAnswers"] = alt_answers
            if bucket["excelDateSuspect"]:
                q_obj["excelDateSuspect"] = True
                excel_date_uncat += 1
            uncategorized_questions.append(q_obj)

    crossref_payload = {
        "schemaVersion": 1,
        "sourceName": "Jenny's Online",
        "sourceUrl": source_url,
        "generatedAt": now_iso,
        "stats": {
            "rawRows": raw_rows,
            "droppedEmpty": dropped_empty,
            "droppedIdentical": dropped_identical,
            "droppedPromptLeak": dropped_prompt_leak,
            "swappedInverted": swapped_inverted,
            "validRows": valid_rows,
            "uniqueQuestions": len(grouped),
            "matchedQuestions": len(crossref_entries),
            "agreeCount": agree_count,
            "conflictCount": conflict_count,
            "uncategorizedCount": len(uncategorized_questions),
            "internalConflictGroups": internal_conflict_groups,
            "truncatedUncategorized": truncated_uncat,
            "excelDateSuspectUncategorized": excel_date_uncat,
        },
        "entries": crossref_entries,
    }

    uncategorized_payload = {
        "subjectCode": "UNCATEGORIZED",
        "subjectName": "Uncategorized (Jenny's Online Archive)",
        "updatedAt": now_iso,
        "refreshedAt": now_iso,
        "tier": "study_guide",
        "sourceName": "Jenny's Online",
        "sourceUrl": source_url,
        "sourceFormat": "Published Google Sheet CSV (ALL Answers)",
        "verified": False,
        "uncategorized": True,
        "totalQuestions": len(uncategorized_questions),
        "questions": uncategorized_questions,
    }

    return uncategorized_payload, crossref_payload


def fetch_csv(url: str) -> str:
    req = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/csv,*/*"})
    with urlopen(req, timeout=45) as resp:
        if resp.status < 200 or resp.status >= 300:
            raise RuntimeError(f"HTTP {resp.status} fetching {url}")
        return resp.read().decode("utf-8-sig", errors="replace")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", default=str(DATA_DIR), help="Path to database/data directory")
    parser.add_argument("--csv-url", default=DEFAULT_SHEET_CSV_URL, help="Published Google Sheet CSV URL")
    parser.add_argument("--input-csv", default="", help="Optional local CSV file path instead of HTTP fetch")
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    jenny_dir = data_dir / "jennysonline"
    jenny_dir.mkdir(parents=True, exist_ok=True)

    if args.input_csv:
        csv_text = Path(args.input_csv).read_text(encoding="utf-8-sig", errors="replace")
    else:
        print(f"Fetching Jenny's Online ALL Answers CSV from {args.csv_url} ...")
        csv_text = fetch_csv(args.csv_url)

    existing_index = load_existing_course_index(data_dir)
    uncat_payload, crossref_payload = process_csv_text(csv_text, existing_index)

    uncat_path = jenny_dir / "_uncategorized.json"
    crossref_path = jenny_dir / "_crossref.json"

    uncat_path.write_text(json.dumps(uncat_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    crossref_path.write_text(json.dumps(crossref_payload, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")

    s = crossref_payload["stats"]
    print(
        f"Jenny's Online ALL Answers processed: {s['rawRows']} raw -> {s['validRows']} valid "
        f"({s['uniqueQuestions']} unique Qs) | matched={s['matchedQuestions']} "
        f"(agree={s['agreeCount']}, conflict={s['conflictCount']}) | "
        f"uncategorized={s['uncategorizedCount']} (internalConflicts={s['internalConflictGroups']}, "
        f"truncatedUncat={s['truncatedUncategorized']}, excelDates={s['excelDateSuspectUncategorized']})"
    )
    print(f"Wrote {uncat_path} ({uncat_path.stat().st_size:,} B) and {crossref_path} ({crossref_path.stat().st_size:,} B)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
