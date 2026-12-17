-- Migration: Consolidate runtime-created D1 tables and add triage cursor tracking

CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anon_id TEXT NOT NULL,
  version TEXT NOT NULL,
  event TEXT NOT NULL,
  session_quizzes_solved INTEGER DEFAULT 0,
  fast_mode_enabled INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_created_at
  ON telemetry_events (created_at);

CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS remote_config_overrides (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS course_reviewability_reports (
  installation_hash TEXT NOT NULL,
  subject_code TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (installation_hash, subject_code)
);

CREATE INDEX IF NOT EXISTS idx_course_reviewability_subject_reported
  ON course_reviewability_reports (subject_code, reported_at);

CREATE TABLE IF NOT EXISTS study_guide_refresh_requests (
  installation_hash TEXT NOT NULL,
  subject_code TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  issue_number INTEGER,
  PRIMARY KEY (installation_hash, subject_code)
);

CREATE INDEX IF NOT EXISTS idx_study_guide_refresh_requested_at
  ON study_guide_refresh_requests (subject_code, requested_at);

CREATE TABLE IF NOT EXISTS community_submission_dedupe (
  contribution_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_submission_dedupe_created_at
  ON community_submission_dedupe (created_at);

CREATE TABLE IF NOT EXISTS reported_unknown_signatures (
  signature TEXT PRIMARY KEY,
  subject_code TEXT,
  reported_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_reported_unknown_signatures_reported_at
  ON reported_unknown_signatures (reported_at);

CREATE TABLE IF NOT EXISTS reported_quiz_anomalies (
  signature TEXT PRIMARY KEY,
  anomaly_type TEXT NOT NULL,
  subject_code TEXT NOT NULL,
  activity_title TEXT,
  question_raw TEXT NOT NULL,
  dom_type TEXT,
  submitted_answer TEXT,
  mark_scored REAL,
  max_mark REAL,
  db_candidate TEXT,
  client_version TEXT,
  contributor_id TEXT,
  reported_at TEXT
);

CREATE TABLE IF NOT EXISTS triage_cursors (
  kind TEXT PRIMARY KEY,
  cursor_text TEXT,
  cursor_int INTEGER,
  updated_at INTEGER NOT NULL
);
