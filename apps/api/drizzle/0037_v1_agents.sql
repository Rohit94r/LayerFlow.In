-- 0037_v1_agents.sql
--
-- V1 cloud agents and jobs reliability (D8).
--
-- 1. Run bookkeeping on ai_agent_runs:
--      heartbeat_at         touched by the worker between steps. The stale-run
--                           reaper fails a `running` run whose heartbeat stopped
--                           (worker killed mid-run), so it cannot block its agent
--                           or its workspace's concurrency slots forever.
--      cancel_requested_at  set by POST /api/agents/:id/runs/:runId/cancel. The
--                           worker checks it between steps and stops.
--      email_sent_at        claimed before the summary email goes out, so a run
--                           emails once, not once per attempt.
--
-- 2. Foreign keys that schema/jobs.ts declares but 0024-0031 never created, so
--    deleting a workspace or a job left orphans. Orphans are removed first so
--    the constraints can be added: a child row whose job is gone is unreachable
--    through every read path. An agent run that points at a missing job keeps
--    its row (it is the user's history) and loses only the dangling link.

ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMPTZ;

-- The claim counts a workspace's running runs on every dispatch.
CREATE INDEX IF NOT EXISTS ai_agent_runs_workspace_status_idx ON ai_agent_runs (workspace_id, status);

-- Orphans, parents first so their children are caught by the next statements.
DELETE FROM jobs j WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = j.workspace_id);
DELETE FROM job_agents t
  WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id)
     OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = t.workspace_id);
DELETE FROM job_dependencies t WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id);
DELETE FROM job_blackboard t WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id);
DELETE FROM job_handoffs t
  WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id)
     OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = t.workspace_id);
DELETE FROM job_transitions t WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id);
UPDATE ai_agent_runs r SET job_id = NULL
  WHERE r.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = r.job_id);
UPDATE ai_agent_runs r SET job_agent_id = NULL
  WHERE r.job_agent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM job_agents a WHERE a.id = r.job_agent_id);

DO $$ BEGIN
  ALTER TABLE jobs ADD CONSTRAINT jobs_workspace_id_workspaces_id_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_agents ADD CONSTRAINT job_agents_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_agents ADD CONSTRAINT job_agents_workspace_id_workspaces_id_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_dependencies ADD CONSTRAINT job_dependencies_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_blackboard ADD CONSTRAINT job_blackboard_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_handoffs ADD CONSTRAINT job_handoffs_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_handoffs ADD CONSTRAINT job_handoffs_workspace_id_workspaces_id_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE job_transitions ADD CONSTRAINT job_transitions_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE ai_agent_runs ADD CONSTRAINT ai_agent_runs_job_id_jobs_id_fk
    FOREIGN KEY (job_id) REFERENCES jobs (id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE ai_agent_runs ADD CONSTRAINT ai_agent_runs_job_agent_id_job_agents_id_fk
    FOREIGN KEY (job_agent_id) REFERENCES job_agents (id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
