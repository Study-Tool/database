CREATE INDEX IF NOT EXISTS idx_contributor_keys_community_pool
  ON contributor_gemini_keys(revoked_at, paused_by_owner, mode, in_flight_count, daily_community_count, last_activity_at);

CREATE INDEX IF NOT EXISTS idx_contributor_keys_owner_active
  ON contributor_gemini_keys(owner_hash, revoked_at);
