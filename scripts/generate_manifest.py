#!/usr/bin/env python3
"""
Canonical Manifest & README Count Generator for AMAES Study Database.

Produces database/data/manifest.json using the single canonical counting rule
shared across the portal, course directory, and dashboard:
  - Skip entries without a non-empty question or non-empty answer/answers.
  - Deduplicate case-insensitively by normalized whitespace question text.
  - verifiedCount = deduplicated answer-bearing entries with verified !== false.
  - totalEntries = total deduplicated answer-bearing entries.
  - studyGuideCount = totalEntries - verifiedCount.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

COURSE_TITLE_MAP = {
    "BAMM6301": "International Business and Trade",
    "COMP6103": "Current Trends and Issues in Computing",
    "CS6200": "Human-Computer Interaction",
    "CS6201": "Discrete Structures 2",
    "CS6203": "Object-Oriented Programming",
    "CS6207": "Programming Languages",
    "CS6303": "Load Testing",
    "CS6304": "Modeling and Simulation",
    "CS6305": "CS Practicum",
    "CS6398": "CS Design Project 1",
    "FILI6201": "Kritikal na Pagbasa, Pagsulat at Pagsasalita",
    "FILI6301": "Pagsasaling Pampanitikan",
    "GE6116": "Science, Technology and Society",
    "HMS6301": "Hotel and Restaurant Business",
    "IT5262": "Information Assurance and Security",
    "IT6200": "Introduction to Human-Computer Interaction",
    "IT6314": "Web Application Development 1",
    "ITE6202": "Social and Professional Issues",
    "ITE6208": "Systems Integration and Architecture",
    "MATH6200": "Data Analysis",
    "MKTG6256": "Pricing Strategy",
    "NSCI6100": "Calculus-Based Physics 1",
    "OFAD6303A": "Events Management",
    "PHYED6102": "Rhythmic Activities",
    "PHYED6104": "Team Sports",
    "PHYED6105": "Physical Fitness and Wellness",
    "PHYED6200": "Team Sports",
}

WHITESPACE_RE = re.compile(r"\s+")
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def slugify(value: str) -> str:
    slug = NON_ALNUM_RE.sub("-", str(value or "").lower()).strip("-")
    return re.sub(r"-{2,}", "-", slug)


def classify_dept(code: str) -> tuple[str, str]:
    upper = str(code or "").upper()
    if re.match(r"^ITE?", upper):
        return ("it", "IT / ITE")
    if re.match(r"^(CS|COMP)", upper):
        return ("cs", "CS / COMP")
    if re.match(r"^(GE|FILI|ETHNS)", upper):
        return ("ge", "General Ed")
    if re.match(r"^(MATH|NSCI)", upper):
        return ("math", "Math & Science")
    return ("other", "PE / NSTP / Other")


def build_course_slug(code: str, title: str) -> str:
    code_slug = slugify(code)
    title_slug = slugify(title)
    if not title_slug or title_slug == code_slug:
        return code_slug
    if title_slug.endswith(f"-{code_slug}") or title_slug == code_slug:
        return title_slug
    return f"{title_slug}-{code_slug}"


def get_answer_text(question_obj: dict) -> str:
    if not isinstance(question_obj, dict):
        return ""
    answer = question_obj.get("answer")
    if isinstance(answer, str) and answer.strip():
        return answer.strip()
    answers = question_obj.get("answers")
    if isinstance(answers, list) and answers:
        cleaned = [str(a).strip() for a in answers if a is not None and str(a).strip()]
        if cleaned:
            return " | ".join(cleaned)
    return ""


def compute_course_counts(raw_questions: list) -> dict:
    seen = set()
    verified_count = 0
    total_entries = 0
    for q in raw_questions:
        if not isinstance(q, dict):
            continue
        q_text = str(q.get("question") or "").strip()
        ans_text = get_answer_text(q)
        if not q_text or not ans_text:
            continue
        dedupe_key = WHITESPACE_RE.sub(" ", q_text.lower())
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        total_entries += 1
        if q.get("verified") is not False:
            verified_count += 1
    return {
        "verifiedCount": verified_count,
        "totalEntries": total_entries,
        "studyGuideCount": total_entries - verified_count,
        "rawCount": len(raw_questions),
    }


def fix_total_questions_field(json_path: Path) -> bool:
    """Repair totalQuestions metadata drift so it equals len(questions)."""
    if not json_path.exists():
        return False
    try:
        data = json.loads(json_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    questions = data.get("questions")
    if not isinstance(questions, list):
        return False
    actual = len(questions)
    if data.get("totalQuestions") == actual:
        return False
    data["totalQuestions"] = actual
    json_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return True


def build_manifest(data_dir: Path, fix_totals: bool = False) -> dict:
    courses = []
    total_verified = 0
    total_entries = 0
    total_study_guide = 0
    total_raw = 0
    repaired_files = []

    for json_path in sorted(data_dir.glob("*.json")):
        if json_path.name == "manifest.json":
            continue
        if fix_totals:
            if fix_total_questions_field(json_path):
                repaired_files.append(str(json_path))
                code_stem = json_path.stem
                for tier in ("community", "verified"):
                    tier_path = data_dir / tier / f"{code_stem}.json"
                    if fix_total_questions_field(tier_path):
                        repaired_files.append(str(tier_path))

        raw_bytes = json_path.read_bytes()
        data = json.loads(raw_bytes.decode("utf-8"))
        if data.get("answerSharingDisabled"):
            continue

        code = str(data.get("subjectCode") or json_path.stem).strip().upper()
        raw_name = str(data.get("subjectName") or "").strip()
        title = raw_name if (raw_name and raw_name.upper() != code) else COURSE_TITLE_MAP.get(code, code)
        dept_slug, dept_label = classify_dept(code)
        slug = build_course_slug(code, title)
        canonical_path = f"/courses/{dept_slug}/{slug}"

        raw_questions = data.get("questions") if isinstance(data.get("questions"), list) else []
        counts = compute_course_counts(raw_questions)
        if counts["totalEntries"] == 0:
            continue

        updated_at = str(data.get("updatedAt") or "")
        updated_date = updated_at[:10] if len(updated_at) >= 10 else ""
        sha256 = hashlib.sha256(raw_bytes).hexdigest()

        courses.append({
            "code": code,
            "title": title,
            "dept": dept_slug,
            "deptLabel": dept_label,
            "slug": slug,
            "canonicalPath": canonical_path,
            "verifiedCount": counts["verifiedCount"],
            "totalEntries": counts["totalEntries"],
            "studyGuideCount": counts["studyGuideCount"],
            "rawCount": counts["rawCount"],
            "updatedAt": updated_at,
            "updatedDate": updated_date,
            "sha256": sha256,
        })

        total_verified += counts["verifiedCount"]
        total_entries += counts["totalEntries"]
        total_study_guide += counts["studyGuideCount"]
        total_raw += counts["rawCount"]

    courses.sort(key=lambda c: c["code"])

    # Use deterministic timestamp based on max updatedAt if available, else current UTC time
    updated_timestamps = sorted(c["updatedAt"] for c in courses if c.get("updatedAt"))
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    manifest = {
        "schemaVersion": 1,
        "generatedAt": generated_at,
        "latestCourseUpdatedAt": updated_timestamps[-1] if updated_timestamps else generated_at,
        "totals": {
            "courses": len(courses),
            "verifiedAnswers": total_verified,
            "totalEntries": total_entries,
            "studyGuideEntries": total_study_guide,
            "rawEntries": total_raw,
        },
        "courses": courses,
    }
    return manifest, repaired_files


def update_readme(repo_root: Path, manifest: dict) -> bool:
    readme_path = repo_root / "README.md"
    if not readme_path.exists():
        return False

    content = readme_path.read_text(encoding="utf-8")
    totals = manifest["totals"]
    courses = manifest["courses"]

    # 1. Update Course Archives table
    table_rows = [
        "<details>",
        "<summary><b>View active subject archives (Click to expand)</b></summary>",
        "<br>",
        "",
        "| Subject Code | Course Title | Verified Answers | Total Entries | Status |",
        "| :--- | :--- | :---: | :---: | :--- |",
    ]
    for c in courses:
        table_rows.append(
            f"| `{c['code']}` | {c['title']} | **{c['verifiedCount']}** | {c['totalEntries']} | Active |"
        )
    table_rows.append("")
    table_rows.append(
        "Course databases are stored in [`data/`](data/) as structured JSON files named by subject code (e.g., `CS6301.json`), indexed by [`data/manifest.json`](data/manifest.json)."
    )
    table_rows.append("")
    table_rows.append("</details>")
    table_content = "\n".join(table_rows)

    pattern = r"(## (?:Course Archives|Available Course Databases)\s*\n\n)([\s\S]*?)(\n\n---|\n\n##|$)"
    new_content = content
    if re.search(pattern, new_content):
        new_content = re.sub(pattern, f"\\1{table_content}\\3", new_content)

    # 2. Update Ecosystem Metrics rows if present
    new_content = re.sub(
        r"(\|\s*\*\*Active Subject Archives\*\*\s*\|\s*\*\*)[0-9,]+ Courses(\*\*)",
        rf"\g<1>{totals['courses']:,} Courses\2",
        new_content,
    )
    new_content = re.sub(
        r"(\|\s*\*\*Question Entries\*\*\s*\|)[^\n]+",
        (
            f"\\1 **{totals['verifiedAnswers']:,} Verified Answers ({totals['totalEntries']:,} Total Entries)** | "
            f"Canonical deduplicated answer-bearing counts from `data/manifest.json` "
            f"({totals['studyGuideEntries']:,} study-guide entries; {totals['rawEntries']:,} raw entries across `data/*.json`) |"
        ),
        new_content,
    )
    new_content = re.sub(
        r"^> The automated \[`Course Archives`\]\(#course-archives\) table below[^\n]+$",
        (
            f"> The automated [`Course Archives`](#course-archives) table below reports canonical deduplicated counts from "
            f"[`data/manifest.json`](data/manifest.json): **{totals['verifiedAnswers']:,} verified answers** and "
            f"**{totals['totalEntries']:,} total answer-bearing entries** across **{totals['courses']} courses** "
            f"({totals['rawEntries']:,} raw records in `data/*.json`)."
        ),
        new_content,
        flags=re.MULTILINE,
    )

    if new_content != content:
        readme_path.write_text(new_content, encoding="utf-8")
        return True
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate canonical database/data/manifest.json")
    parser.add_argument(
        "--data-dir",
        default=None,
        help="Path to database data directory (defaults to <repo>/data)",
    )
    parser.add_argument(
        "--fix-totals",
        action="store_true",
        help="Repair drifted totalQuestions metadata in data/*.json and synchronized tiers",
    )
    parser.add_argument(
        "--update-readme",
        action="store_true",
        help="Also update database/README.md table and metrics from the canonical manifest",
    )
    args = parser.parse_args()

    script_dir = Path(__file__).resolve().parent
    repo_root = script_dir.parent
    data_dir = Path(args.data_dir).resolve() if args.data_dir else (repo_root / "data")

    if not data_dir.exists():
        raise SystemExit(f"Data directory not found: {data_dir}")

    manifest, repaired = build_manifest(data_dir, fix_totals=args.fix_totals)
    manifest_path = data_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    readme_updated = False
    if args.update_readme:
        readme_updated = update_readme(repo_root, manifest)

    t = manifest["totals"]
    print(
        f"Generated {manifest_path}: {t['courses']} courses, "
        f"{t['verifiedAnswers']:,} verified answers, {t['totalEntries']:,} total entries "
        f"({t['rawEntries']:,} raw). Repaired totals: {len(repaired)}. README updated: {readme_updated}."
    )


if __name__ == "__main__":
    main()
