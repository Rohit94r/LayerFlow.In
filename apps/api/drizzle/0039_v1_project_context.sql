-- 0039_v1_project_context.sql
--
-- V1 shared project context (GET /api/projects/:id/context). Web chat, the
-- `lf` CLI and cloud agents all read the same project: its brief, its chats
-- (web and CLI), its agent runs and its spend.
--
-- 1. projects.brief — the requirements / notes every surface injects first.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS brief TEXT;

-- 2. Where a chat happened. `source` already means new|rescue, so the surface
--    gets its own column: 'web' (default) or 'cli' (materialized from sync ops).
ALTER TABLE ai_chat_sessions ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'web';

-- 3. The CLI session id, so replayed sync ops upsert the same chat row instead
--    of duplicating it. A plain unique index: NULLs (every web row) never
--    collide. Synced messages need no column: their row id is derived from
--    (chat session id, CLI message id), see routes/sync/materialize.ts.
ALTER TABLE ai_chat_sessions ADD COLUMN IF NOT EXISTS external_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_sessions_workspace_external_uq
  ON ai_chat_sessions (workspace_id, external_id);

-- 4. ai_chat_sessions.project_id existed without a foreign key and was never
--    written. Null out anything that does not point at a project in the same
--    workspace before adding the constraint, so the ALTER cannot fail.
UPDATE ai_chat_sessions s
   SET project_id = NULL
 WHERE s.project_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM projects p
      WHERE p.id = s.project_id AND p.workspace_id = s.workspace_id
   );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_chat_sessions_project_id_projects_id_fk'
  ) THEN
    ALTER TABLE ai_chat_sessions
      ADD CONSTRAINT ai_chat_sessions_project_id_projects_id_fk
      FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
  END IF;
END $$;

-- The project page lists a project's chats inside one workspace.
CREATE INDEX IF NOT EXISTS ai_chat_sessions_workspace_project_idx
  ON ai_chat_sessions (workspace_id, project_id);
