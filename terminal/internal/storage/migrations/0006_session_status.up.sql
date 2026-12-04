-- 0006_session_status.sql — the last run's status on each session:
-- running, awaiting_approval, completed, failed, cancelled or blocked
-- ('' for sessions that have not run since this column was added).

ALTER TABLE sessions ADD COLUMN status TEXT NOT NULL DEFAULT '';
