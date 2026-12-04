-- 0042_v1_tasks_context.sql
--
-- V1 chat ↔ terminal: project-scoped memory, the task model (web Plan mode →
-- `lf` CLI), project-centred activity, and commit-ordered sync cursors.

-- ── 1. Project-scoped memory ───────────────────────────────────────────────
-- memories.project_id: NULL = workspace-level memory (visible to every chat in
-- the workspace); set = visible only to that project's chats. The embeddings
-- table carries a copy so the vector search can filter without a join.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE memory_embeddings ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memories_workspace_project_idx ON memories (workspace_id, project_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_embeddings_workspace_project_idx ON memory_embeddings (workspace_id, project_id);
--> statement-breakpoint
-- Backfill from the old convention (meta.projectId), only when that project is
-- in the memory's own workspace. Anything else stays as it was.
UPDATE memories m
   SET project_id = m.meta ->> 'projectId'
  FROM projects p
 WHERE m.project_id IS NULL
   AND m.meta ->> 'projectId' IS NOT NULL
   AND p.id = m.meta ->> 'projectId'
   AND p.workspace_id = m.workspace_id;
--> statement-breakpoint
-- Memories extracted from (or saved in) a project chat belong to that project.
UPDATE memories m
   SET project_id = s.project_id
  FROM ai_chat_sessions s
 WHERE m.project_id IS NULL
   AND m.source_type IN ('chat', 'session')
   AND m.source_id = s.id
   AND s.workspace_id = m.workspace_id
   AND s.project_id IS NOT NULL;
--> statement-breakpoint
UPDATE memory_embeddings e
   SET project_id = m.project_id
  FROM memories m
 WHERE e.memory_id = m.id
   AND m.project_id IS NOT NULL
   AND e.project_id IS DISTINCT FROM m.project_id;
--> statement-breakpoint
-- ── 2. Tasks: web Plan mode → `lf` CLI (packages/contracts/src/task.ts) ──────
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  requirements TEXT NOT NULL DEFAULT '',
  proposed_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  acceptance_tests JSONB NOT NULL DEFAULT '[]'::jsonb,
  base_branch TEXT,
  base_revision TEXT,
  budget_micro BIGINT,
  status TEXT NOT NULL DEFAULT 'draft',
  version INTEGER NOT NULL DEFAULT 1,
  source_chat_session_id TEXT REFERENCES ai_chat_sessions (id) ON DELETE SET NULL,
  device_id TEXT,
  files_changed JSONB NOT NULL DEFAULT '[]'::jsonb,
  test_summary JSONB,
  cost_micro BIGINT NOT NULL DEFAULT 0,
  last_cursor BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tasks_status_check CHECK (status IN (
    'draft', 'offered', 'accepted', 'in_progress', 'awaiting_approval',
    'blocked', 'completed', 'failed', 'cancelled'
  )),
  CONSTRAINT tasks_version_check CHECK (version >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_workspace_project_idx ON tasks (workspace_id, project_id, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks (project_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  cursor BIGINT NOT NULL,
  actor TEXT NOT NULL,
  device_id TEXT,
  type TEXT NOT NULL,
  summary TEXT,
  data JSONB,
  status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT task_events_actor_check CHECK (actor IN ('user', 'device', 'agent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS task_events_task_idempotency_uq ON task_events (task_id, idempotency_key);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS task_events_project_cursor_uq ON task_events (project_id, cursor);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_events_task_cursor_idx ON task_events (task_id, cursor);
--> statement-breakpoint
-- One counter row per project; bumped under its row lock in the event's
-- transaction, so task-event cursors commit in order.
CREATE TABLE IF NOT EXISTS project_task_cursors (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  value BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- ── 3. jobs.project_id ──────────────────────────────────────────────────────
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS jobs_workspace_project_idx ON jobs (workspace_id, project_id);
--> statement-breakpoint
-- A job inherits the project of the chat session that owns it (same workspace only).
UPDATE jobs j
   SET project_id = s.project_id
  FROM ai_chat_sessions s
 WHERE j.project_id IS NULL
   AND s.job_id = j.id
   AND s.workspace_id = j.workspace_id
   AND s.project_id IS NOT NULL;
--> statement-breakpoint
UPDATE jobs j
   SET project_id = r.project_id
  FROM ai_agent_runs r
 WHERE j.project_id IS NULL
   AND r.job_id = j.id
   AND r.workspace_id = j.workspace_id
   AND r.project_id IS NOT NULL;
--> statement-breakpoint
-- ── 4. Project-centred activity ─────────────────────────────────────────────
ALTER TABLE activity_events ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS activity_events_workspace_project_created_idx
  ON activity_events (workspace_id, project_id, created_at);
--> statement-breakpoint
-- Older rows named their project in meta.projectId; keep only same-workspace ones.
UPDATE activity_events a
   SET project_id = a.meta ->> 'projectId'
  FROM projects p
 WHERE a.project_id IS NULL
   AND a.meta ->> 'projectId' IS NOT NULL
   AND p.id = a.meta ->> 'projectId'
   AND p.workspace_id = a.workspace_id;
--> statement-breakpoint
-- ── 5. Commit-ordered sync cursors ──────────────────────────────────────────
-- sync_operations.sequence came from one global bigserial: two concurrent
-- pushes could commit out of order and a pull between them skipped the op that
-- committed second with the smaller number. Sequences now come from a
-- per-workspace counter row bumped under its lock in the push transaction.
-- Existing values are kept (they are unique and increasing per workspace).
CREATE TABLE IF NOT EXISTS sync_sequence_counters (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
  value BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO sync_sequence_counters (workspace_id, value)
SELECT workspace_id, MAX(sequence) FROM sync_operations GROUP BY workspace_id
ON CONFLICT (workspace_id) DO UPDATE SET value = GREATEST(sync_sequence_counters.value, EXCLUDED.value);
--> statement-breakpoint
ALTER TABLE sync_operations ALTER COLUMN sequence DROP DEFAULT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS sync_operations_workspace_sequence_uq ON sync_operations (workspace_id, sequence);
