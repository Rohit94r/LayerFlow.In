-- 0033_terminal_patches.sql
--
-- Durable storage for AI-generated patches from the web Virtual Terminal.
--
-- Why this table exists: a generated patch used to live only in the browser's
-- React state. That works fine at a desk and fails the moment the use case
-- actually calls for it — a phone screen locks, the OS kills the tab, the
-- battery dies, and an hour of paid model output is gone with no trace. The
-- user's own scenario is "travelling without a laptop", where losing the tab
-- is the expected case, not the edge case.
--
-- Once a patch is a row it can be listed, retried, renamed, downloaded, and
-- applied later from any device — which is what makes "generate now, apply
-- when I get home" a real workflow instead of a download button.
--
-- The diff is stored as text, not as a file: it is a review artifact that a
-- human must approve before it touches a repository, and keeping it in the
-- database means it is queryable, listable and auditable without a storage
-- bucket and without a file that outlives the decision about it.

CREATE TABLE IF NOT EXISTS terminal_patches (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id        TEXT        NOT NULL,

  -- What was asked for, and what came back. Both kept: the instruction is what
  -- you re-run with different context, the summary is what you read in a list.
  title          TEXT        NOT NULL,
  instruction    TEXT        NOT NULL,
  patch          TEXT        NOT NULL,
  summary        TEXT        NOT NULL DEFAULT '',

  -- Cost attribution, so a patch is as auditable as any other model call.
  provider       TEXT        NOT NULL,
  model          TEXT        NOT NULL,
  cost_micro     BIGINT      NOT NULL DEFAULT 0,
  tokens_in      INTEGER     NOT NULL DEFAULT 0,
  tokens_out     INTEGER     NOT NULL DEFAULT 0,
  latency_ms     INTEGER     NOT NULL DEFAULT 0,

  -- Why the diff may not be safe to apply, if it is not. Null = looks like a
  -- real unified diff. Set at creation so a bad generation is visibly bad in
  -- the list rather than only when someone tries to use it.
  looks_valid    BOOLEAN     NOT NULL DEFAULT FALSE,

  -- ready    → generated, reviewed or not, not yet sent anywhere
  -- applied   → a device committed it
  -- failed    → the apply attempt errored; the patch is still here
  -- discarded → deliberately dropped by the user
  state         TEXT        NOT NULL DEFAULT 'ready'
                CHECK (state IN ('ready', 'applied', 'failed', 'discarded')),

  -- Delivery. Filled in at apply time so the list can show where a patch went.
  device_id      TEXT,
  repo_path      TEXT,
  branch         TEXT,
  commit_message TEXT,
  command_id     TEXT REFERENCES device_commands (id) ON DELETE SET NULL,
  error_message  TEXT,
  applied_at     TIMESTAMPTZ,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The list is always "this workspace's patches, newest first"; the state filter
-- is applied after that by the service, so this composite index is the one
-- every list read uses.
CREATE INDEX IF NOT EXISTS terminal_patches_workspace_created_idx
  ON terminal_patches (workspace_id, created_at DESC);

-- The "waiting for me" inbox: ready patches only, newest first.
CREATE INDEX IF NOT EXISTS terminal_patches_workspace_state_idx
  ON terminal_patches (workspace_id, state, created_at DESC);
