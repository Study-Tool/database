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


class RepoWideArtifactIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data_dir = Path(__file__).resolve().parents[1] / "data"
        cls.root_files = sorted(p for p in cls.data_dir.glob("*.json"))
        cls.community_dir = cls.data_dir / "community"
        cls.verified_dir = cls.data_dir / "verified"
        cls.amauoed_dir = cls.data_dir / "amauoed"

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
            + sorted(self.amauoed_dir.glob("*.json"))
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
                    if q.get("isAiSuggestion") is not True and (
                        q.get("confirmations", 1) >= 2
                        or q.get("source") in ["moodle_review", "official_review", "moodle_100_percent"]
                        or q.get("verified") is True
                    )
                ]
                self.assertEqual(
                    ver_data.get("questions", []),
                    expected_verified,
                    f"verified/{code}.json out of sync with data/{code}.json",
                )

                for q in root_data.get("questions", []):
                    ans = (q.get("answer") or "").strip().lower()
                    wrongs = {w.strip().lower() for w in (q.get("wrongAnswers") or []) if isinstance(w, str)}
                    if q.get("verified") is True and ans:
                        self.assertNotIn(
                            ans,
                            wrongs,
                            f"{code}: verified answer {ans!r} also present in wrongAnswers",
                        )


if __name__ == "__main__":
    unittest.main()
