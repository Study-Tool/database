ALTER TABLE contributor_gemini_keys ADD COLUMN provider TEXT NOT NULL DEFAULT 'gemini';
ALTER TABLE contributor_gemini_keys ADD COLUMN model_hint TEXT;
ALTER TABLE contributor_gemini_keys ADD COLUMN base_url TEXT;
ALTER TABLE contributor_gemini_keys ADD COLUMN paused_by_owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contributor_gemini_keys ADD COLUMN cooldown_until TEXT;

CREATE INDEX IF NOT EXISTS idx_contributor_keys_provider_pool
  ON contributor_gemini_keys(provider, mode, revoked_at, paused_by_owner, cooldown_until, last_activity_at);
