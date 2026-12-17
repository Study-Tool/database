# AMAES Study Database (Official Answer Archive)

**AMAES Study Database** (`Study-Tool/database`) is the free ($0), source-available, noncommercial question archive and Cloudflare D1 sync repository powering the official **[AMAES Toolkit Browser Extension](https://github.com/Study-Tool/amaes)** (also known as **AMAES Moodle Toolkit** and **AMAOEd Toolkit**) for `semestral.amaes.com` and `semestralexam.amaes.com`. Install the extension at **[https://study-tool-amaes.pages.dev/](https://study-tool-amaes.pages.dev/)** or search archived subjects directly on the **[Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard)**.

> [!NOTE]
> **Active Extension Notice (Userscript Retired):** The legacy Violentmonkey/Tampermonkey userscript (`Acads-Tools/amaes-toolkit`), Greasy Fork listing, `acads-tools.github.io`, and `amaestoolkit.pages.dev` are retired and unmaintained. This repository (`Study-Tool/database`), the **[Official Web Installer](https://study-tool-amaes.pages.dev/)**, the **[Answer Lookup Dashboard](https://study-tool-amaes.pages.dev/dashboard)**, and **[Study-Tool/amaes](https://github.com/Study-Tool/amaes)** are the only actively updated sources.

---

## Ecosystem Metrics

| Metric | Count / Status | Notes |
| :--- | :--- | :--- |
| **Active Subject Archives** | **134 Courses** | Primary structured JSON course databases in `data/` |
| **Question Entries** | **11,430 Verified Answers (28,289 Total Entries)** | Canonical deduplicated answer-bearing counts from `data/manifest.json` (16,859 study-guide entries; 36,858 raw entries across `data/*.json`) |
| **Course Study Guides** | **126 Snapshots** | Monthly refreshed study-guide source snapshots (`data/study-guides/`) |
| **Study Archive Guides** | **9 Snapshots** | Monthly refreshed study-archive source snapshots (`data/archive/`) |
| **Client Minimum Version** | **v0.1.0+ (Latest v0.1.12)** | Standalone MV3 Extension enforced via Cloudflare Serverless Relay |
| **Serverless Relay** | `amaes-community-relay` | Cloudflare Worker + D1 SQL consensus engine |
| **Web Portal &amp; Dashboard** | [study-tool-amaes.pages.dev](https://study-tool-amaes.pages.dev/) · [Answer Lookup](https://study-tool-amaes.pages.dev/dashboard) | Official web installer, relay health monitor, and subject question search |

> The automated [`Course Archives`](#course-archives) table below reports canonical deduplicated counts from [`data/manifest.json`](data/manifest.json): **11,430 verified answers** and **28,289 total answer-bearing entries** across **134 courses** (36,858 raw records in `data/*.json`).

---

## Client compatibility

The current AMAES Toolkit policy allows extension version **0.1.0 or newer** (latest **0.1.12**).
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
  - Course study-guide snapshots (`data/study-guides/`): monthly refreshed, source-attributed suggestions kept unverified and separate from the primary course bank.
  - Study archive snapshots (`data/archive/`): monthly refreshed, source-attributed suggestions kept unverified and separate from the primary course bank.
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
| `ACTG6144` | Cost Accounting and Control | **0** | 101 | Active |
| `ACTG6257` | Intermediate Accounting 3 | **0** | 117 | Active |
| `BAMM6101` | Macroeconomics Theory and Practice | **0** | 132 | Active |
| `BAMM6301` | International Business and Trade | **59** | 59 | Active |
| `BIO6202` | Biological Science | **0** | 155 | Active |
| `COMM6101` | Introduction to Communication Media | **0** | 23 | Active |
| `COMP6103` | Current Trends and Issues | **535** | 581 | Active |
| `CPE6356` | Introduction to HDL | **0** | 100 | Active |
| `CS6105` | Discrete Mathematics | **0** | 325 | Active |
| `CS6200` | Human-Computer Interaction | **17** | 17 | Active |
| `CS6201` | Discrete Structures 2 | **0** | 106 | Active |
| `CS6202` | Algorithms and Complexity | **0** | 107 | Active |
| `CS6203` | Object Oriented Programming | **215** | 215 | Active |
| `CS6204` | Computer Architecture and Organization | **184** | 184 | Active |
| `CS6205` | Automata Theory and Formal Languages | **321** | 352 | Active |
| `CS6206` | Principles of Operating Systems | **189** | 190 | Active |
| `CS6207` | Programming Languages | **56** | 60 | Active |
| `CS6209` | Software Engineering 1 | **220** | 402 | Active |
| `CS6211` | 2D/3D Digital Animation | **0** | 105 | Active |
| `CS6212` | Animation Project | **0** | 61 | Active |
| `CS6264` | Statistical Analysis with Software Application | **0** | 174 | Active |
| `CS6300` | Software Engineering 2 | **0** | 186 | Active |
| `CS6301` | Logic Design and Digital Computer Circuits | **374** | 375 | Active |
| `CS6302` | Application Life Cycle Management | **0** | 250 | Active |
| `CS6303` | Load Testing | **262** | 272 | Active |
| `CS6304` | Modeling and Simulation | **145** | 148 | Active |
| `CS6305` | CS Practicum | **94** | 94 | Active |
| `CS6306` | Unified Functional Testing | **0** | 105 | Active |
| `CS6309` | Introduction to Machine Learning | **0** | 163 | Active |
| `CS6321` | Audio and Video Production (Digital Imaging) | **0** | 370 | Active |
| `CS6326` | Mobile Application Development | **0** | 60 | Active |
| `CS6398` | CS Design Project 1 | **285** | 293 | Active |
| `ECE6171` | Fundamentals of Mixed Signals and Sensors | **0** | 98 | Active |
| `ECE6200` | Electronics 1: Electronic Devices and Circuits | **0** | 169 | Active |
| `ECON6142` | Managerial Economics | **0** | 5 | Active |
| `EE6202` | Electric Circuits Theory 2 | **0** | 67 | Active |
| `ENG6202` | Computer Aided Drawing | **0** | 114 | Active |
| `ENG6203` | Engineering Economincs | **0** | 79 | Active |
| `ENGL210` | Speech Communication 2 | **0** | 152 | Active |
| `ENGL313` | Afro-Asian Literature | **0** | 202 | Active |
| `ENGL6100` | Purposive Communication 2 | **0** | 227 | Active |
| `ENGL6320` | Philippine Literature | **0** | 278 | Active |
| `ETHNS6101` | Euthenics 1 | **47** | 178 | Active |
| `ETHNS6102` | Euthenics 2 | **0** | 233 | Active |
| `FILI6201` | Kritikal na Pagbasa, Pagsulat at Pagsasalita | **149** | 604 | Active |
| `FILI6301` | Pagsasaling Pampanitikan | **211** | 343 | Active |
| `FLN6300` | Foreign Language | **0** | 276 | Active |
| `GE6100` | Understanding the Self | **0** | 192 | Active |
| `GE6101` | Readings in Philippine History | **109** | 196 | Active |
| `GE6102` | The Contemporary World | **0** | 219 | Active |
| `GE6103` | Mathematics in the Modern World | **137** | 137 | Active |
| `GE6106` | Science, Technology and Society | **95** | 141 | Active |
| `GE6107` | Ethics | **0** | 139 | Active |
| `GE6108` | Philippine Popular Culture | **0** | 149 | Active |
| `GE6114` | Mathematics in the Modern World | **0** | 93 | Active |
| `GE6115` | Art Appreciation | **154** | 273 | Active |
| `GE6116` | Science, Technology and Society | **202** | 406 | Active |
| `GE6200` | Environmental Science | **0** | 267 | Active |
| `GE6221` | Living in the IT Era | **0** | 135 | Active |
| `GE6300` | Life and Works of Jose Rizal | **0** | 509 | Active |
| `GE6301` | Gender and Society | **18** | 18 | Active |
| `GMAT111` | General Mathematics | **0** | 8 | Active |
| `HMS6301` | Hotel and Restaurant Business | **10** | 10 | Active |
| `IA6260` | Accounting Information System | **0** | 143 | Active |
| `IT3615` | Web Application Development 2 | **0** | 63 | Active |
| `IT5262` | Information Assurance and Security | **0** | 399 | Active |
| `IT6200` | Introduction to Human-Computer Interaction | **444** | 459 | Active |
| `IT6201` | Data Communications and Networking 1 (Cisco Packet Tracer) | **0** | 292 | Active |
| `IT6201B` | Data Structures and Algorithm Analysis | **533** | 533 | Active |
| `IT6202` | Data Structures and Algorithms | **295** | 319 | Active |
| `IT6203` | Database Management System 2 (Oracle 10g Admin) | **0** | 187 | Active |
| `IT6203A` | Advanced Database Management Systems | **0** | 139 | Active |
| `IT6205A` | Information Assurance and Security 1 | **430** | 505 | Active |
| `IT6206` | Information Assurance and Security 2 | **135** | 135 | Active |
| `IT6206A` | Information Assurance and Security 2 | **0** | 93 | Active |
| `IT6208` | System Integration and Architecture 1 | **159** | 222 | Active |
| `IT6209` | Introduction to Multimedia | **551** | 559 | Active |
| `IT6210` | Quantitative Methods | **0** | 19 | Active |
| `IT6212` | Project Management | **0** | 258 | Active |
| `IT6223` | Data Communications and Networking 2 | **0** | 361 | Active |
| `IT6224` | Data Communications and Networking 3 | **0** | 247 | Active |
| `IT6224B` | Data Communications and Networking 3 | **552** | 552 | Active |
| `IT6300` | Data Communications and Networking 4 | **0** | 140 | Active |
| `IT6301` | System Administration and Maintenance | **0** | 74 | Active |
| `IT6302` | Integrative Programming and Technology 1 | **0** | 109 | Active |
| `IT6303` | Web Systems Technologies | **0** | 115 | Active |
| `IT6310` | Network Security | **216** | 216 | Active |
| `IT6310A` | Screenwriting | **0** | 102 | Active |
| `IT6311A` | Audio and Video Production | **0** | 57 | Active |
| `IT6314` | Web Application Development 1 | **210** | 245 | Active |
| `IT6317` | Web Enhanced Animation Graphics | **0** | 136 | Active |
| `IT6322A` | Mobile Application Development | **100** | 100 | Active |
| `IT6323A` | Human Computer Interaction | **101** | 101 | Active |
| `IT6398` | IT Capstone Project 1 | **0** | 82 | Active |
| `ITE6100` | Introduction to Computing | **0** | 143 | Active |
| `ITE6100B` | Fundamentals of Database System | **0** | 52 | Active |
| `ITE6102` | Computer Programming 1 | **0** | 739 | Active |
| `ITE6104` | Computer Programming 2 | **0** | 144 | Active |
| `ITE6200` | Application Development and Emerging Technology | **710** | 742 | Active |
| `ITE6201` | Data Structures and Algorithm Analysis | **417** | 432 | Active |
| `ITE6202` | Social and Professional Issues | **555** | 571 | Active |
| `ITE6208` | Systems Integration and Architecture | **0** | 155 | Active |
| `ITE6220` | Information Management | **0** | 365 | Active |
| `ITE6300` | Cloud Computing and the Internet of Things | **0** | 292 | Active |
| `ITE6301` | Technopreneurship | **223** | 223 | Active |
| `MATH6100` | Calculus 1 | **57** | 214 | Active |
| `MATH6200` | Data Analysis | **274** | 293 | Active |
| `MATH6231` | Differential Equation | **0** | 50 | Active |
| `MATH6258` | Number Theory | **0** | 263 | Active |
| `MATH6330` | Numerical Methods | **0** | 255 | Active |
| `MGT5140A` | Production Operations Management | **0** | 151 | Active |
| `MGT6370A` | Strategic Management | **0** | 138 | Active |
| `MKTG6256` | Pricing Strategy | **49** | 49 | Active |
| `NSCI6100` | Calculus-Based Physics 1 | **206** | 298 | Active |
| `NSCI6101` | Calculus-Based Physics 2 | **0** | 258 | Active |
| `NSCI6302` | Anatomy | **0** | 58 | Active |
| `NSTP6101` | National Service Training Program 1 | **129** | 283 | Active |
| `NSTP6102` | National Service Training Program 2 | **217** | 232 | Active |
| `OFAD6006` | Web Design | **0** | 54 | Active |
| `OFAD6303A` | Events Management | **22** | 22 | Active |
| `PHYED6101` | Physical Fitness | **0** | 524 | Active |
| `PHYED6102` | Rhythmic Activities | **47** | 173 | Active |
| `PHYED6103` | Individual/Dual Sports | **0** | 280 | Active |
| `PHYED6104` | Team Sports | **50** | 165 | Active |
| `PHYED6105` | Physical Fitness and Wellness | **358** | 358 | Active |
| `PHYED6200` | Team Sports | **302** | 305 | Active |
| `PSYC6101` | Introduction to Psychology | **0** | 227 | Active |
| `PSYC6201` | Developmental Psychology | **0** | 311 | Active |
| `PSYC6202` | Physiological Psychology | **0** | 98 | Active |
| `PSYC6302` | Abnormal Psychology | **0** | 14 | Active |
| `RSCH110` | Practical Research 1 | **0** | 249 | Active |
| `RSCH122` | Inquiries, Investigations and Immersion | **0** | 216 | Active |
| `RSCH6258` | Accounting Research Methods | **0** | 57 | Active |
| `TAX6148` | Income Taxation | **0** | 75 | Active |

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
is stale too. Course study-guide and study-archive suggestions remain separate and equally
unverified. Existing legacy study-guide tier files containing verified rows are
preserved rather than replaced by fresh unverified candidates.

The relay (`POST /study-guides/refresh`) accepts only a course code plus a
random installation identifier and records deduplicated requests in the D1
`study_guide_refresh_requests` table (`issue_number = NULL`). It does not accept
or store captured questions from the browser. Pending requests are exported for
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

Archive discovery uses feed endpoints, not disallowed search paths. Course requests are checked against existing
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
