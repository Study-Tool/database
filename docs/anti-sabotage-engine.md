# Anti-Sabotage Merge Engine

This document explains the security, sanitization, and consensus algorithms implemented in [`scripts/merge_contributions.py`](../scripts/merge_contributions.py) and [`scripts/generate_manifest.py`](../scripts/generate_manifest.py) to protect `Study-Tool/database` against tampering, prompt leaks, spam, and sabotage.

---

## 1. Threat Model & Design Objectives

As a community-fed study archive, the database defends against:
1. **Malicious or Incorrect Answer Injection**: Attempting to poison verified keys or re-promote demoted entries.
2. **AI Prompt Leakage**: Question stems, options, or Cloze blanks contaminated with system prompt templates (`[Context: Course Code:`, `[CONFIRMED WRONG ANSWERS`, `[DETECTED ANSWER IN DATABASE]`, etc.).
3. **HTML / Script Injection (XSS) & UI Artifacts**: Embedded `<script>`, `javascript:` URLs, PHP `Array (...)` dumps, UI badge suffixes, or Moodle asset placeholders.
4. **Encoding & Formatting Drift**: Quoted-printable artifacts (`=20`, UTF-8 hex sequences), Unicode dash/hyphen variants, and whitespace/punctuation differences.

---

## 2. Defensive Validation & Sanitization Pipeline

Every incoming payload passes through defensive normalization and validation gates in `scripts/merge_contributions.py`:

### A. Subject Code & Text Normalization
- **Subject Code Validation**: Verified against `^[A-Za-z0-9_-]{2,16}$` and resolved against known course titles when creating new files.
- **`decode_safe_qp(text)`**: Decodes multi-byte UTF-8 quoted-printable sequences (`MULTIBYTE_QP_RE`) and word-boundary `=20` artifacts (`WORD_EQ20_RE`) without corrupting SQL or mathematical literals containing `=`.
- **`normalize_unicode_hyphens(text)`**: Normalizes Unicode hyphen/dash codepoints (`U+2010`–`U+2014`, `U+2212`) to ASCII `-` where appropriate so visually identical options do not split into false duplicates or miss elimination checks.
- **`strip_ui_badge_suffixes(text)`**: Removes leaked toolkit UI pill suffixes (`Web Study Guide (...)`, `Community Candidate (...)`).
- **`strip_echoed_cloze_leaks(text)`**: Replaces `[____: ...]` spans containing echoed AI prompt-leakage markers with `[____]` while keeping legitimate Cloze `[____: <answer>]` placeholders intact.

### B. Prompt Leak, XSS & Boundary Checks
- **`contains_prompt_leak(text)`**: Rejects any question, answer, choice, or `wrongAnswers` item (including inside `sanitize_option_list`) containing `PROMPT_LEAK_MARKERS`.
- **XSS / Injection Guard**: Rejects payloads containing `<script`, `javascript:`, `onload=`, or `onerror=`, and strips HTML tags.
- **Length & Fragment Limits**:
  - Cleaned question text: `5..2000` characters (`TRUNCATED_SET_EXPRESSION_RE` rejected).
  - Cleaned answer text: `1..500` characters (or empty when `is_review_elimination` is true with valid `wrongAnswers`), excluding `BROKEN_SET_FRAGMENT_ANSWERS` and UI artifact tokens.
  - Option lists sanitized via `sanitize_option_list` with deduplication and prompt-leak filtering.

---

## 3. Deduplication, Elimination & Consensus Algorithm

```text
Incoming Question -> Sanitize & Decode -> normalize_question_key() -> Match in existing_map?
                                                                           |
                                                   +-----------------------+-----------------------+
                                                   v                                               v
                                            [Match Found]                                   [New Question]
                                                   |                                               |
                                       Check anomaly_demoted                             Create canonical entry
                                       & moodle_review_elimination                       (verified only on trusted
                                                   |                                      review / 100% evidence)
                                          Same Answer Key?
                                         +---------+---------+
                                       YES                 NO (Conflict)
                                         v                   v
                                  confirmations++     Verified overrides AI/unverified,
                                  Merge choices &     or append_unique_conflict() (capped)
                                  wrongAnswers
```

### Key Safeguards
1. **Question Key Normalization (`normalize_question_key`)**: Strips HTML/punctuation and normalizes alphanumeric/whitespace tokens so questions match consistently across Moodle themes and formatting updates.
2. **`anomaly_demoted` Guard**: When an existing entry has `source == "anomaly_demoted"`, low-trust or cached replays (`LOW_TRUST_OR_CACHED_REPLAY_MARKERS`, `LOW_TRUST_EVIDENCE_TYPES`) and answers already listed in `wrongAnswers` are rejected. Pure `moodle_review_elimination` updates preserve `source == "anomaly_demoted"` instead of overwriting it.
3. **Review Elimination (`moodle_review_elimination`)**: Confirmed wrong options are merged into `wrongAnswers` (`wrongAnswerEvidence: true`). If an existing unverified or stale answer matches a newly confirmed wrong option, `answer` is cleared, `verified` is set to `false`, and `source` becomes `"moodle_review_elimination"` (unless protected as `"anomaly_demoted"`).
4. **Conflict Resolution & `conflictHistory` Cap**:
   - Verified review sources (`moodle_review`, `official_review`, `moodle_100_percent`) promote over AI suggestions (`isAiSuggestion: true`).
   - AI suggestions cannot overwrite an already-verified answer.
   - Contradictions against entries with `confirmations >= 2` are recorded in `conflictHistory` via `append_unique_conflict()` (skipping self-conflicts matching the accepted answer and capping retained conflict records).

---

## 4. Multi-Tier Persistence & Canonical Manifest

Upon successful merge, `merge_contributions.py` persists:
1. `data/[SUBCODE].json` — unified primary course archive.
2. `data/community/[SUBCODE].json` — community pool with confirmation counters.
3. `data/verified/[SUBCODE].json` — curated verified pool (`isAiSuggestion` is not `true`, and `confirmations >= 2` or verified Moodle review source).
4. `data/study-guides/[SUBCODE].json` — study-guide entries when present.
5. `data/manifest.json` and `README.md` — regenerated by `scripts/generate_manifest.py` (`build_manifest()`, `update_readme()`) so portal counts, SHA-256 checksums, and README summary tables remain in strict parity.
