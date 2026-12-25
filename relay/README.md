# Free Background Serverless Relay (Cloudflare Worker)

Enables zero-friction, background submission of verified answers, anomaly telemetry, bug reports, encrypted setup transfers, and encrypted multi-provider AI key sharing directly from students' browser extensions without requiring students to log in or create a GitHub account.

## Deployment Overview

1. Create the Cloudflare D1 database and apply migrations from `database/migrations/`:
   ```sh
   wrangler d1 create amaes-community-relay
   wrangler d1 migrations apply amaes-community-relay --remote
   ```
2. Set the returned `database_id` in `database/relay/wrangler.toml` under `[[d1_databases]]`.
3. Configure Wrangler secrets (see [Environment Variables & Secrets](#environment-variables--secrets)):
   - `EXPORT_SECRET`: shared secret used by `GET /v1/export`, `POST /v1/export/ack`, `GET /v1/triage/export`, and `POST /v1/triage/ack`
   - `ADMIN_KEY`: bearer secret for `POST /admin/flags`, `/admin/killswitch`, and `/admin/config`
   - `GEMINI_KEY_ENCRYPTION_SECRET`: server-side secret used to derive the AES-GCM key for encrypted contributor keys
   - Optional shared fallback keys: `GEMINI_SHARED_KEY_1..3`
4. Deploy the worker from `database/relay/`:
   ```sh
   wrangler deploy
   ```

## D1 Migrations & Schema History

`database/migrations/` uses numbered SQL migrations tracked by Wrangler:

| Migration | Purpose |
| :--- | :--- |
| `0001_contributor_gemini_keys.sql` | Creates `contributor_gemini_keys` and `contributor_owner_usage`. |
| `0002_account_transfers.sql` | Creates `account_transfers` and `account_transfer_requests` (note: shares the historical `0002_` prefix with `0002_contributor_quota_reservations.sql`; both files are independent and idempotent when applied by Wrangler's filename migration tracker). |
| `0002_contributor_quota_reservations.sql` | Adds daily quota and `in_flight_count` columns to contributor key tables. |
| `0003_d1_submissions_and_reports.sql` | Creates `community_submissions`, `anomaly_reports`, and `bug_reports`. |
| `0004_multiprovider_contributor_keys.sql` | Adds `provider`, `model_hint`, `base_url`, `paused_by_owner`, `cooldown_until`, and `idx_contributor_keys_provider_pool`. |
| `0005_consolidate_runtime_tables.sql` | Consolidates all remaining runtime tables (`telemetry_events` + `created_at` index, `feature_flags`, `remote_config_overrides`, `course_reviewability_reports`, `study_guide_refresh_requests`, `community_submission_dedupe`, `reported_unknown_signatures`, `reported_quiz_anomalies`, and `triage_cursors`) so `worker.js` does not run hot-path DDL on live requests. |
| `0006_contributor_pool_selection_index.sql` | Adds `idx_contributor_keys_community_pool` and `idx_contributor_keys_owner_active` for D1 pool selection and per-owner active key cap checks. |
| `0007_portal_pageviews.sql` | Creates pre-aggregated `portal_monthly_stats` and ephemeral 15-minute `portal_view_dedupe` + `idx_portal_view_dedupe_expires_at` for cookieless portal pageview analytics. |
| `0008_community_interactions.sql` | Creates community forum comments, votes, course requests, flags, and guest session tables. |
| `0009_portal_answer_submissions.sql` | Creates portal community answer submission queue tables. |
| `0010_future_proofing_and_media.sql` | Adds moderation audit/safety controls and bounded D1 community media tables. |
| `0011_forum_hierarchy_threads.sql` | Adds nested thread hierarchy columns and indexes for forum discussions. |
| `0012_maintainer_messages.sql` | Creates private contact-maintainer support ticket and reply tables. |
| `0013_ticket_attachments.sql` | Adds bounded attachment storage for private maintainer tickets. |
| `0014_portal_ratings.sql` | Creates aggregate-only `portal_site_ratings` and `portal_course_usefulness` tables (zero PII, zero individual submission rows). |

> **Historical `0002_` Prefix Safety Note:** Do **not** rename `0002_account_transfers.sql` or `0002_contributor_quota_reservations.sql` after they have been recorded in production D1's `d1_migrations` table. Both migrations touch disjoint tables (`account_transfers*` vs `contributor_*`), and renaming an already-applied file causes Wrangler to treat it as unapplied and re-run `ALTER TABLE ADD COLUMN`.

---

## API Endpoint Reference

### Health, Status & Remote Config

| Method | Route (and Aliases) | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` / `HEAD` | `/` or `/status` | Public | Returns service metadata, public links, and endpoint summary. |
| `GET` / `HEAD` | `/ping` or `/active` | Public | Stateless liveness check (`{"status":"ok"}`). |
| `GET` / `HEAD` | `/health` | Public | Health check (`{"status":"ok","healthy":true}`). |
| `GET` / `HEAD` | `/version` or `/flags` | Public | Returns `minimumVersion`, `latestVersion`, `updateUrl`, `flags`, and `announcement`. |
| `GET` / `HEAD` | `/favicon.ico` or `/favicon.png` | Public | Proxies or redirects to `PUBLIC_LOGO_URL`. |
| `GET` | `/v1/config` (alias `/config`) | Public | Returns `minVersion`, `latestVersion`, `links`, `flags`, `selectors`, `rules`, `themeVars`, `cssRules`, `userscriptNotice`, `announcement`, and `updatedAt`. |
| `POST` | `/v1/portal/site-rating` | Portal Origin | Records an anonymous aggregate 1–5 site rating (`{ score }`) in `portal_site_ratings` (no PII or per-user rows). |
| `POST` | `/v1/portal/course-usefulness` | Portal Origin | Records an anonymous aggregate per-course usefulness vote (`{ subjectCode, useful }`) in `portal_course_usefulness`. |
| `GET` | `/v1/portal/ratings-summary` | Public | Returns aggregate site rating count/average/breakdown and per-course usefulness counts. |

### Community Submissions, Export & Triage

| Method | Route (and Aliases) | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/` | Version header | Queues sanitized verified answers or review eliminations into `community_submissions` (checks course reviewability, bounded JSON, rate limits, and `contributionId` dedupe). |
| `GET` | `/v1/recent` (alias `/recent`) | Public | Returns deduplicated pending D1 submissions for `?subjectCode=CODE`. |
| `GET` | `/v1/export` (alias `/export`) | `EXPORT_SECRET` | Paginated export (`?afterId=<int>`, optional `?all=1`, max 2,000 rows/page) returning `{ exportedAt, submissionCount, subjectCount, maxId, hasMore, subjects }`. |
| `POST` | `/v1/export/ack` (alias `/export/ack`) | `EXPORT_SECRET` | Marks pending `community_submissions` up to `{ maxId }` as `exported`. |
| `GET` | `/v1/triage/export` | `EXPORT_SECRET` | Exports unacknowledged triage records (`?kind=all\|bug_reports\|anomaly_reports\|unknown_signatures\|study_guide_refresh&limit=1..500`) using `triage_cursors`, returning `{ exportedAt, bugReports, anomalyReports, unknownSignatures, studyGuideRefreshRequests, cursors, hasMore }`. |
| `POST` | `/v1/triage/ack` | `EXPORT_SECRET` | Advances `triage_cursors` (`{ maxBugId?, maxAnomalyId?, latestUnknownAt?, latestRefreshAt? }`) so acknowledged triage items are not re-exported. |

### Telemetry, Diagnostics, Reviewability & Transfers

| Method | Route (and Aliases) | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/telemetry` (alias `/telemetry/usage`) | Public | Records default-on anonymous usage pulse (`heartbeat` / `quiz_completed`; client opt-out via `amaes_telemetry_opt_in = "false"`) in `telemetry_events`. |
| `GET` | `/telemetry/stats` (alias `/stats`) | Public | Returns aggregate 24h / 7d / 30d counts from `telemetry_events`. |
| `POST` | `/unknown-question` (alias `/telemetry/unknown-question`) | Public | Records default-on anonymous sanitized unknown Moodle question signatures (client opt-out via `amaes_telemetry_opt_in = "false"`) into `reported_unknown_signatures`. |
| `POST` | `/telemetry/anomaly` (alias `/anomaly`) | Public | Persists safety-critical `VERIFIED_ANSWER_FAILED` / anomaly reports into `anomaly_reports` and `reported_quiz_anomalies`. |
| `POST` | `/report-bug` (alias `/bug-report`) | Public | Persists user-submitted diagnostic bug reports (including `questionsSummary` and `settings`) into `bug_reports`. |
| `POST` | `/study-guides/refresh` | `X-AMAES-Installation` | Validates course code against `PUBLIC_DATABASE_RAW_URL` (`data/` and `data/study-guides/`) or `STUDY_GUIDE_CATALOG_URL`, and queues a deduplicated refresh request in `study_guide_refresh_requests`. |
| `POST` | `/course-reviewability/report` | `X-AMAES-Installation` | Records a restricted-review report (`reviewPermitted: false`) keyed by hashed installation ID and `subjectCode`. |
| `GET` | `/course-reviewability` | Public | Returns 90-day restriction report count and whether answer sharing is disabled for `?subjectCode=CODE`. |
| `POST` | `/transfer/create` | `X-AMAES-Installation` | Stores client-encrypted (`AES-GCM`) setup transfer `{ lookupHash, iv, ciphertext }` in `account_transfers` (rate-limited). |
| `POST` | `/transfer/consume` | `X-AMAES-Installation` | Atomically fetches and deletes one-time transfer `{ iv, ciphertext }` by `lookupHash`. |
| `POST` | `/v1/portal-views` | Strict `Origin` + Non-bot UA | Records cookieless, 15-minute hashed-IP deduplicated portal pageviews (`text/plain` `sendBeacon`) into pre-aggregated `portal_monthly_stats` (`page` and `course` `subject` counts). |
| `GET` | `/v1/portal-stats` | Public | Returns cached (`max-age=3600`) monthly aggregated portal pageview and subject counts from `portal_monthly_stats` (optional `?month=YYYY-MM`). |

### AI Routing, Contributor Keys & Admin

| Method | Route (and Aliases) | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/ai` | Version header + Owner or Installation | Unified AI inference proxy (owner private/contributor mode or 30m-idle community fallback pool). |
| `POST` | `/keys/register` | `X-AMAES-Owner-Token` | Validates and encrypts (`AES-GCM`) an opt-in contributor API key in `contributor_gemini_keys`. |
| `POST` | `/keys/activity` | `X-AMAES-Owner-Token` | Updates `last_activity_at` and optional `paused` state, immediately excluding active owners from community borrowing. |
| `POST` | `/keys/revoke` | `X-AMAES-Owner-Token` | Immediately revokes a contributor key (`revoked_at = now`). |
| `POST` | `/keys/delete` | `X-AMAES-Owner-Token` | Immediately deletes a contributor key row from D1. |
| `POST` | `/admin/flags`, `/admin/killswitch`, `/admin/config` | `ADMIN_KEY` | Updates `feature_flags` (`killSwitch`, feature toggles) and `remote_config_overrides` (`selectors`, `rules`, `themeVars`, `cssRules`, `userscriptNotice`, `announcement`). |

---

## Environment Variables & Secrets

| Variable / Secret | Kind | Description |
| :--- | :--- | :--- |
| `DB` | D1 Binding | Primary Cloudflare D1 database binding (`amaes-community-relay`). |
| `EXPORT_SECRET` | Secret | Shared bearer / `X-AMAES-Export-Secret` secret for `/v1/export*` and `/v1/triage/*`. |
| `ADMIN_KEY` (alias `ADMIN_SECRET`) | Secret | Bearer token protecting `/admin/flags`, `/admin/killswitch`, and `/admin/config`. |
| `GEMINI_KEY_ENCRYPTION_SECRET` (alias `CONTRIBUTOR_KEY_ENCRYPTION_SECRET`) | Secret | Server-side secret used to derive the `AES-GCM` encryption key for `contributor_gemini_keys`. |
| `GEMINI_SHARED_KEY_1..3` | Secrets | Optional server-owned Gemini keys tried first in community `/ai` fallback mode. |
| `GEMINI_SHARED_MODEL` | Var | Default Gemini model (`gemini-2.0-flash` if unset). |
| `OPENAI_COMPATIBLE_DEFAULT_MODEL` | Var | Default model hint for `openai_compatible` contributor requests when omitted. |
| `PUBLIC_DATABASE_RAW_URL` | Var | Base raw URL used by `POST /study-guides/refresh` to verify that a requested `subjectCode` exists in `data/` or `data/study-guides/`. |
| `STUDY_GUIDE_CATALOG_URL` | Var | Optional override for the external study-guide catalog URL checked when a requested course is not yet in `data/`. |
| `MIN_CLIENT_VERSION` | Var | Minimum allowed client version (`0.1.0` default; `426` returned when `REQUIRE_CLIENT_VERSION = "true"`). |
| `LATEST_CLIENT_VERSION` | Var | Latest published extension version (`0.1.12` in `wrangler.toml`). |
| `REQUIRE_CLIENT_VERSION` | Var | Set to `"true"` to enforce `MIN_CLIENT_VERSION` on `POST /` and `POST /ai`. |
| `KILL_SWITCH` | Var | Set to `"true"` or `"1"` to enable the global kill switch flag. |
| `DISABLED_FEATURES` | Var | Comma-separated list or JSON object disabling specific feature flags (`autoQuiz`, `aiSolver`, `autoMarker`, `cloudSync`, `highlighter`). |
| `MOODLE_SELECTORS_JSON`, `REMOTE_RULES_JSON`, `REMOTE_THEME_VARS_JSON`, `REMOTE_CSS_RULES_JSON`, `USERSCRIPT_NOTICE_JSON` | Vars | Optional JSON strings overriding default `/v1/config` sections (merged with D1 `remote_config_overrides`). |
| `GLOBAL_ANNOUNCEMENT` (alias `PUBLIC_ANNOUNCEMENT`) | Var | Optional announcement string or JSON payload served via `/version` and `/v1/config`. |
| `PUBLIC_HOMEPAGE_URL`, `PUBLIC_SUPPORT_URL`, `PUBLIC_REPO_URL`, `PUBLIC_DATABASE_URL`, `PUBLIC_MIRROR_URL`, `PUBLIC_EXTENSION_URL`, `PUBLIC_LOGO_URL`, `PUBLIC_UPDATE_URL` | Vars | Public link metadata returned in `/v1/config`, `/version`, and `/` responses. |
| `PORTAL_ORIGIN` | Var | Exact allowed `Origin` for `POST` / `OPTIONS /v1/portal-views` (`https://study-tool-amaes.pages.dev` by default). |
| `PORTAL_VIEW_SALT` | Secret | Optional daily-salting secret used for ephemeral hashed-IP rate limiting and 15-minute `portal_view_dedupe` keys. |

---

## Client compatibility and privacy

The relay checks `X-AMAES-Client-Version` against `MIN_CLIENT_VERSION` when `REQUIRE_CLIENT_VERSION = "true"`. Older clients receive `426 Upgrade Required` with the official update URL (`https://study-tool-amaes.pages.dev/install`).

The relay does not collect IP addresses or personally identifiable account data. `/ping` is a stateless health response, `/version` exposes compatibility metadata, and `/v1/config` exposes dynamic links, feature flags, and remote rules (default `copyCardCollapseMinItems: 5`).

Repository links:
- Extension: [Study-Tool/amaes](https://github.com/Study-Tool/amaes)
- Database: [Study-Tool/database](https://github.com/Study-Tool/database)

<a id="contributor-key-sharing"></a>

## Shared AI fallback and opt-in contributor key sharing

The relay exposes `POST /ai` for unified shared-AI routing and opt-in encrypted contributor key proxying.

<a id="supported-providers"></a>

### Supported providers

`POST /keys/register` and `POST /ai` support:

- `gemini` (default): keys matching `AIza...`, default model `gemini-2.0-flash`
- `anthropic`: keys matching `sk-ant-...`, default model `claude-3-5-haiku-latest`
- `openai`: keys matching `sk-...` (excluding `sk-ant-`), default model `gpt-4o-mini`
- `openai_compatible`: arbitrary secret (`8..512` chars), requires a public `https://` `baseUrl` (localhost, loopback, link-local, IPv6 literals, and private IP ranges are rejected to prevent SSRF) and optional/default `modelHint`

### Contributor key lifecycle and 30-minute inactivity window

Apply all D1 migrations (`0001` through `0006`, where `0004_multiprovider_contributor_keys.sql` adds `provider`, `model_hint`, `base_url`, `paused_by_owner`, `cooldown_until`, and `idx_contributor_keys_provider_pool`, and `0006_contributor_pool_selection_index.sql` adds `idx_contributor_keys_community_pool` and `idx_contributor_keys_owner_active`). The relay never logs, returns, or forwards raw keys or `owner_hash` except in the upstream provider authentication header for the active request.

Registration requires:
- `consent: true` as explicit opt-in;
- a valid provider API key (`apiKey` or `geminiKey`);
- a random owner token (`32..256` chars) sent strictly in the `X-AMAES-Owner-Token` header; and
- one mode: `private`, `contributor`, or `community`.

Example registration request:

```json
{
  "provider": "gemini",
  "apiKey": "<user-supplied-key>",
  "modelHint": "gemini-2.0-flash",
  "consent": true,
  "mode": "contributor"
}
```

Key sharing behavior:
- A newly registered key starts with `last_activity_at = now` and is **not** available to community borrowers until the owner has been inactive for **30 minutes** (`CONTRIBUTOR_INACTIVITY_MS = 30 * 60 * 1000`).
- Calling `POST /keys/activity` (with optional `paused: true` / `false`) or making an owner request (`mode: "private"` or `"contributor"`) on `POST /ai` immediately updates `last_activity_at` (and `paused_by_owner`), immediately excluding the key from the 30-minute idle community pool.
- Calling `POST /keys/revoke` or `POST /keys/delete` with `X-AMAES-Owner-Token` immediately disables or removes the key.
- Inactive keys older than 30 days (and stale `telemetry_events`, `anomaly_reports`, `bug_reports`, `course_reviewability_reports`, `study_guide_refresh_requests`, and `reported_unknown_signatures` older than 90 days, plus expired `portal_view_dedupe` rows) are cleaned up automatically by the scheduled cron handler (`47 3 * * *`).

### Unified `POST /ai` routing

- When `mode` is `"private"` or `"contributor"`: requires `keyId` and `X-AMAES-Owner-Token`, updates owner activity immediately, and proxies the request to the registered provider.
- When `mode` is omitted or `"community"`: requires `X-AMAES-Installation`, enforces per-installation and global burst limits, tries configured `GEMINI_SHARED_KEY_1..3` first (for `gemini` or unspecified provider), and seamlessly falls back to the 30-minute-idle D1 contributor pool across all supported providers, filtering minute- and daily-exhausted keys in SQL and ordering by effective daily count, `in_flight_count ASC, last_activity_at ASC`.
- `POST /keys/register` validates `modelHint` per provider, strips leading `models/` on `gemini` hints, and enforces per-IP rate limits, per-owner rate limits, and a cap of `5` active keys per owner.
- Up to 3 eligible non-quarantined contributor keys are tried on transient `429`/`5xx` responses; `cooldown_until` is persisted in D1 on `429`/`5xx`, and `401`/`403` (as well as Gemini `400` invalid/blocked/expired key errors) persist a long cooldown and auto-revoke the dead key. `404` model errors retry default provider fallbacks without revoking keys, and `MAX_TOKENS`/`SAFETY`/`RECITATION` empty-text finish reasons never quarantine or cool down keys.
- Each key allows `1` concurrent `in_flight_count` reservation, released atomically in `try/finally`.
- Responses return only `{ success: true, text, provider, modelUsed }` with zero key or owner metadata.
