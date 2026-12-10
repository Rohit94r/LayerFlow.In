-- 0046_telemetry.sql
--
-- Admin analytics: anonymous installer pings and a deduplicated bug log.
CREATE TABLE IF NOT EXISTS install_events (
  id TEXT PRIMARY KEY,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'sh',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS install_events_created_idx ON install_events (created_at);

CREATE TABLE IF NOT EXISTS bug_reports (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT,
  url TEXT,
  version TEXT,
  user_agent TEXT,
  user_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS bug_reports_fingerprint_uq ON bug_reports (fingerprint);
CREATE INDEX IF NOT EXISTS bug_reports_status_seen_idx ON bug_reports (status, last_seen_at);
