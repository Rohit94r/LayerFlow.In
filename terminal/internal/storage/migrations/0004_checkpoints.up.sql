-- 0004_checkpoints.sql — file checkpoints for lf undo.
--
-- file_snapshots (from 0001) keeps one row per approved write: the file's
-- content before the write (or existed = 0 when the agent created it), the
-- run that wrote it, and a hash of what was written so undo can tell whether
-- the user changed the file since.

ALTER TABLE file_snapshots ADD COLUMN run_id TEXT NOT NULL DEFAULT '';
ALTER TABLE file_snapshots ADD COLUMN existed INTEGER NOT NULL DEFAULT 1;
ALTER TABLE file_snapshots ADD COLUMN post_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE file_snapshots ADD COLUMN reverted_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_snapshots_session_run ON file_snapshots(session_id, run_id);
