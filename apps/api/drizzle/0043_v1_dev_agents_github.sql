-- 0043_v1_dev_agents_github.sql
--
-- V1 developer agents (PRODUCT-V1 §5.4) and read-only GitHub (§2, P1).
--
-- github_integrations: one fine-grained, read-only personal access token per
-- workspace, AES-256-GCM encrypted with the provider-key KEK. The plaintext is
-- never stored and never returned by the API.
--
-- projects.github_repo / default_branch: the one repository ("owner/name") a
-- project's cloud agents may read. Agents never name a repository themselves.
--
-- ai_agents.monitor_urls: the URLs a Website Monitor may check.
-- agent_website_snapshots: one row per check (status, timing, body hash), so
-- the next check can report "changed" and the report can show uptime.
--
-- Agents that still carry a retired template id (job_finder, ...) are left as
-- they are: the worker runs them as a general assistant.

CREATE TABLE IF NOT EXISTS github_integrations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  token_ciphertext TEXT NOT NULL,
  token_hint TEXT NOT NULL,
  login TEXT NOT NULL,
  permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
  tested_repo TEXT,
  token_expires_at TIMESTAMPTZ,
  last_validated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS github_integrations_workspace_uq ON github_integrations (workspace_id);
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN IF NOT EXISTS github_repo TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_branch TEXT;
--> statement-breakpoint
ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS monitor_urls TEXT[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS agent_website_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES ai_agents (id) ON DELETE CASCADE,
  run_id TEXT REFERENCES ai_agent_runs (id) ON DELETE SET NULL,
  url TEXT NOT NULL,
  status_code INTEGER,
  up BOOLEAN NOT NULL,
  response_ms INTEGER,
  content_hash TEXT,
  bytes INTEGER,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agent_website_snapshots_agent_url_idx ON agent_website_snapshots (agent_id, url, created_at);
--> statement-breakpoint
-- Scheduler hardening: a unique occurrence key per scheduled fire, one bounded
-- retry (attempt), dead-letter marking, and exactly-once claims for the in-app
-- notification and the chat-thread post. Finished runs are marked as already
-- notified/posted so nothing is re-sent after the deploy.
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS occurrence_key TEXT;
--> statement-breakpoint
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS dead_lettered_at TIMESTAMPTZ;
--> statement-breakpoint
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
--> statement-breakpoint
ALTER TABLE ai_agent_runs ADD COLUMN IF NOT EXISTS chat_posted_at TIMESTAMPTZ;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_runs_occurrence_key_uq ON ai_agent_runs (occurrence_key) WHERE occurrence_key IS NOT NULL;
--> statement-breakpoint
UPDATE ai_agent_runs SET notified_at = COALESCE(completed_at, now()), chat_posted_at = COALESCE(completed_at, now()) WHERE status NOT IN ('queued', 'running');
