# Database Schema & Directory Architecture

This document defines the storage schemas, directory hierarchy, canonical manifest, and study-guide refresh flow used across `Study-Tool/database`.

---

## 1. Directory Structure

```text
database/
├── data/
│   ├── manifest.json            # Canonical totals, per-course counts, slugs & SHA-256 hashes
│   ├── [SUBCODE].json           # Unified primary course database (e.g. CS6204.json)
│   ├── verified/
│   │   └── [SUBCODE].json       # High-consensus & Moodle-verified ground truth
│   ├── community/
│   │   └── [SUBCODE].json       # Community submissions archive with confirmation counts
│   ├── study-guides/
│   │   └── [SUBCODE].json       # Unverified study-guide baseline
│   └── archive/
│       └── [SUBCODE].json       # Unverified study-archive baseline
├── migrations/                  # Cloudflare D1 SQL migrations (0001..0005)
├── relay/                       # Cloudflare Worker relay source & Node tests
├── scripts/                     # Merge, manifest, D1 export/triage & study-guide refresh tools
└── tests/                       # Python unittest integrity & sanitization suite
```

### Purpose of Each Data Tier

1. **`data/[SUBCODE].json` (Unified Course Bank)**: Combines verified Moodle evidence, community entries, and study-guide entries (distinguished by `verified`, `isAiSuggestion`, and `source`).
2. **`data/verified/[SUBCODE].json` (Verified Review Key)**: Contains entries confirmed by Moodle review screens (`review_screen`, `moodle_review`, `official_review`, `Grades-Harvester`), 100%-score attempts (`moodle_100_percent`), or `confirmations >= 2` (excluding AI suggestions). Used for high-confidence auto-selection.
3. **`data/community/[SUBCODE].json` (Community Archive)**: Mirrors the merged community pool and confirmation counters (`confirmations`).
4. **`data/study-guides/[SUBCODE].json` (Study-Guide Tier)**: Unverified reference baseline (`verified: false`) synchronized from community study guides. Never promoted directly into the verified tier.
5. **`data/archive/[SUBCODE].json` (Study-Archive Tier)**: Unverified source snapshot (`verified: false`) refreshed from published study archives via `scripts/refresh_study_guides.py` and `scripts/sync_archive_all.py`.

### Study-Guide Refresh Queue & Workflows
- Monthly scheduled refreshes run via `.github/workflows/refresh-study-guides.yml` (`scripts/refresh_study_guides.py`).
- On-demand student refresh requests from the extension hit `POST /study-guides/refresh` on the Cloudflare relay, which validates the course code against `PUBLIC_DATABASE_RAW_URL`, hashes `X-AMAES-Installation`, and queues the request in D1 (`study_guide_refresh_requests` with `issue_number = NULL`).
- Maintainers or CI export pending refresh requests using `scripts/export-d1-triage.mjs` (`GET /v1/triage/export`) and run `.github/workflows/refresh-requested-study-guide.yml` via `workflow_dispatch` (`course_code` input).

---

## 2. Course Database JSON Schema

Example aligned with `data/CS6204.json`:

```json
{
  "subjectCode": "CS6204",
  "subjectName": "Computer Architecture and Organization",
  "updatedAt": "2026-12-11T04:58:03Z",
  "totalQuestions": 189,
  "questions": [
    {
      "question": "______ are used to correct the error(s) present in the received data (bit stream) so that, we will get the original data.",
      "answer": "Error correction codes",
      "choices": [
        "a. Error correction parity",
        "b. Error correction codes",
        "c. Error detection codes",
        "d. Error detection parity"
      ],
      "questionType": "multichoice",
      "wrongAnswers": [],
      "wrongAnswerEvidence": false,
      "verified": true,
      "isAiSuggestion": false,
      "confirmations": 67,
      "source": "review_screen",
      "originType": "quiz",
      "originLabel": "Quiz",
      "firstSeenAt": "2026-09-15T03:04:15Z",
      "lastVerifiedAt": "2026-12-11T04:58:03Z"
    }
  ]
}
```

---

## 3. Field Specifications

### Root Course Object

| Field | Type | Description |
| :--- | :--- | :--- |
| `subjectCode` | `string` | Normalized uppercase course code (e.g., `CS6204`, `ITE6200`). |
| `subjectName` | `string` | Full human-readable course title. |
| `updatedAt` | `string` | ISO 8601 UTC timestamp of the latest course merge. |
| `totalQuestions` | `integer` | Total number of objects in `questions` (`rawCount` in `manifest.json`). |
| `reviewabilityStatus` | `string` | Optional restriction flag preserved across primary and verified tiers when present. |
| `questions` | `array` | Array of Question Objects sorted alphabetically by `question`. |

### Question Object

| Field | Type | Description |
| :--- | :--- | :--- |
| `question` | `string` | Cleaned question stem stripped of Moodle preambles and unsafe HTML. |
| `answer` | `string` | Canonical answer string (may be `""` when only elimination evidence exists; legacy entries may use `answers` array). |
| `choices` | `array[string]` | Observed answer choices presented on the question card. |
| `wrongAnswers` | `array[string]` | Options confirmed incorrect via Moodle review feedback or elimination. |
| `wrongAnswerEvidence` | `boolean` | `true` when `wrongAnswers` contains confirmed review elimination evidence. |
| `questionType` | `string` | Moodle question type (`multichoice`, `truefalse`, `shortanswer`, `match`, `gapselect`, `ddwtos`, `ddimageortext`, `ddmarker`, `essay`). |
| `verified` | `boolean` | `true` when backed by verified Moodle review, 100%-score evidence, or consensus; `false` for study guides and demoted entries. |
| `isAiSuggestion` | `boolean` | `true` for unverified AI-generated suggestions (excluded from `verified/`). |
| `confirmations` | `integer` | Number of matching submissions/confirmations observed. |
| `source` | `string` | Provenance tag (e.g., `review_screen`, `Grades-Harvester`, `moodle_100_percent`, `moodle_review_elimination`, `anomaly_demoted`, `study_guide`, `study_guide_archive`, `uncategorized_archive`). |
| `originType` | `string` | Assessment category (`quiz`, `exam`, etc.). |
| `originLabel` | `string` | Human-readable assessment label (e.g., `Quiz`). |
| `firstSeenAt` | `string` | ISO 8601 UTC timestamp when the question was first recorded. |
| `lastVerifiedAt` | `string` | ISO 8601 UTC timestamp of the most recent verified confirmation. |
| `lastEvidenceAt` | `string` | ISO 8601 UTC timestamp of the most recent elimination-only update. |
| `conflictHistory` | `array[object]` | Bounded log of conflicting answer candidates (`rejectedAnswer`, `timestamp`, optional `reason`). |
| `alternateAnswers` | `array[object]` | Candidate answers recorded prior to higher-confirmation consensus (`answer`, `timestamp`). |

### Canonical Manifest (`data/manifest.json`)

Generated by `scripts/generate_manifest.py`, `data/manifest.json` serves as the single source of truth for totals across `Study-Tool/database` and the `Study-Tool/amaes` web portal:

- `schemaVersion`: Manifest format version (`1`).
- `generatedAt` / `latestCourseUpdatedAt`: ISO 8601 UTC timestamps.
- `totals`: `{ courses, verifiedAnswers, totalEntries, studyGuideEntries, rawEntries }`.
- `courses[]`: Per-course `{ code, title, dept, deptLabel, slug, canonicalPath, verifiedCount, totalEntries, studyGuideCount, rawCount, updatedAt, updatedDate, sha256 }`.
