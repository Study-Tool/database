import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
from merge_contributions import (
    is_verified_tier_entry,
    normalize_option_comparison_key,
    resync_all_tiers,
    validate_and_merge,
)


class ReviewEliminationMergeTests(unittest.TestCase):
    def test_elimination_clears_unverified_answer_and_blocks_reimport(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "ITE6200.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "ITE6200",
                    "subjectName": "Application Development",
                    "questions": [{
                        "question": "It is any process or technology that allows users who forgot their passwords authenticate and reset the passwords of their account",
                        "answer": "Self-service password reset",
                        "verified": False,
                        "source": "study_guide",
                        "wrongAnswers": []
                    }]
                }, file)

            elimination = {
                "subjectCode": "ITE6200",
                "questions": [{
                    "question": "It is any process or technology that allows users who forgot their passwords authenticate and reset the passwords of their account",
                    "answer": "",
                    "wrongAnswers": ["Self-service password reset"],
                    "wrongAnswerEvidence": True,
                    "evidenceType": "moodle_review_elimination",
                    "source": "review_screen"
                }]
            }
            result = validate_and_merge(elimination, data_dir)
            self.assertEqual(result["updatedConfirmations"], 1)

            with open(path, encoding="utf-8") as file:
                stored = json.load(file)["questions"][0]
            self.assertEqual(stored["answer"], "")
            self.assertFalse(stored["verified"])
            self.assertIn("Self-service password reset", stored["wrongAnswers"])
            self.assertTrue(stored["wrongAnswerEvidence"])

            reimport = {
                "subjectCode": "ITE6200",
                "questions": [{
                    "question": elimination["questions"][0]["question"],
                    "answer": "Self-service password reset",
                    "verified": False,
                    "source": "study_guide",
                    "wrongAnswers": []
                }]
            }
            result = validate_and_merge(reimport, data_dir)
            self.assertEqual(result["rejected"], 1)
            with open(path, encoding="utf-8") as file:
                self.assertEqual(json.load(file)["questions"][0]["answer"], "")

    def test_later_verified_review_can_confirm_an_eliminated_answer(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "ITE6200.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "ITE6200",
                    "questions": [{
                        "question": "Method that accepts the email's title or heading text",
                        "answer": "",
                        "verified": False,
                        "wrongAnswers": ["Subject()"],
                        "wrongAnswerEvidence": True
                    }]
                }, file)

            result = validate_and_merge({
                "subjectCode": "ITE6200",
                "questions": [{
                    "question": "Method that accepts the email's title or heading text",
                    "answer": "Subject()",
                    "verified": True,
                    "evidenceType": "moodle_review",
                    "source": "review_screen",
                    "wrongAnswers": []
                }]
            }, data_dir)
            self.assertEqual(result["updatedConfirmations"], 1)

            with open(path, encoding="utf-8") as file:
                stored = json.load(file)["questions"][0]
            self.assertEqual(stored["answer"], "Subject()")
            self.assertTrue(stored["verified"])
            self.assertNotIn("Subject()", stored["wrongAnswers"])

    def test_unicode_hyphen_variants_match_during_elimination_and_merge(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "CS6205.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "CS6205",
                    "questions": [{
                        "question": "Which side of a production is replaced in bottom-up parsing?",
                        "answer": "right\u2011hand side",
                        "verified": False,
                        "source": "study_guide",
                        "wrongAnswers": []
                    }]
                }, file)

            result = validate_and_merge({
                "subjectCode": "CS6205",
                "questions": [{
                    "question": "Which side of a production is replaced in bottom-up parsing?",
                    "answer": "",
                    "wrongAnswers": ["right-hand side"],
                    "wrongAnswerEvidence": True,
                    "evidenceType": "moodle_review_elimination",
                    "source": "review_screen"
                }]
            }, data_dir)
            self.assertEqual(result["updatedConfirmations"], 1)
            with open(path, encoding="utf-8") as file:
                stored = json.load(file)["questions"][0]
            self.assertEqual(stored["answer"], "")
            self.assertFalse(stored["verified"])
            self.assertIn("right-hand side", stored["wrongAnswers"])

    def test_verified_tier_excludes_empty_deduced_and_demoted_entries(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "COMP6103.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "COMP6103",
                    "subjectName": "Current Trends and Issues in Computing",
                    "questions": [
                        {
                            "question": "Empty elimination entry with high confirmations",
                            "answer": "",
                            "verified": True,  # stale verified=True must be forced False
                            "confirmations": 12,
                            "source": "moodle_review_elimination",
                            "wrongAnswers": ["Alpha"],
                        },
                        {
                            "question": "Deduced entry must not enter verified tier",
                            "answer": "Beta",
                            "verified": True,
                            "deduced": True,
                            "confirmations": 3,
                            "source": "Elimination Deduction",
                        },
                        {
                            "question": "Demoted entry with stale verified flag",
                            "answer": "",
                            "verified": True,
                            "confirmations": 24,
                            "source": "anomaly_demoted",
                            "wrongAnswers": ["Gamma"],
                        },
                        {
                            "question": "Genuine verified question",
                            "answer": "Delta",
                            "verified": True,
                            "confirmations": 1,
                            "source": "moodle_review",
                        },
                    ],
                }, file)

            summary = resync_all_tiers(data_dir)
            self.assertEqual(summary["coursesScanned"], 1)

            with open(path, encoding="utf-8") as file:
                root_qs = {q["question"]: q for q in json.load(file)["questions"]}
            self.assertFalse(root_qs["Empty elimination entry with high confirmations"]["verified"])
            self.assertFalse(root_qs["Deduced entry must not enter verified tier"]["verified"])
            self.assertFalse(root_qs["Demoted entry with stale verified flag"]["verified"])
            self.assertTrue(root_qs["Genuine verified question"]["verified"])

            ver_path = os.path.join(data_dir, "verified", "COMP6103.json")
            with open(ver_path, encoding="utf-8") as file:
                ver_qs = json.load(file)["questions"]
            self.assertEqual([q["question"] for q in ver_qs], ["Genuine verified question"])
            self.assertTrue(is_verified_tier_entry(ver_qs[0]))

    def test_broken_key_detection_and_anti_poisoned_recovery(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "PHYED6200.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "PHYED6200",
                    "subjectName": "Team Sports",
                    "questions": [{
                        "question": "The team must make a point within ___ seconds",
                        "answer": "",
                        "choices": ["a. 24", "b. 40", "c. 20", "d. 15"],
                        "wrongAnswers": ["40", "20", "15", "24"],
                        "wrongAnswerEvidence": True,
                        "verified": False,
                        "source": "anomaly_demoted",
                    }],
                }, file)

            resync_all_tiers(data_dir)
            with open(path, encoding="utf-8") as file:
                stored = json.load(file)["questions"][0]
            self.assertTrue(stored["brokenKey"], "All normalized choices in wrongAnswers must flag brokenKey")
            self.assertEqual(normalize_option_comparison_key("a. 24."), "24")

            # Cached Batch-Course-Harvester replay must be rejected
            cached_res = validate_and_merge({
                "subjectCode": "PHYED6200",
                "source": "Batch-Course-Harvester",
                "questions": [{
                    "question": "The team must make a point within ___ seconds",
                    "answer": "24",
                    "verified": True,
                    "source": "Batch-Course-Harvester",
                    "evidenceType": "moodle_review",
                }],
            }, data_dir)
            self.assertEqual(cached_res["rejected"], 1)

            # Single contributor live review stages pendingRecovery without promoting (anti-poisoning)
            first_live = validate_and_merge({
                "subjectCode": "PHYED6200",
                "source": "review_screen",
                "contributorDigest": "digest-alpha",
                "questions": [{
                    "question": "The team must make a point within ___ seconds",
                    "answer": "24",
                    "verified": True,
                    "source": "review_screen",
                    "evidenceType": "moodle_review",
                }],
            }, data_dir)
            self.assertEqual(first_live["updatedConfirmations"], 1)
            with open(path, encoding="utf-8") as file:
                mid = json.load(file)["questions"][0]
            self.assertFalse(mid["verified"])
            self.assertEqual(mid["answer"], "")
            self.assertEqual(mid["source"], "anomaly_demoted")
            self.assertTrue(mid["brokenKey"])
            self.assertEqual(mid["pendingRecovery"]["count"], 1)

            # Same contributor replaying again must NOT promote
            validate_and_merge({
                "subjectCode": "PHYED6200",
                "source": "review_screen",
                "contributorDigest": "digest-alpha",
                "questions": [{
                    "question": "The team must make a point within ___ seconds",
                    "answer": "24",
                    "verified": True,
                    "source": "review_screen",
                    "evidenceType": "moodle_review",
                }],
            }, data_dir)
            with open(path, encoding="utf-8") as file:
                still_mid = json.load(file)["questions"][0]
            self.assertFalse(still_mid["verified"])
            self.assertEqual(still_mid["pendingRecovery"]["count"], 1)

            # Second distinct contributor promotes, purges wrongAnswer, clears brokenKey & anomaly_demoted
            second_live = validate_and_merge({
                "subjectCode": "PHYED6200",
                "source": "review_screen",
                "contributorDigest": "digest-beta",
                "questions": [{
                    "question": "The team must make a point within ___ seconds",
                    "answer": "24",
                    "verified": True,
                    "source": "review_screen",
                    "evidenceType": "moodle_review",
                }],
            }, data_dir)
            self.assertEqual(second_live["updatedConfirmations"], 1)
            with open(path, encoding="utf-8") as file:
                recovered = json.load(file)["questions"][0]
            self.assertEqual(recovered["answer"], "24")
            self.assertTrue(recovered["verified"])
            self.assertFalse(recovered["brokenKey"])
            self.assertNotIn("pendingRecovery", recovered)
            self.assertEqual(recovered["source"], "review_screen")
            self.assertNotIn("24", recovered["wrongAnswers"])
            self.assertTrue(recovered.get("keyHistory"))
            self.assertEqual(recovered["keyHistory"][-1]["event"], "recovered")

    def test_verified_review_supersedes_non_ai_unverified_entry(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "IT6202.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "IT6202",
                    "questions": [{
                        "question": "Which SQL clause filters groups?",
                        "answer": "WHERE",
                        "verified": False,
                        "isAiSuggestion": False,
                        "confirmations": 3,
                        "source": "study_guide",
                        "wrongAnswers": [],
                    }],
                }, file)

            res = validate_and_merge({
                "subjectCode": "IT6202",
                "source": "review_screen",
                "questions": [{
                    "question": "Which SQL clause filters groups?",
                    "answer": "HAVING",
                    "verified": True,
                    "source": "review_screen",
                    "evidenceType": "moodle_review",
                }],
            }, data_dir)
            self.assertEqual(res["updatedConfirmations"], 1)
            with open(path, encoding="utf-8") as file:
                stored = json.load(file)["questions"][0]
            self.assertEqual(stored["answer"], "HAVING")
            self.assertTrue(stored["verified"])
            self.assertEqual(stored["source"], "review_screen")

    def test_normalized_verified_answer_wrong_answer_collisions_are_purged(self):
        with tempfile.TemporaryDirectory() as data_dir:
            path = os.path.join(data_dir, "NSTP6101.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "subjectCode": "NSTP6101",
                    "subjectName": "National Service Training Program 1",
                    "questions": [
                        {
                            "question": "Feelings create beliefs",
                            "answer": "b. False",
                            "choices": ["a. True", "b. False"],
                            "wrongAnswers": ["False"],
                            "wrongAnswerCounts": {"False": 2},
                            "wrongAnswerEvidence": True,
                            "verified": True,
                            "source": "review_screen",
                        },
                        {
                            "question": "Which PHP helper renders a radio input?",
                            "answer": "form_radio()",
                            "choices": ["form_radio()", "form_input()"],
                            "wrongAnswers": ["form_radio();;", "form_input()"],
                            "wrongAnswerCounts": {"form_radio();;": 1, "form_input()": 3},
                            "wrongAnswerEvidence": True,
                            "verified": True,
                            "source": "review_screen",
                        },
                    ],
                }, file)

            resync_all_tiers(data_dir)
            with open(path, encoding="utf-8") as file:
                by_q = {q["question"]: q for q in json.load(file)["questions"]}

            feelings = by_q["Feelings create beliefs"]
            self.assertEqual(feelings["wrongAnswers"], [])
            self.assertFalse(feelings["wrongAnswerEvidence"])
            self.assertNotIn("wrongAnswerCounts", feelings)

            radio = by_q["Which PHP helper renders a radio input?"]
            self.assertEqual(radio["wrongAnswers"], ["form_input()"])
            self.assertTrue(radio["wrongAnswerEvidence"])
            self.assertEqual(radio["wrongAnswerCounts"], {"form_input()": 3})

            # Also verify validate_and_merge purges incoming/existing normalized collisions
            merge_res = validate_and_merge({
                "subjectCode": "NSTP6101",
                "source": "review_screen",
                "questions": [
                    {
                        "question": "What drives cyber threat growth?",
                        "answer": "Proliferation of IoT devices",
                        "wrongAnswers": ["Proliferation of IoT devices.", "Legacy firewalls"],
                        "wrongAnswerEvidence": True,
                        "verified": True,
                        "source": "review_screen",
                        "evidenceType": "moodle_review",
                    },
                ],
            }, data_dir)
            self.assertEqual(merge_res["newMerged"], 1)
            with open(path, encoding="utf-8") as file:
                by_q = {q["question"]: q for q in json.load(file)["questions"]}
            iot = by_q["What drives cyber threat growth?"]
            self.assertEqual(iot["wrongAnswers"], ["Legacy firewalls"])


if __name__ == "__main__":
    unittest.main()
