-- Migration: Guest community comments (nested per-subject threads), course/answer requests, upvotes, and moderation flags.
-- Forward-compatible: every table includes nullable user_id for future account claiming without schema rewrites.

CREATE TABLE IF NOT EXISTS community_comments (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL,
  parent_id TEXT,
  root_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  guest_hash TEXT NOT NULL,
  guest_nickname TEXT NOT NULL,
  user_id TEXT,
  upvotes INTEGER NOT NULL DEFAULT 0,
  flag_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_comments_subject_feed
  ON community_comments (subject_code, status, upvotes DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_comments_subject_newest
  ON community_comments (subject_code, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_comments_guest
  ON community_comments (guest_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_comments_root
  ON community_comments (subject_code, root_id, created_at ASC);

CREATE TABLE IF NOT EXISTS community_comment_votes (
  comment_id TEXT NOT NULL,
  voter_hash TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (comment_id, voter_hash)
);

CREATE TABLE IF NOT EXISTS course_requests (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL,
  subject_title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  guest_hash TEXT NOT NULL,
  guest_nickname TEXT NOT NULL,
  user_id TEXT,
  upvotes INTEGER NOT NULL DEFAULT 0,
  flag_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_course_requests_unique_active_code
  ON course_requests (subject_code)
  WHERE status IN ('open', 'fulfilled');

CREATE INDEX IF NOT EXISTS idx_course_requests_feed
  ON course_requests (status, upvotes DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS course_request_votes (
  request_id TEXT NOT NULL,
  voter_hash TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, voter_hash)
);

CREATE TABLE IF NOT EXISTS community_flags (
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reporter_hash TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'spam',
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id, reporter_hash)
);
