import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "refresh_study_guides.py"
SPEC = importlib.util.spec_from_file_location("refresh_study_guides", SCRIPT)
refresh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(refresh)


class StudyGuideRefreshTests(unittest.TestCase):
    def test_catalog_requires_exact_code_or_exact_title(self):
        catalog = [
            {"code": "IT6205A", "title": "Information Assurance and Security 1", "url": "https://amauoed.com/courses/it/ias-1"},
            {"code": "IT6206", "title": "Information Assurance and Security 2", "url": "https://amauoed.com/courses/it/ias-2"},
        ]
        self.assertEqual(refresh.match_course(
            {"subjectCode": "IT6205A", "subjectName": "Information Assurance and Security 1"}, catalog
        )["code"], "IT6205A")
        self.assertIsNone(refresh.match_course(
            {"subjectCode": "IT6207", "subjectName": "Computer Architecture"}, catalog
        ))

    def test_amauoed_cards_extract_answer_without_badge_and_keep_unverified(self):
        page = """
        <div class="card mb-2">
          <div class="card-body">
            <div class="mb-2">Which answer is correct?</div>
            <ul><li>Wrong</li><li><strong>Right</strong> <span class="chip bg-success">Correct</span></li></ul>
          </div>
        </div>
        """
        rows = refresh.parse_amauoed_questions(page, "https://amauoed.com/courses/example")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["question"], "Which answer is correct?")
        self.assertEqual(rows[0]["answer"], "Right")
        self.assertEqual(rows[0]["wrongAnswers"], ["Wrong"])
        self.assertFalse(rows[0]["verified"])
        self.assertEqual(rows[0]["source"], "study_guide")
        self.assertEqual(rows[0]["evidenceType"], "study_guide_candidate")
        self.assertNotIn("sourceUrl", rows[0])

    def test_amauoed_cards_decode_qp_arrows_without_corrupting_sql_literals(self):
        page = """
        <div class="card mb-2">
          <div class="card-body">
            <div class="mb-2">Select Version =E2=86=92 Undo Checkout and WHERE PRICE &lt;=500 AND ONHAND =21</div>
            <ul><li>False</li><li>True <span class="chip bg-success">Correct</span></li></ul>
          </div>
        </div>
        """
        rows = refresh.parse_amauoed_questions(page, "https://amauoed.com/courses/cs/example")
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            rows[0]["question"],
            "Select Version \u2192 Undo Checkout and WHERE PRICE <=500 AND ONHAND =21",
        )

    def test_jenny_multiline_csv_stays_unverified_and_deduplicates(self):
        data = '"Answer","Prompt, with comma"\r\n"Delivery","Question line one\nline two"\r\n"Delivery","Question line one, line two"\r\n"Delivery","Question line one\nline two"\r\n'
        rows = refresh.parse_jenny_csv(data, "https://jennysonline.blogspot.com/example")
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["question"], "Question line one line two")
        self.assertEqual(rows[0]["answer"], "Delivery")
        self.assertFalse(rows[0]["verified"])
        self.assertEqual(rows[0]["source"], "study_guide_archive")
        self.assertNotIn("sourceUrl", rows[0])
        self.assertEqual(rows[1]["question"], "Question line one, line two")

    def test_jenny_feed_json_requires_exact_title_and_allowed_post_host(self):
        payload = b'{"feed":{"entry":[' \
            b'{"title":{"$t":"Exact Course"},"link":[{"rel":"alternate","href":"https://jennysonline.blogspot.com/p/1"}]},' \
            b'{"title":{"$t":"Exact Course Extra"},"link":[{"rel":"alternate","href":"https://jennysonline.blogspot.com/p/2"}]},' \
            b'{"title":{"$t":"Exact Course"},"link":[{"rel":"alternate","href":"https://evil.example/p/3"}]}' \
            b']}}'
        with patch.object(refresh, "fetch", return_value=payload):
            posts = refresh.blogger_feed({"subjectName": "Exact Course"})
        self.assertEqual(posts, [{"title": "Exact Course", "url": "https://jennysonline.blogspot.com/p/1"}])

    def test_normalization_does_not_match_a_course_number_as_a_substring(self):
        catalog = [
            {"code": "CS6204", "title": "Computer Architecture and Organization", "url": "https://amauoed.com/courses/cs/6204"},
            {"code": "CS6205", "title": "Automata Theory and Formal Languages", "url": "https://amauoed.com/courses/cs/6205"},
        ]
        self.assertIsNone(refresh.match_course(
            {"subjectCode": "CS620", "subjectName": "Computer Architecture"}, catalog
        ))

    def test_writer_preserves_existing_legacy_verified_tier(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            existing = {
                "subjectCode": "CS6301",
                "tier": "study_guide_legacy",
                "questions": [{"question": "Existing", "answer": "Answer", "verified": True}],
            }
            path = directory / "CS6301.json"
            path.write_text(json.dumps(existing), encoding="utf-8")
            result = refresh.write_tier(
                directory,
                {"subjectCode": "CS6301", "subjectName": "Logic Design"},
                "Study Guide",
                "https://amauoed.com/courses/example",
                "Course study guide",
                [{"question": "New candidate", "answer": "Unconfirmed", "verified": False}],
            )
            self.assertIsNone(result)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), existing)

    def test_course_filter_rejects_unknown_course_without_falling_back_to_all(self):
        self.assertEqual(refresh.load_courses("IT6205A")[0]["subjectCode"], "IT6205A")
        self.assertEqual(refresh.load_courses("NOTACOURSE"), [])

    def test_parse_amauoed_catalog_supports_reversed_slug_codes(self):
        catalog_html = """
        <div class="card mb-2">
          <a href="https://amauoed.com/courses/cs/application-life-cycle-management-6302-cs">
            <div class="card-header">
              <div class="card-title">Application Life Cycle Management</div>
            </div>
          </a>
        </div>
        <div class="card mb-2">
          <a href="/courses/it/ias-6205a-it">
            <div class="card-header">
              <div class="card-title">Information Assurance and Security 1</div>
            </div>
          </a>
        </div>
        <div class="card mb-2">
          <a href="/courses/math/data-analysis-6200-math">
            <div class="card-header">
              <div class="card-title">Data Analysis</div>
              <div class="card-subtitle">MATH-6200</div>
            </div>
          </a>
        </div>
        """
        parsed = refresh.parse_amauoed_catalog(catalog_html)
        self.assertEqual([item["code"] for item in parsed], ["CS6302", "IT6205A", "MATH6200"])
        self.assertEqual(parsed[0]["title"], "Application Life Cycle Management")
        self.assertEqual(parsed[1]["url"], "https://amauoed.com/courses/it/ias-6205a-it")

    def test_crawl_amauoed_multipage_and_stops_on_duplicate_or_empty_page(self):
        def make_page(items):
            cards = "".join(
                f'<div class="card mb-2"><div class="card-body">'
                f'<div class="mb-2">{q}</div>'
                f'<ul><li>Wrong</li><li>{a} <span class="chip bg-success">Correct</span></li></ul>'
                f'</div></div>'
                for q, a in items
            )
            return f"<html><body>{cards}</body></html>".encode("utf-8")

        base_url = "https://amauoed.com/courses/cs/application-life-cycle-management-6302-cs"
        # Page 3 repeats page 1 (simulating ellipsis/out-of-range fallback); must stop at 2 pages crawled
        pages = {
            base_url: make_page([("Question 1", "Answer 1"), ("Question 2", "Answer 2")]),
            f"{base_url}?page=2": make_page([("Question 3", "Answer 3")]),
            f"{base_url}?page=3": make_page([("Question 1", "Answer 1"), ("Question 2", "Answer 2")]),
        }
        calls = []

        def fake_fetch(url):
            calls.append(url)
            return pages[url]

        catalog = [{"code": "CS6302", "title": "Application Life Cycle Management", "url": base_url}]
        stats = {}
        with patch.object(refresh, "fetch", side_effect=fake_fetch):
            result = refresh.crawl_amauoed(
                {"subjectCode": "CS6302", "subjectName": "Application Life Cycle Management"},
                catalog,
                stats=stats,
            )
        self.assertIsNotNone(result)
        source_url, questions = result
        self.assertEqual(source_url, base_url)
        self.assertEqual([q["question"] for q in questions], ["Question 1", "Question 2", "Question 3"])
        self.assertEqual(stats["pages_crawled"], 2)
        self.assertEqual(stats["total_questions"], 3)
        self.assertEqual(calls, [base_url, f"{base_url}?page=2", f"{base_url}?page=3"])

    def test_write_tier_migrate_legacy_flag_controls_legacy_study_guide_overwrite(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            legacy = {
                "subjectCode": "CS6207",
                "tier": "study_guide_legacy",
                "verified": None,
                "questions": [{"question": "Legacy Q", "answer": "Legacy A", "verified": True}],
            }
            path = directory / "CS6207.json"
            path.write_text(json.dumps(legacy), encoding="utf-8")

            new_rows = [{
                "question": "Fresh Q",
                "answer": "Fresh A",
                "choices": ["Fresh A", "Other"],
                "wrongAnswers": ["Other"],
                "verified": False,
                "confirmations": 1,
                "source": "study_guide",
                "evidenceType": "study_guide_candidate",
            }]
            # Default: must protect legacy tier
            self.assertIsNone(refresh.write_tier(
                directory,
                {"subjectCode": "CS6207", "subjectName": "Programming Languages with Compiler"},
                "Study Guide",
                "https://amauoed.com/courses/cs/programming-languages-with-compiler-6207-cs",
                "Course study guide",
                new_rows,
            ))
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["tier"], "study_guide_legacy")

            # Explicit migration: replaces legacy tier with unverified study_guide snapshot
            self.assertTrue(refresh.write_tier(
                directory,
                {"subjectCode": "CS6207", "subjectName": "Programming Languages with Compiler"},
                "Study Guide",
                "https://amauoed.com/courses/cs/programming-languages-with-compiler-6207-cs",
                "Course study guide",
                new_rows,
                allow_legacy_migration=True,
            ))
            migrated = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated["tier"], "study_guide")
            self.assertEqual(migrated["sourceName"], "Study Guide")
            self.assertNotIn("sourceUrl", migrated)
            self.assertFalse(migrated["verified"])
            self.assertEqual(migrated["totalQuestions"], 1)
            self.assertEqual(migrated["questions"][0]["question"], "Fresh Q")

    def test_main_scrapes_brand_new_catalog_course_without_primary_file_and_discovers_on_full_refresh(self):
        with tempfile.TemporaryDirectory() as temporary:
            data_dir = Path(temporary)
            am_dir = data_dir / "study-guides"
            archive_dir = data_dir / "archive"
            am_dir.mkdir(parents=True)
            archive_dir.mkdir(parents=True)

            # Primary course IT6200 exists, CS6302 does NOT exist in data/
            (data_dir / "IT6200.json").write_text(
                json.dumps({"subjectCode": "IT6200", "subjectName": "IT6200", "questions": []}),
                encoding="utf-8",
            )

            catalog_html = b"""
            <div class="card mb-2">
              <a href="/courses/cs/application-life-cycle-management-6302-cs">
                <div class="card-title">Application Life Cycle Management</div>
              </a>
            </div>
            """
            course_p1 = b"""
            <div class="card mb-2"><div class="card-body">
              <div class="mb-2">What is ALM?</div>
              <ul><li>Wrong</li><li>Application Lifecycle Management <span class="chip bg-success">Correct</span></li></ul>
            </div></div>
            """
            course_p2 = b"<html><body>No more cards</body></html>"

            def fake_fetch(url):
                if url == "https://amauoed.com/courses":
                    return catalog_html
                if url == "https://amauoed.com/courses/cs/application-life-cycle-management-6302-cs":
                    return course_p1
                if url == "https://amauoed.com/courses/cs/application-life-cycle-management-6302-cs?page=2":
                    return course_p2
                if "jennysonline.blogspot.com" in url:
                    return b'{"feed":{"entry":[]}}'
                raise AssertionError(f"Unexpected URL: {url}")

            with patch.object(refresh, "COURSE_DIR", data_dir), \
                 patch.object(refresh, "AM_SOURCE_DIR", am_dir), \
                 patch.object(refresh, "ARCHIVE_SOURCE_DIR", archive_dir), \
                 patch.object(refresh, "fetch", side_effect=fake_fetch):
                # load_courses("CS6302") still returns [] without data/CS6302.json
                self.assertEqual(refresh.load_courses("CS6302"), [])

                # main() with --course-code CS6302 falls back to catalog and creates data/study-guides/CS6302.json
                with patch.object(sys, "argv", ["refresh_study_guides.py", "--course-code", "CS6302"]):
                    exit_code = refresh.main()
                self.assertEqual(exit_code, 0)
                self.assertFalse((data_dir / "CS6302.json").exists())
                cs6302_path = am_dir / "CS6302.json"
                self.assertTrue(cs6302_path.exists())
                cs6302_data = json.loads(cs6302_path.read_text(encoding="utf-8"))
                self.assertEqual(cs6302_data["subjectCode"], "CS6302")
                self.assertEqual(cs6302_data["subjectName"], "Application Life Cycle Management")
                self.assertEqual(cs6302_data["tier"], "study_guide")
                self.assertEqual(cs6302_data["sourceName"], "Study Guide")
                self.assertNotIn("sourceUrl", cs6302_data)
                self.assertFalse(cs6302_data["verified"])
                self.assertEqual(cs6302_data["totalQuestions"], 1)

                # Monthly full refresh (subject_code is None) discovers data/study-guides/CS6302.json without duplicating IT6200
                discovered = refresh.load_courses(None)
                self.assertEqual([c["subjectCode"] for c in discovered], ["IT6200", "CS6302"])

                # Unknown code absent from both data/*.json and AMAUOED catalog exits 1
                with patch.object(sys, "argv", ["refresh_study_guides.py", "--course-code", "NOTACOURSE"]):
                    self.assertEqual(refresh.main(), 1)


if __name__ == "__main__":
    unittest.main()
