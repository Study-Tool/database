import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import check_source_neutrality as csn


class SourceNeutralityTests(unittest.TestCase):
    def test_brand_url_regex_catches_banned_tokens_and_allows_institution(self):
        banned = [
            "amauoed",
            "AMAUOED",
            "https://amauoed.com/courses",
            "jennysonline",
            "Jenny's Online",
            "Jenny\u2019s Online ALL Answers",
            "https://example.blogspot.com/2024/01/post.html",
            "https://docs.google.com/spreadsheets/d/abc123",
            "sourceUrl",
        ]
        for sample in banned:
            with self.subTest(banned=sample):
                self.assertIsNotNone(
                    csn.BRAND_URL_RE.search(sample),
                    f"Expected BRAND_URL_RE to match {sample!r}",
                )

        allowed = [
            "AMAOEd",
            "AMAOEd LMS portal",
            "Study Guide",
            "Study Guide Archive",
            "Uncategorized Study Archive",
            "Google Sheets spreadsheet export",
            "Jenny",
        ]
        for sample in allowed:
            with self.subTest(allowed=sample):
                self.assertIsNone(
                    csn.BRAND_URL_RE.search(sample),
                    f"Expected BRAND_URL_RE NOT to match {sample!r}",
                )

    def test_scan_data_json_allows_legitimate_quiz_payload_and_rejects_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            clean_path = root / "data" / "ITE6220.json"
            clean_path.parent.mkdir(parents=True, exist_ok=True)
            clean_payload = {
                "subjectCode": "ITE6220",
                "subjectName": "Information Management",
                "tier": "study_guide",
                "sourceName": "Study Guide",
                "questions": [
                    {
                        "question": "Which technique extracts structured data from websites automatically?",
                        "answer": "data mining",
                        "choices": ["web scraping", "data mining", "normalization"],
                        "verified": False,
                        "source": "study_guide",
                        "sources": ["study_guide"],
                        "conflictHistory": [
                            {
                                "source": "study_guide_archive",
                                "rejectedAnswer": "data warehousing",
                            }
                        ],
                        "alternateAnswers": [
                            {
                                "source": "study_guide_archive",
                                "answer": "data warehousing",
                            }
                        ],
                    },
                    {
                        "question": "What does web scraping extract from HTML pages?",
                        "answer": "web scraping targets structured DOM content",
                        "answers": ["web scraping targets structured DOM content"],
                        "choices": ["web scraping targets structured DOM content", "DNS routing"],
                        "verified": False,
                        "source": "study_guide",
                    },
                ],
            }
            clean_path.write_text(json.dumps(clean_payload, indent=2), encoding="utf-8")
            self.assertEqual(csn.scan_data_json(clean_path, "data/ITE6220.json"), [])

            bad_cases = [
                ("top_source_url", {"sourceUrl": "https://example.com/guide"}),
                ("top_source_format", {"sourceFormat": "Auto scraper export"}),
                ("top_scraping_key", {"scrapedAt": "2026-01-01T00:00:00Z"}),
                (
                    "question_source",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "source": "auto_scraped",
                            }
                        ]
                    },
                ),
                (
                    "question_sources_list",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "sources": ["verified", "web_scraper"],
                            }
                        ]
                    },
                ),
                (
                    "conflict_history_source",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "conflictHistory": [
                                    {"source": "scraped_archive", "rejectedAnswer": "X"}
                                ],
                            }
                        ]
                    },
                ),
                (
                    "conflict_history_rejected",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "conflictHistory": [
                                    {"source": "study_guide", "rejectedAnswer": "From scraper"}
                                ],
                            }
                        ]
                    },
                ),
                (
                    "alternate_answers_source",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "alternateAnswers": [
                                    {"source": "web_scrape", "answer": "Y"}
                                ],
                            }
                        ]
                    },
                ),
                (
                    "alternate_answers_answer",
                    {
                        "questions": [
                            {
                                "question": "Q1",
                                "answer": "A1",
                                "alternateAnswers": [
                                    {"source": "study_guide", "answer": "scraped answer"}
                                ],
                            }
                        ]
                    },
                ),
            ]
            for label, payload in bad_cases:
                with self.subTest(case=label):
                    bad_path = root / "data" / f"{label}.json"
                    bad_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
                    violations = csn.scan_data_json(bad_path, f"data/{label}.json")
                    self.assertTrue(
                        violations,
                        f"Expected violations for metadata case {label}",
                    )

    def test_allowlist_and_run_check_enforce_strict_docs_and_exempt_internal_scripts(self):
        allowlisted_paths = [
            "scripts/refresh_study_guides.py",
            "scripts/sync_archive_all.py",
            "scripts/merge_study_guide_scratch.py",
            "scripts/merge_contributions.py",
            "scripts/check_source_neutrality.py",
            "relay/worker.js",
            "docs/SOURCE_NEUTRALITY_RULES.md",
            ".githooks/privacy-check",
            ".github/workflows/privacy-check.yml",
            "tests/test_source_neutrality.py",
            "relay/test_study_guide_refresh.mjs",
        ]
        for rel in allowlisted_paths:
            with self.subTest(allowlisted=rel):
                self.assertTrue(csn.is_allowlisted(rel))

        strict_paths = [
            "README.md",
            "TERMS.md",
            "docs/data-schema-and-structure.md",
            "relay/README.md",
            "scripts/generate_manifest.py",
            "data/manifest.json",
        ]
        for rel in strict_paths:
            with self.subTest(strict=rel):
                self.assertFalse(csn.is_allowlisted(rel))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scripts").mkdir(parents=True)
            (root / "docs").mkdir(parents=True)
            (root / "data").mkdir(parents=True)

            # Internal allowlisted script may reference upstream terms
            (root / "scripts" / "refresh_study_guides.py").write_text(
                'URL = "https://amauoed.com/courses"  # scraper fetcher\n',
                encoding="utf-8",
            )
            # Clean docs with AMAOEd institutional name must pass
            (root / "README.md").write_text(
                "Community study archive for AMAOEd students.\n",
                encoding="utf-8",
            )
            (root / "TERMS.md").write_text(
                "Neutral terms of use for AMAOEd learners.\n",
                encoding="utf-8",
            )
            (root / "docs" / "guide.md").write_text(
                "Public documentation for study-guide tiers.\n",
                encoding="utf-8",
            )
            (root / "data" / "ITE6220.json").write_text(
                json.dumps(
                    {
                        "subjectCode": "ITE6220",
                        "questions": [
                            {
                                "question": "Define data mining.",
                                "answer": "Discovering patterns",
                                "choices": ["web scraping", "Discovering patterns"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            self.assertEqual(csn.run_check(root), [])

            # Reintroducing banned brand or scraping prose in public docs must fail
            (root / "TERMS.md").write_text(
                "Built by scraping Jenny's Online posts.\n",
                encoding="utf-8",
            )
            violations = csn.run_check(root)
            self.assertTrue(
                any(v.startswith("TERMS.md:1:") for v in violations),
                f"Expected TERMS.md violation, got: {violations}",
            )


if __name__ == "__main__":
    unittest.main()
