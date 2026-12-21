-- Migration 0011: Forum thread hierarchy (optional root thread title & topic flair for megathreads and structured posts)

ALTER TABLE community_comments ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE community_comments ADD COLUMN flair TEXT NOT NULL DEFAULT '';
