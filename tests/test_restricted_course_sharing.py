import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import merge_contributions as mc
from merge_contributions import validate_and_merge


class RestrictedCourseSharingTests(unittest.TestCase):
    def test_gender_and_society_is_unblocked_with_verified_entries(self):
        data_root = Path(__file__).resolve().parents[1] / "data"
        for relative in ("GE6301.json", "community/GE6301.json", "verified/GE6301.json"):
            with self.subTest(tier=relative):
                payload = json.loads((data_root / relative).read_text(encoding="utf-8"))
                self.assertEqual(payload["subjectCode"], "GE6301")
                self.assertEqual(payload["subjectName"], "Gender and Society")
                self.assertFalse(payload.get("answerSharingDisabled", False))
                self.assertEqual(payload.get("reviewabilityStatus"), "reviewable")
                self.assertGreaterEqual(len(payload["questions"]), 18)
                self.assertEqual(payload["totalQuestions"], len(payload["questions"]))

                by_question = {q["question"]: q for q in payload["questions"]}
                self.assertIn("It is also known as Batas Kasambahay.", by_question)
                self.assertEqual(by_question["It is also known as Batas Kasambahay."]["answer"], "RA 10361")
                self.assertTrue(by_question["It is also known as Batas Kasambahay."]["verified"])
                self.assertIn(
                    "In history, one of the most noteworthy acts of violence against women is the sexual slavery that happened in World War II.",
                    by_question,
                )
                # Q2 lacked green banner / review confirmation in screenshots and must NOT be stored as verified
                unverified_q2 = by_question.get("___________________ stereotypes of gender designate what men and women are.")
                if unverified_q2 is not None:
                    self.assertFalse(unverified_q2.get("verified"))

    def test_gender_and_society_accepts_verified_and_100_percent_contributions(self):
        with tempfile.TemporaryDirectory() as data_dir:
            res_review = validate_and_merge(
                {
                    "subjectCode": "GE6301",
                    "questions": [
                        {
                            "question": "It is also known as Batas Kasambahay.",
                            "answer": "RA 10361",
                            "choices": ["RA 10361", "RA 10354", "RA 9710", "RA 9262"],
                            "verified": True,
                            "evidenceType": "moodle_review",
                            "source": "review_screen",
                            "originLabel": "Prefinal Quiz 2",
                        }
                    ],
                },
                data_dir,
            )
            self.assertEqual(res_review["newMerged"], 1)

            res_100 = validate_and_merge(
                {
                    "subjectCode": "GE6301",
                    "questions": [
                        {
                            "question": "There is no nation free from gender-based violence.",
                            "answer": "True",
                            "choices": ["True", "False"],
                            "verified": True,
                            "evidenceType": "moodle_100_percent",
                            "source": "moodle_100_percent",
                            "originLabel": "Final Quiz 1",
                        }
                    ],
                },
                data_dir,
            )
            self.assertEqual(res_100["newMerged"], 1)
            verified_payload = json.loads(Path(data_dir, "verified", "GE6301.json").read_text(encoding="utf-8"))
            self.assertEqual(verified_payload["totalQuestions"], 2)

    def test_configured_disabled_courses_are_still_rejected(self):
        payload = {
            "subjectCode": "RESTRICTED101",
            "questions": [{"question": "Example question?", "answer": "Example answer"}],
        }
        with mock.patch.object(mc, "ANSWER_SHARING_DISABLED_COURSES", {"RESTRICTED101"}):
            with self.assertRaisesRegex(ValueError, "sharing is disabled for RESTRICTED101"):
                validate_and_merge(payload)


if __name__ == "__main__":
    unittest.main()
