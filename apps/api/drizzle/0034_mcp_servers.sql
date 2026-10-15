-- 0034_mcp_servers.sql
--
-- Registry of external MCP servers a workspace has connected.
--
-- LayerFlow already *serves* MCP (apps/api/src/mcp/server.ts) and the Go CLI
-- can already *consume* MCP (terminal/internal/mcp/client.go). Neither was
-- reachable from the product: there was no way to add a server, list its
-- tools, or call one from the browser. The /integrations/mcp page only printed
-- a config snippet and a hand-written list of LayerFlow's own four tools.
--
-- Headers and environment hold bearer tokens for third-party servers. They are
-- stored as ciphertext, same as provider keys, because a leaked MCP header is
-- a leaked credential for whatever service sits behind it.

CREATE TABLE IF NOT EXISTS mcp_servers (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id       TEXT        NOT NULL,

  -- Display name and the key tools are namespaced by. Unique per workspace so
  -- two servers cannot both answer to "github" and leave the caller guessing
  -- which one answered.
  name          TEXT        NOT NULL,

  -- http  → MCP streamable HTTP, one endpoint (most servers today)
  -- sse   → legacy HTTP+SSE pair
  -- stdio → a child process on the server; only reachable when the API and
  --         the process share a machine, which is why it is opt-in per server.
  transport     TEXT        NOT NULL DEFAULT 'http'
                CHECK (transport IN ('http', 'sse', 'stdio')),

  url           TEXT,
  command       TEXT,
  args          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  env           TEXT,
  headers       TEXT,

  enabled       BOOLEAN     NOT NULL DEFAULT TRUE,

  -- Last successful handshake, and why the last one failed. A server that
  -- broke an hour ago should not look healthy just because it has tools
  -- cached from last week.
  last_ok_at    TIMESTAMPTZ,
  last_error    TEXT,
  tool_count    INTEGER     NOT NULL DEFAULT 0,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT mcp_servers_http_needs_url
    CHECK (transport <> 'http' OR url IS NOT NULL),
  CONSTRAINT mcp_servers_sse_needs_url
    CHECK (transport <> 'sse' OR url IS NOT NULL),
  CONSTRAINT mcp_servers_stdio_needs_command
    CHECK (transport <> 'stdio' OR command IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_servers_workspace_name_idx
  ON mcp_servers (workspace_id, name);

CREATE INDEX IF NOT EXISTS mcp_servers_workspace_idx
  ON mcp_servers (workspace_id, created_at DESC);
