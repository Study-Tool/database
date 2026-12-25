-- Read-path indexes so public feeds never full-scan community tables.
-- Recent-activity feed: WHERE status = 'active' ORDER BY created_at DESC LIMIT n
CREATE INDEX IF NOT EXISTS idx_community_comments_status_created
  ON community_comments (status, created_at DESC);
