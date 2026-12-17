# Community Pipeline & Cloud Architecture

This document describes the end-to-end serverless pipeline that powers the community-driven verified answer database for **AMAES Toolkit** (`Study-Tool/amaes` and `Study-Tool/database`).

---

## 1. System Architecture Overview

The pipeline replaces legacy direct-to-GitHub issue submission (which previously relied on a retired GitHub bot token) with a **Cloudflare Worker + Cloudflare D1** queue and scheduled **GitHub Actions** synchronization:

```mermaid
sequenceDiagram
    autonumber
    participant Client as AMAES Toolkit Extension (Moodle)
    participant Relay as Cloudflare Worker + D1 Relay
    participant Sync as GitHub Actions (daily-sync.yml)
    participant Repo as Study-Tool/database (main)
    participant Portal as Study-Tool/amaes (deploy-portal.yml)

    Client->>Client: Quiz reviewed or 100% score confirmed
    Client->>Relay: POST / (subjectCode, contributionId, questions)
    Note over Relay: Validates payload, checks course reviewability,<br/>deduplicates via community_submission_dedupe,<br/>stores pending row in D1 community_submissions
    Relay-->>Client: HTTP 200 { success: true, stored: "d1" }

    Note over Sync: Scheduled daily cron (17 3 * * *) or manual dispatch
    Sync->>Relay: GET /v1/export?afterId=... (paginated)
    Relay-->>Sync: Pending batches (max 2,000 rows/page, maxId, hasMore)
    Sync->>Sync: Run merge_contributions.py & generate_manifest.py
    Sync->>Sync: Run Python unittest suite
    Sync->>Repo: Commit & push updated data/*.json, manifest.json, README.md
    Sync->>Relay: POST /v1/export/ack { maxId }
    Sync->>Portal: repository_dispatch (database-updated)
    Portal->>Portal: Run build-portal.mjs & deploy to study-tool-amaes.pages.dev
```

---

## 2. Component Details

### A. Client-Side Contribution Dispatcher
- **Location**: [`extension/toolkit-src/sync/harvester.js`](https://github.com/Study-Tool/amaes/blob/main/extension/toolkit-src/sync/harvester.js)
- **Privacy First**: Strips all student names, student IDs, emails, grades, and Moodle session cookies/tokens. Only the subject code, ephemeral deduplication `contributionId`, and sanitized question/answer/elimination evidence are sent.
- **Opt-Out**: Can be toggled off anytime in the extension **Library** tab (`Auto-Share Reviews`, preference `amaes_auto_community_share`).

### B. Cloudflare Worker & D1 Relay Queue
- **Endpoint**: `https://amaes-community-relay.study-tool-amaes-relay.workers.dev`
- **Source Code**: [`relay/worker.js`](../relay/worker.js)
- **Role**: Receives anonymous submissions (`POST /`), validates subject codes (`/^[A-Z0-9_-]{2,16}$/`) and payload sizes (`readBoundedJson`), enforces sliding-window rate limits, blocks courses disabled via `/course-reviewability/report`, deduplicates using `community_submission_dedupe`, and queues pending payloads in Cloudflare D1 (`community_submissions`).
- **Near-Real-Time Cache**: Clients can query `GET /v1/recent?subjectCode=<code>` for pending unmerged D1 submissions before the daily snapshot runs.
- **Authenticated Export & Triage**:
  - `GET /v1/export?afterId=<int>` exports pending `community_submissions` in paginated chunks of up to 2,000 rows (`hasMore`, `maxId`).
  - `POST /v1/export/ack` marks exported rows (`status = 'exported'`, `exported_at`) up to `maxId`.
  - `GET /v1/triage/export` and `POST /v1/triage/ack` export and acknowledge non-question triage items (`bug_reports`, `anomaly_reports`, `reported_unknown_signatures`, and `study_guide_refresh_requests`) via `scripts/export-d1-triage.mjs`.

### C. GitHub Actions Synchronization & Portal Dispatch
- **Daily Sync Workflow**: [`.github/workflows/daily-sync.yml`](../.github/workflows/daily-sync.yml)
  - Runs daily at `17 3 * * *` UTC (and on `workflow_dispatch`).
  - Executes `scripts/import-d1-export.mjs`, which pages through `GET /v1/export?afterId=...` until `!hasMore`, merges each course via `scripts/merge_contributions.py`, regenerates `data/manifest.json` and `README.md` via `scripts/generate_manifest.py --fix-totals --update-readme`, and runs the Python `unittest` suite before committing.
  - Commits snapshot changes under `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`, immediately acknowledges D1 via `node scripts/import-d1-export.mjs --ack <maxId>`, and triggers `repository_dispatch` (`event_type: database-updated`) on `Study-Tool/amaes` when `PORTAL_DISPATCH_TOKEN` is configured.
- **Portal Rebuild**: [`deploy-portal.yml`](https://github.com/Study-Tool/amaes/blob/main/.github/workflows/deploy-portal.yml) in `Study-Tool/amaes` rebuilds static course pages, `portal/data/manifest.json`, and hashed assets via `extension/scripts/build-portal.mjs`, verifies parity, and deploys to `https://study-tool-amaes.pages.dev/`.

### D. Python Anti-Sabotage Merge Engine
- **Engine Script**: [`scripts/merge_contributions.py`](../scripts/merge_contributions.py)
- **Responsibilities**:
  1. **Sanitization & Leak Prevention**: Rejects AI prompt-leakage markers, strips HTML/XSS payloads, decodes safe quoted-printable sequences, strips echoed Cloze leaks and UI badges, and normalizes Unicode hyphens.
  2. **Deduplication & Consensus**: Normalizes question keys, increments `confirmations`, protects `anomaly_demoted` entries, processes `moodle_review_elimination` wrong-answer evidence, and records/caps `conflictHistory`.
  3. **Multi-File Persistence**: Writes `data/[SUBCODE].json`, `data/community/[SUBCODE].json`, `data/verified/[SUBCODE].json`, and `data/study-guides/[SUBCODE].json`, and updates `data/manifest.json` and `README.md` via `generate_manifest.py`.

---

## 3. Privacy & Identity Governance

- **Maintainer & Contributor Commits**: All manual/maintainer commits in `Study-Tool/database` and `Study-Tool/amaes` must use:
  - **Author/Committer Name:** `RealGoodStudent`
  - **Author/Committer Email:** `357379015+RealGoodStudent@users.noreply.github.com`
- **Automated CI Snapshot Exception**: Automated daily snapshot commits in `daily-sync.yml` may use `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>` (permitted by `.github/workflows/privacy-check.yml`).
- **Automated Guardrails**: Enforced by `.githooks/privacy-check`, `extension/scripts/check-identity.sh`, and `.github/workflows/privacy-check.yml`.

---

## 4. Client Sync Flow

When a student opens a subject in Moodle:
1. The extension requests the verified course bank from `https://raw.githubusercontent.com/Study-Tool/database/main/data/verified/[SUBCODE].json` (with fallback to `data/[SUBCODE].json` and `data/community/[SUBCODE].json`), plus pending entries from `GET /v1/recent?subjectCode=[SUBCODE]` on the Cloudflare relay.
2. Received entries are merged into the student's local extension cache while preserving local review-screen ground truth and elimination evidence.
3. Students can also browse any course directly on the web portal at [https://study-tool-amaes.pages.dev/courses/](https://study-tool-amaes.pages.dev/courses/) or the [Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard).
