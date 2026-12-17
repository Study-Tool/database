# Source Neutrality Rules

This repository (`Study-Tool/database`) enforces strict source neutrality across all public datasets, manifests, documentation, workflows, and relay documentation.

## 1. Core Principle

Public-facing surfaces MUST NOT name external third-party study-guide websites, expose `sourceUrl` provenance links in published JSON snapshots, or describe data collection using scraping terminology. Internal automated sync and refresh fetchers remain functional behind neutral public schemas and allowlisted internal modules.

## 2. Two-Tier Banned Pattern Specification

Case-insensitive checks apply across the repository:

1. **Brand & URL Pattern (`BRAND_URL_RE`):**
   ```regex
   (amauoed|jennysonline|jenny['\u2019]?\s*s\s*online|blogspot|docs\.google\.com/spreadsheets|sourceUrl)
   ```
   - `AMAOEd` (referring to the school/LMS itself in prose) is permitted; `AMAUOED` (the third-party site) is banned on public surfaces.
   - Bare `jenny` (appears in legitimate math/business quiz stems) and generic `spreadsheets` (appears in IT quiz stems) are excluded from the pattern to prevent false positives.

2. **Scraping Pattern (`SCRAP_RE`):**
   ```regex
   (scrap(?:e|ed|es|ing|er|ers)|web[-_ ]?scrap|auto[-_]?scrap)
   ```
   - Bare `scrap` noun (e.g., `"scrap tires"`) is excluded.
   - Legitimate IT quiz content (e.g., `"web scraping"` in `ITE6220`) may exist inside question payloads (`question`, `answer`, `answers`, `choices`, `wrongAnswers`).

## 3. Public Schema & Directory Contracts

- **Course Study Guides (`data/study-guides/<CODE>.json`):**
  - `tier`: `"study_guide"` (or `"study_guide_legacy"` for legacy migrated files).
  - `sourceName`: `"Study Guide"`.
  - Per-question `source`: `"study_guide"`.
  - Omit `sourceUrl`, `sourceUrls`, and third-party `sourceFormat` strings.
- **Study Archive Guides (`data/archive/<CODE>.json`, `_uncategorized.json`, `_crossref.json`):**
  - Course archive files: `sourceName: "Study Guide Archive"`, `sourceFormat: "Published study archive"`, per-question `source: "study_guide_archive"`, zero `sourceUrl`.
  - `_uncategorized.json`: `subjectName: "Uncategorized Study Archive"`, `sourceName: "Uncategorized Study Archive"`, `sourceFormat: "Uncategorized study archive"`, per-question `source: "uncategorized_archive"`, zero `sourceUrl`.
  - `_crossref.json`: `sourceName: "Uncategorized Study Archive"`, entry field `archiveAnswer` (no `sourceUrl`).
- **Primary / Community / Verified Tiers (`data/*.json`, `data/community/*.json`, `data/verified/*.json`):**
  - Use `"study_guide"` instead of third-party `source` tags.
  - Strip UI badge suffixes from `conflictHistory[].rejectedAnswer` and `alternateAnswers[].answer` via `scripts/merge_contributions.py` `clean_text()`.
  - Keep `data/`, `data/community/`, and `data/verified/` strictly synchronized.

## 4. Scanning Scope & Allowlist

- **Strict Public Surfaces (`BRAND_URL_RE` and `SCRAP_RE` full-file):**
  - `README.md`, `TERMS.md`, `SECURITY.md`, `AGENTS.md`, `docs/**` (except `docs/SOURCE_NEUTRALITY_RULES.md`), `relay/README.md`, `.github/**`.
- **Dataset Files (`data/**/*.json`):**
  - Full-file scan for `BRAND_URL_RE`.
  - Metadata-only scan (`tier`, `source`, `sourceName`, `sourceFormat`, `sourceUrl`, `evidenceType`, `conflictHistory[].rejectedAnswer`, `alternateAnswers[].answer`, and top-level keys) for `SCRAP_RE` so legitimate quiz payloads remain intact.
- **Explicit Internal Allowlist (upstream fetchers, replay markers, relay compatibility, tests, and guardrails):**
  - `scripts/refresh_study_guides.py`
  - `scripts/sync_archive_all.py`
  - `scripts/merge_study_guide_scratch.py`
  - `scripts/merge_contributions.py`
  - `scripts/check_source_neutrality.py`
  - `relay/worker.js` (internal upstream catalog host, `AMAUOED_CATALOG_URL` legacy alias, and transitional `data/amauoed/` lookup)
  - `tests/**`, `relay/test_*.mjs`, `docs/SOURCE_NEUTRALITY_RULES.md`, `.githooks/privacy-check`, `.github/workflows/privacy-check.yml`

## 5. Automated Enforcement

Run locally before committing and enforced in CI via `.github/workflows/privacy-check.yml`:

```sh
python3 scripts/check_source_neutrality.py
bash .githooks/privacy-check
```
