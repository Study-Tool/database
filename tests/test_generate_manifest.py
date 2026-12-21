import hashlib
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import generate_manifest as gm
import merge_study_guide_scratch as msgs


class GenerateManifestDualTierTests(unittest.TestCase):
    def test_dual_tier_discovery_counts_exclusions_and_hashes(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_root = Path(tmp)
            data_dir = repo_root / "data"
            sg_dir = data_dir / "study-guides"
            verified_dir = data_dir / "verified"
            community_dir = data_dir / "community"
            arch_dir = data_dir / "archive"
            for d in (sg_dir, verified_dir, community_dir, arch_dir):
                d.mkdir(parents=True)

            # Ignored tier files should never be picked up as courses
            (verified_dir / "IGNORE1.json").write_text(
                json.dumps({"subjectCode": "IGNORE1", "questions": [{"question": "Q?", "answer": "A"}]}),
                encoding="utf-8",
            )
            (community_dir / "IGNORE2.json").write_text(
                json.dumps({"subjectCode": "IGNORE2", "questions": [{"question": "Q?", "answer": "A"}]}),
                encoding="utf-8",
            )
            (arch_dir / "IGNORE3.json").write_text(
                json.dumps({"subjectCode": "IGNORE3", "questions": [{"question": "Q?", "answer": "A"}]}),
                encoding="utf-8",
            )
            (arch_dir / "_uncategorized.json").write_text(
                json.dumps({"subjectCode": "UNCATEGORIZED", "questions": []}),
                encoding="utf-8",
            )
            (data_dir / "manifest.json").write_text(json.dumps({"schemaVersion": 1}), encoding="utf-8")

            # 1. Dual-source course (CS6205): tests verified vs unverified, dedupe, anomaly_demoted, wrongAnswers,
            #    non-code subjectName preference from study-guides when root has code-only name, sha256, rawCount, updatedAt.
            root_cs6205 = {
                "subjectCode": "CS6205",
                "subjectName": "CS6205",
                "updatedAt": "2026-12-10T01:00:00Z",
                "questions": [
                    {
                        "question": "Verified   question?",
                        "answer": "Alpha",
                        "verified": True,
                    },
                    {
                        "question": "Root unverified question?",
                        "answer": "Beta",
                        "verified": False,
                    },
                    {
                        "question": "Demoted question?",
                        "answer": "",
                        "verified": False,
                        "source": "anomaly_demoted",
                        "wrongAnswers": ["BadDemoted"],
                    },
                    {
                        "question": "Eliminated wrong answer question?",
                        "answer": "",
                        "verified": False,
                        "source": "moodle_review_elimination",
                        "wrongAnswers": ["Proven   Wrong"],
                    },
                    {
                        "question": "Eliminated allows unseen answer?",
                        "answer": "",
                        "verified": False,
                        "source": "moodle_review_elimination",
                        "wrongAnswers": ["WrongOne"],
                    },
                ],
            }
            ama_cs6205 = {
                "subjectCode": "CS6205",
                "subjectName": "Automata Theory and Formal Languages",
                "updatedAt": "2026-12-17T13:10:01Z",
                "tier": "study_guide",
                "verified": False,
                "questions": [
                    # Duplicate of root verified question (collapsed whitespace, different case) -> ignored
                    {
                        "question": "verified question?",
                        "answer": "Alpha",
                        "verified": True,
                    },
                    # Matches anomaly_demoted in root -> MUST be excluded even with a brand-new answer
                    {
                        "question": "Demoted question?",
                        "answer": "DifferentCandidate",
                        "verified": False,
                    },
                    # Matches root wrongAnswers for that question -> MUST be excluded
                    {
                        "question": "Eliminated wrong answer question?",
                        "answer": "proven wrong",
                        "verified": False,
                    },
                    # Unseen non-wrong answer for eliminated question -> allowed as unverified
                    {
                        "question": "Eliminated allows unseen answer?",
                        "answer": "RightOne",
                        "verified": True,  # must be forced unverified!
                    },
                    # Brand-new amauoed question -> allowed as unverified even if input says verified=True
                    {
                        "question": "Brand new study guide question?",
                        "answer": "Gamma",
                        "verified": True,
                    },
                ],
            }
            root_cs6205_bytes = json.dumps(root_cs6205, indent=2).encode("utf-8")
            ama_cs6205_bytes = json.dumps(ama_cs6205, indent=2).encode("utf-8")
            (data_dir / "CS6205.json").write_bytes(root_cs6205_bytes)
            (sg_dir / "CS6205.json").write_bytes(ama_cs6205_bytes)

            # 2. Study-guide-only course (ACTG6144): must NOT create root data/ACTG6144.json
            ama_actg = {
                "subjectCode": "ACTG6144",
                "subjectName": "Cost Accounting and Control",
                "updatedAt": "2026-12-17T13:07:25Z",
                "tier": "study_guide",
                "verified": False,
                "questions": [
                    {"question": "What is cost accounting?", "answer": "Tracking costs", "verified": True},
                    {"question": "what  is  cost  accounting?", "answer": "Duplicate", "verified": False},
                    {"question": "What is variance?", "answer": "Difference", "verified": False},
                    {"question": "Empty answer?", "answer": ""},
                ],
            }
            ama_actg_bytes = json.dumps(ama_actg, indent=2).encode("utf-8")
            (sg_dir / "ACTG6144.json").write_bytes(ama_actg_bytes)

            # 3. Root-only course (BAMM6301)
            root_bamm = {
                "subjectCode": "BAMM6301",
                "subjectName": "International Business and Trade",
                "updatedAt": "2026-10-12T12:15:50Z",
                "questions": [
                    {"question": "Trade question?", "answer": "Trade answer", "verified": True},
                ],
            }
            root_bamm_bytes = json.dumps(root_bamm, indent=2).encode("utf-8")
            (data_dir / "BAMM6301.json").write_bytes(root_bamm_bytes)

            # 4. Restricted course (answerSharingDisabled: true) present in BOTH root and study-guides -> MUST be skipped
            (data_dir / "RES101.json").write_text(
                json.dumps({
                    "subjectCode": "RES101",
                    "subjectName": "Restricted Course",
                    "answerSharingDisabled": True,
                    "questions": [{"question": "Hidden?", "answer": "Hidden", "verified": True}],
                }),
                encoding="utf-8",
            )
            (sg_dir / "RES101.json").write_text(
                json.dumps({
                    "subjectCode": "RES101",
                    "subjectName": "Restricted Course",
                    "questions": [{"question": "Should not appear?", "answer": "No", "verified": False}],
                }),
                encoding="utf-8",
            )

            manifest, _ = gm.build_manifest(data_dir)

            # Ensure no root JSON was created for ACTG6144
            self.assertFalse((data_dir / "ACTG6144.json").exists())

            by_code = {c["code"]: c for c in manifest["courses"]}
            self.assertEqual(sorted(by_code), ["ACTG6144", "BAMM6301", "CS6205"])
            self.assertNotIn("RES101", by_code)

            cs = by_code["CS6205"]
            self.assertEqual(cs["title"], "Automata Theory and Formal Languages")
            self.assertEqual(cs["verifiedCount"], 1)
            self.assertEqual(cs["totalEntries"], 4)  # 2 root answer-bearing + 2 valid overlaid ama
            self.assertEqual(cs["studyGuideCount"], 3)
            self.assertEqual(cs["unansweredKnownWrongCount"], 2)  # Demoted question? + Eliminated wrong answer question?
            self.assertEqual(cs["rawCount"], 10)  # 5 root + 5 ama
            self.assertEqual(cs["updatedAt"], "2026-12-17T13:10:01Z")
            self.assertEqual(cs["updatedDate"], "2026-12-17")
            self.assertEqual(cs["rawPath"], "data/CS6205.json")
            self.assertEqual(
                cs["sha256"],
                hashlib.sha256(root_cs6205_bytes + b"\n" + ama_cs6205_bytes).hexdigest(),
            )

            actg = by_code["ACTG6144"]
            self.assertEqual(actg["title"], "Cost Accounting and Control")
            self.assertEqual(actg["verifiedCount"], 0)
            self.assertEqual(actg["totalEntries"], 2)
            self.assertEqual(actg["studyGuideCount"], 2)
            self.assertEqual(actg["unansweredKnownWrongCount"], 0)
            self.assertEqual(actg["rawCount"], 4)
            self.assertEqual(actg["rawPath"], "data/study-guides/ACTG6144.json")
            self.assertEqual(actg["sha256"], hashlib.sha256(ama_actg_bytes).hexdigest())

            bamm = by_code["BAMM6301"]
            self.assertEqual(bamm["verifiedCount"], 1)
            self.assertEqual(bamm["totalEntries"], 1)
            self.assertEqual(bamm["studyGuideCount"], 0)
            self.assertEqual(bamm["unansweredKnownWrongCount"], 0)
            self.assertEqual(bamm["rawCount"], 1)
            self.assertEqual(bamm["rawPath"], "data/BAMM6301.json")
            self.assertEqual(bamm["sha256"], hashlib.sha256(root_bamm_bytes).hexdigest())

            self.assertEqual(manifest["totals"]["courses"], 3)
            self.assertEqual(manifest["totals"]["verifiedAnswers"], 2)
            self.assertEqual(manifest["totals"]["totalEntries"], 7)
            self.assertEqual(manifest["totals"]["studyGuideEntries"], 5)
            self.assertEqual(manifest["totals"]["unansweredKnownWrongEntries"], 2)
            self.assertEqual(manifest["totals"]["rawEntries"], 15)

            # Check update_readme updates Course Study Guides and Study Archive Guides snapshot counts
            readme_path = repo_root / "README.md"
            readme_path.write_text(
                "\n".join([
                    "| Metric | Count / Status | Notes |",
                    "| :--- | :--- | :--- |",
                    "| **Active Subject Archives** | **1 Courses** | Primary |",
                    "| **Question Entries** | **1 Verified Answers (1 Total Entries)** | old |",
                    "| **Course Study Guides** | **99 Snapshots** | Monthly refreshed (`data/study-guides/`) |",
                    "| **Study Archive Guides** | **88 Snapshots** | Monthly refreshed (`data/archive/`) |",
                    "",
                    "> The automated [`Course Archives`](#course-archives) table below old",
                    "",
                    "## Course Archives",
                    "",
                    "old",
                ]),
                encoding="utf-8",
            )
            self.assertTrue(gm.update_readme(repo_root, manifest, data_dir=data_dir))
            updated_readme = readme_path.read_text(encoding="utf-8")
            self.assertIn("**3 Courses**", updated_readme)
            self.assertIn("**2 Verified Answers (7 Total Entries)**", updated_readme)
            self.assertIn("**Course Study Guides** | **3 Snapshots**", updated_readme)
            self.assertIn("**Study Archive Guides** | **1 Snapshots**", updated_readme)


class MergeStudyGuideScratchTests(unittest.TestCase):
    def test_clean_scraped_text_preserves_html_tags_and_short_questions_while_rejecting_artifacts(self):
        payload = {
            "subjectCode": "IT6317",
            "subjectName": "Web Enhanced Animation Graphics",
            "sourceUrl": "https://amauoed.com/courses/it/web-enhanced-animation-graphics-6317-it",
            "questions": [
                # QP artifacts + literal HTML tags must be preserved after QP decoding
                {
                    "question": "Which tag creates a link =E2=86=92 <a> and heading <h1> with <script src='x'>? Web Study Guide (AMAUOED, Unconfirmed)",
                    "answer": "<a> and <h1> =C2=B7 <script> Community Candidate (Unconfirmed)",
                    "choices": ["<a> and <h1> =C2=B7 <script>", "<p>"],
                    "wrongAnswers": ["<p>"],
                    "verified": True,
                },
                # Valid 4-char short question ("Who?", "Why?") must NOT be rejected
                {
                    "question": "Who?",
                    "answer": "Rizal",
                    "choices": ["Rizal"],
                    "wrongAnswers": [],
                    "verified": False,
                },
                {
                    "question": "Why?",
                    "answer": "Because =D1=80",
                    "choices": ["Because =D1=80"],
                    "wrongAnswers": [],
                },
                # Truncated set fragment must be rejected
                {
                    "question": "If A = {3, 4, 6, 8} and",
                    "answer": "{ 4,6}",
                    "choices": ["{ 4,6}"],
                },
                # Prompt leak must be rejected
                {
                    "question": "[Context: Course Code: IT6317] Act as an expert academic assistant",
                    "answer": "Leak",
                },
                # Empty question / empty answer must be rejected
                {"question": "", "answer": "Something"},
                {"question": "No answer?", "answer": "   "},
            ],
        }
        merged, stats = msgs.merge_course_payloads("IT6317", [payload])
        self.assertIsNotNone(merged)
        self.assertEqual(stats["kept"], 3)
        self.assertEqual(stats["rejected"], 4)
        self.assertEqual(merged["tier"], "study_guide")
        self.assertEqual(merged["sourceName"], "Study Guide")
        self.assertNotIn("sourceUrl", merged)
        self.assertNotIn("sourceUrls", merged)
        self.assertNotIn("sourceFormat", merged)
        self.assertFalse(merged["verified"])
        self.assertEqual(merged["totalQuestions"], 3)
        self.assertEqual(len(merged["questions"]), 3)

        by_q = {q["question"]: q for q in merged["questions"]}
        self.assertIn("Who?", by_q)
        self.assertIn("Why?", by_q)
        self.assertEqual(by_q["Why?"]["answer"], "Because \u0440")
        html_q = "Which tag creates a link \u2192 <a> and heading <h1> with <script src='x'>?"
        self.assertIn(html_q, by_q)
        self.assertEqual(by_q[html_q]["answer"], "<a> and <h1> \u00b7 <script>")
        self.assertFalse(by_q[html_q]["verified"])
        self.assertEqual(by_q[html_q]["source"], "study_guide")
        self.assertNotIn("sourceUrl", by_q[html_q])

    def test_multi_url_it6201_merge_combines_sources_and_omits_source_urls(self):
        url_packet = "https://amauoed.com/courses/it/cisco-introduction-to-packet-tracer-6201-it"
        url_data_comm = "https://amauoed.com/courses/it/data-communications-and-networking-1-6201-it"

        packet_payload = {
            "subjectCode": "IT6201",
            "subjectName": "Cisco - Introduction to Packet Tracer",
            "updatedAt": "2026-12-17T13:23:34Z",
            "sourceUrl": url_packet,
            "questions": [
                {
                    "question": "What can you do in Physical tab?",
                    "answer": "Turn the device on or off.",
                    "choices": ["Turn the device on or off.", "Delete it"],
                    "wrongAnswers": ["Delete it"],
                    "sourceUrl": url_packet,
                },
                {
                    "question": "Shared   question?",
                    "answer": "OSI Model",
                    "choices": ["OSI Model"],
                    "wrongAnswers": [],
                    "sourceUrl": url_packet,
                },
            ],
        }
        data_comm_payload = {
            "subjectCode": "IT6201",
            "subjectName": "Data Communications and Networking 1",
            "updatedAt": "2026-12-17T13:35:00Z",
            "sourceUrl": url_data_comm,
            "questions": [
                {
                    "question": "shared question?",
                    "answer": "OSI Model",
                    "choices": ["OSI Model", "TCP/IP"],
                    "wrongAnswers": ["TCP/IP"],
                    "sourceUrl": url_data_comm,
                },
                {
                    "question": "Which layer handles routing?",
                    "answer": "Network layer",
                    "choices": ["Physical layer", "Network layer"],
                    "wrongAnswers": ["Physical layer"],
                    "sourceUrl": url_data_comm,
                },
            ],
        }

        merged, stats = msgs.merge_course_payloads("IT6201", [packet_payload, data_comm_payload])
        self.assertIsNotNone(merged)
        self.assertEqual(merged["subjectCode"], "IT6201")
        self.assertEqual(
            merged["subjectName"],
            "Data Communications and Networking 1 (Cisco Packet Tracer)",
        )
        self.assertEqual(merged["sourceName"], "Study Guide")
        self.assertNotIn("sourceUrl", merged)
        self.assertNotIn("sourceUrls", merged)
        self.assertNotIn("sourceFormat", merged)
        self.assertEqual(merged["tier"], "study_guide")
        self.assertFalse(merged["verified"])
        self.assertEqual(merged["totalQuestions"], 3)
        self.assertEqual(stats["deduped"], 1)

        by_q = {q["question"]: q for q in merged["questions"]}
        self.assertNotIn("sourceUrl", by_q["What can you do in Physical tab?"])
        self.assertNotIn("sourceUrl", by_q["Which layer handles routing?"])
        self.assertEqual(by_q["What can you do in Physical tab?"]["source"], "study_guide")
        self.assertEqual(by_q["Shared question?"]["choices"], ["OSI Model", "TCP/IP"])
        self.assertEqual(by_q["Shared question?"]["wrongAnswers"], ["TCP/IP"])

    def test_merge_scratch_directory_preserves_skipped_in_flight_and_root_tiers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scratch_dir = root / "scratch"
            scratch_ama = scratch_dir / "study-guides"
            scratch_ama.mkdir(parents=True)

            data_dir = root / "data"
            out_ama = data_dir / "study-guides"
            out_ama.mkdir(parents=True)

            # Existing skippedInFlight file and existing root/verified/community files must stay untouched
            skipped_payload = {
                "subjectCode": "IT6200",
                "subjectName": "Introduction to Human-Computer Interaction",
                "tier": "study_guide",
                "verified": False,
                "totalQuestions": 1,
                "questions": [{"question": "Preserved?", "answer": "Yes", "verified": False}],
            }
            (out_ama / "IT6200.json").write_text(json.dumps(skipped_payload), encoding="utf-8")
            (data_dir / "GE6300.json").write_text(json.dumps({"subjectCode": "GE6300", "questions": []}), encoding="utf-8")

            (scratch_dir / "scrape_summary.json").write_text(
                json.dumps({"finishedAt": "2026-12-17T13:32:30Z", "skippedInFlight": ["IT6200"]}),
                encoding="utf-8",
            )
            (scratch_ama / "IT6200.json").write_text(
                json.dumps({
                    "subjectCode": "IT6200",
                    "questions": [{"question": "Should skip?", "answer": "No"}],
                }),
                encoding="utf-8",
            )
            (scratch_ama / "GE6300.json").write_text(
                json.dumps({
                    "subjectCode": "GE6300",
                    "subjectName": "Life and Works of Jose Rizal",
                    "sourceUrl": "https://amauoed.com/courses/ge/life-and-works-of-jose-rizal-6300-ge",
                    "questions": [
                        {"question": "Rizal loved his countrymen", "answer": "True", "choices": ["True", "False"], "wrongAnswers": ["False"]}
                    ],
                }),
                encoding="utf-8",
            )

            res = msgs.merge_scratch_directory(scratch_dir, output_dir=out_ama, require_finished=True)
            self.assertEqual(res["created"], ["GE6300"])
            self.assertEqual(res["skippedInFlight"], ["IT6200"])
            self.assertEqual(json.loads((out_ama / "IT6200.json").read_text(encoding="utf-8")), skipped_payload)
            self.assertEqual(json.loads((data_dir / "GE6300.json").read_text(encoding="utf-8")), {"subjectCode": "GE6300", "questions": []})

    def test_sequential_fetch_enforces_two_second_delay_and_paginates(self):
        page1 = (
            '<div class="card mb-2"><div class="card-body">'
            '<div class="mb-2">Q1?</div>'
            '<ul><li>A1 <span class="chip bg-success">Correct</span></li><li>B1</li></ul>'
            "</div></div>"
        ).encode("utf-8")
        page2 = b"<html><body>Empty</body></html>"

        sleep_calls: list[float] = []
        requested_urls: list[str] = []

        class FakeResp:
            status = 200

            def __init__(self, body: bytes):
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

        def fake_urlopen(req, timeout=30):
            requested_urls.append(req.full_url)
            if req.full_url.endswith("?page=2"):
                return FakeResp(page2)
            return FakeResp(page1)

        monotonic_values = iter([100.0, 100.0, 100.5, 102.5])
        with patch.object(msgs, "_last_request_at", 0.0), \
             patch.object(msgs, "urlopen", side_effect=fake_urlopen), \
             patch.object(msgs.time, "sleep", side_effect=lambda s: sleep_calls.append(s)), \
             patch.object(msgs.time, "monotonic", side_effect=lambda: next(monotonic_values)):
            result = msgs.scrape_course_url_sequential(
                "https://amauoed.com/courses/it/example-6201-it",
                "IT6201",
                "Example",
                delay_seconds=0.5,  # must clamp up to >= 2.0s
            )

        self.assertEqual(
            requested_urls,
            [
                "https://amauoed.com/courses/it/example-6201-it",
                "https://amauoed.com/courses/it/example-6201-it?page=2",
            ],
        )
        self.assertTrue(sleep_calls)
        self.assertGreaterEqual(sleep_calls[0], 1.5)  # 2.0s min delay - 0.5s elapsed = 1.5s wait
        self.assertEqual(result["totalQuestions"], 1)
        self.assertFalse(result["verified"])


class PrivacyCheckRegexTests(unittest.TestCase):
    def test_privacy_regex_allows_countrymen_but_rejects_username_and_home_path(self):
        hook_text = (Path(__file__).resolve().parents[1] / ".githooks" / "privacy-check").read_text(encoding="utf-8")
        workflow_text = (
            Path(__file__).resolve().parents[1] / ".github" / "workflows" / "privacy-check.yml"
        ).read_text(encoding="utf-8")

        token = "ry" + "me"
        expected_token = r"(^|[^[:alnum:]_])" + token + r"([^[:alnum:]_]|$)"
        self.assertIn(expected_token, hook_text)
        self.assertIn(expected_token, workflow_text)

        pattern_match = re.search(r"grep -n -I -E '([^']+)'", hook_text)
        self.assertIsNotNone(pattern_match)
        grep_regex = pattern_match.group(1)

        allowed = subprocess.run(
            ["grep", "-E", grep_regex],
            input="Rizal loved his countrymen.\n",
            text=True,
            capture_output=True,
        )
        self.assertEqual(allowed.returncode, 1, f"countrymen unexpectedly matched: {allowed.stdout}")

        home_prefix = "/" + "home/"
        for forbidden in (home_prefix + token + "/project", "author=" + token, token):
            with self.subTest(forbidden=forbidden):
                res = subprocess.run(
                    ["grep", "-E", grep_regex],
                    input=forbidden + "\n",
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(res.returncode, 0, f"{forbidden!r} was not caught by privacy regex")


if __name__ == "__main__":
    unittest.main()
