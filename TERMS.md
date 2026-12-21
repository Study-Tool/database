# Terms of Use and Disclaimer

**Last Updated:** December 2026

Please read these Terms of Use and Disclaimer ("Terms") carefully before accessing, cloning, downloading, using, or contributing to the **AMAES Toolkit** relay worker, scripts, and documentation (the **"Software"**) or the **AMAES Study Database** public Q&amp;A archive, Forum discussions, course requests, and manual answer submissions (collectively, **"Community Content"**).

By accessing, running, querying, or contributing to the Software or Community Content, you acknowledge that you have read, understood, and agreed to be legally bound by these Terms. If you do not agree to these Terms in full, you must not use or contribute to the repository or relay service.

---

<a id="important-use-disclaimer"></a>

## 1. Independence, Unofficial Status &amp; Distinction Between Software and Community Content

AMAES Study Database is an independent, unofficial, student-run community study archive and relay service.

* Neither the Software nor Community Content is **affiliated with, endorsed by, sponsored by, authorized by, or operated by** the AMA Education System (AMAES), ACLC College, AMA University, AMA Online Education (OEd), Moodle Pty Ltd, or any educational institution.
* **Software vs. Community Content:** The **Software** consists of the relay worker, merge/build scripts, and documentation maintained in this repository. **Community Content** consists of anonymized, user-contributed question-and-answer entries, unverified study guides, Forum discussions, course requests, and manually submitted study materials contributed by independent students and visitors. Community Content is **not** authored, verified as official school material, or guaranteed by the project maintainers.
* Any product names, course codes, trademarks, service marks, logos, or institutional identifiers referenced in the Software or Community Content are the property of their respective owners. Their inclusion is solely for factual compatibility and identification purposes and does not imply endorsement or partnership.

---

## 2. Permitted Use and Academic Integrity

The Software and Community Content are provided strictly for lawful study assistance, self-directed learning, review organization, and assistive interface convenience.

1. **User Responsibility:** You are solely and exclusively responsible for your conduct, your user accounts, your submitted coursework, your examination responses, any files or comments you submit, and your compliance with all applicable local, national, and international laws.
2. **Institutional Policies:** You are solely responsible for ensuring that your use of the Software and Community Content complies with the academic integrity policies, student handbooks, assessment guidelines, examination codes of conduct, and terms of service of your educational institution, instructors, and examination administrators.
3. **Prohibited Conduct:** You expressly agree that you will **NOT**:
   * Use the Software or Community Content to cheat, commit academic fraud, or misrepresent unassisted knowledge on proctored assessments where third-party aids are disallowed.
   * Impersonate any person or submit answers under unauthorized student identities.
   * Bypass, circumvent, or disable proctoring controls, browser lockdown systems, time limits, or access controls enforced by school administrators.
   * Upload personal information belonging to yourself or others (names, student IDs, emails, passwords, or private account screenshots), spam, malicious files, or content you do not have the right to share.
   * Interfere with, disrupt, overload, or harm the availability, servers, or networks of Moodle, AMAES, Cloudflare Workers/Pages, or any third-party services.
   * Distribute modified versions of the Software containing malicious code, tracking scripts, or data harvesters.

---

## 3. Data Flows, Privacy &amp; Anonymous Community Sharing

The Software and Community Content services are designed to minimize data collection and keep personal student records local to your browser:

* **No Personal Student Identifiers Stored:** Relay and archive services do **not** ask for or store your real name, student ID number, email address, physical address, passwords, grades, or Moodle authentication cookies/tokens. Standard network connection metadata is processed transiently by Cloudflare and in Worker memory for rate limiting (and as an ephemeral daily-salted `SHA-256` hash purged every 15 minutes for portal pageview deduplication), without logging raw IP addresses permanently in D1.
* **Anonymous Verified &amp; Elimination Sharing (`POST /`):** When enabled, the client synchronizes non-personal question-and-answer pairs and eliminated wrong choices from confirmed post-quiz review feedback and 100%-score attempts using an ephemeral random `contributionId` token strictly for deduplication. You may opt out at any time in the toolkit settings under the **Library** tab (`Auto-Share Reviews`, preference `amaes_auto_community_share`) without losing core client-side highlighting and solver features.
* **Default-On Anonymous Usage Telemetry &amp; Unknown Question Format Uploads (Opt-Out):** By default, the client sends anonymous usage pulses (`POST /telemetry`, `/telemetry/usage`—throttled to at most one `heartbeat` every 6 hours plus `quiz_completed` events containing only a random anonymous `anon_id`, client `version`, `event`, `session_quizzes_solved`, and `fast_mode_enabled`) and sanitized unknown-question format signatures (`POST /unknown-question`—stripping embedded base64 images, redacting `sesskey`/`attempt`/`token` parameters, and persisting only `signature`, `subject_code`, and `reported_at`). You may opt out at any time by setting `amaes_telemetry_opt_in = "false"` in toolkit storage or `localStorage`; when opted out, zero network requests are sent to `/telemetry` or `/unknown-question`, and unrecognized question format signatures remain in `localStorage` (`amaes_unknown_question_types`) only.
* **Safety-Critical Anomaly &amp; User-Triggered Bug Reports:** Automated anomaly reports (`POST /telemetry/anomaly`) trigger only when a verified database answer fails on a graded quiz (`VERIFIED_ANSWER_FAILED`) so stale entries can be quarantined. User bug reports (`POST /report-bug`) are sent only when explicitly submitted by the user.
* **Contributor AI Key Sharing (`POST /keys/register`, `POST /ai`):** In the AI Setup modal, contributor sharing is checked by default unless unchecked (`amaes_contributor_opt_out`). Shared keys are encrypted at rest using `AES-GCM` in Cloudflare D1, enter the shared fallback pool only after **30 minutes of owner inactivity**, and are proxied server-side (`POST /ai`) without exposing raw keys or `owner_hash` to borrowers. Owner activity (`POST /keys/activity`) pauses sharing immediately, and revoking or deleting a key (`POST /keys/revoke`, `POST /keys/delete`) disables or removes the stored copy immediately.
* **Encrypted Setup Transfer (`POST /transfer/create`, `POST /transfer/consume`):** Device transfers encrypt selected settings, accounts, and keys client-side with `AES-GCM` before upload, indexed by a `SHA-256` lookup hash and rate-limited via a `SHA-256` hash of the anonymous `X-AMAES-Installation` header.
* **Course Reviewability &amp; Study-Guide Refresh Hashes:** Course reviewability reports (`POST /course-reviewability/report`) and study-guide refresh requests (`POST /study-guides/refresh`) store a `SHA-256` hash of the anonymous `X-AMAES-Installation` header alongside the subject code solely for deduplication and abuse prevention.
* **Aggregate Web Portal Pageviews (`POST /v1/portal-views`):** Cookieless, zero-PII aggregate page and subject-code view counts exclude automated user-agents, deduplicate per route in 15-minute windows via an ephemeral daily-salted hash, and expose only monthly aggregate totals.
* **Guest Forum, Course Discussions, Upvotes &amp; Requests (`POST /v1/guest/verify`, `/v1/guest/reroll`, `/v1/comments`, `/v1/requests`, `/v1/community/flag`):** Interactive posting, voting, and reporting require Cloudflare Turnstile verification issuing a 24-hour signed guest session tied to an auto-generated handle and a `SHA-256`-hashed random client token. Guests may reroll their handle freely before their first post; once they submit a comment, request, or contribution, their handle locks for that browser token. Items reported by 3 or more distinct guests are hidden automatically pending review.
* **Manual Answer Contributions (`POST /v1/submissions`):** Voluntary manual submissions (locally parsed Moodle HTML, text/DOCX extracts, WebP screenshots, and PDFs up to 1.5 MB) enter a private pending review queue with **no promise or guarantee** of review, merge, or publication. Users are responsible for excluding personal information before uploading. Binary attachments are purged automatically upon merge or rejection and within 30 days by scheduled cleanup.
* **Account Switcher Local Storage Caveat:** Optional Moodle credentials saved in the extension's **Account Switcher** are stored unencrypted in local browser extension storage and submitted only to Moodle's login form; they are never sent to toolkit or database relay servers unless explicitly included in a client-encrypted Setup Transfer. Anyone with access to your browser profile or device storage may be able to view locally saved credentials.

---

## 4. Disclaimer of Warranties

THE SOFTWARE AND ALL COMMUNITY CONTENT ARE PROVIDED ON AN **"AS IS"** AND **"AS AVAILABLE"** BASIS, WITHOUT WARRANTIES, GUARANTEES, OR CONDITIONS OF ANY KIND, WHETHER EXPRESS, IMPLIED, STATUTORY, OR OTHERWISE.

To the maximum extent permitted by applicable law, the authors, maintainers, contributors, and copyright holders expressly disclaim all warranties, including but not limited to:
* Implied warranties of merchantability, fitness for a particular purpose, and non-infringement.
* Any warranty that the Software or Community Content will meet your requirements, be compatible with future Moodle updates, operate without interruption, or be completely bug-free or secure.
* Any warranty regarding the accuracy, correctness, completeness, timeliness, or reliability of any answers, hints, confidence scores, unverified study-guide archives, Forum posts, or community submissions provided by or through the Software.

---

## 5. Limitation of Liability

TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL THE AUTHORS, MAINTAINERS, CONTRIBUTORS, OR COPYRIGHT HOLDERS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, CONSEQUENTIAL, OR PUNITIVE DAMAGES, INCLUDING BUT NOT LIMITED TO:

* Academic penalties, failing grades, reprimands, disciplinary actions, suspensions, or expulsions imposed by your educational institution.
* Disruption of coursework, loss of academic credit, or loss of access to institutional portals.
* Account suspensions, credential lockouts, or administrative sanctions on Moodle or school portals.
* Loss of data, accidental disclosure of personal information included in user-uploaded files or posts, device malfunction, browser crashes, or service interruptions.
* Any other loss, harm, or legal claim arising out of or in connection with the download, installation, access, submission, use, misuse, or inability to use the Software or Community Content, even if advised of the possibility of such damages.

---

## 6. Indemnification

You agree to defend, indemnify, and hold harmless the authors, developers, maintainers, and contributors of the Software from and against any claims, liabilities, damages, judgments, awards, losses, costs, expenses, or fees (including reasonable legal fees) resulting from or arising out of:
* Your violation of these Terms;
* Any files, text, comments, or requests you submit to the Software or Community Content;
* Your violation of any academic integrity rules, institutional regulations, or student honor codes;
* Your violation of any applicable laws, rules, or third-party rights.

---

## 7. Moderation, Content Removal &amp; Takedown Requests

* **Discretionary Moderation:** Maintainers reserve the right to review, hide, edit, decline, delete, or purge any Forum post, course comment, course request, manual contribution, or archive entry at any time without prior notice.
* **No Obligation to Publish:** Submitting an answer, file, or course request does not create any obligation to merge, host, or publish that material.
* **Removal / Takedown Requests:** If you believe any Community Content or archived item contains personal information or infringes your rights, please open an issue at [Study-Tool/database/issues](https://github.com/Study-Tool/database/issues) or [Study-Tool/amaes/issues](https://github.com/Study-Tool/amaes/issues) identifying the exact item or URL for prompt review and removal.

---

## 8. Modifications and Updates

The authors reserve the right to revise or modify these Terms at any time by updating this file in the repository. Continued access or use of the Software or Community Content following any changes constitutes your binding acceptance of the updated Terms.

---

## 9. Governing License

The source code of the Software is released under the [PolyForm Noncommercial License 1.0.0](LICENSE). Community Content is user-contributed educational reference data and is not claimed as proprietary institutional coursework. In the event of any conflict between the PolyForm Noncommercial License 1.0.0 terms and these Terms of Use regarding source code distribution or permitted noncommercial use, the PolyForm Noncommercial License 1.0.0 governs license rights, while these Terms govern user conduct, submissions, and conditions of use.
