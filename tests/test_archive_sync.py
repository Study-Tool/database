import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import sync_archive_all as saa


class ArchiveSyncTests(unittest.TestCase):
    def test_sanitization_inversion_mojibake_prefixes_and_flags(self):
        long_255_q = "X" * 255
        csv_text = "\n".join([
            '"","Short Quiz 16"',
            '"Trojan","Trojan"',
            '"What is the official website of the Intellectual Property Code of the Philippines?","ipophil.gov.ph"',
            '"b. Equity","Right of owner over resources."',
            '"ANSWERS: Plato","QUESTIONS: The philosopher who stated that opinion is not knowledge."',
            '"16-Jan","What is the value of g(-4) when g(x) = 2^x?"',
            '"lecciÃ³n","Spanish word for lesson in introductory language study."',
            '"(a) 1 (b) 2","Evaluate both parts (a) and (b) of the limit function."',
            f'"Some Answer","{long_255_q}"',
            '"TRUE","Fire is an example of a natural hazard in disaster management."',
            '"FALSE","Fire is an example of a natural hazard in disaster management."',
        ])

        existing = {
            "right of owner over resources.": [
                {"code": "ACTG6144", "answer": "Equity", "verified": True, "tier": "verified"}
            ],
            "the philosopher who stated that opinion is not knowledge.": [
                {"code": "GE6107", "answer": "Aristotle", "verified": True, "tier": "verified"}
            ],
        }

        uncat, xref = saa.process_csv_text(csv_text, existing)

        self.assertNotIn("sourceUrl", uncat)
        self.assertNotIn("sourceUrl", xref)
        self.assertEqual(uncat["subjectName"], "Uncategorized Study Archive")
        self.assertEqual(uncat["sourceName"], "Uncategorized Study Archive")
        self.assertEqual(xref["sourceName"], "Uncategorized Study Archive")

        self.assertEqual(xref["stats"]["droppedEmpty"], 1)
        self.assertEqual(xref["stats"]["droppedIdentical"], 1)
        self.assertEqual(xref["stats"]["swappedInverted"], 1)

        # Cross-reference matches
        self.assertIn("right of owner over resources.", xref["entries"])
        self.assertEqual(xref["entries"]["right of owner over resources."]["status"], "agree")
        self.assertEqual(xref["entries"]["right of owner over resources."]["courses"], ["ACTG6144"])

        self.assertIn("the philosopher who stated that opinion is not knowledge.", xref["entries"])
        self.assertEqual(xref["entries"]["the philosopher who stated that opinion is not knowledge."]["status"], "conflict")
        self.assertEqual(xref["entries"]["the philosopher who stated that opinion is not knowledge."]["archiveAnswer"], "Plato")

        # Uncategorized entries
        by_q = {q["question"]: q for q in uncat["questions"]}
        self.assertEqual(
            by_q["What is the official website of the Intellectual Property Code of the Philippines?"]["answer"],
            "ipophil.gov.ph",
        )
        self.assertEqual(
            by_q["Spanish word for lesson in introductory language study."]["answer"],
            "lección",
        )
        # Preserve multi-part (a)...(b)... answers without stripping (a)
        self.assertEqual(
            by_q["Evaluate both parts (a) and (b) of the limit function."]["answer"],
            "(a) 1 (b) 2",
        )
        self.assertTrue(by_q["What is the value of g(-4) when g(x) = 2^x?"].get("excelDateSuspect"))
        self.assertTrue(by_q[long_255_q].get("truncated"))

        # Conflicting T/F duplicate quarantined with conflicted=True and alternateAnswers
        fire_q = by_q["Fire is an example of a natural hazard in disaster management."]
        self.assertTrue(fire_q.get("conflicted"))
        self.assertIn("FALSE", fire_q.get("alternateAnswers", []))
        self.assertFalse(fire_q["verified"])
        self.assertEqual(fire_q["source"], "uncategorized_archive")
        self.assertEqual(fire_q["evidenceType"], "uncategorized_fallback")

    def test_crossref_strips_study_guide_correct_suffix_for_agreement(self):
        csv_text = '"Process Innovation","A commercialization strategy focused on development."'
        existing = {
            "a commercialization strategy focused on development.": [
                {"code": "GE6116", "answer": "Process Innovation Correct", "verified": False, "tier": "study_guide"}
            ]
        }
        uncat, xref = saa.process_csv_text(csv_text, existing)
        self.assertEqual(len(uncat["questions"]), 0)
        self.assertEqual(xref["entries"]["a commercialization strategy focused on development."]["status"], "agree")

    def test_load_existing_course_index_skips_disabled_and_anomaly_demoted(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            (data_dir / "GE6301.json").write_text(json.dumps({
                "subjectCode": "GE6301",
                "answerSharingDisabled": True,
                "questions": [{"question": "Disabled Q", "answer": "A", "verified": True}],
            }), encoding="utf-8")
            (data_dir / "IT6200.json").write_text(json.dumps({
                "subjectCode": "IT6200",
                "questions": [
                    {"question": "Demoted Q", "answer": "Old", "verified": False, "source": "anomaly_demoted"},
                    {"question": "Good Q", "answer": "Right", "verified": True},
                ],
            }), encoding="utf-8")
            sg_dir = data_dir / "study-guides"
            sg_dir.mkdir(parents=True)
            (sg_dir / "GE6116.json").write_text(json.dumps({
                "subjectCode": "GE6116",
                "questions": [{"question": "Study Guide Q", "answer": "SG Answer", "verified": False}],
            }), encoding="utf-8")
            idx = saa.load_existing_course_index(data_dir)
            self.assertNotIn("disabled q", idx)
            self.assertNotIn("demoted q", idx)
            self.assertIn("good q", idx)
            self.assertIn("study guide q", idx)


if __name__ == "__main__":
    unittest.main()
