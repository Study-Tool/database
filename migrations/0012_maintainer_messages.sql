-- Migration 0012: Private "Contact Maintainer" two-way support tickets (visible only to ticket holder via secret token + /mod console)

CREATE TABLE IF NOT EXISTS maintainer_messages (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  sender_label TEXT NOT NULL DEFAULT '',
  contact_hint TEXT NOT NULL DEFAULT '',
  page_path TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  guest_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread',
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_sender TEXT NOT NULL DEFAULT 'user',
  last_message_at TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_maintainer_messages_status_created
  ON maintainer_messages (status, last_message_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS maintainer_ticket_replies (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  sender_role TEXT NOT NULL DEFAULT 'user',
  sender_label TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_maintainer_ticket_replies_ticket
  ON maintainer_ticket_replies (ticket_id, created_at ASC);
