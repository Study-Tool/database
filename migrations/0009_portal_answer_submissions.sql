-- Migration 0009: Portal Answer Submissions ("Inbox Zero" D1 storage for Ctrl+S parsed HTML, text, DOCX, WebP images, and PDFs)
-- Binary attachment chunks in portal_submission_files are auto-purged upon merge/rejection and after 30 days by scheduled cleanup.

CREATE TABLE IF NOT EXISTS portal_answer_submissions (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL,
  subject_title TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'college',
  format TEXT NOT NULL,
  parsed_qa_json TEXT NOT NULL DEFAULT '[]',
  raw_text TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  question_count INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  attachment_bytes INTEGER NOT NULL DEFAULT 0,
  guest_hash TEXT NOT NULL,
  guest_nickname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  review_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_portal_submissions_status_created
  ON portal_answer_submissions (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_portal_submissions_subject_created
  ON portal_answer_submissions (subject_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_portal_submissions_guest
  ON portal_answer_submissions (guest_hash, created_at ASC);

CREATE TABLE IF NOT EXISTS portal_submission_files (
  id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 1,
  data_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_portal_submission_files_sub
  ON portal_submission_files (submission_id, id, chunk_index);

CREATE INDEX IF NOT EXISTS idx_portal_submission_files_created
  ON portal_submission_files (created_at);
