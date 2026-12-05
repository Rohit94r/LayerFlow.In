-- 0007_task_events.sql — task events waiting to be sent to LayerFlow.
--
-- `lf task accept` reports progress (status, files, tests, cost) to the task
-- API. Events are written here first and deleted once the server has them,
-- so a dropped connection loses nothing: the next run, or `lf task sync`,
-- sends them. (task_id, idempotency_key) mirrors the server's uniqueness, so
-- a replay is harmless.

CREATE TABLE IF NOT EXISTS task_events_outbox (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id         TEXT    NOT NULL,
    idempotency_key TEXT    NOT NULL,
    body            TEXT    NOT NULL,
    created_at      INTEGER NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT    NOT NULL DEFAULT '',
    UNIQUE (task_id, idempotency_key)
);
