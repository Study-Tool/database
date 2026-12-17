# AMAES Study Database (Official Answer Archive)

**AMAES Study Database** (`Study-Tool/database`) is the free ($0), source-available, noncommercial question archive and Cloudflare D1 sync repository powering the official **[AMAES Toolkit Browser Extension](https://github.com/Study-Tool/amaes)** (also known as **AMAES Moodle Toolkit** and **AMAOEd Toolkit**) for `semestral.amaes.com` and `semestralexam.amaes.com`. Install the extension at **[https://study-tool-amaes.pages.dev/](https://study-tool-amaes.pages.dev/)** or search archived subjects directly on the **[Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard)**.

> [!NOTE]
> **Active Extension Notice (Userscript Retired):** The legacy Violentmonkey/Tampermonkey userscript (`Acads-Tools/amaes-toolkit`), Greasy Fork listing, `acads-tools.github.io`, and `amaestoolkit.pages.dev` are retired and unmaintained. This repository (`Study-Tool/database`), the **[Official Web Installer](https://study-tool-amaes.pages.dev/)**, the **[Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard)**, and **[Study-Tool/amaes](https://github.com/Study-Tool/amaes)** are the only actively updated sources.

---

## Ecosystem Metrics

| Metric | Count / Status | Notes |
| :--- | :--- | :--- |
| **Active Subject Archives** | **54 Courses** | Primary structured JSON course databases in `data/` |
| **Question Entries** | **11,430 Verified Answers (12,950 Total Entries)** | Canonical deduplicated answer-bearing counts from `data/manifest.json` (1,520 study-guide entries; 13,308 raw entries across `data/*.json`) |
| **AMAUOED Study Guides** | **43 Snapshots** | Monthly refreshed study-guide source snapshots (`data/amauoed/`) |
| **Jenny's Online Guides** | **9 Snapshots** | Monthly refreshed study-guide source snapshots (`data/jennysonline/`) |
| **Client Minimum Version** | **v0.1.0+ (Latest v0.1.11)** | Standalone MV3 Extension enforced via Cloudflare Serverless Relay |
| **Serverless Relay** | `amaes-community-relay` | Cloudflare Worker + D1 SQL consensus engine |
| **Web Portal &amp; Dashboard** | [study-tool-amaes.pages.dev](https://study-tool-amaes.pages.dev/) · [Answer Lookup](https://study-tool-amaes.pages.dev/dashboard) | Official web installer, relay health monitor, and subject question search |

> The automated [`Course Archives`](#course-archives) table below reports canonical deduplicated counts from [`data/manifest.json`](data/manifest.json): **11,430 verified answers** and **12,950 total answer-bearing entries** across **54 courses** (13,308 raw records in `data/*.json`).

---

## Client compatibility

The current AMAES Toolkit policy allows extension version **0.1.0 or newer** (latest **0.1.11**).
Older, missing, or invalid client versions (including the discontinued 1.x userscripts) are rejected by the relay with `426 Upgrade Required`.
The authoritative configured minimum is [`relay/wrangler.toml`](relay/wrangler.toml).

---

## How It Works

### Automatic Cloud Sync
The [AMAES Toolkit](https://github.com/Study-Tool/amaes) automatically connects to this repository on course open. It pulls the latest verified question bank from:
```text
https://raw.githubusercontent.com/Study-Tool/database/main/data/{SUBJECT_CODE}.json
```
If a course is not yet in the database, the toolkit falls back to autonomous background study guide parsing.

### Autonomous Anonymous Contributions
When students complete and review quiz attempts using the toolkit:
- **Zero Personal Data:** Submissions contain only the question text, verified correct answer, choices, and subject code. No student names, student IDs, emails, passwords, grades, or Moodle tokens are ever transmitted or stored.
- **Anti-Sabotage Verification:** Contributions are submitted through an encrypted Cloudflare Worker relay ([`relay/`](relay/)) and processed by an automated consensus engine ([`scripts/merge_contributions.py`](scripts/merge_contributions.py)). Conflicting or unverified answers are quarantined until consensus confirms their accuracy against official review keys.

### Optional shared AI fallback

The toolkit uses the user's configured provider API key (**Google Gemini**, **Claude (Anthropic)**, **OpenAI**, or **OpenAI-Compatible**) as the primary path. When shared AI fallback is needed, requests route through `POST /ai` on the Cloudflare Worker relay ([`relay/README.md`](relay/README.md)):

- **Project-Managed Fallback Keys:** Optional Cloudflare Worker secrets (`GEMINI_SHARED_KEY_1`, `GEMINI_SHARED_KEY_2`, `GEMINI_SHARED_KEY_3`) handle initial community fallback requests under per-installation and global rate limits.
- **Opt-In Encrypted 30-Minute-Idle Multi-Provider Contributor Pool:** Users who opt in via `POST /keys/register` (`consent: true`, authenticated via `X-AMAES-Owner-Token`) have their API keys encrypted at rest with `AES-GCM` (`GEMINI_KEY_ENCRYPTION_SECRET`) in **Cloudflare D1**. Keys enter the shared pool only after **30 minutes of owner inactivity**, are proxied server-side via `POST /ai` without ever exposing raw key material or owner metadata to borrowers, pause immediately when the owner resumes activity (`POST /keys/activity` or owner `POST /ai` requests), and are removed immediately via `POST /keys/revoke` or `POST /keys/delete`.

Never place API keys or secrets in this repository, GitHub issues, workflow logs, or public database files.

---

## Data Architecture & JSON Schema

Course databases are stored in [`data/`](data/) as structured JSON files named by subject code (e.g., `CS6204.json`):

```json
{
  "subjectCode": "CS6204",
  "subjectName": "Computer Architecture and Organization",
  "updatedAt": "2026-12-11T04:58:03Z",
  "totalQuestions": 189,
  "questions": [
    {
      "question": "______ stores a bit of data using a transistor and capacitor pair.",
      "answer": "DRAM",
      "choices": [
        "a. DRAM",
        "b. SRAM",
        "c. ROM",
        "d. Semiconductor Memory"
      ],
      "questionType": "multichoice",
      "wrongAnswers": [],
      "wrongAnswerEvidence": false,
      "verified": true,
      "isAiSuggestion": false,
      "confirmations": 85,
      "firstSeenAt": "2026-09-15T03:04:15Z",
      "lastVerifiedAt": "2026-12-11T04:58:03Z",
      "source": "review_screen",
      "originType": "quiz",
      "originLabel": "Quiz"
    }
  ]
}
```

### Supported Question Formats (`questionType`):
* `multichoice`: Single-selection and multi-selection choices.
* `truefalse`: Standard boolean evaluations.
* `shortanswer`: Inline text answers with normalized casing.
* `match`: Matching pairs (`{ "prompt": "Row label", "answer": "Matching item" }`).
* `gapselect`: Dropdown cloze / fill-in selections.
* `ddwtos`: Drag-and-drop into text placeholders.
* `ddimageortext`: Drag-and-drop text or images onto background target regions.
* `ddmarker`: Drag-and-drop marker coordinates onto an image.
* `essay`: Long-form free-text prompts (stored for coverage/recognition without auto-graded answer injection).

---

## Repository Structure

- `data/`: Active course question banks in structured JSON format.
  - `data/verified/`: Official review key archives.
  - `data/community/`: Consensus-backed community contributions.
  - AMAUOED course snapshots: monthly refreshed, source-attributed suggestions kept unverified and separate from the primary course bank.
  - Jenny's Online course snapshots: monthly refreshed, source-attributed suggestions kept unverified and separate from the primary course bank.
- `docs/`: Technical specifications and architectural guides ([`docs/`](docs/)).
- `relay/`: Cloudflare Worker source code for secure, rate-limited anonymous submissions.
- `scripts/`: Automated anti-sabotage merge engine and validation utilities.

---

## Course Archives

<details>
<summary><b>View active subject archives (Click to expand)</b></summary>
<br>

| Subject Code | Course Title | Verified Answers | Total Entries | Status |
| :--- | :--- | :---: | :---: | :--- |
| `BAMM6301` | International Business and Trade | **59** | 59 | Active |
| `COMP6103` | Current Trends and Issues in Computing | **535** | 536 | Active |
| `CS6200` | Human-Computer Interaction | **17** | 17 | Active |
| `CS6201` | Discrete Structures 2 | **0** | 98 | Active |
| `CS6203` | Object-Oriented Programming | **215** | 215 | Active |
| `CS6204` | Computer Architecture and Organization | **184** | 184 | Active |
| `CS6205` | Automata Theory and Formal Languages | **321** | 321 | Active |
| `CS6206` | Principles of Operating Systems | **189** | 189 | Active |
| `CS6207` | Programming Languages | **56** | 56 | Active |
| `CS6209` | Software Engineering 1 | **220** | 220 | Active |
| `CS6301` | Logic Design and Digital Computer Circuits | **374** | 375 | Active |
| `CS6303` | Load Testing | **262** | 267 | Active |
| `CS6304` | Modeling and Simulation | **145** | 146 | Active |
| `CS6305` | CS Practicum | **94** | 94 | Active |
| `CS6398` | CS Design Project 1 | **285** | 293 | Active |
| `ETHNS6101` | Euthenics 1 | **47** | 174 | Active |
| `FILI6201` | Kritikal na Pagbasa, Pagsulat at Pagsasalita | **149** | 149 | Active |
| `FILI6301` | Pagsasaling Pampanitikan | **211** | 211 | Active |
| `GE6101` | Readings in Philippine History | **109** | 186 | Active |
| `GE6103` | Mathematics in the Modern World | **137** | 137 | Active |
| `GE6106` | Science, Technology and Society | **95** | 139 | Active |
| `GE6115` | Art Appreciation | **154** | 271 | Active |
| `GE6116` | Science, Technology and Society | **202** | 405 | Active |
| `GE6301` | Gender and Society | **18** | 18 | Active |
| `HMS6301` | Hotel and Restaurant Business | **10** | 10 | Active |
| `IT5262` | Information Assurance and Security | **0** | 399 | Active |
| `IT6200` | Introduction to Human-Computer Interaction | **444** | 444 | Active |
| `IT6201B` | Data Structures and Algorithm Analysis | **533** | 533 | Active |
| `IT6202` | Data Structures and Algorithms | **295** | 295 | Active |
| `IT6205A` | Information Assurance and Security 1 | **430** | 430 | Active |
| `IT6206` | Information Assurance and Security 2 | **135** | 135 | Active |
| `IT6208` | System Integration and Architecture 1 | **159** | 159 | Active |
| `IT6209` | Introduction to Multimedia | **551** | 551 | Active |
| `IT6224B` | Data Communications and Networking 3 | **552** | 552 | Active |
| `IT6310` | Network Security | **216** | 216 | Active |
| `IT6314` | Web Application Development 1 | **210** | 210 | Active |
| `IT6322A` | Mobile Application Development | **100** | 100 | Active |
| `IT6323A` | Human Computer Interaction | **101** | 101 | Active |
| `ITE6200` | Application Development and Emerging Technology | **710** | 710 | Active |
| `ITE6201` | Data Structures and Algorithm Analysis | **417** | 417 | Active |
| `ITE6202` | Social and Professional Issues | **555** | 555 | Active |
| `ITE6208` | Systems Integration and Architecture | **0** | 155 | Active |
| `ITE6301` | Technopreneurship | **223** | 223 | Active |
| `MATH6100` | Calculus 1 | **57** | 57 | Active |
| `MATH6200` | Data Analysis | **274** | 281 | Active |
| `MKTG6256` | Pricing Strategy | **49** | 49 | Active |
| `NSCI6100` | Calculus-Based Physics 1 | **206** | 207 | Active |
| `NSTP6101` | National Service Training Program 1 | **129** | 278 | Active |
| `NSTP6102` | National Service Training Program 2 | **217** | 229 | Active |
| `OFAD6303A` | Events Management | **22** | 22 | Active |
| `PHYED6102` | Rhythmic Activities | **47** | 47 | Active |
| `PHYED6104` | Team Sports | **50** | 165 | Active |
| `PHYED6105` | Physical Fitness and Wellness | **358** | 358 | Active |
| `PHYED6200` | Team Sports | **302** | 302 | Active |

Course databases are stored in [`data/`](data/) as structured JSON files named by subject code (e.g., `CS6301.json`), indexed by [`data/manifest.json`](data/manifest.json).

</details>

---

## Study-guide source snapshots and on-access refresh

With source-owner permission reported by the repository maintainer, the monthly
[`refresh-study-guides.yml`](.github/workflows/refresh-study-guides.yml) workflow
refreshes courses already represented by a primary `data/{SUBJECT}.json` file.
The toolkit also checks each source tier when a course is accessed. Fresh shared
snapshots are cached locally using the source's update timestamp; if a source
snapshot is missing or older than 30 days, the client uses a fresh local copy
while queuing a shared refresh, or discovers the source live if its local copy
is stale too. AMAUOED and Jenny suggestions remain separate and equally
unverified. Existing legacy AMAUOED tier files containing verified rows are
preserved rather than replaced by fresh unverified candidates.

The relay (`POST /study-guides/refresh`) accepts only a course code plus a
random installation identifier and records deduplicated requests in the D1
`study_guide_refresh_requests` table (`issue_number = NULL`). It does not accept
or store scraped questions from the browser. Pending requests are exported for
maintainer triage via `scripts/export-d1-triage.mjs` (`GET /v1/triage/export`
and `POST /v1/triage/ack`) and executed via `workflow_dispatch` on
[`refresh-requested-study-guide.yml`](.github/workflows/refresh-requested-study-guide.yml),
which validates the request, fetches the public sources itself, and updates the
separate source-tier snapshots. A 15-minute client retry cooldown plus
per-installation and global relay rate limits reduce repeated requests. Failed
source requests preserve existing snapshots and leave the D1 request
unacknowledged for retry.
The updated `relay/worker.js` must be deployed to Cloudflare for on-access
requests to reach this D1 queue; until deployment, clients still perform source
lookups and cache results locally, but shared writes remain on the monthly job.

Jenny discovery uses Blogger's feed endpoint, not the `/search` path disallowed
by that site's `robots.txt`. Course requests are checked against existing
primary course files; unsupported or unknown course codes are rejected by the
refresh script. Manual runs are available via `workflow_dispatch`.

---

## Forking & Self-Hosting Guide

If you want to host an independent question repository for your own university or study community:

### 1. Fork the Database Repository
Fork `Study-Tool/database` to your own GitHub organization or account. Questions can be added manually or automatically as structured JSON files inside `data/{SUBJECT_CODE}.json`.

### 2. Configure the Cloudflare Worker Relay &amp; D1 Database
The relay in [`relay/`](relay/) stores anonymous contribution submissions, anomaly reports, and encrypted contributor keys in **Cloudflare D1**:
```bash
cd relay

# Create the D1 database, apply migrations in ../migrations/, and update wrangler.toml
npx wrangler d1 create amaes-community-relay
npx wrangler d1 migrations apply amaes-community-relay --remote

# Configure required secrets (EXPORT_SECRET, GEMINI_KEY_ENCRYPTION_SECRET)
npx wrangler secret put EXPORT_SECRET
npx wrangler secret put GEMINI_KEY_ENCRYPTION_SECRET

# Deploy the worker to your Cloudflare account
npx wrangler deploy
```

### 3. Automated Daily D1 Sync &amp; Consensus Engine
Scheduled daily via [`.github/workflows/daily-sync.yml`](.github/workflows/daily-sync.yml) (`RELAY_BASE_URL` repository variable + `EXPORT_SECRET` repository secret), `scripts/import-d1-export.mjs` pulls pending submissions from Cloudflare D1 via `GET /v1/export`, passes them through `scripts/merge_contributions.py` to deduplicate and merge confirmed answers into `data/{SUBJECT_CODE}.json`, updates the `Course Archives` table, and acknowledges exported rows via `POST /v1/export/ack` (`GET /v1/export?markExported=1` is also supported).

---

<a id="important-use-disclaimer"></a>

## Important Use Disclaimer

AMAES Study Database is an independent, unofficial study archive. It is **not affiliated with, endorsed by, sponsored by, or operated by** AMA Education System, ACLC College, or Moodle.

Use this repository and database only where permitted by your institution, instructor, assessment rules, and applicable law. Do not use it to cheat, impersonate another person, bypass access controls or proctoring, interfere with a service, or submit work that violates academic-integrity policies. You are solely responsible for your use of the database, your account, your data, and anything you submit through Moodle.

The repository data and scripts are provided **“as is” and “as available,”** without warranties or guarantees of any kind, including accuracy, availability, security, fitness for a particular purpose, or non-infringement. The developer and contributors are not responsible for lost data, service interruptions, account actions, academic outcomes, disciplinary action, legal claims, or other direct, indirect, incidental, or consequential losses arising from use or misuse.

Review the [Terms of Use](TERMS.md), [Security Policy](SECURITY.md), and [PolyForm Noncommercial 1.0.0](LICENSE) before using or contributing to this project.

---

## License & Commercial Use

Licensed under **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`Required Notice: Copyright (c) 2026 RealGoodStudent`).

* **Allowed (Noncommercial):** You are free to use, study, fork, modify, and share this repository and dataset for personal, educational, or noncommercial purposes while keeping the license and copyright notices intact.
* **Commercial Use / Monetization:** Commercial use, paid products, or monetization of this dataset or relay code is **not permitted without prior written permission**. To request commercial permission, contact `RealGoodStudent` by opening an issue on [GitHub Issues](https://github.com/Study-Tool/database/issues) (or referencing `357379015+RealGoodStudent@users.noreply.github.com`).

---

**Links:** [AMAES Toolkit Repository](https://github.com/Study-Tool/amaes) • [Quick Install Site](https://study-tool-amaes.pages.dev/) • [Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard) • [Terms of Use](TERMS.md) • [Security Policy](SECURITY.md) • [Report an Issue](https://github.com/Study-Tool/database/issues)
