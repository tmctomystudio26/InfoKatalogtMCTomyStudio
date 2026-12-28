-- Manifestudio Temp Mail (myrantau.my.id) — Cloudflare D1 Schema
-- Separate database binding: TEMPMAIL_DB (isolated from STORE_ACCESS_KV)
-- Retention: 14 days (1209600 seconds), cleaned automatically via Cron Trigger

CREATE TABLE IF NOT EXISTS tm_inboxes (
  address TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tm_inboxes_expires_at
  ON tm_inboxes (expires_at);

CREATE TABLE IF NOT EXISTS tm_messages (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  from_addr TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  html_body_safe TEXT NOT NULL DEFAULT '',
  otp_code TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tm_messages_address_received
  ON tm_messages (address, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_tm_messages_expires_at
  ON tm_messages (expires_at);

CREATE TABLE IF NOT EXISTS tm_rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tm_rate_limits_expires_at
  ON tm_rate_limits (expires_at);
