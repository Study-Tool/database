#!/usr/bin/env python3
"""Ingest, sanitize, and merge AMAUOED scratch study-guide JSONs into database/data/amauoed/."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlparse
from urllib.request import Request, urlopen

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import merge_contributions as mc
import refresh_study_guides as rsg

ROOT = SCRIPTS_DIR.parent
DEFAULT_OUTPUT_DIR = ROOT / "data" / "amauoed"
DEFAULT_SKIPPED_IN_FLIGHT = frozenset({
    "CS6207",
    "CS6209",
    "CS6302",
    "GE6116",
    "IT6200",
    "ITE6202",
    "MATH6200",
})
MULTI_URL_COURSE_OVERRIDES = {
    "IT6201": {
        "subjectName": "Data Communications and Networking 1 (Cisco Packet Tracer)",
        "primarySourceUrl": "https://amauoed.com/courses/it/data-communications-and-networking-1-6201-it",
    }
}

MIN_SEQUENTIAL_DELAY_SECONDS = 2.0
USER_AGENT = "AMAES-Study-Guide-Refresh/1.0 (sequential study-guide snapshot)"
_last_request_at = 0.0


def normalize_question_dedupe_key(text: str) -> str:
    return " ".join(str(text or "").strip().casefold().split())


def clean_option_list_preserving_html(raw_items) -> list[str]:
    """Clean choice/wrongAnswer strings using clean_scraped_text() while preserving literal HTML tags."""
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in raw_items or []:
        if not isinstance(raw, str):
            continue
        if mc.contains_prompt_leak(raw) or mc.UI_ARTIFACT_CHOICE_RE.search(raw):
            continue
        val = rsg.clean_scraped_text(raw)
        if not val or mc.contains_prompt_leak(val) or mc.UI_ARTIFACT_CHOICE_RE.search(val):
            continue
        key = val.casefold()
        if key not in seen:
            seen.add(key)
            cleaned.append(val)
    return cleaned


def sanitize_study_guide_item(item: dict, default_source_url: str = "") -> dict | None:
    """
    Sanitize a single AMAUOED study-guide Q&A entry using clean_scraped_text().
    Preserves literal HTML tags (<a>, <script>, <h1>) and valid short questions ("Who?", "Why?"),
    while rejecting prompt leaks, UI badges, truncated set expressions, and empty fields.
    """
    if not isinstance(item, dict):
        return None

    raw_q = item.get("question")
    if not isinstance(raw_q, str):
        raw_q = ""

    raw_a = item.get("answer")
    if not isinstance(raw_a, str) or not raw_a.strip():
        answers_list = item.get("answers")
        if isinstance(answers_list, list):
            parts = [str(a).strip() for a in answers_list if a is not None and str(a).strip()]
            raw_a = ", ".join(parts)
        else:
            raw_a = ""

    if mc.contains_prompt_leak(raw_q) or mc.contains_prompt_leak(raw_a):
        return None

    clean_q = rsg.clean_scraped_text(raw_q)
    clean_a = rsg.clean_scraped_text(raw_a)

    if not clean_q or not clean_a:
        return None
    if mc.contains_prompt_leak(clean_q) or mc.contains_prompt_leak(clean_a):
        return None
    if mc.UI_ARTIFACT_CHOICE_RE.search(clean_a):
        return None
    if mc.TRUNCATED_SET_EXPRESSION_RE.search(clean_q):
        return None
    if clean_a in mc.BROKEN_SET_FRAGMENT_ANSWERS or raw_a.strip() in mc.BROKEN_SET_FRAGMENT_ANSWERS:
        return None

    choices = clean_option_list_preserving_html(item.get("choices") or [])
    wrong_answers = clean_option_list_preserving_html(item.get("wrongAnswers") or [])
    source_url = str(item.get("sourceUrl") or default_source_url or "").strip()
    confirmations = item.get("confirmations")
    if not isinstance(confirmations, int) or confirmations < 1:
        confirmations = 1

    return {
        "question": clean_q,
        "answer": clean_a,
        "choices": choices,
        "wrongAnswers": wrong_answers,
        "verified": False,
        "confirmations": confirmations,
        "source": "amauoed",
        "evidenceType": "study_guide_candidate",
        "sourceUrl": source_url,
    }


def _resolve_merged_metadata(
    code: str,
    payloads: list[dict],
    source_urls: list[str],
    subject_name_override: str | None = None,
    primary_source_url_override: str | None = None,
) -> tuple[str, str]:
    override = MULTI_URL_COURSE_OVERRIDES.get(code)
    if override and (len(source_urls) > 1 or len(payloads) > 1):
        title = subject_name_override or override["subjectName"]
        primary_url = primary_source_url_override or override["primarySourceUrl"]
        return title, primary_url

    title = subject_name_override or ""
    if not title or title.strip().upper() == code:
        for payload in payloads:
            candidate = str(payload.get("subjectName") or "").strip()
            if candidate and candidate.upper() != code:
                title = candidate
                break
    if not title:
        title = code

    primary_url = primary_source_url_override or (source_urls[0] if source_urls else "")
    return title, primary_url


def merge_course_payloads(
    subject_code: str,
    payloads: list[dict],
    subject_name_override: str | None = None,
    primary_source_url_override: str | None = None,
) -> tuple[dict | None, dict]:
    """
    Merge and sanitize one or more AMAUOED scraped payloads for a single subjectCode.
    Returns (merged_payload_or_none, stats).
    """
    code = subject_code.strip().upper()
    source_urls: list[str] = []
    seen_urls: set[str] = set()
    timestamps: list[str] = []

    for payload in payloads:
        if not isinstance(payload, dict):
            continue
        for candidate_url in [payload.get("sourceUrl"), *(payload.get("sourceUrls") or [])]:
            if isinstance(candidate_url, str) and candidate_url.strip():
                u = candidate_url.strip()
                if u not in seen_urls:
                    seen_urls.add(u)
                    source_urls.append(u)
        for ts_key in ("updatedAt", "refreshedAt"):
            ts = payload.get(ts_key)
            if isinstance(ts, str) and ts.strip():
                timestamps.append(ts.strip())

    resolved_title, primary_url = _resolve_merged_metadata(
        code,
        payloads,
        source_urls,
        subject_name_override=subject_name_override,
        primary_source_url_override=primary_source_url_override,
    )
    if primary_url and primary_url not in seen_urls:
        source_urls.insert(0, primary_url)
        seen_urls.add(primary_url)
    elif primary_url and source_urls and source_urls[0] != primary_url:
        source_urls = [primary_url] + [u for u in source_urls if u != primary_url]

    merged_questions: list[dict] = []
    by_key: dict[str, dict] = {}
    rejected_count = 0
    deduped_count = 0

    for payload in payloads:
        if not isinstance(payload, dict):
            continue
        payload_url = str(payload.get("sourceUrl") or primary_url or "").strip()
        for raw_item in payload.get("questions") or []:
            sanitized = sanitize_study_guide_item(raw_item, default_source_url=payload_url)
            if sanitized is None:
                rejected_count += 1
                continue
            q_key = normalize_question_dedupe_key(sanitized["question"])
            if not q_key:
                rejected_count += 1
                continue
            if q_key in by_key:
                deduped_count += 1
                existing = by_key[q_key]
                existing_choices_keys = {c.casefold() for c in existing["choices"]}
                for c in sanitized["choices"]:
                    if c.casefold() not in existing_choices_keys:
                        existing["choices"].append(c)
                        existing_choices_keys.add(c.casefold())
                existing_wrong_keys = {w.casefold() for w in existing["wrongAnswers"]}
                for w in sanitized["wrongAnswers"]:
                    if w.casefold() not in existing_wrong_keys:
                        existing["wrongAnswers"].append(w)
                        existing_wrong_keys.add(w.casefold())
                continue
            by_key[q_key] = sanitized
            merged_questions.append(sanitized)

    stats = {
        "code": code,
        "kept": len(merged_questions),
        "rejected": rejected_count,
        "deduped": deduped_count,
        "sourceCount": len(source_urls),
    }

    if not merged_questions:
        return None, stats

    merged_questions.sort(key=lambda q: (q["question"].casefold(), q.get("sourceUrl", "")))
    timestamp = (
        max(timestamps)
        if timestamps
        else datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    )

    merged_payload: dict = {
        "subjectCode": code,
        "subjectName": resolved_title,
        "updatedAt": timestamp,
        "refreshedAt": timestamp,
        "tier": "study_guide",
        "sourceName": "AMAUOED",
        "sourceUrl": primary_url,
        "sourceFormat": "AMAUOED course answer cards",
        "verified": False,
        "totalQuestions": len(merged_questions),
        "questions": merged_questions,
    }
    if len(source_urls) > 1:
        merged_payload["sourceUrls"] = source_urls

    return merged_payload, stats


def write_study_guide_file(
    output_dir: Path,
    payload: dict,
    allow_legacy_migration: bool = True,
    dry_run: bool = False,
) -> str:
    """Write an unverified study_guide snapshot solely inside output_dir (database/data/amauoed/)."""
    code = str(payload["subjectCode"]).strip().upper()
    output_dir.mkdir(parents=True, exist_ok=True)
    target_path = output_dir / f"{code}.json"

    if target_path.exists():
        try:
            existing = json.loads(target_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            existing = {}
        is_study_guide = (
            isinstance(existing, dict)
            and existing.get("tier") == "study_guide"
            and existing.get("verified") is False
        )
        is_legacy_amauoed = (
            allow_legacy_migration
            and isinstance(existing, dict)
            and existing.get("tier") == "amauoed"
        )
        if not is_study_guide and not is_legacy_amauoed:
            return "skipped_protected"

    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    if target_path.exists():
        try:
            if target_path.read_text(encoding="utf-8") == serialized:
                return "unchanged"
        except OSError:
            pass
        status = "updated"
    else:
        status = "created"

    if not dry_run:
        target_path.write_text(serialized, encoding="utf-8")
    return status


def merge_scratch_directory(
    scratch_dir: Path,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    extra_files_by_code: dict[str, list[Path]] | None = None,
    include_skipped: bool = False,
    only_codes: set[str] | None = None,
    require_finished: bool = False,
    allow_legacy_migration: bool = True,
    dry_run: bool = False,
) -> dict:
    """
    Ingest scratch amauoed/<CODE>.json files (plus any extra per-code files for multi-URL merges)
    into output_dir while preserving skippedInFlight courses and root/verified/community tiers.
    """
    scratch_ama_dir = scratch_dir / "amauoed"
    if not scratch_ama_dir.exists():
        raise FileNotFoundError(f"Scratch amauoed directory not found: {scratch_ama_dir}")

    summary_path = scratch_dir / "scrape_summary.json"
    skipped_in_flight = set(DEFAULT_SKIPPED_IN_FLIGHT)
    if summary_path.exists():
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        if require_finished and not summary.get("finishedAt"):
            raise RuntimeError(f"Scratch scrape not finished yet (missing finishedAt in {summary_path})")
        if isinstance(summary.get("skippedInFlight"), list):
            skipped_in_flight = {str(c).strip().upper() for c in summary["skippedInFlight"] if c}

    files_by_code: dict[str, list[Path]] = {}
    for path in sorted(scratch_ama_dir.glob("*.json")):
        code = path.stem.strip().upper()
        files_by_code.setdefault(code, []).append(path)

    for code, extra_paths in (extra_files_by_code or {}).items():
        norm_code = code.strip().upper()
        files_by_code.setdefault(norm_code, []).extend(extra_paths)

    results = {
        "created": [],
        "updated": [],
        "unchanged": [],
        "skippedInFlight": [],
        "skippedProtected": [],
        "emptyAfterSanitization": [],
        "rejectedRows": 0,
        "dedupedRows": 0,
        "totalQuestionsWritten": 0,
    }

    normalized_only = {c.strip().upper() for c in only_codes} if only_codes else None

    for code in sorted(files_by_code):
        if normalized_only is not None and code not in normalized_only:
            continue
        if not include_skipped and normalized_only is None and code in skipped_in_flight:
            results["skippedInFlight"].append(code)
            continue

        payloads = []
        for path in files_by_code[code]:
            payloads.append(json.loads(path.read_text(encoding="utf-8")))

        merged_payload, stats = merge_course_payloads(code, payloads)
        results["rejectedRows"] += stats["rejected"]
        results["dedupedRows"] += stats["deduped"]

        if merged_payload is None:
            results["emptyAfterSanitization"].append(code)
            continue

        write_status = write_study_guide_file(
            output_dir,
            merged_payload,
            allow_legacy_migration=allow_legacy_migration,
            dry_run=dry_run,
        )
        if write_status == "created":
            results["created"].append(code)
            results["totalQuestionsWritten"] += merged_payload["totalQuestions"]
        elif write_status == "updated":
            results["updated"].append(code)
            results["totalQuestionsWritten"] += merged_payload["totalQuestions"]
        elif write_status == "unchanged":
            results["unchanged"].append(code)
            results["totalQuestionsWritten"] += merged_payload["totalQuestions"]
        else:
            results["skippedProtected"].append(code)

    return results


def fetch_sequential(
    url: str,
    delay_seconds: float = MIN_SEQUENTIAL_DELAY_SECONDS,
    max_attempts: int = 3,
) -> bytes:
    """Strictly sequential HTTP GET enforcing >= 2.0s delay between requests."""
    global _last_request_at
    effective_delay = max(float(delay_seconds), MIN_SEQUENTIAL_DELAY_SECONDS)
    last_error: Exception | None = None

    for attempt in range(1, max_attempts + 1):
        if _last_request_at > 0:
            wait = effective_delay - (time.monotonic() - _last_request_at)
            if wait > 0:
                time.sleep(wait)
        request = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,*/*"})
        try:
            with urlopen(request, timeout=30) as response:
                if response.status < 200 or response.status >= 300:
                    raise RuntimeError(f"HTTP {response.status}: {url}")
                return response.read()
        except HTTPError as error:
            if 400 <= error.code < 500:
                raise RuntimeError(f"Unable to fetch {url}: {error}") from error
            last_error = error
        except (URLError, TimeoutError, OSError) as error:
            last_error = error
        finally:
            _last_request_at = time.monotonic()
        if attempt < max_attempts:
            time.sleep(effective_delay * attempt)

    raise RuntimeError(f"Unable to fetch {url}: {last_error}") from last_error


def parse_program_links(document: str) -> list[str]:
    parser = rsg.TreeParser()
    parser.feed(document)
    urls: list[str] = []
    seen: set[str] = set()
    for anchor in parser.root.find_all(lambda node: node.tag == "a" and "/programs/" in node.attrs.get("href", "")):
        href = anchor.attrs.get("href", "").strip()
        full_url = urljoin("https://amauoed.com", href).split("#", 1)[0].rstrip("/")
        parsed = urlparse(full_url)
        if parsed.hostname != "amauoed.com" or parsed.path in ("", "/programs"):
            continue
        if full_url not in seen:
            seen.add(full_url)
            urls.append(full_url)
    return urls


def inspect_course_page(document: str, source_url: str) -> dict:
    """Return structured diagnostics for any AMAUOED course page (especially 0-question pages like NSCI6302)."""
    parser = rsg.TreeParser()
    parser.feed(document)
    cards = parser.root.find_all(lambda node: "card" in node.classes)
    list_items = parser.root.find_all(lambda node: node.tag == "li")
    success_nodes = parser.root.find_all(
        lambda node: "bg-success" in node.classes or "badge-success" in node.classes
    )
    strong_nodes = parser.root.find_all(lambda node: node.tag == "strong")
    parsed_questions = rsg.parse_amauoed_questions(document, source_url)
    answer_badge_text_hits = len(re.findall(r"\banswers?\b", document, flags=re.IGNORECASE))
    return {
        "sourceUrl": source_url,
        "htmlBytes": len(document.encode("utf-8", errors="replace")),
        "cardCount": len(cards),
        "listItemCount": len(list_items),
        "successBadgeCount": len(success_nodes),
        "strongTagCount": len(strong_nodes),
        "answerWordHits": answer_badge_text_hits,
        "parsedQuestionCount": len(parsed_questions),
    }


def discover_catalog_sequential(delay_seconds: float = MIN_SEQUENTIAL_DELAY_SECONDS) -> tuple[list[str], list[dict]]:
    """
    Sequentially inspect https://amauoed.com/courses and https://amauoed.com/programs (plus each program page),
    preserving every unique course URL (including duplicate subjectCode URLs such as both IT6201 pages).
    """
    courses_html = fetch_sequential("https://amauoed.com/courses", delay_seconds=delay_seconds).decode("utf-8", errors="replace")
    programs_html = fetch_sequential("https://amauoed.com/programs", delay_seconds=delay_seconds).decode("utf-8", errors="replace")

    program_urls = parse_program_links(programs_html)
    seen_course_urls: set[str] = set()
    catalog: list[dict] = []

    def _add_items(items: list[dict]) -> None:
        for item in items:
            url = str(item.get("url") or "").split("#", 1)[0].split("?", 1)[0].rstrip("/")
            if not url or url == "https://amauoed.com/courses" or url in seen_course_urls:
                continue
            seen_course_urls.add(url)
            catalog.append({
                "url": url,
                "title": item.get("title") or "",
                "code": str(item.get("code") or "").strip().upper(),
            })

    _add_items(rsg.parse_amauoed_catalog(courses_html))
    for prog_url in program_urls:
        prog_html = fetch_sequential(prog_url, delay_seconds=delay_seconds).decode("utf-8", errors="replace")
        _add_items(rsg.parse_amauoed_catalog(prog_html))

    return program_urls, catalog


def scrape_course_url_sequential(
    url: str,
    subject_code: str,
    subject_name: str = "",
    delay_seconds: float = MIN_SEQUENTIAL_DELAY_SECONDS,
    max_pages: int = 40,
) -> dict:
    """Sequentially scrape all pagination pages of a single AMAUOED course URL (>= 2.0s delay)."""
    base_url = url.split("?", 1)[0].rstrip("/")
    all_questions: list[dict] = []
    seen_keys: set[str] = set()
    pages_crawled = 0
    first_page_inspection: dict | None = None

    for page in range(1, max_pages + 1):
        page_url = base_url if page == 1 else f"{base_url}?page={page}"
        document = fetch_sequential(page_url, delay_seconds=delay_seconds).decode("utf-8", errors="replace")
        if page == 1:
            first_page_inspection = inspect_course_page(document, base_url)
        raw_questions = rsg.parse_amauoed_questions(document, base_url)
        if not raw_questions:
            break
        added = 0
        for raw_item in raw_questions:
            sanitized = sanitize_study_guide_item(raw_item, default_source_url=base_url)
            if sanitized is None:
                continue
            q_key = normalize_question_dedupe_key(sanitized["question"])
            if not q_key or q_key in seen_keys:
                continue
            seen_keys.add(q_key)
            all_questions.append(sanitized)
            added += 1
        if added == 0:
            break
        pages_crawled += 1

    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    code = subject_code.strip().upper()
    return {
        "subjectCode": code,
        "subjectName": subject_name or code,
        "updatedAt": now_iso,
        "refreshedAt": now_iso,
        "tier": "study_guide",
        "sourceName": "AMAUOED",
        "sourceUrl": base_url,
        "sourceFormat": "AMAUOED course answer cards",
        "verified": False,
        "totalQuestions": len(all_questions),
        "pages": pages_crawled,
        "inspection": first_page_inspection,
        "questions": all_questions,
    }


def find_catalog_gaps(catalog: list[dict], summary_data: dict) -> dict:
    """Identify duplicate-code URLs, missing codes, errored courses, and 0-question courses vs scrape_summary.json."""
    scraped_courses = summary_data.get("courses") or {}
    skipped = {str(c).strip().upper() for c in (summary_data.get("skippedInFlight") or [])}
    scraped_urls = {
        str(info.get("sourceUrl") or "").split("?", 1)[0].rstrip("/")
        for info in scraped_courses.values()
        if isinstance(info, dict)
    }

    unscraped_urls = []
    by_code: dict[str, list[dict]] = {}
    for item in catalog:
        code = str(item.get("code") or "").strip().upper()
        url = str(item.get("url") or "").split("?", 1)[0].rstrip("/")
        by_code.setdefault(code, []).append(item)
        if url and url not in scraped_urls and code not in skipped:
            unscraped_urls.append(item)

    duplicate_codes = {code: items for code, items in by_code.items() if len(items) > 1}
    zero_question_courses = [
        info for info in scraped_courses.values()
        if isinstance(info, dict) and int(info.get("totalQuestions") or 0) == 0
    ]
    return {
        "duplicateCodes": duplicate_codes,
        "unscrapedUrls": unscraped_urls,
        "zeroQuestionCourses": zero_question_courses,
        "errors": summary_data.get("errors") or {},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scratch-dir", type=Path, help="Path to scratch scrape directory containing amauoed/ and scrape_summary.json")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR, help="Target database/data/amauoed directory")
    parser.add_argument("--extra-json", action="append", default=[], help="Extra scraped JSON in CODE=PATH format to merge alongside scratch")
    parser.add_argument("--codes", help="Comma-separated list of subject codes to process")
    parser.add_argument("--include-skipped", action="store_true", help="Also overwrite skippedInFlight courses")
    parser.add_argument("--require-finished", action="store_true", help="Fail if scrape_summary.json lacks finishedAt")
    parser.add_argument("--dry-run", action="store_true", help="Report merge summary without writing files")
    parser.add_argument("--inspect-url", help="Sequentially fetch & inspect a single AMAUOED course URL (e.g. NSCI6302)")
    parser.add_argument("--scrape-url", help="Sequentially scrape a single AMAUOED course URL and write JSON to --scrape-out")
    parser.add_argument("--scrape-code", help="Subject code for --scrape-url")
    parser.add_argument("--scrape-title", default="", help="Optional subject title for --scrape-url")
    parser.add_argument("--scrape-out", type=Path, help="Output JSON path for --scrape-url")
    parser.add_argument("--discover-gaps", action="store_true", help="Sequentially discover /courses + /programs URLs and compare with scrape_summary.json")
    parser.add_argument("--delay", type=float, default=MIN_SEQUENTIAL_DELAY_SECONDS, help="Sequential HTTP delay in seconds (min 2.0)")
    args = parser.parse_args()

    delay_seconds = max(float(args.delay), MIN_SEQUENTIAL_DELAY_SECONDS)

    if args.inspect_url:
        doc = fetch_sequential(args.inspect_url, delay_seconds=delay_seconds).decode("utf-8", errors="replace")
        print(json.dumps(inspect_course_page(doc, args.inspect_url), indent=2))
        return 0

    if args.scrape_url:
        if not args.scrape_code or not args.scrape_out:
            print("--scrape-url requires --scrape-code and --scrape-out", file=sys.stderr)
            return 2
        scraped = scrape_course_url_sequential(
            args.scrape_url,
            args.scrape_code,
            subject_name=args.scrape_title,
            delay_seconds=delay_seconds,
        )
        args.scrape_out.parent.mkdir(parents=True, exist_ok=True)
        args.scrape_out.write_text(json.dumps(scraped, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({
            "subjectCode": scraped["subjectCode"],
            "sourceUrl": scraped["sourceUrl"],
            "totalQuestions": scraped["totalQuestions"],
            "pages": scraped["pages"],
            "inspection": scraped["inspection"],
        }, indent=2))
        return 0

    if args.discover_gaps:
        if not args.scratch_dir:
            print("--discover-gaps requires --scratch-dir", file=sys.stderr)
            return 2
        summary_path = args.scratch_dir / "scrape_summary.json"
        summary_data = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.exists() else {}
        programs, catalog = discover_catalog_sequential(delay_seconds=delay_seconds)
        gaps = find_catalog_gaps(catalog, summary_data)
        print(json.dumps({
            "programCount": len(programs),
            "catalogUrlCount": len(catalog),
            "duplicateCodes": gaps["duplicateCodes"],
            "unscrapedUrls": gaps["unscrapedUrls"],
            "zeroQuestionCourses": gaps["zeroQuestionCourses"],
            "errors": gaps["errors"],
        }, indent=2))
        return 0

    if not args.scratch_dir:
        parser.print_help(sys.stderr)
        return 2

    extra_files: dict[str, list[Path]] = {}
    for spec in args.extra_json:
        if "=" not in spec:
            print(f"Invalid --extra-json spec (expected CODE=PATH): {spec}", file=sys.stderr)
            return 2
        code_part, path_part = spec.split("=", 1)
        extra_files.setdefault(code_part.strip().upper(), []).append(Path(path_part).resolve())

    only_codes = {c.strip().upper() for c in args.codes.split(",") if c.strip()} if args.codes else None
    results = merge_scratch_directory(
        args.scratch_dir,
        output_dir=args.output_dir,
        extra_files_by_code=extra_files,
        include_skipped=args.include_skipped,
        only_codes=only_codes,
        require_finished=args.require_finished,
        dry_run=args.dry_run,
    )
    print(json.dumps(results, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
