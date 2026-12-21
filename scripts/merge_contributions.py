#!/usr/bin/env python3
"""
Automated Anti-Sabotage Merge Engine for Community Quiz Contributions
Validates, sanitizes, consensus-checks, and merges community study answers.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone

ANSWER_SHARING_DISABLED_COURSES = set()

PROMPT_LEAK_MARKERS = (
    "[Context: Course Code:",
    "Act as an expert academic assistant",
    "[CONFIRMED WRONG ANSWERS",
    "[DETECTED ANSWER IN DATABASE]",
    "[Fill-in-the-Blank",
    "Instructions: Answer ONLY",
    "[Course:",
)

UI_BADGE_SUFFIX_RE = re.compile(
    r"(?:\s+\+\s+|\s+|^)(?:Web Study Guide\s*\([^)]+\)|Community Candidate\s*\([^)]+\))",
    re.IGNORECASE,
)

MULTIBYTE_QP_RE = re.compile(
    r"(?:=[CD][0-9A-F]=[89AB][0-9A-F]|=E[0-9A-F](?:=[89AB][0-9A-F]){2}|=F[0-4](?:=[89AB][0-9A-F]){3})",
    re.IGNORECASE,
)
WORD_EQ20_RE = re.compile(r"(?<=[a-zA-Z])=20(?=[a-zA-Z])")
UNICODE_HYPHEN_RE = re.compile(r"[\u2010\u2011\u2012\u2013\u2014\u2212]")
UNICODE_HYPHEN_CLEAN_RE = re.compile(r"[\u2010\u2011\u2012\u2212]")
PHP_PRINT_R_RE = re.compile(r"Array\s*\(\s*\[\d+\]\s*=>", re.IGNORECASE)
IMAGE_OR_ASSET_BRACKET_RE = re.compile(r"\[\s*(?:Image|moodle-asset)\s*:", re.IGNORECASE)
QUESTION_BLANK_MARKER_RE = re.compile(r"\[\s*(?:Dropdown|Blank)\b|\[_{2,}|_{3,}", re.IGNORECASE)
BRACKET_TOKEN_RE = re.compile(r"\[([^\[\]]+)\]")
TRUNCATED_SET_EXPRESSION_RE = re.compile(r"=\s*\{[^}]*\}\s*(?:and|or)\s*$", re.IGNORECASE)
BROKEN_SET_FRAGMENT_ANSWERS = {"{ 4,6}"}
LOW_TRUST_OR_CACHED_REPLAY_MARKERS = (
    "amauoed",
    "jennysonline",
    "batch-course-harvester",
    "grades-harvester",
    "study-guide",
    "study_guide",
    "study_guide_archive",
    "uncategorized_archive",
)
LOW_TRUST_EVIDENCE_TYPES = {
    "study_guide_candidate",
    "community_report",
    "ai_inference",
}


def contains_prompt_leak(text: str) -> bool:
    """Detect full AI prompt-leakage markers in text."""
    if not isinstance(text, str) or not text:
        return False
    return any(marker in text for marker in PROMPT_LEAK_MARKERS)


def decode_safe_qp(text: str) -> str:
    """Decode multi-byte UTF-8 quoted-printable runs and word-boundary =20 without corrupting SQL/math literals."""
    if not text or "=" not in text:
        return text

    def _decode_utf8_run(match: re.Match) -> str:
        raw = match.group(0)
        try:
            return bytes.fromhex(raw.replace("=", "")).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            return raw

    decoded = MULTIBYTE_QP_RE.sub(_decode_utf8_run, text)
    decoded = WORD_EQ20_RE.sub(" ", decoded)
    return decoded


def strip_echoed_cloze_leaks(text: str) -> str:
    """
    Replace [____: ...] spans containing echoed AI prompt-leakage markers with [____],
    while preserving legitimate Cloze [____: <answer>] placeholders intact.
    """
    if "[____:" not in text:
        return text

    out = []
    i = 0
    n = len(text)
    marker = "[____:"
    while i < n:
        idx = text.find(marker, i)
        if idx == -1:
            out.append(text[i:])
            break
        out.append(text[i:idx])
        depth = 1
        j = idx + 1
        while j < n and depth > 0:
            if text[j] == "[":
                depth += 1
            elif text[j] == "]":
                depth -= 1
            j += 1
        if depth == 0:
            span = text[idx:j]
            inner = span[len(marker):-1]
            if contains_prompt_leak(inner) or "[The blank is marked as [____]" in inner:
                out.append("[____]")
            else:
                out.append(span)
            i = j
        else:
            out.append(text[idx])
            i = idx + 1
    return "".join(out)


def strip_ui_badge_suffixes(text: str) -> str:
    """Strip Web Study Guide / Community Candidate UI badge suffixes while preserving valid text."""
    if not text:
        return ""
    cleaned = text
    while True:
        updated = UI_BADGE_SUFFIX_RE.sub("", cleaned)
        if updated == cleaned:
            break
        cleaned = updated
    return cleaned


def normalize_unicode_hyphens(text: str) -> str:
    """Normalize Unicode hyphens, dashes, and minus signs to ASCII '-' before whitespace collapse."""
    if not isinstance(text, str) or not text:
        return ""
    return UNICODE_HYPHEN_RE.sub("-", text)


def split_multi_blank_answers_safe(raw: str) -> list:
    """Split multi-blank answer strings on ',', ';', '|', '\\n' only at bracket/brace/paren depth 0."""
    if not isinstance(raw, str):
        return []
    text = raw.strip()
    if not text:
        return []
    parts = []
    buf = []
    depth = 0
    for ch in text:
        if ch in "{([":
            depth += 1
            buf.append(ch)
        elif ch in "})]":
            if depth > 0:
                depth -= 1
            buf.append(ch)
        elif depth == 0 and ch in ",;|\n":
            token = "".join(buf).strip()
            if token:
                parts.append(token)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def unwrap_sentence_bracket_answers(answer: str, question: str = "") -> str:
    """
    Extract clean blank tokens when Moodle's .rightanswer echoes the entire sentence
    with bracketed answers (e.g. '... called [alphabet] .', '... begin with [a] and end with [b]'),
    while preserving PHP print_r dumps, image/asset tags, and code/array literals.
    """
    if not isinstance(answer, str):
        return ""
    trimmed = answer.strip()
    if len(trimmed) <= 45 or "[" not in trimmed or "]" not in trimmed:
        return trimmed
    if PHP_PRINT_R_RE.search(trimmed):
        return trimmed
    if IMAGE_OR_ASSET_BRACKET_RE.search(trimmed):
        return trimmed

    raw_tokens = BRACKET_TOKEN_RE.findall(trimmed)
    tokens = []
    for tok in raw_tokens:
        cleaned = tok.strip()
        if not cleaned or re.match(r"^(?:_+|Dropdown\s*\d*|Blank\s*\d*)$", cleaned, re.IGNORECASE):
            continue
        tokens.append(cleaned)
    if not tokens:
        return trimmed

    has_q_blank_marker = bool(question and QUESTION_BLANK_MARKER_RE.search(question))
    stem_only = BRACKET_TOKEN_RE.sub(" ", trimmed)
    stem_tokens = re.findall(r"[a-z0-9]+", normalize_unicode_hyphens(stem_only).lower())
    has_stem_overlap = False
    if len(stem_tokens) >= 3 and question:
        q_clean = re.sub(r"\[[^\[\]]*\]", " ", question)
        q_token_set = set(re.findall(r"[a-z0-9]+", normalize_unicode_hyphens(q_clean).lower()))
        if q_token_set:
            matched = sum(1 for t in stem_tokens if t in q_token_set)
            has_stem_overlap = (matched / len(stem_tokens)) >= 0.6

    if not (has_q_blank_marker or has_stem_overlap):
        return trimmed

    if len(tokens) == 1:
        return tokens[0]
    joined = ", ".join(tokens)
    parts = split_multi_blank_answers_safe(joined)
    return ", ".join(parts) if parts else joined


def clean_text(text: str) -> str:
    """Strip dangerous characters, UI badge suffixes, safe QP artifacts, echoed Cloze leaks, and HTML tags."""
    if not isinstance(text, str):
        return ""
    # Strip actual HTML tags without eating code arrows or comparisons like a -> b
    clean = re.sub(r'</?[a-zA-Z][^>]*>', ' ', text)
    # Strip dangerous protocols
    clean = re.sub(r'(javascript|data|vbscript):', '', clean, flags=re.IGNORECASE)
    # Decode safe multi-byte UTF-8 QP sequences and word-boundary =20
    clean = decode_safe_qp(clean)
    # Clean echoed AI prompt leaks nested inside [____: ...] while preserving real Cloze placeholders
    clean = strip_echoed_cloze_leaks(clean)
    # Strip trailing UI study-guide / community-candidate badge suffixes
    clean = strip_ui_badge_suffixes(clean)
    # Normalize Unicode hyphen/minus glyphs (e.g. non-breaking hyphen \u2011) before whitespace collapse
    clean = UNICODE_HYPHEN_CLEAN_RE.sub("-", clean)
    # Normalize whitespace
    clean = re.sub(r'\s+', ' ', clean).strip()
    return clean

UI_ARTIFACT_CHOICE_RE = re.compile(
    r'(?:Verified Answer:|Eliminated Choice:|Suggested\s*\([^)]*\)\s*:|Copy All|Show Answer|Hide Answer|\b(?:Fill|Filled)$)',
    re.IGNORECASE,
)

def is_ui_artifact_choice(text: str) -> bool:
    """Detect toolkit-injected UI badge/hint strings or AI prompt leaks that should never be stored as quiz choices."""
    if not text:
        return True
    if contains_prompt_leak(text):
        return True
    if UI_ARTIFACT_CHOICE_RE.search(text):
        return True
    if not strip_ui_badge_suffixes(text).strip():
        return True
    return False

def sanitize_option_list(raw_items) -> list:
    """Clean and filter a list of choice or wrongAnswer strings, removing UI artifacts and prompt leaks."""
    cleaned = []
    seen = set()
    for raw in raw_items or []:
        if not isinstance(raw, str):
            continue
        if contains_prompt_leak(raw) or is_ui_artifact_choice(raw):
            continue
        clean_val = clean_text(raw)
        if not clean_val or contains_prompt_leak(clean_val) or is_ui_artifact_choice(clean_val):
            continue
        if strip_ui_badge_suffixes(raw) != raw and re.match(r'^[a-d][.)]$', clean_val, re.I):
            continue
        key = clean_val.lower()
        if key not in seen:
            seen.add(key)
            cleaned.append(clean_val)
    return cleaned


def append_unique_conflict(existing_item: dict, rejected_answer: str, now_iso: str, reason: str = "") -> None:
    """Append conflict note while preventing duplicate rejectedAnswer bloat and self-conflicts."""
    clean_rej = clean_text(rejected_answer)
    if not clean_rej or is_ui_artifact_choice(clean_rej):
        return
    accepted_key = normalize_answer_key(existing_item.get("answer", ""))
    rej_key = normalize_answer_key(clean_rej)
    notes = existing_item.get("conflictHistory") or []
    deduped = []
    seen = set()
    for n in notes:
        if isinstance(n, dict):
            key = normalize_answer_key(n.get("rejectedAnswer", ""))
            if key and (not accepted_key or key != accepted_key) and key not in seen:
                seen.add(key)
                deduped.append(n)
    if rej_key and (not accepted_key or rej_key != accepted_key) and rej_key not in seen:
        entry = {"rejectedAnswer": clean_rej, "timestamp": now_iso}
        if reason:
            entry["reason"] = reason
        deduped.append(entry)
    if deduped:
        existing_item["conflictHistory"] = deduped[-5:]
    else:
        existing_item.pop("conflictHistory", None)

def normalize_answer_key(text: str) -> str:
    """Normalize answer/choice text for case- and Unicode-hyphen-insensitive comparison."""
    return normalize_unicode_hyphens(clean_text(text)).lower()


CHOICE_PREFIX_RE = re.compile(r"^[a-z]\s*[.)]\s+", re.IGNORECASE)
TRAILING_PUNCT_RE = re.compile(r"[.:?!;,]+$")


def normalize_option_comparison_key(text: str) -> str:
    """
    Canonical choice/answer comparison key shared across merge, portal, and relay:
    1. Trim whitespace
    2. Strip leading choice-letter prefixes (e.g. 'a. ', 'b) ')
    3. Normalize Unicode hyphens/dashes to '-'
    4. Collapse internal whitespace and lowercase
    5. Strip trailing sentence punctuation
    """
    if not isinstance(text, str):
        text = str(text or "")
    val = clean_text(text).strip()
    if not val:
        return ""
    val = CHOICE_PREFIX_RE.sub("", val)
    val = normalize_unicode_hyphens(val)
    val = re.sub(r"\s+", " ", val).strip().lower()
    val = TRAILING_PUNCT_RE.sub("", val).strip()
    return val


def _option_match_key(text: str) -> str:
    key = normalize_option_comparison_key(text)
    return key if key else normalize_answer_key(text)


def is_verified_tier_entry(q: dict) -> bool:
    """Strict predicate for data/verified/<CODE>.json inclusion."""
    if not isinstance(q, dict):
        return False
    return (
        q.get("isAiSuggestion") is not True
        and q.get("deduced") is not True
        and q.get("source") != "anomaly_demoted"
        and bool(clean_text(str(q.get("answer") or "")))
        and (
            q.get("verified") is True
            or q.get("source") in ["moodle_review", "official_review", "moodle_100_percent"]
            or (q.get("confirmations", 1) >= 2 and q.get("verified") is not False)
        )
    )


def _compute_broken_key(item: dict) -> bool:
    """
    Compute brokenKey strictly when answer is empty or unverified AND
    either all >= 2 unique normalized choices match wrongAnswers,
    or source == 'anomaly_demoted' covers all known choices with >= 2 wrongAnswers.
    """
    if not isinstance(item, dict):
        return False
    ans_clean = clean_text(str(item.get("answer") or ""))
    if ans_clean and item.get("verified") is True:
        return False

    wrong_keys = {
        _option_match_key(w)
        for w in (item.get("wrongAnswers") or [])
        if isinstance(w, str) and _option_match_key(w)
    }
    if not wrong_keys:
        return False

    choice_keys = {
        _option_match_key(c)
        for c in (item.get("choices") or [])
        if isinstance(c, str) and _option_match_key(c)
    }
    if len(choice_keys) >= 2 and choice_keys.issubset(wrong_keys):
        return True
    if item.get("source") == "anomaly_demoted" and len(wrong_keys) >= 2 and (not choice_keys or choice_keys.issubset(wrong_keys)):
        return True
    return False


def _append_key_history(item: dict, event: dict) -> None:
    history = item.get("keyHistory")
    if not isinstance(history, list):
        history = []
    history.append(event)
    item["keyHistory"] = history[-5:]


def _enforce_entry_invariants(item: dict) -> None:
    if not isinstance(item, dict):
        return
    ans_clean = clean_text(str(item.get("answer") or ""))
    if not ans_clean or item.get("deduced") is True or item.get("source") == "anomaly_demoted":
        item["verified"] = False
    elif item.get("verified") is True and ans_clean:
        ans_key = _option_match_key(ans_clean)
        if ans_key:
            raw_wrongs = item.get("wrongAnswers")
            if isinstance(raw_wrongs, list) and raw_wrongs:
                filtered_wrongs = [
                    w for w in raw_wrongs
                    if not isinstance(w, str) or _option_match_key(w) != ans_key
                ]
                if len(filtered_wrongs) != len(raw_wrongs):
                    item["wrongAnswers"] = filtered_wrongs
                    if not filtered_wrongs and item.get("wrongAnswerEvidence"):
                        item["wrongAnswerEvidence"] = False
            counts = item.get("wrongAnswerCounts")
            if isinstance(counts, dict) and counts:
                cleaned_counts = {
                    k: v for k, v in counts.items()
                    if _option_match_key(str(k)) != ans_key
                }
                if cleaned_counts:
                    item["wrongAnswerCounts"] = cleaned_counts
                else:
                    item.pop("wrongAnswerCounts", None)
    is_broken = _compute_broken_key(item)
    if is_broken:
        item["brokenKey"] = True
    elif "brokenKey" in item:
        item["brokenKey"] = False


def normalize_question_key(text: str) -> str:
    """Normalize question text for deduplication and comparison."""
    clean = normalize_unicode_hyphens(clean_text(text)).lower()
    # Strip punctuation and numbers for fuzzy keying
    clean = re.sub(r'[^a-z0-9]', '', clean)
    return clean

def extract_json_payload(raw_content: str) -> dict:
    """Extract JSON payload from raw text or markdown code blocks."""
    # Try finding markdown code block ```json ... ```
    match = re.search(r'```(?:json)?\s*([\s\S]*?)\s*```', raw_content)
    if match:
        raw_content = match.group(1).strip()

    # Find matching outermost braces { ... } or [ ... ]
    start_brace = raw_content.find('{')
    if start_brace != -1:
        end_brace = raw_content.rfind('}')
        if end_brace > start_brace:
            raw_content = raw_content[start_brace:end_brace + 1]

    return json.loads(raw_content)

KNOWN_COURSE_NAMES = {
    # Computer Science
    "CS6202": "Algorithms and Complexity",
    "CS6204": "Computer Architecture and Organization",
    "CS6205": "Automata Theory and Formal Languages",
    "CS6206": "Principles of Operating Systems",
    "CS6209": "Software Engineering 1",
    "CS6300": "Software Engineering 2",
    "CS6301": "Logic Design and Digital Computer Circuits",
    "CS6309": "Introduction to Machine Learning",
    "CS6326": "Mobile Application Development",
    # Information Technology
    "IT6201": "Data Structures and Algorithm Analysis",
    "IT6202": "Data Structures and Algorithms",
    "IT6203": "Web Systems and Technologies 1",
    "IT6204": "Web Systems and Technologies 2",
    "IT6205": "Information Assurance and Security 1",
    "IT6205A": "Information Assurance and Security 1",
    "IT6206": "Information Assurance and Security 2",
    "IT6207": "Database Systems 1",
    "IT6208": "System Integration and Architecture 1",
    "IT6209": "Introduction to Multimedia",
    "IT6210": "Systems Administration and Maintenance",
    "IT6220": "Information Management",
    "IT6221": "Data Communications and Networking 1",
    "IT6222": "Data Communications and Networking 2",
    "IT6224": "Data Communications and Networking 3",
    "IT6224B": "Data Communications and Networking 3",
    "IT6300": "Cloud Computing",
    "IT6301": "Technopreneurship",
    "IT6302": "System Analysis and Design",
    "IT6310": "Network Security",
    "IT6320": "Social and Professional Issues",
    "IT6322": "Mobile Application Development",
    "IT6322A": "Mobile Application Development",
    "IT6323": "Human Computer Interaction",
    "IT6324": "Information Assurance and Security",
    # Information Technology Education Core
    "ITE6100": "Introduction to Computing",
    "ITE6101": "Computer Programming 1",
    "ITE6102": "Computer Programming 1",
    "ITE6103": "Computer Programming 2",
    "ITE6104": "Computer Programming 2",
    "ITE6200": "Application Development and Emerging Technology",
    "ITE6201": "Data Structures and Algorithm Analysis",
    "ITE6220": "Information Management",
    "ITE6300": "Cloud Computing and Internet of Things",
    "ITE6301": "Technopreneurship",
    # Mathematics & Sciences
    "MATH6100": "Calculus 1",
    "MATH6101": "Calculus 2",
    "MATH6102": "Discrete Mathematics",
    # General Education & Institutional
    "GE6100": "Understanding the Self",
    "GE6101": "Readings in Philippine History",
    "GE6102": "The Contemporary World",
    "GE6103": "Mathematics in the Modern World",
    "GE6104": "Purposive Communication",
    "GE6105": "Art Appreciation",
    "GE6106": "Science, Technology and Society",
    "GE6107": "Ethics",
    "GE6108": "Rizal's Life and Works",
    "GE6115": "Art Appreciation",
    "GE6301": "Gender and Society",
    "ETHNS6101": "Euthenics 1",
    "ETHNS6102": "Euthenics 2",
    "NSTP6101": "National Service Training Program 1",
    "NSTP6102": "National Service Training Program 2",
    "PE6101": "Physical Education 1",
    "PE6102": "Physical Education 2",
    "PE6103": "Physical Education 3",
    "PE6104": "Physical Education 4",
}

def get_known_course_name(code: str) -> str:
    """Resolve human-readable course name by code, supporting suffixes (e.g. IT6205A -> IT6205)."""
    if not code:
        return ""
    code_clean = str(code).strip().upper()
    if code_clean in KNOWN_COURSE_NAMES:
        return KNOWN_COURSE_NAMES[code_clean]
    base_code = re.sub(r'[A-Za-z]+$', '', code_clean)
    if base_code and base_code in KNOWN_COURSE_NAMES:
        return KNOWN_COURSE_NAMES[base_code]
    return code_clean

def validate_and_merge(payload: dict, data_dir: str = "data") -> dict:
    """
    Validates input against anti-sabotage rules and merges into database.
    Returns status summary dictionary.
    """
    subject_code = payload.get("subjectCode") or payload.get("subject") or payload.get("code")
    if not subject_code or not re.match(r'^[A-Za-z0-9_-]{2,16}$', str(subject_code)):
        raise ValueError(f"Invalid subject code: '{subject_code}'. Must be 2-16 alphanumeric characters.")

    subject_code = str(subject_code).upper()
    if subject_code in ANSWER_SHARING_DISABLED_COURSES:
        raise ValueError(f"Answer sharing is disabled for {subject_code} because quiz review is restricted.")
    incoming_questions = payload.get("questions")
    if not isinstance(incoming_questions, list) or len(incoming_questions) == 0:
        raise ValueError("Payload must contain a non-empty list of 'questions'.")

    os.makedirs(data_dir, exist_ok=True)
    target_file = os.path.join(data_dir, f"{subject_code}.json")

    resolved_title = payload.get("subjectName")
    if not resolved_title or str(resolved_title).strip().upper() == subject_code:
        resolved_title = get_known_course_name(subject_code)

    existing_data = {
        "subjectCode": subject_code,
        "subjectName": resolved_title,
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "totalQuestions": 0,
        "questions": []
    }

    if os.path.exists(target_file):
        try:
            with open(target_file, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict) and "questions" in loaded:
                    existing_data = loaded
        except Exception as e:
            print(f"Warning reading {target_file}: {e}")

    # Ensure unblocked courses do not retain stale answerSharingDisabled flags
    if existing_data.get("answerSharingDisabled") and subject_code not in ANSWER_SHARING_DISABLED_COURSES:
        existing_data.pop("answerSharingDisabled", None)
        existing_data["reviewabilityStatus"] = "reviewable"

    # Ensure subjectName is upgraded if existing was empty or identical to subjectCode
    current_name = str(existing_data.get("subjectName", "")).strip()
    if not current_name or current_name.upper() == subject_code:
        existing_data["subjectName"] = resolved_title
    elif resolved_title != subject_code and len(resolved_title) > len(current_name):
        existing_data["subjectName"] = resolved_title

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Build lookup map of existing questions by normalized key
    existing_map = {}
    for idx, q in enumerate(existing_data.get("questions", [])):
        q_text = q.get("question") or q.get("qText") or ""
        key = normalize_question_key(q_text)
        if key:
            existing_map[key] = idx

    merged_count = 0
    updated_count = 0
    rejected_count = 0
    conflict_count = 0

    for item in incoming_questions:
        if not isinstance(item, dict):
            rejected_count += 1
            continue

        raw_q = item.get("question") or item.get("qRaw") or item.get("qText") or ""
        answers_list = item.get("answers") if isinstance(item.get("answers"), list) else []
        fallback_answers = ""
        if answers_list:
            cleaned_parts = [clean_text(str(a)) for a in answers_list if str(a).strip()]
            fallback_answers = ", ".join(cleaned_parts) if len(cleaned_parts) > 1 else (cleaned_parts[0] if cleaned_parts else "")
        raw_a = item.get("answer") or item.get("ansRaw") or fallback_answers or item.get("correctAnswer") or ""
        choices = item.get("choices") or []

        clean_q = clean_text(raw_q)
        clean_a = unwrap_sentence_bracket_answers(clean_text(raw_a), clean_q)
        incoming_wrong = sanitize_option_list(item.get("wrongAnswers") or [])
        is_review_elimination = (
            item.get("evidenceType") == "moodle_review_elimination"
            and bool(incoming_wrong)
        )
        has_review_wrong_evidence = bool(
            incoming_wrong and (
                item.get("wrongAnswerEvidence")
                or item.get("evidenceType") in ["moodle_review", "moodle_review_elimination"]
            )
        )

        # Anti-Sabotage Validation Checks:
        if contains_prompt_leak(clean_q) or contains_prompt_leak(raw_a) or contains_prompt_leak(clean_a):
            rejected_count += 1
            continue

        if clean_a and UI_ARTIFACT_CHOICE_RE.search(clean_a):
            rejected_count += 1
            continue

        if len(clean_q) < 5 or len(clean_q) > 2000:
            rejected_count += 1
            continue

        if (len(clean_a) < 1 and not is_review_elimination) or len(clean_a) > 500:
            rejected_count += 1
            continue

        # Reject HTML script injection attempts
        if any(bad in raw_q.lower() or bad in raw_a.lower() for bad in ["<script", "javascript:", "onload=", "onerror="]):
            rejected_count += 1
            continue

        # Reject truncated study-guide set fragments (e.g. "If A = {3, 4, 6, 8} and" -> "{ 4,6}")
        if TRUNCATED_SET_EXPRESSION_RE.search(clean_q) or clean_a in BROKEN_SET_FRAGMENT_ANSWERS:
            rejected_count += 1
            continue

        norm_key = normalize_question_key(clean_q)
        if not norm_key:
            rejected_count += 1
            continue

        sanitized_choices = sanitize_option_list(choices)
        payload_source_l = str(payload.get("source") or "").strip().lower()
        item_source_l = str(item.get("source") or "").strip().lower()
        item_ev_l = str(item.get("evidenceType") or "").strip().lower()
        is_ai_suggestion = bool(
            item.get("isAiSuggestion")
            or "gemini" in item_source_l
            or "gemini" in payload_source_l
            or item_ev_l == "ai_inference"
        )
        is_low_trust_or_cached_replay = bool(
            any(marker in item_source_l for marker in LOW_TRUST_OR_CACHED_REPLAY_MARKERS)
            or any(marker in payload_source_l for marker in LOW_TRUST_OR_CACHED_REPLAY_MARKERS)
            or item_ev_l in LOW_TRUST_EVIDENCE_TYPES
        )
        is_verified_source = bool(
            not is_ai_suggestion
            and not is_low_trust_or_cached_replay
            and item.get("deduced") is not True
            and str(item.get("source") or "").strip().lower() != "anomaly_demoted"
            and (
                item_ev_l in ("moodle_review", "official_review", "moodle_100_percent")
                or item.get("verified") is True
            )
        )
        effective_source_l = item_source_l or payload_source_l
        is_live_verified_review = bool(
            is_verified_source
            and item_ev_l in ("moodle_review", "official_review", "moodle_100_percent")
            and effective_source_l in ("review", "review_screen", "moodle_review", "official_review", "moodle_100_percent")
        )

        # Safety Guard: If answer is listed in wrongAnswers, it was PROVEN WRONG! Never accept it.
        clean_a_key = _option_match_key(clean_a)
        if clean_a and any(clean_a_key == _option_match_key(w) for w in incoming_wrong):
            if is_verified_source:
                incoming_wrong = [w for w in incoming_wrong if _option_match_key(w) != clean_a_key]
            else:
                rejected_count += 1
                continue

        if norm_key in existing_map:
            idx = existing_map[norm_key]
            existing_item = existing_data["questions"][idx]
            curr_q_clean = clean_text(existing_item.get("question") or existing_item.get("qText") or "")
            curr_answer = unwrap_sentence_bracket_answers(clean_text(existing_item.get("answer", "")), curr_q_clean)
            curr_answer_key = _option_match_key(curr_answer)

            is_existing_demoted_or_broken = (
                existing_item.get("source") == "anomaly_demoted"
                or existing_item.get("brokenKey") is True
                or _compute_broken_key(existing_item)
            )

            # Protect anomaly_demoted / brokenKey entries from being re-promoted by low-trust/cached replays,
            # non-live claims, or single-client poisoning. Require >= 2 distinct live review_screen
            # confirmations (via pendingRecovery) or official_review / allowAnomalyRecovery.
            if is_existing_demoted_or_broken and not (is_review_elimination and not clean_a):
                if not is_live_verified_review or not clean_a:
                    rejected_count += 1
                    continue

            # Merge wrong answers (sanitizing any pre-existing artifacts/leaks)
            existing_wrong = sanitize_option_list(existing_item.get("wrongAnswers") or [])
            existing_item["wrongAnswers"] = existing_wrong
            for w in incoming_wrong:
                w_key = _option_match_key(w)
                if not any(w_key == _option_match_key(ew) for ew in existing_wrong):
                    existing_wrong.append(w)
            if curr_answer and any(curr_answer_key == _option_match_key(w) for w in incoming_wrong):
                existing_item["answer"] = ""
                existing_item["verified"] = False
                existing_item["isAiSuggestion"] = False
                if existing_item.get("source") != "anomaly_demoted":
                    existing_item["source"] = "moodle_review_elimination"
                curr_answer = ""
                curr_answer_key = ""
            if has_review_wrong_evidence:
                existing_item["wrongAnswerEvidence"] = True

            # Merge choices pool (future-proofing against Moodle updating choice pools)
            existing_choices = sanitize_option_list(existing_item.get("choices") or [])
            existing_item["choices"] = existing_choices
            for c in sanitized_choices:
                c_key = _option_match_key(c)
                if not any(c_key == _option_match_key(ec) for ec in existing_choices):
                    existing_choices.append(c)

            # Preserve/update questionType
            if not existing_item.get("questionType"):
                existing_item["questionType"] = item.get("questionType") or ("multichoice" if existing_choices else "shortanswer")
            if item.get("originType") and not existing_item.get("originType"):
                existing_item["originType"] = item.get("originType")
            if item.get("originLabel") and not existing_item.get("originLabel"):
                existing_item["originLabel"] = item.get("originLabel")

            if is_review_elimination and not clean_a:
                existing_item["wrongAnswerEvidence"] = True
                existing_item["lastEvidenceAt"] = now_iso
                _enforce_entry_invariants(existing_item)
                updated_count += 1
                continue

            if is_existing_demoted_or_broken:
                is_official_or_explicit = (
                    item_ev_l == "official_review"
                    or payload.get("allowAnomalyRecovery") is True
                )
                pending = existing_item.get("pendingRecovery")
                if (
                    isinstance(pending, dict)
                    and _option_match_key(pending.get("candidateAnswer", "")) == clean_a_key
                ):
                    contributors = [str(c) for c in (pending.get("contributors") or []) if str(c).strip()]
                else:
                    contributors = []
                contrib_id = str(payload.get("contributorDigest") or item.get("contributorDigest") or "").strip()
                if not contrib_id:
                    contrib_id = f"anon:{len(contributors) + 1}"
                if contrib_id not in contributors:
                    contributors.append(contrib_id)

                if not is_official_or_explicit and len(contributors) < 2:
                    existing_item["pendingRecovery"] = {
                        "candidateAnswer": clean_a,
                        "contributors": contributors,
                        "count": len(contributors),
                        "lastSeenAt": now_iso,
                    }
                    existing_item["verified"] = False
                    if not existing_item.get("source"):
                        existing_item["source"] = "anomaly_demoted"
                    _enforce_entry_invariants(existing_item)
                    updated_count += 1
                    continue

                # Consensus reached (>= 2 distinct live reviews) or official_review: recover cleanly!
                _append_key_history(
                    existing_item,
                    {
                        "event": "recovered",
                        "previousSource": existing_item.get("source") or "",
                        "previousBrokenKey": bool(existing_item.get("brokenKey") or _compute_broken_key(existing_item)),
                        "answer": clean_a,
                        "contributors": len(contributors),
                        "timestamp": now_iso,
                    },
                )
                existing_wrong[:] = [ew for ew in existing_wrong if _option_match_key(ew) != clean_a_key]
                existing_item.pop("pendingRecovery", None)
                existing_item["answer"] = clean_a
                existing_item["verified"] = True
                existing_item["isAiSuggestion"] = False
                existing_item["brokenKey"] = False
                existing_item["source"] = item.get("source") or "moodle_review"
                existing_item["confirmations"] = max(2, len(contributors)) if len(contributors) >= 2 else 1
                existing_item["lastVerifiedAt"] = now_iso
                _enforce_entry_invariants(existing_item)
                updated_count += 1
                continue

            # Safety Guard: If incoming answer matches any known wrong answer, reject
            if clean_a and any(clean_a_key == _option_match_key(ew) for ew in existing_wrong):
                if is_verified_source:
                    existing_wrong[:] = [ew for ew in existing_wrong if _option_match_key(ew) != clean_a_key]
                else:
                    rejected_count += 1
                    continue

            if clean_a and not curr_answer and is_verified_source:
                if existing_item.get("brokenKey") or existing_item.get("source") == "anomaly_demoted":
                    _append_key_history(
                        existing_item,
                        {
                            "event": "recovered",
                            "previousSource": existing_item.get("source") or "",
                            "previousBrokenKey": bool(existing_item.get("brokenKey")),
                            "answer": clean_a,
                            "timestamp": now_iso,
                        },
                    )
                existing_item.pop("pendingRecovery", None)
                existing_item["answer"] = clean_a
                existing_item["verified"] = True
                existing_item["isAiSuggestion"] = False
                existing_item["brokenKey"] = False
                existing_item["source"] = item.get("source") or "moodle_review"
                existing_item["confirmations"] = 1
                existing_item["lastVerifiedAt"] = now_iso
                _enforce_entry_invariants(existing_item)
                updated_count += 1
                continue

            if clean_a_key == curr_answer_key:
                # Confirmed existing answer (upgrade unwrapped/cleaned representation if needed)
                if clean_a and existing_item.get("answer") != clean_a:
                    existing_item["answer"] = clean_a
                existing_item["confirmations"] = existing_item.get("confirmations", 1) + 1
                existing_item["lastVerifiedAt"] = now_iso
                if is_verified_source:
                    existing_item["verified"] = True
                    existing_item["isAiSuggestion"] = False
                    existing_item["brokenKey"] = False
                    existing_item.pop("pendingRecovery", None)
                    existing_item["source"] = item.get("source") or "moodle_review"
                _enforce_entry_invariants(existing_item)
                updated_count += 1
            else:
                # Conflict Detected!
                # If existing was unverified (AI suggestion, study_guide, or community_contribution) and incoming is a verified review:
                if existing_item.get("verified") is not True and is_verified_source:
                    # Verified review promotes and supersedes unverified entries!
                    existing_item.pop("pendingRecovery", None)
                    existing_item["answer"] = clean_a
                    existing_item["verified"] = True
                    existing_item["isAiSuggestion"] = False
                    existing_item["brokenKey"] = False
                    existing_item["source"] = item.get("source") or "moodle_review"
                    existing_item["confirmations"] = 1
                    existing_item["lastVerifiedAt"] = now_iso
                    _enforce_entry_invariants(existing_item)
                    updated_count += 1
                elif existing_item.get("verified") and is_ai_suggestion:
                    # Unverified AI suggestion CANNOT overwrite an already verified answer
                    conflict_count += 1
                    append_unique_conflict(existing_item, clean_a, now_iso, "AI suggestion cannot overwrite verified answer")
                else:
                    conf_count = existing_item.get("confirmations", 1)
                    if conf_count >= 2:
                        conflict_count += 1
                        append_unique_conflict(existing_item, clean_a, now_iso)
                    else:
                        existing_item.setdefault("alternateAnswers", []).append({
                            "answer": clean_a,
                            "timestamp": now_iso
                        })
                        updated_count += 1
        else:
            # New Question Addition
            new_source = "Google Gemini AI" if is_ai_suggestion else (item.get("source") or "community_contribution")
            new_verified = bool(
                clean_a
                and not is_ai_suggestion
                and is_verified_source
                and item.get("deduced") is not True
                and new_source != "anomaly_demoted"
            )
            new_entry = {
                "question": clean_q,
                "answer": clean_a,
                "choices": sanitized_choices,
                "questionType": item.get("questionType") or ("multichoice" if sanitized_choices else "shortanswer"),
                "wrongAnswers": incoming_wrong,
                "wrongAnswerEvidence": has_review_wrong_evidence,
                "verified": new_verified,
                "isAiSuggestion": is_ai_suggestion,
                "confirmations": 1,
                "firstSeenAt": now_iso,
                "source": new_source,
                "originType": item.get("originType") or "quiz",
                "originLabel": item.get("originLabel") or item.get("quizTitle") or "Quiz"
            }
            if clean_a:
                new_entry["lastVerifiedAt"] = now_iso
            else:
                new_entry["lastEvidenceAt"] = now_iso
            _enforce_entry_invariants(new_entry)
            existing_data["questions"].append(new_entry)
            existing_map[norm_key] = len(existing_data["questions"]) - 1
            merged_count += 1

    for q in existing_data["questions"]:
        _enforce_entry_invariants(q)

    existing_data["updatedAt"] = now_iso
    existing_data["totalQuestions"] = len(existing_data["questions"])

    # Sort questions alphabetically for clean git diffs
    existing_data["questions"].sort(key=lambda x: x.get("question", "").lower())

    # 1. Save Master Legacy Bundle
    with open(target_file, "w", encoding="utf-8") as f:
        json.dump(existing_data, f, indent=2, ensure_ascii=False)

    # 2. Save Tier 2: Community Archive (all submissions with confirmation counts)
    community_dir = os.path.join(data_dir, "community")
    os.makedirs(community_dir, exist_ok=True)
    comm_file = os.path.join(community_dir, f"{subject_code}.json")
    with open(comm_file, "w", encoding="utf-8") as f:
        json.dump(existing_data, f, indent=2, ensure_ascii=False)

    # 3. Save Tier 1: Verified Gold Standard (strictly non-empty verified answers)
    verified_dir = os.path.join(data_dir, "verified")
    os.makedirs(verified_dir, exist_ok=True)
    verified_questions = [
        q for q in existing_data["questions"]
        if is_verified_tier_entry(q)
    ]
    verified_data = {
        "subjectCode": subject_code,
        "subjectName": existing_data.get("subjectName", subject_code),
        "updatedAt": now_iso,
        "totalQuestions": len(verified_questions),
        "tier": "verified",
        "questions": verified_questions
    }
    if "reviewabilityStatus" in existing_data:
        verified_data["reviewabilityStatus"] = existing_data["reviewabilityStatus"]
    ver_file = os.path.join(verified_dir, f"{subject_code}.json")
    with open(ver_file, "w", encoding="utf-8") as f:
        json.dump(verified_data, f, indent=2, ensure_ascii=False)

    # 4. Save Tier 3: Study-Guide Legacy Catalog (questions sourced from study guides)
    # Never overwrite unverified study_guide snapshots maintained by refresh_study_guides.py.
    study_guides_dir = os.path.join(data_dir, "study-guides")
    os.makedirs(study_guides_dir, exist_ok=True)
    study_guide_questions = [
        q for q in existing_data["questions"]
        if str(q.get("source", "")).strip().lower() == "study_guide"
        or "amauoed" in str(q.get("source", "")).lower()
    ]
    if study_guide_questions:
        sg_file = os.path.join(study_guides_dir, f"{subject_code}.json")
        preserve_study_guide = False
        if os.path.exists(sg_file):
            try:
                with open(sg_file, "r", encoding="utf-8") as f:
                    existing_sg = json.load(f)
                if (
                    isinstance(existing_sg, dict)
                    and existing_sg.get("tier") == "study_guide"
                    and existing_sg.get("verified") is False
                ):
                    preserve_study_guide = True
            except (OSError, json.JSONDecodeError):
                pass
        if not preserve_study_guide:
            study_guide_data = {
                "subjectCode": subject_code,
                "subjectName": existing_data.get("subjectName", subject_code),
                "updatedAt": now_iso,
                "totalQuestions": len(study_guide_questions),
                "tier": "study_guide_legacy",
                "questions": study_guide_questions
            }
            with open(sg_file, "w", encoding="utf-8") as f:
                json.dump(study_guide_data, f, indent=2, ensure_ascii=False)

    update_readme_table(data_dir)

    return {
        "subjectCode": subject_code,
        "newMerged": merged_count,
        "updatedConfirmations": updated_count,
        "conflictsHandled": conflict_count,
        "rejected": rejected_count,
        "totalInFile": len(existing_data["questions"]),
        "totalVerified": len(verified_questions),
        "totalStudyGuide": len(study_guide_questions)
    }

def resync_all_tiers(data_dir: str = "data") -> dict:
    """
    Safely resync all course JSONs across data/*.json, data/community/*.json,
    and data/verified/*.json:
    - Force verified = False on empty-answer, deduced, or anomaly_demoted entries
    - Recompute brokenKey via normalize_option_comparison_key()
    - Sync community/*.json with data/*.json
    - Filter verified/*.json strictly through is_verified_tier_entry()
    - Refresh manifest.json and README.md when operating on the canonical data dir
    """
    from pathlib import Path

    data_path = Path(data_dir)
    community_dir = data_path / "community"
    verified_dir = data_path / "verified"
    community_dir.mkdir(parents=True, exist_ok=True)
    verified_dir.mkdir(parents=True, exist_ok=True)

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    courses_scanned = 0
    root_updated = 0
    community_updated = 0
    verified_updated = 0
    purged_verified_count = 0
    broken_key_count = 0

    for root_file in sorted(data_path.glob("*.json")):
        if root_file.name == "manifest.json":
            continue
        courses_scanned += 1
        raw_text = root_file.read_text(encoding="utf-8")
        root_data = json.loads(raw_text)
        if not isinstance(root_data, dict) or not isinstance(root_data.get("questions"), list):
            continue

        subject_code = str(root_data.get("subjectCode") or root_file.stem).strip().upper()
        before_root = json.loads(raw_text)

        for q in root_data["questions"]:
            if not isinstance(q, dict):
                continue
            _enforce_entry_invariants(q)
            if q.get("brokenKey") is True:
                broken_key_count += 1

        root_data["totalQuestions"] = len(root_data["questions"])
        if root_data != before_root:
            root_file.write_text(json.dumps(root_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            root_updated += 1

        comm_file = community_dir / f"{subject_code}.json"
        comm_changed = True
        if comm_file.exists():
            try:
                comm_changed = json.loads(comm_file.read_text(encoding="utf-8")) != root_data
            except (OSError, json.JSONDecodeError):
                comm_changed = True
        if comm_changed:
            comm_file.write_text(json.dumps(root_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            community_updated += 1

        expected_verified = [q for q in root_data["questions"] if is_verified_tier_entry(q)]
        ver_file = verified_dir / f"{subject_code}.json"
        existing_ver = None
        if ver_file.exists():
            try:
                existing_ver = json.loads(ver_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                existing_ver = None

        prev_count = len(existing_ver.get("questions", [])) if isinstance(existing_ver, dict) else 0
        if (
            not isinstance(existing_ver, dict)
            or existing_ver.get("questions") != expected_verified
            or existing_ver.get("totalQuestions") != len(expected_verified)
        ):
            if prev_count > len(expected_verified):
                purged_verified_count += (prev_count - len(expected_verified))
            verified_data = {
                "subjectCode": subject_code,
                "subjectName": root_data.get("subjectName", subject_code),
                "updatedAt": root_data.get("updatedAt") or now_iso,
                "totalQuestions": len(expected_verified),
                "tier": "verified",
                "questions": expected_verified,
            }
            if "reviewabilityStatus" in root_data:
                verified_data["reviewabilityStatus"] = root_data["reviewabilityStatus"]
            ver_file.write_text(json.dumps(verified_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            verified_updated += 1

    update_readme_table(str(data_path))

    return {
        "coursesScanned": courses_scanned,
        "rootUpdated": root_updated,
        "communityUpdated": community_updated,
        "verifiedUpdated": verified_updated,
        "purgedVerifiedEntries": purged_verified_count,
        "brokenKeyEntries": broken_key_count,
    }


def update_readme_table(data_dir: str = "data"):
    """Regenerate canonical data/manifest.json and update README.md table."""
    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.dirname(script_dir)
    canonical_data_dir = os.path.join(repo_root, "data")
    if os.path.abspath(data_dir) != canonical_data_dir:
        return

    from pathlib import Path
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    import generate_manifest

    manifest, _ = generate_manifest.build_manifest(Path(canonical_data_dir), fix_totals=False)
    manifest_path = Path(canonical_data_dir) / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    generate_manifest.update_readme(Path(repo_root), manifest)

def main():
    args = sys.argv[1:]
    if "--resync-tiers" in args:
        data_dir = "data"
        if "--data-dir" in args:
            idx = args.index("--data-dir")
            if idx + 1 >= len(args):
                print("Error: --data-dir requires a path argument.", file=sys.stderr)
                sys.exit(1)
            data_dir = args[idx + 1]
        else:
            script_dir = os.path.dirname(os.path.abspath(__file__))
            repo_root = os.path.dirname(script_dir)
            default_data = os.path.join(repo_root, "data")
            if os.path.exists(default_data):
                data_dir = default_data
        result = resync_all_tiers(data_dir)
        print(json.dumps(result, indent=2))
        return

    if len(args) > 0 and os.path.exists(args[0]):
        with open(args[0], "r", encoding="utf-8") as f:
            raw = f.read()
    else:
        raw = sys.stdin.read()

    if not raw.strip():
        print("Error: No input payload provided.", file=sys.stderr)
        sys.exit(1)

    try:
        payload = extract_json_payload(raw)
        result = validate_and_merge(payload)
        print(json.dumps(result, indent=2))
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    main()
