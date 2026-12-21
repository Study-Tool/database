-- Migration 0013: Private file & screenshot attachments for Contact Maintainer tickets (D1-only, auto-purged after 30 days or on ticket close/delete)

CREATE TABLE IF NOT EXISTS maintainer_ticket_files (
  id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  reply_id TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 1,
  data_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_maintainer_ticket_files_ticket
  ON maintainer_ticket_files (ticket_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_maintainer_ticket_files_created
  ON maintainer_ticket_files (created_at);
