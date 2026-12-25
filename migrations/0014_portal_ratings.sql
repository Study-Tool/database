-- Migration 0014: Privacy-safe aggregate-only portal site ratings (#12) and per-course usefulness ratings (#13)
-- Zero PII, zero individual submission rows, and zero persistent user identifiers.

CREATE TABLE IF NOT EXISTS portal_site_ratings (
  bucket TEXT PRIMARY KEY,
  rating_count INTEGER NOT NULL DEFAULT 0,
  rating_sum INTEGER NOT NULL DEFAULT 0,
  star_1 INTEGER NOT NULL DEFAULT 0,
  star_2 INTEGER NOT NULL DEFAULT 0,
  star_3 INTEGER NOT NULL DEFAULT 0,
  star_4 INTEGER NOT NULL DEFAULT 0,
  star_5 INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS portal_course_usefulness (
  subject_code TEXT PRIMARY KEY,
  useful_yes INTEGER NOT NULL DEFAULT 0,
  useful_no INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
