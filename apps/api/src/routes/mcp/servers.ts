import { Hono } from "hono";
import {
  callMcpToolRequestSchema,
  callMcpToolResponseSchema,
  createMcpServerRequestSchema,
  deleteMcpServerResponseSchema,
  listMcpServersResponseSchema,
  listMcpToolsResponseSchema,
  testMcpServerResponseSchema,
  updateMcpServerRequestSchema,
  upsertMcpServerResponseSchema,
  type ListMcpServersResponse,
  type ListMcpToolsResponse,
  type McpServer,
  type TestMcpServerResponse,
  type UpsertMcpServerResponse,
} from "@layerflow/contracts";
import { AppError } from "../../middleware/app-error";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import { rateLimit } from "../../middleware/rate-limit";
import type { McpServerRow } from "../../db/schema/mcp";
import { callTool, connect, listTools } from "../../services/mcp/client";
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServers,
  recordConnection,
  updateMcpServer,
  type CreateMcpServerInput,
  type UpdateMcpServerInput,
} from "../../services/mcp/registry";
import type { AppEnv } from "../../types";

/**
 * LayerFlow as an MCP *client* — connected third-party servers.
 *
 * Mounted at /api/v1/mcp, deliberately separate from /api/mcp, which is
 * LayerFlow's own MCP server. Overlapping mounts would make "which one answers
 * /mcp/servers" a question nobody could answer from the code.
 *
 * Distinct auth from the server side: this is session-authenticated and
 * workspace-scoped, because it acts on a user's behalf within their own
 * workspace. The /api/mcp server takes a Bearer platform key instead.
 */

/**
 * A key/value list is how people paste credentials; JSON is how they arrive.
 *
 * Blank keys are dropped rather than rejected because a textarea reliably
 * collects one after a paste, and failing the whole form over an empty row is
 * a worse experience than ignoring it.
 */
function pairsToRecord(
  pairs: Array<{ key: string; value: string }> | undefined,
): Record<string, string> | undefined {
  if (!pairs) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (key) out[key] = pair.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Shape a row for the wire.
 *
 * Note what is absent: `headers` and `env`. They are ciphertext at rest and
 * never leave the server — the client is told only whether a value exists.
 */
function toDto(row: McpServerRow): McpServer {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    url: row.url,
    command: row.command,
    args: row.args ?? [],
    enabled: row.enabled,
    hasHeaders: !!row.headers,
    hasEnv: !!row.env,
    lastOkAt: row.lastOkAt?.toISOString() ?? null,
    lastError: row.lastError,
    toolCount: row.toolCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Fetch a server or throw 404 — every route below needs this. */
async function mustGet(workspaceId: string, id: string): Promise<McpServerRow> {
  const row = await getMcpServer(workspaceId, id);
  if (!row) throw new AppError(404, "not_found", "MCP server not found");
  return row;
}

function assertEnabled(row: McpServerRow): void {
  if (!row.enabled) {
    throw new AppError(
      409,
      "mcp_disabled",
      `"${row.name}" is disabled. Enable it to use it.`,
    );
  }
}

export const mcpClientRouter = new Hono<AppEnv>();

mcpClientRouter.use(requireAuth);

/**
 * Rate limits are per-path and reflect cost.
 *
 * Listing and mutating the registry is cheap. Every tool call reaches a
 * third-party service that may itself be metered and billable, so the ceiling
 * sits low enough that a loop cannot spend someone's money unattended.
 */
mcpClientRouter.use(
  "/servers/:id/call",
  rateLimit({ requestsPerMinute: 30, scope: "mcp-servers", keyFn: (c) => String(c.get("userId")) }),
);
mcpClientRouter.use(
  "/servers/:id/tools",
  rateLimit({ requestsPerMinute: 20, scope: "mcp-tools", keyFn: (c) => String(c.get("userId")) }),
);
mcpClientRouter.use(
  "/servers/:id/test",
  rateLimit({ requestsPerMinute: 20, scope: "mcp-test", keyFn: (c) => String(c.get("userId")) }),
);

// GET /api/v1/mcp/servers
mcpClientRouter.get("/servers", async (c) => {
  const rows = await listMcpServers(c.get("workspaceId"));
  const response: ListMcpServersResponse = { servers: rows.map(toDto) };
  return c.json(response);
});

// POST /api/v1/mcp/servers
// Every route that changes a server or makes it act (test, call) is
// admin-only; members can list servers and tools.
mcpClientRouter.post("/servers", requireRole("admin"), async (c) => {
  const body = createMcpServerRequestSchema.parse(await c.req.json());
  const row = await createMcpServer(c.get("workspaceId"), c.get("userId"), {
    name: body.name,
    transport: body.transport,
    url: body.url,
    command: body.command,
    args: body.args,
    headers: pairsToRecord(body.headers),
    env: pairsToRecord(body.env),
    enabled: body.enabled,
  } satisfies CreateMcpServerInput);

  const response: UpsertMcpServerResponse = { server: toDto(row) };
  return c.json(response, 201);
});

// PATCH /api/v1/mcp/servers/:id
mcpClientRouter.patch("/servers/:id", requireRole("admin"), async (c) => {
  const body = updateMcpServerRequestSchema.parse(await c.req.json());
  const row = await updateMcpServer(c.get("workspaceId"), c.req.param("id"), {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.transport !== undefined ? { transport: body.transport } : {}),
    ...(body.url !== undefined ? { url: body.url } : {}),
    ...(body.command !== undefined ? { command: body.command } : {}),
    ...(body.args !== undefined ? { args: body.args } : {}),
    ...(body.headers !== undefined ? { headers: pairsToRecord(body.headers) } : {}),
    ...(body.env !== undefined ? { env: pairsToRecord(body.env) } : {}),
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
  } satisfies UpdateMcpServerInput);

  if (!row) throw new AppError(404, "not_found", "MCP server not found");
  return c.json(upsertMcpServerResponseSchema.parse({ server: toDto(row) }));
});

// DELETE /api/v1/mcp/servers/:id
mcpClientRouter.delete("/servers/:id", requireRole("admin"), async (c) => {
  const ok = await deleteMcpServer(c.get("workspaceId"), c.req.param("id"));
  if (!ok) throw new AppError(404, "not_found", "MCP server not found");
  return c.json(deleteMcpServerResponseSchema.parse({ ok: true as const }));
});

/**
 * POST /api/v1/mcp/servers/:id/test
 *
 * Always answers 200 with `ok: false` on failure. A connectivity check that
 * 502s cannot be distinguished from the API being down by the UI, so the whole
 * point — "is this server reachable, and if not why" — is lost at exactly the
 * moment it matters.
 */
mcpClientRouter.post("/servers/:id/test", requireRole("admin"), async (c) => {
  const workspaceId = c.get("workspaceId");
  const row = await mustGet(workspaceId, c.req.param("id"));
  assertEnabled(row);

  const startedAt = Date.now();

  try {
    const conn = await connect(row);
    try {
      const info = conn.client.getServerVersion();
      const tools = await listTools(row);
      await recordConnection(workspaceId, row.id, {
        ok: true,
        toolCount: tools.length,
      });
      const response: TestMcpServerResponse = {
        ok: true,
        serverInfo: {
          name: info?.name ?? row.name,
          ...(info?.version ? { version: info.version } : {}),
        },
        toolCount: tools.length,
        latencyMs: Date.now() - startedAt,
      };
      return c.json(response);
    } finally {
      await conn.close();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not reach the server.";
    await recordConnection(workspaceId, row.id, { ok: false, error: message });
    const response: TestMcpServerResponse = {
      ok: false,
      error: message,
      latencyMs: Date.now() - startedAt,
    };
    return c.json(response);
  }
});

/** GET /api/v1/mcp/servers/:id/tools — always live, never cached. */
mcpClientRouter.get("/servers/:id/tools", async (c) => {
  const workspaceId = c.get("workspaceId");
  const row = await mustGet(workspaceId, c.req.param("id"));
  assertEnabled(row);

  try {
    const tools = await listTools(row);
    await recordConnection(workspaceId, row.id, { ok: true, toolCount: tools.length });
    const response: ListMcpToolsResponse = { tools };
    return c.json(response);
  } catch (err) {
    await recordConnection(workspaceId, row.id, {
      ok: false,
      error: err instanceof Error ? err.message : "Could not list tools",
    });
    throw err;
  }
});

/** POST /api/v1/mcp/servers/:id/call */
mcpClientRouter.post("/servers/:id/call", requireRole("admin"), async (c) => {
  const body = callMcpToolRequestSchema.parse(await c.req.json());
  const row = await mustGet(c.get("workspaceId"), c.req.param("id"));
  assertEnabled(row);

  let args: Record<string, unknown> = {};
  if (body.args && body.args.trim()) {
    try {
      const parsed: unknown = JSON.parse(body.args);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AppError(
          422,
          "mcp_bad_args",
          "Arguments must be a JSON object, e.g. {\"path\": \"src/index.ts\"}.",
        );
      }
      args = parsed as Record<string, unknown>;
    } catch (err) {
      // JSON.parse's own SyntaxError says nothing useful ("Unexpected token
      // } in JSON at position 14"), and the person editing it is mid-typing.
      if (err instanceof AppError) throw err;
      throw new AppError(
        422,
        "mcp_bad_json",
        "That arguments box is not valid JSON. Check for a missing comma or quote.",
      );
    }
  }

  const result = await callTool(row, body.tool, args);
  return c.json(callMcpToolResponseSchema.parse(result));
});
