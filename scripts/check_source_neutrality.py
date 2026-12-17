#!/usr/bin/env python3
"""
Standalone Source Neutrality Guardrail for Study-Tool/database.

Checks public datasets, manifests, documentation, workflows, and non-allowlisted
scripts for third-party brand names, sourceUrl fields, and scraping terminology
according to docs/SOURCE_NEUTRALITY_RULES.md.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

BRAND_URL_RE = re.compile(
    r"(amauoed|jennysonline|jenny['\u2019]?\s*s\s*online|blogspot|docs\.google\.com/spreadsheets|sourceUrl)",
    re.IGNORECASE,
)
SCRAP_RE = re.compile(
    r"(scrap(?:e|ed|es|ing|er|ers)|web[-_ ]?scrap|auto[-_]?scrap)",
    re.IGNORECASE,
)

METADATA_FIELDS = (
    "tier",
    "source",
    "sourceName",
    "sourceFormat",
    "sourceUrl",
    "evidenceType",
)

ALLOWLIST_EXACT = {
    "scripts/refresh_study_guides.py",
    "scripts/sync_archive_all.py",
    "scripts/merge_study_guide_scratch.py",
    "scripts/merge_contributions.py",
    "scripts/check_source_neutrality.py",
    "relay/worker.js",
    "docs/SOURCE_NEUTRALITY_RULES.md",
    ".githooks/privacy-check",
    ".github/workflows/privacy-check.yml",
}

BINARY_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".pyc", ".sqlite", ".db",
}


def is_allowlisted(rel_path: str) -> bool:
    if rel_path in ALLOWLIST_EXACT:
        return True
    if rel_path.startswith("tests/"):
        return True
    if rel_path.startswith("relay/test_") and rel_path.endswith(".mjs"):
        return True
    return False


def iter_repo_files(repo_root: Path) -> list[Path]:
    try:
        res = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=True,
        )
        paths: list[Path] = []
        for line in res.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            p = repo_root / line
            if p.is_file():
                paths.append(p)
        return sorted(paths)
    except Exception:
        return sorted(
            p for p in repo_root.rglob("*")
            if p.is_file() and ".git" not in p.parts and "__pycache__" not in p.parts
        )


def scan_data_json(path: Path, rel_path: str) -> list[str]:
    violations: list[str] = []
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return [f"{rel_path}: failed to read UTF-8 ({exc})"]

    for idx, line in enumerate(raw.splitlines(), start=1):
        m = BRAND_URL_RE.search(line)
        if m:
            violations.append(f"{rel_path}:{idx}: banned brand/URL token {m.group(0)!r}")
            if len(violations) >= 10:
                return violations

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        violations.append(f"{rel_path}: invalid JSON ({exc})")
        return violations

    if isinstance(payload, dict):
        for k in payload.keys():
            if SCRAP_RE.search(str(k)):
                violations.append(f"{rel_path}: banned key {k!r}")
        for field in METADATA_FIELDS:
            if field in payload and SCRAP_RE.search(str(payload[field])):
                violations.append(f"{rel_path}: banned metadata {field}={payload[field]!r}")
        for q_idx, q in enumerate(payload.get("questions", []) or []):
            if not isinstance(q, dict):
                continue
            for field in METADATA_FIELDS:
                if field in q and SCRAP_RE.search(str(q[field])):
                    violations.append(f"{rel_path}: questions[{q_idx}].{field}={q[field]!r}")
            sources = q.get("sources")
            if isinstance(sources, list):
                for s_idx, src in enumerate(sources):
                    if src is not None and SCRAP_RE.search(str(src)):
                        violations.append(f"{rel_path}: questions[{q_idx}].sources[{s_idx}]={src!r}")
            elif sources is not None and SCRAP_RE.search(str(sources)):
                violations.append(f"{rel_path}: questions[{q_idx}].sources={sources!r}")
            for ch in q.get("conflictHistory") or []:
                if isinstance(ch, dict):
                    ch_src = str(ch.get("source") or "")
                    if SCRAP_RE.search(ch_src):
                        violations.append(f"{rel_path}: questions[{q_idx}].conflictHistory.source={ch_src[:80]!r}")
                    rej = str(ch.get("rejectedAnswer") or "")
                    if SCRAP_RE.search(rej):
                        violations.append(f"{rel_path}: questions[{q_idx}].conflictHistory.rejectedAnswer={rej[:80]!r}")
            for alt in q.get("alternateAnswers") or []:
                if isinstance(alt, dict):
                    alt_src = str(alt.get("source") or "")
                    if SCRAP_RE.search(alt_src):
                        violations.append(f"{rel_path}: questions[{q_idx}].alternateAnswers.source={alt_src[:80]!r}")
                    ans = str(alt.get("answer") or "")
                    if SCRAP_RE.search(ans):
                        violations.append(f"{rel_path}: questions[{q_idx}].alternateAnswers.answer={ans[:80]!r}")

    return violations


def scan_text_file(path: Path, rel_path: str) -> list[str]:
    if path.suffix.lower() in BINARY_EXTENSIONS:
        return []
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return []

    violations: list[str] = []
    for idx, line in enumerate(raw.splitlines(), start=1):
        m_brand = BRAND_URL_RE.search(line)
        if m_brand:
            violations.append(f"{rel_path}:{idx}: banned brand/URL token {m_brand.group(0)!r}")
        m_scrap = SCRAP_RE.search(line)
        if m_scrap:
            violations.append(f"{rel_path}:{idx}: banned scraping token {m_scrap.group(0)!r}")
    return violations


def run_check(repo_root: Path = ROOT) -> list[str]:
    all_violations: list[str] = []
    for path in iter_repo_files(repo_root):
        rel_path = path.relative_to(repo_root).as_posix()
        if is_allowlisted(rel_path):
            continue
        if rel_path.startswith("data/") and path.suffix.lower() == ".json":
            all_violations.extend(scan_data_json(path, rel_path))
        else:
            all_violations.extend(scan_text_file(path, rel_path))
    return all_violations


def main() -> int:
    violations = run_check(ROOT)
    if violations:
        print("Source neutrality check failed:", file=sys.stderr)
        for v in violations[:50]:
            print(f"  - {v}", file=sys.stderr)
        if len(violations) > 50:
            print(f"  ... and {len(violations) - 50} more.", file=sys.stderr)
        return 1
    print("Source neutrality check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
