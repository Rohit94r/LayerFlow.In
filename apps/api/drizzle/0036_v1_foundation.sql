-- 0036_v1_foundation.sql
--
-- V1 shared project context: agents and their runs can belong to a project, so
-- chat, the `lf` CLI and cloud agents all read the same project history
-- (GET /api/projects/:id/context). Nullable: existing agents stay
-- workspace-wide. Deleting a project detaches its agents rather than deleting
-- them.

ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ai_agents_project_id_idx ON ai_agents (project_id);
CREATE INDEX IF NOT EXISTS ai_agent_runs_project_id_idx ON ai_agent_runs (project_id);
