import glob
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import merge_contributions as mc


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
    r"(?:\s*\+\s*)?(?:Web Study Guide\s*\([^)]+\)|Community Candidate\s*\([^)]+\))\s*$",
    re.IGNORECASE,
)

MULTIBYTE_QP_RE = re.compile(r"=[C-F][0-9A-F](?:=[89AB][0-9A-F])+", re.IGNORECASE)
WORD_EQ20_RE = re.compile(r"(?<=[a-zA-Z])=20(?=[a-zA-Z])")


def _contains_prompt_leak(text: str) -> bool:
    return any(marker in text for marker in PROMPT_LEAK_MARKERS)


class ArtifactSanitizationUnitTests(unittest.TestCase):
    def test_strips_trailing_ui_badge_suffixes_while_preserving_valid_text(self):
        cases = [
            ("True Web Study Guide (Jenny's Online, Unconfirmed)", "True"),
            ("Asia Foundation Community Candidate (Unconfirmed)", "Asia Foundation"),
            (
                "c. JDK Community Candidate (Unconfirmed) + Web Study Guide (AMAUOED, Unconfirmed)",
                "c. JDK",
            ),
            (
                "d. Cisco\u2019s Profiler Feed Service. Web Study Guide (AMAUOED, Unconfirmed)",
                "d. Cisco\u2019s Profiler Feed Service.",
            ),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(mc.clean_text(raw), expected)

        with tempfile.TemporaryDirectory() as data_dir:
            result = mc.validate_and_merge(
                {
                    "subjectCode": "IT6310",
                    "questions": [
                        {
                            "question": "Which service distributes ISE profiling feeds?",
                            "answer": "Cisco Profiler Feed Service Web Study Guide (Jenny's Online, Unconfirmed)",
                            "choices": [
                                "a. Local Cache Community Candidate (Unconfirmed)",
                                "b. Cisco Profiler Feed Service Community Candidate (Unconfirmed) + Web Study Guide (AMAUOED, Unconfirmed)",
                            ],
                            "wrongAnswers": [
                                "Local Cache Web Study Guide (AMAUOED, Unconfirmed)"
                            ],
                            "verified": True,
                            "evidenceType": "moodle_review",
                            "source": "review_screen",
                        }
                    ],
                },
                data_dir,
            )
            self.assertEqual(result["newMerged"], 1)
            stored = json.loads(Path(data_dir, "IT6310.json").read_text(encoding="utf-8"))["questions"][0]
            self.assertEqual(stored["answer"], "Cisco Profiler Feed Service")
            self.assertEqual(
                stored["choices"],
                ["a. Local Cache", "b. Cisco Profiler Feed Service"],
            )
            self.assertEqual(stored["wrongAnswers"], ["Local Cache"])

    def test_rejects_full_ai_prompt_leakage_strings(self):
        leaks = [
            "[Context: Course Code: IT6208 | Subject: 2612S | Activity: Midterm Quiz 2]Act as an expert academic assistant",
            "Act as an expert academic assistant for this course. For each quiz question I provide",
            "[CONFIRMED WRONG ANSWERS - DO NOT USE]: - Option A",
            "[DETECTED ANSWER IN DATABASE]: - Suggested: Trojan horse",
            "[Fill-in-the-Blank / Short Answer Question] [The blank is marked as [____]]",
            "Instructions: Answer ONLY with the exact word or phrase.",
            "[Course: CS6203] Answer the following question:",
        ]
        for leak in leaks:
            with self.subTest(leak=leak):
                self.assertTrue(mc.is_ui_artifact_choice(leak))

        with tempfile.TemporaryDirectory() as data_dir:
            res = mc.validate_and_merge(
                {
                    "subjectCode": "IT6208",
                    "questions": [
                        {
                            "question": "Valid clean question about architecture?",
                            "answer": "SOA",
                            "choices": ["SOA", leaks[0]],
                            "wrongAnswers": leaks,
                            "verified": True,
                            "evidenceType": "moodle_review",
                            "source": "review_screen",
                        },
                        {
                            "question": leaks[1],
                            "answer": "Anything",
                            "verified": False,
                        },
                        {
                            "question": "Another valid question?",
                            "answer": leaks[3],
                            "verified": False,
                        },
                    ],
                },
                data_dir,
            )
            self.assertEqual(res["newMerged"], 1)
            self.assertGreaterEqual(res["rejected"], 2)
            stored_qs = json.loads(Path(data_dir, "IT6208.json").read_text(encoding="utf-8"))["questions"]
            self.assertEqual(len(stored_qs), 1)
            self.assertEqual(stored_qs[0]["answer"], "SOA")
            self.assertEqual(stored_qs[0]["choices"], ["SOA"])
            self.assertEqual(stored_qs[0]["wrongAnswers"], [])

    def test_preserves_legitimate_cloze_placeholders_while_cleaning_echoed_prompt_leaks(self):
        legit_math = (
            "At which values of x is the function from the graph shown continuous? "
            "State the answers from the least to the highest, if any, separated by comma. [____: -2, 1]"
        )
        legit_bus = "These lines, collectively, are called the [____: Data Bus] ."
        self.assertEqual(mc.clean_text(legit_math), legit_math)
        self.assertEqual(mc.clean_text(legit_bus), legit_bus)

        echoed_cloze = (
            "With [____: With [____] attacks, for example, even legitimate and honest users of an owner "
            "mechanism can be tricked into disclosing secret data. [Fill-in-the-Blank / Short Answer Question] "
            "[The blank is marked as [____] in the question text above.] [DETECTED ANSWER IN DATABASE]: "
            "- Suggested: Trojan horse (Verified • 100% Probability • community_contribution) "
            "Instructions: Answer ONLY with the exact word or phrase that fills the blank [____]. No explanation.] "
            "attacks, for example, even legitimate and honest users of an owner mechanism can be tricked into "
            "disclosing secret data."
        )
        cleaned = mc.clean_text(echoed_cloze)
        self.assertIn("[____", cleaned)
        self.assertIn("attacks, for example", cleaned)
        self.assertFalse(_contains_prompt_leak(cleaned))

    def test_safe_quoted_printable_decoding_preserves_sql_and_math_literals(self):
        qp_cases = [
            ("A =C2=B7 B", "A \u00b7 B"),
            ("=CE=A3 and =CE=B8", "\u03a3 and \u03b8"),
            ("x =E2=88=88 =E2=88=85 =E2=8B=83 S", "x \u2208 \u2205 \u22c3 S"),
            ("=E2=80=9CHello=E2=80=9D =E2=80=93 it=E2=80=99s fine", "\u201cHello\u201d \u2013 it\u2019s fine"),
            ("not readily available=20and lower", "not readily available and lower"),
        ]
        for raw, expected in qp_cases:
            with self.subTest(raw=raw):
                self.assertEqual(mc.clean_text(raw), expected)

        sql_and_math_literals = [
            "SELECT * FROM PARTS WHERE PRICE <=500",
            "SELECT DESCRIPTION, ONHAND FROM PARTS WHERE ONHAND =21",
            "SELECT * FROM PARTS WHERE PRICE BETWEEN =200 AND 500",
            "SELECT NAME FROM EMPLOYEES WHERE SALARY=17000",
            "Boolean expression Y =AB + =AC",
            "Base conversion 1010 =10 and 1100 =12",
        ]
        for literal in sql_and_math_literals:
            with self.subTest(literal=literal):
                self.assertEqual(mc.clean_text(literal), literal)

    def test_split_multi_blank_answers_safe_respects_brackets_braces_and_parens(self):
        self.assertEqual(mc.split_multi_blank_answers_safe("{3, 6}"), ["{3, 6}"])
        self.assertEqual(mc.split_multi_blank_answers_safe("{a,b}"), ["{a,b}"])
        self.assertEqual(
            mc.split_multi_blank_answers_safe("by a 5-tuple which is {Q, Σ, q0, F, δ}"),
            ["by a 5-tuple which is {Q, Σ, q0, F, δ}"],
        )
        self.assertEqual(mc.split_multi_blank_answers_safe("[(a+b)*]"), ["[(a+b)*]"])
        self.assertEqual(mc.split_multi_blank_answers_safe("{0a1b|a=2,b=3}"), ["{0a1b|a=2,b=3}"])
        self.assertEqual(mc.split_multi_blank_answers_safe("a, b"), ["a", "b"])
        self.assertEqual(mc.split_multi_blank_answers_safe("first; second | third\nfourth"), ["first", "second", "third", "fourth"])

    def test_unicode_hyphen_normalization_and_sentence_bracket_unwrapper(self):
        self.assertEqual(mc.clean_text("right\u2011hand and left\u2011hand"), "right-hand and left-hand")
        self.assertEqual(
            mc.normalize_unicode_hyphens("a\u2010b\u2011c\u2012d\u2013e\u2014f\u2212g"),
            "a-b-c-d-e-f-g",
        )
        self.assertEqual(
            mc.normalize_question_key("Replace the right\u2011hand side"),
            mc.normalize_question_key("Replace the right-hand side"),
        )

        # Sentence-wrapped .rightanswer unwrapping
        self.assertEqual(
            mc.unwrap_sentence_bracket_answers(
                "[Pumping Lemma] is to be applied to show that certain languages are not regular. It should never be used to show a language is regular.",
                "[Dropdown 1: DFA complement] is to be applied to show that certain languages are not regular. It should never be used to show a language is regular.",
            ),
            "Pumping Lemma",
        )
        self.assertEqual(
            mc.unwrap_sentence_bracket_answers(
                "The language L contains all strings over the alphabet {a,b} that begin with [a] and end with [b]",
                "The language L contains all strings over the alphabet {a,b} that begin with [Dropdown 1: a] and end with [Dropdown 2: b]",
            ),
            "a, b",
        )

        # Guarded non-sentence literals MUST remain untouched
        php_dump = "Array ( [3] => blue [4] => blue [5] => blue [6] => blue ) Array ( [0] => red )"
        self.assertEqual(
            mc.unwrap_sentence_bracket_answers(php_dump, "What will be the output of the following PHP code? [Image: [moodle-asset:151150/q8.PNG]]"),
            php_dump,
        )
        java_code = "public class Person implements [InterfaceName] {}"
        self.assertEqual(
            mc.unwrap_sentence_bracket_answers(java_code, "Which of the following is the correct way to use an interface?"),
            java_code,
        )

        with tempfile.TemporaryDirectory() as data_dir:
            res = mc.validate_and_merge(
                {
                    "subjectCode": "CS6205",
                    "questions": [
                        {
                            "question": "A formal language is a set of strings, each string composed of symbols from a finite set called [Dropdown 1: alphabet] .",
                            "answer": "A formal language is a set of strings, each string composed of symbols from a finite set called [alphabet] .",
                            "verified": True,
                            "evidenceType": "moodle_review",
                            "source": "review_screen",
                        },
                        {
                            "question": "What will be the output of the following PHP code? [Image: [moodle-asset:151150/q8.PNG]]",
                            "answer": php_dump,
                            "verified": True,
                            "evidenceType": "moodle_review",
                            "source": "review_screen",
                        },
                    ],
                },
                data_dir,
            )
            self.assertEqual(res["newMerged"], 2)
            cs_qs = {q["question"]: q for q in json.loads(Path(data_dir, "CS6205.json").read_text(encoding="utf-8"))["questions"]}
            self.assertEqual(
                cs_qs["A formal language is a set of strings, each string composed of symbols from a finite set called [Dropdown 1: alphabet] ."]["answer"],
                "alphabet",
            )
            self.assertEqual(
                cs_qs["What will be the output of the following PHP code? [Image: [moodle-asset:151150/q8.PNG]]"]["answer"],
                php_dump,
            )

    def test_rejects_truncated_amauoed_fragments_and_blocks_anomaly_demoted_repromotion(self):
        with tempfile.TemporaryDirectory() as data_dir:
            # 1. Truncated amauoed set fragment ("If A = {3, 4, 6, 8} and" -> "{ 4,6}") must be rejected
            res_cs = mc.validate_and_merge(
                {
                    "subjectCode": "CS6205",
                    "source": "Study-Guide-Amauoed",
                    "questions": [
                        {
                            "question": "If A = {3, 4, 6, 8} and",
                            "answer": "{ 4,6}",
                            "choices": ["{ 4,6}"],
                            "verified": True,
                            "source": "amauoed",
                            "evidenceType": "study_guide_candidate",
                        },
                        {
                            "question": "If A = {3, 4, 6, 8} and B = { 1, 2, 3, 5, 6} then A ∩ B = [Dropdown 1: {3, 6}]",
                            "answer": "{3, 6}",
                            "verified": True,
                            "source": "review_screen",
                            "evidenceType": "moodle_review",
                        },
                    ],
                },
                data_dir,
            )
            self.assertEqual(res_cs["rejected"], 1)
            self.assertEqual(res_cs["newMerged"], 1)
            cs_qs = json.loads(Path(data_dir, "CS6205.json").read_text(encoding="utf-8"))["questions"]
            self.assertEqual(len(cs_qs), 1)
            self.assertNotIn("If A = {3, 4, 6, 8} and", [q["question"] for q in cs_qs])

            # 2. Batch-Course-Harvester cached replay (even tagged evidenceType: moodle_review)
            #    must NOT re-promote an anomaly_demoted entry in ITE6200.
            ite_path = Path(data_dir, "ITE6200.json")
            ite_path.write_text(
                json.dumps(
                    {
                        "subjectCode": "ITE6200",
                        "subjectName": "Application Development and Emerging Technology",
                        "questions": [
                            {
                                "question": "CI function code to load a Model class.",
                                "answer": "",
                                "choices": ["a. $this->load", "b. $this->load-", "c. $this->load-", "d. $this-"],
                                "wrongAnswers": ["$this->load-"],
                                "wrongAnswerEvidence": True,
                                "verified": False,
                                "source": "anomaly_demoted",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            res_ite = mc.validate_and_merge(
                {
                    "subjectCode": "ITE6200",
                    "source": "Batch-Course-Harvester",
                    "questions": [
                        {
                            "question": "CI function code to load a Model class.",
                            "answer": "$this->load-",
                            "choices": ["a. $this->load", "b. $this->load-", "c. $this->load-", "d. $this-"],
                            "wrongAnswers": [],
                            "wrongAnswerEvidence": False,
                            "verified": True,
                            "source": "Batch-Course-Harvester",
                            "evidenceType": "moodle_review",
                        }
                    ],
                },
                data_dir,
            )
            self.assertEqual(res_ite["rejected"], 1)
            ite_stored = json.loads(ite_path.read_text(encoding="utf-8"))["questions"][0]
            self.assertEqual(ite_stored["source"], "anomaly_demoted")
            self.assertFalse(ite_stored["verified"])
            self.assertEqual(ite_stored["answer"], "")
            self.assertIn("$this->load-", ite_stored["wrongAnswers"])

    def test_anomaly_demoted_source_preserved_on_elimination_submission(self):
        with tempfile.TemporaryDirectory() as data_dir:
            ite_path = Path(data_dir, "ITE6200.json")
            ite_path.write_text(
                json.dumps(
                    {
                        "subjectCode": "ITE6200",
                        "subjectName": "Application Development and Emerging Technology",
                        "questions": [
                            {
                                "question": "CI function code to load a Model class.",
                                "answer": "",
                                "choices": ["a. $this->load", "b. $this->load-"],
                                "wrongAnswers": ["$this->load-"],
                                "wrongAnswerEvidence": True,
                                "verified": False,
                                "source": "anomaly_demoted",
                            },
                            {
                                "question": "Demoted question with stale candidate answer.",
                                "answer": "Stale Answer",
                                "choices": ["Stale Answer", "Other Option"],
                                "wrongAnswers": [],
                                "wrongAnswerEvidence": False,
                                "verified": False,
                                "source": "anomaly_demoted",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            res = mc.validate_and_merge(
                {
                    "subjectCode": "ITE6200",
                    "questions": [
                        {
                            "question": "CI function code to load a Model class.",
                            "answer": "",
                            "wrongAnswers": ["$this->load"],
                            "wrongAnswerEvidence": True,
                            "evidenceType": "moodle_review_elimination",
                            "source": "review_screen",
                        },
                        {
                            "question": "Demoted question with stale candidate answer.",
                            "answer": "",
                            "wrongAnswers": ["Stale Answer"],
                            "wrongAnswerEvidence": True,
                            "verified": True,
                            "evidenceType": "moodle_review_elimination",
                            "source": "review_screen",
                        },
                    ],
                },
                data_dir,
            )
            self.assertEqual(res["updatedConfirmations"], 2)
            stored_by_q = {
                q["question"]: q
                for q in json.loads(ite_path.read_text(encoding="utf-8"))["questions"]
            }

            ci = stored_by_q["CI function code to load a Model class."]
            self.assertEqual(ci["source"], "anomaly_demoted")
            self.assertFalse(ci["verified"])
            self.assertEqual(ci["answer"], "")
            self.assertIn("$this->load", ci["wrongAnswers"])
            self.assertIn("$this->load-", ci["wrongAnswers"])

            stale = stored_by_q["Demoted question with stale candidate answer."]
            self.assertEqual(stale["source"], "anomaly_demoted")
            self.assertFalse(stale["verified"])
            self.assertEqual(stale["answer"], "")
            self.assertIn("Stale Answer", stale["wrongAnswers"])

    def test_sanitize_option_list_and_append_unique_conflict_reject_leaks_and_self_conflicts(self):
        cleaned = mc.sanitize_option_list(
            [
                "Valid Option",
                "[Context: Course Code: IT6206]Act as an expert academic assistant",
                "Fifth Reason [Fill-in-the-Blank / Short Answer Question] [DETECTED ANSWER IN DATABASE]: x",
                "Valid Option",
            ]
        )
        self.assertEqual(cleaned, ["Valid Option"])

        item = {
            "question": "[Dropdown 1: Pumping Lemma] is to be applied...",
            "answer": "Pumping Lemma",
            "conflictHistory": [
                {"rejectedAnswer": "Pumping Lemma", "timestamp": "2026-12-06T04:19:18Z"},
                {"rejectedAnswer": "pumping lemma", "timestamp": "2026-12-07T04:19:18Z"},
            ],
        }
        mc.append_unique_conflict(item, "Pumping Lemma", "2026-12-12T00:00:00Z")
        self.assertNotIn("conflictHistory", item)

        mc.append_unique_conflict(item, "DFA-complement", "2026-12-12T00:00:00Z")
        mc.append_unique_conflict(item, "dfa\u2011complement", "2026-12-12T01:00:00Z")
        mc.append_unique_conflict(item, "pumping lemma", "2026-12-12T02:00:00Z")
        self.assertEqual(len(item["conflictHistory"]), 1)
        self.assertEqual(item["conflictHistory"][0]["rejectedAnswer"], "DFA-complement")

    def test_merge_contributions_preserves_study_guide_tier_in_study_guides_dir(self):
        with tempfile.TemporaryDirectory() as data_dir:
            sg_dir = Path(data_dir, "study-guides")
            sg_dir.mkdir(parents=True)
            study_guide_snapshot = {
                "subjectCode": "IT6200",
                "subjectName": "Introduction to Human Computer Interaction",
                "updatedAt": "2026-12-17T00:00:00Z",
                "refreshedAt": "2026-12-17T00:00:00Z",
                "tier": "study_guide",
                "sourceName": "Study Guide",
                "verified": False,
                "totalQuestions": 1,
                "questions": [
                    {
                        "question": "Study guide snapshot question?",
                        "answer": "Snapshot Answer",
                        "choices": ["Snapshot Answer", "Other"],
                        "wrongAnswers": ["Other"],
                        "verified": False,
                        "confirmations": 1,
                        "source": "study_guide",
                        "evidenceType": "study_guide_candidate",
                    }
                ],
            }
            sg_path = sg_dir / "IT6200.json"
            sg_path.write_text(json.dumps(study_guide_snapshot, indent=2), encoding="utf-8")

            res = mc.validate_and_merge(
                {
                    "subjectCode": "IT6200",
                    "questions": [
                        {
                            "question": "Verified review question in main bundle?",
                            "answer": "Verified Answer",
                            "choices": ["Verified Answer", "Distractor"],
                            "verified": True,
                            "source": "study_guide",
                            "evidenceType": "moodle_review",
                        }
                    ],
                },
                data_dir,
            )
            self.assertEqual(res["newMerged"], 1)
            preserved = json.loads(sg_path.read_text(encoding="utf-8"))
            self.assertEqual(preserved, study_guide_snapshot)


class RepoWideArtifactIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data_dir = Path(__file__).resolve().parents[1] / "data"
        cls.root_files = sorted(p for p in cls.data_dir.glob("*.json") if p.name != "manifest.json")
        cls.community_dir = cls.data_dir / "community"
        cls.verified_dir = cls.data_dir / "verified"
        cls.study_guides_dir = cls.data_dir / "study-guides"
        cls.archive_dir = cls.data_dir / "archive"

    def _scan_tier_files(self, files):
        prompt_leaks = []
        ui_suffixes = []
        qp_hits = []
        for path in files:
            payload = json.loads(path.read_text(encoding="utf-8"))
            for idx, q in enumerate(payload.get("questions", [])):
                q_text = q.get("question", "")
                if isinstance(q_text, str):
                    if _contains_prompt_leak(q_text):
                        prompt_leaks.append((str(path), idx, "question", q_text[:120]))
                    if MULTIBYTE_QP_RE.search(q_text) or WORD_EQ20_RE.search(q_text):
                        qp_hits.append((str(path), idx, "question", q_text[:120]))

                ans = q.get("answer", "")
                if isinstance(ans, str):
                    if _contains_prompt_leak(ans):
                        prompt_leaks.append((str(path), idx, "answer", ans[:120]))
                    if UI_BADGE_SUFFIX_RE.search(ans):
                        ui_suffixes.append((str(path), idx, "answer", ans[:120]))
                    if MULTIBYTE_QP_RE.search(ans) or WORD_EQ20_RE.search(ans):
                        qp_hits.append((str(path), idx, "answer", ans[:120]))

                for field in ("choices", "wrongAnswers"):
                    for item in q.get(field, []) or []:
                        if not isinstance(item, str):
                            continue
                        if _contains_prompt_leak(item):
                            prompt_leaks.append((str(path), idx, field, item[:120]))
                        if UI_BADGE_SUFFIX_RE.search(item):
                            ui_suffixes.append((str(path), idx, field, item[:120]))
                        if MULTIBYTE_QP_RE.search(item) or WORD_EQ20_RE.search(item):
                            qp_hits.append((str(path), idx, field, item[:120]))
        return prompt_leaks, ui_suffixes, qp_hits

    def test_zero_prompt_leaks_ui_badges_and_qp_artifacts_across_all_tiers(self):
        all_files = (
            self.root_files
            + sorted(self.community_dir.glob("*.json"))
            + sorted(self.verified_dir.glob("*.json"))
            + sorted(self.study_guides_dir.glob("*.json"))
            + sorted(p for p in self.archive_dir.glob("*.json") if p.name != "_crossref.json")
        )
        prompt_leaks, ui_suffixes, qp_hits = self._scan_tier_files(all_files)
        self.assertEqual(prompt_leaks, [], f"Found AI prompt leaks: {prompt_leaks[:5]}")
        self.assertEqual(ui_suffixes, [], f"Found trailing UI badge suffixes: {ui_suffixes[:5]}")
        self.assertEqual(qp_hits, [], f"Found undecoded QP artifacts: {qp_hits[:5]}")

    def test_cloze_and_sql_math_literals_remain_intact(self):
        math6100 = json.loads((self.data_dir / "MATH6100.json").read_text(encoding="utf-8"))
        cloze_count = sum(1 for q in math6100["questions"] if "[____:" in q.get("question", ""))
        self.assertGreaterEqual(cloze_count, 32)

        it6202_raw = (self.data_dir / "IT6202.json").read_text(encoding="utf-8")
        for token in ("WHERE PRICE <=500", "WHERE ONHAND =21", "BETWEEN =200 AND 500", "SALARY=17000"):
            self.assertIn(token, it6202_raw)

        cs6301_raw = (self.data_dir / "CS6301.json").read_text(encoding="utf-8")
        self.assertIn("=AB", cs6301_raw)
        self.assertIn("=AC", cs6301_raw)

        math6100_raw = (self.data_dir / "MATH6100.json").read_text(encoding="utf-8")
        self.assertIn("=10", math6100_raw)
        self.assertIn("=12", math6100_raw)

    def test_demoted_and_reconciled_verified_answer_failed_entries(self):
        ite6200 = json.loads((self.data_dir / "ITE6200.json").read_text(encoding="utf-8"))
        ci_entries = [
            q for q in ite6200["questions"]
            if q.get("question") == "CI function code to load a Model class."
        ]
        self.assertEqual(len(ci_entries), 1)
        ci = ci_entries[0]
        self.assertFalse(ci.get("verified"))
        self.assertEqual(ci.get("answer"), "")
        self.assertEqual(ci.get("source"), "anomaly_demoted")
        self.assertTrue(ci.get("wrongAnswerEvidence"))
        self.assertIn("$this->load-", ci.get("wrongAnswers", []))

        cs6205 = json.loads((self.data_dir / "CS6205.json").read_text(encoding="utf-8"))
        dfa_plain = [
            q for q in cs6205["questions"]
            if q.get("question") == "A DFA is represented by digraphs called."
        ]
        self.assertEqual(len(dfa_plain), 1)
        self.assertFalse(dfa_plain[0].get("verified"))
        self.assertEqual(dfa_plain[0].get("answer"), "")
        self.assertEqual(dfa_plain[0].get("source"), "anomaly_demoted")
        self.assertTrue(dfa_plain[0].get("wrongAnswerEvidence"))
        self.assertIn("State Diagram", dfa_plain[0].get("wrongAnswers", []))

        dfa_dropdown = [
            q for q in cs6205["questions"]
            if q.get("question") == "A DFA is represented by digraphs called [Dropdown 1: state diagram] ."
        ]
        self.assertEqual(len(dfa_dropdown), 1)
        self.assertEqual(dfa_dropdown[0].get("questionType"), "gapselect")
        self.assertIn("state diagram", dfa_dropdown[0].get("choices", []))

        phyed6200 = json.loads((self.data_dir / "PHYED6200.json").read_text(encoding="utf-8"))
        shot_clock = [
            q for q in phyed6200["questions"]
            if q.get("question") == "The team must make a point within ___ seconds"
        ]
        self.assertEqual(len(shot_clock), 1)
        self.assertFalse(shot_clock[0].get("verified"))
        self.assertEqual(shot_clock[0].get("answer"), "")
        self.assertEqual(shot_clock[0].get("source"), "anomaly_demoted")
        self.assertTrue(shot_clock[0].get("wrongAnswerEvidence"))
        self.assertIn("24", shot_clock[0].get("wrongAnswers", []))

    def test_cs6205_cleanups_and_it6314_php_outputs_preserved(self):
        cs6205 = json.loads((self.data_dir / "CS6205.json").read_text(encoding="utf-8"))
        by_q = {q["question"]: q for q in cs6205["questions"]}

        self.assertEqual(
            by_q["[Dropdown 1: DFA complement] is to be applied to show that certain languages are not regular. It should never be used to show a language is regular."]["answer"],
            "Pumping Lemma",
        )
        self.assertEqual(
            by_q["[Dropdown 1: Pumping Lemma] is to be applied to show that certain languages are not regular. It should never be used to show a language is regular."]["answer"],
            "Pumping Lemma",
        )
        self.assertNotIn(
            "conflictHistory",
            by_q["[Dropdown 1: Pumping Lemma] is to be applied to show that certain languages are not regular. It should never be used to show a language is regular."],
        )
        self.assertEqual(
            by_q["A Finite Automaton with null moves (FA-ε) does transit not only after giving input from the alphabet set but also without any input symbol. This transition without input is called a [Dropdown 1: null move] ."]["answer"],
            "null move",
        )
        self.assertEqual(
            by_q["A formal language is a set of strings, each string composed of symbols from a finite set called [Dropdown 1: alphabet] ."]["answer"],
            "alphabet",
        )
        self.assertEqual(
            by_q["A set of strings of a’s and b’s of any length including the null string. So L= { ε, a, b, aa , ab , bb , ba, aaa…….}, the regular expression is [Blank 1] ."]["answer"],
            "(a+b)*",
        )
        self.assertEqual(
            by_q["The language L contains all strings over the alphabet {a,b} that begin with [Dropdown 1: a] and end with [Dropdown 2: b]"]["answer"],
            "a, b",
        )
        self.assertEqual(
            by_q["The language L contains all strings over the alphabet {a,b} that begin with and end with"]["answer"],
            "a, b",
        )
        self.assertNotIn("\u2011", by_q["For bottom-up parsing, a PDA has the following four types of transitions:"]["answer"])
        self.assertNotIn("If A = {3, 4, 6, 8} and", by_q)
        self.assertEqual(by_q['Identify the modeling recognition of the word "then"']["answer"], "Start State")

        it6314 = json.loads((self.data_dir / "IT6314.json").read_text(encoding="utf-8"))
        self.assertEqual(
            it6314["questions"][199]["answer"],
            "Array ( [3] => blue [4] => blue [5] => blue [6] => blue ) Array ( [0] => red )",
        )
        self.assertEqual(
            it6314["questions"][200]["answer"],
            "Array ( [0] => red [1] => green [2] => blue [3] => yellow )",
        )

    def test_tiers_are_synchronized_and_have_no_verified_wrong_answer_collisions(self):
        for root_path in self.root_files:
            code = root_path.stem
            with self.subTest(code=code):
                root_data = json.loads(root_path.read_text(encoding="utf-8"))
                comm_path = self.community_dir / f"{code}.json"
                ver_path = self.verified_dir / f"{code}.json"
                self.assertTrue(comm_path.exists(), f"Missing community tier for {code}")
                self.assertTrue(ver_path.exists(), f"Missing verified tier for {code}")

                comm_data = json.loads(comm_path.read_text(encoding="utf-8"))
                self.assertEqual(root_data, comm_data, f"data/{code}.json out of sync with community/{code}.json")

                ver_data = json.loads(ver_path.read_text(encoding="utf-8"))
                expected_verified = [
                    q for q in root_data.get("questions", [])
                    if mc.is_verified_tier_entry(q)
                ]
                self.assertEqual(
                    ver_data.get("questions", []),
                    expected_verified,
                    f"verified/{code}.json out of sync with data/{code}.json",
                )

                for q in ver_data.get("questions", []):
                    self.assertTrue(
                        bool((q.get("answer") or "").strip()),
                        f"verified/{code}.json contains empty-answer entry",
                    )
                    self.assertNotEqual(
                        q.get("deduced"),
                        True,
                        f"verified/{code}.json contains deduced entry",
                    )
                    self.assertNotEqual(
                        q.get("source"),
                        "anomaly_demoted",
                        f"verified/{code}.json contains anomaly_demoted entry",
                    )

                for q in root_data.get("questions", []):
                    ans = (q.get("answer") or "").strip()
                    ans_key = mc._option_match_key(ans) if ans else ""
                    wrongs = {
                        mc._option_match_key(w)
                        for w in (q.get("wrongAnswers") or [])
                        if isinstance(w, str) and mc._option_match_key(w)
                    }
                    if not ans:
                        self.assertFalse(
                            q.get("verified"),
                            f"{code}: empty-answer entry must have verified=False",
                        )
                    if q.get("source") == "anomaly_demoted" or q.get("deduced") is True:
                        self.assertFalse(
                            q.get("verified"),
                            f"{code}: anomaly_demoted/deduced entry must have verified=False",
                        )
                    if q.get("verified") is True and ans_key:
                        self.assertNotIn(
                            ans_key,
                            wrongs,
                            f"{code}: verified answer {ans!r} collides with wrongAnswers under normalize_option_comparison_key",
                        )

    def test_it6202_demoted_empty_answer_is_unverified_and_broken_keys_flagged(self):
        it6202 = json.loads((self.data_dir / "IT6202.json").read_text(encoding="utf-8"))
        demoted = [q for q in it6202["questions"] if q.get("source") == "anomaly_demoted"]
        self.assertGreaterEqual(len(demoted), 1)
        for q in demoted:
            self.assertEqual(q.get("answer"), "")
            self.assertFalse(q.get("verified"))

        phyed6200 = json.loads((self.data_dir / "PHYED6200.json").read_text(encoding="utf-8"))
        shot_clock = [
            q for q in phyed6200["questions"]
            if q.get("question") == "The team must make a point within ___ seconds"
        ]
        self.assertEqual(len(shot_clock), 1)
        self.assertTrue(shot_clock[0].get("brokenKey"))


if __name__ == "__main__":
    unittest.main()
