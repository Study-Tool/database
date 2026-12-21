-- Migration 0007: Pre-aggregated monthly portal pageviews and ephemeral 15-minute dedupe keys

CREATE TABLE IF NOT EXISTS portal_monthly_stats (
  month TEXT NOT NULL,
  metric_type TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (month, metric_type, metric_key)
);

CREATE TABLE IF NOT EXISTS portal_view_dedupe (
  dedupe_key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_portal_view_dedupe_expires_at
  ON portal_view_dedupe (expires_at);
