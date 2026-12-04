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
