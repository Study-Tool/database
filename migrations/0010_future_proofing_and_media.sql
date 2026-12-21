-- Migration 0010: Future-proofing safety net (daily D1 write circuit breaker),
-- pinned discussions, moderation review archiving, and pre-moderated forum media (D1-only, never GitHub).

ALTER TABLE community_comments ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE community_comments ADD COLUMN reviewed_at TEXT;
ALTER TABLE community_comments ADD COLUMN media_type TEXT NOT NULL DEFAULT '';
ALTER TABLE community_comments ADD COLUMN media_url TEXT NOT NULL DEFAULT '';
ALTER TABLE community_comments ADD COLUMN media_id TEXT NOT NULL DEFAULT '';
ALTER TABLE community_comments ADD COLUMN media_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE community_comments ADD COLUMN media_alt TEXT NOT NULL DEFAULT '';
ALTER TABLE community_comments ADD COLUMN media_width INTEGER NOT NULL DEFAULT 0;
ALTER TABLE community_comments ADD COLUMN media_height INTEGER NOT NULL DEFAULT 0;

ALTER TABLE course_requests ADD COLUMN reviewed_at TEXT;

CREATE TABLE IF NOT EXISTS community_media (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  data_base64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_media_status_created
  ON community_media (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_media_created
  ON community_media (created_at);

CREATE INDEX IF NOT EXISTS idx_community_media_comment
  ON community_media (comment_id);

CREATE TABLE IF NOT EXISTS relay_daily_counters (
  day TEXT PRIMARY KEY,
  writes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_comments_pinned
  ON community_comments (subject_code, is_pinned DESC, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_comments_mod_pending
  ON community_comments (status, media_status, reviewed_at, created_at DESC);
