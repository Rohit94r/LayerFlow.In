-- 0035_agent_clarifications.sql
--
-- An agent that is missing information now stops and asks, instead of guessing
-- and reporting success.
--
-- The failure this fixes is quiet and expensive. A freelance agent with no
-- skills, rates or target locations in its brief produced three plausible
-- roles and a summary saying "insufficient information about the
-- freelancer's skills" — and the run still reported `succeeded`, and the
-- email said "Completed". Nothing errored. The model wrote a sentence about
-- its own limitations into its output and carried on, because there was no way
-- for it to do anything else: no tool for asking, no state for waiting.
--
-- This is deliberately the same shape as the approval gate — a blocking,
-- human-resolving state that pauses the run and resumes it on a decision.
-- Reusing that mental model is the point: an operator who has seen one
-- understands the other immediately.

CREATE TABLE IF NOT EXISTS agent_clarifications (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  agent_id      TEXT        NOT NULL REFERENCES ai_agents (id) ON DELETE CASCADE,
  run_id        TEXT        NOT NULL REFERENCES ai_agent_runs (id) ON DELETE CASCADE,

  -- Why the agent is blocked, in its own words. Shown above the questions,
  -- because "what do you need?" is much less useful when you also know "what
  -- were you trying to do?".
  reason        TEXT        NOT NULL,

  -- [{ id, question, hint?, example? }]
  questions     JSONB       NOT NULL DEFAULT '[]'::jsonb,

  -- pending   → blocking, the run is waiting on a human
  -- answered  → a human replied and the run resumed
  -- cancelled → the run was abandoned
  status        TEXT        NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'answered', 'cancelled')),

  -- [{ id, answer }]
  answers       JSONB       NOT NULL DEFAULT '[]'::jsonb,

  -- One pending clarification per run, enforced by the partial unique index
  -- below rather than here: Postgres has no partial UNIQUE *constraint*, only
  -- partial unique indexes.

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  answered_at   TIMESTAMPTZ
);

-- The dashboard reads "what is blocked right now" for a workspace.
CREATE INDEX IF NOT EXISTS agent_clarifications_workspace_status_idx
  ON agent_clarifications (workspace_id, status, created_at DESC);

-- Resuming a run looks the clarification up by run id.
CREATE INDEX IF NOT EXISTS agent_clarifications_run_idx
  ON agent_clarifications (run_id);

-- One *pending* clarification per run. A retried tool call must not open a
-- second blocking prompt for a run that is already blocked and waiting, or the
-- operator ends up answering the same question twice.
CREATE UNIQUE INDEX IF NOT EXISTS agent_clarifications_one_pending_per_run
  ON agent_clarifications (run_id)
  WHERE status = 'pending';
