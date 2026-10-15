import { z } from "zod";

/**
 * MCP — Model Context Protocol.
 *
 * Two directions live here and they are easy to confuse:
 *
 *   LayerFlow AS a server  → apps/api/src/mcp/server.ts, mounted at /api/mcp.
 *                             Exposes LayerFlow's spend tools to other clients.
 *
 *   LayerFlow AS a client  → apps/api/src/routes/mcp/servers.ts, mounted at
 *                             /api/v1/mcp. Connects to *other* people's MCP
 *                             servers so their tools become usable from here.
 *
 * The client direction is the one that was missing entirely: the product could
 * hand out tools but could not take any in.
 */

/**
 * A stored MCP server.
 *
 * `headers` and `env` are never sent back to the browser. They hold bearer
 * tokens for third-party services; the UI shows whether one is *set*, never
 * what it is. Echoing a secret into a GET response is how it ends up in a
 * screenshot, a browser history entry, or a shared devtools panel.
 */
export const MCP_TRANSPORTS = ["http", "sse", "stdio"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export const mcpServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  transport: z.enum(MCP_TRANSPORTS),
  url: z.string().nullable(),
  command: z.string().nullable(),
  args: z.array(z.string()),
  enabled: z.boolean(),
  /** Whether a secret is stored — never the secret itself. */
  hasHeaders: z.boolean(),
  hasEnv: z.boolean(),
  lastOkAt: z.string().nullable(),
  lastError: z.string().nullable(),
  toolCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type McpServer = z.infer<typeof mcpServerSchema>;

export const listMcpServersResponseSchema = z.object({
  servers: z.array(mcpServerSchema),
});
export type ListMcpServersResponse = z.infer<typeof listMcpServersResponseSchema>;

const mcpServerBody = z
  .object({
    name: z.string().trim().min(1).max(60),
    transport: z.enum(["http", "sse", "stdio"]).optional(),
    url: z.string().max(2000).nullish(),
    command: z.string().max(500).nullish(),
    args: z.array(z.string().max(500)).max(32).optional(),
    /**
     * Header values, most commonly `Authorization: Bearer …`. Held in memory as
     * a JSON textarea because a third-party MCP server almost always needs one
     * and there is no reason to make people paste JSON by hand.
     */
    headers: z.array(z.object({ key: z.string().min(1).max(200), value: z.string().max(4000) })).max(20).optional(),
    /** Key/value pairs for a stdio child process. */
    env: z.array(z.object({ key: z.string().min(1).max(200), value: z.string().max(4000) })).max(40).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/** POST /api/v1/mcp/servers */
export const createMcpServerRequestSchema = mcpServerBody;
export type CreateMcpServerRequest = z.infer<typeof createMcpServerRequestSchema>;

/** PATCH /api/v1/mcp/servers/:id */
export const updateMcpServerRequestSchema = mcpServerBody.partial();
export type UpdateMcpServerRequest = z.infer<typeof updateMcpServerRequestSchema>;

export const upsertMcpServerResponseSchema = z.object({ server: mcpServerSchema });
export type UpsertMcpServerResponse = z.infer<typeof upsertMcpServerResponseSchema>;

export const deleteMcpServerResponseSchema = z.object({ ok: z.literal(true) });
export type DeleteMcpServerResponse = z.infer<typeof deleteMcpServerResponseSchema>;

/** A tool exposed by a connected server. */
export const mcpToolSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  /** JSON Schema for the arguments, passed through from the server untouched. */
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type McpTool = z.infer<typeof mcpToolSchema>;

/**
 * GET /api/v1/mcp/servers/:id/tools
 *
 * Always asks the server. The cached `toolCount` on the row is for the list
 * view; a tool list you cannot trust is worse than no list, because you cannot
 * tell "this server has no tools" from "we last checked last Tuesday".
 */
export const listMcpToolsResponseSchema = z.object({
  tools: z.array(mcpToolSchema),
});
export type ListMcpToolsResponse = z.infer<typeof listMcpToolsResponseSchema>;

/** POST /api/v1/mcp/servers/:id/call */
export const callMcpToolRequestSchema = z
  .object({
    tool: z.string().min(1).max(200),
    /**
     * Arguments as a JSON string.
     *
     * A string rather than a nested object because that is what a human is
     * typing into a textarea, and parsing it here means the browser never has
     * to deal with a half-typed object that fails validation on every
     * keystroke. Parsed with a clear error so "you have a typo" beats
     * "Unexpected token".
     */
    args: z.string().max(64_000).optional(),
  })
  .strict();
export type CallMcpToolRequest = z.infer<typeof callMcpToolRequestSchema>;

export const callMcpToolResponseSchema = z.object({
  content: z.array(z.record(z.string(), z.unknown())),
  isError: z.boolean().optional(),
});
export type CallMcpToolResponse = z.infer<typeof callMcpToolResponseSchema>;

/**
 * POST /api/v1/mcp/servers/:id/test
 *
 * Distinct from listing tools on purpose: "can I reach it?" and "what does it
 * have?" are different questions, and the UI answers them differently.
 */
export const testMcpServerResponseSchema = z.object({
  ok: z.boolean(),
  /** Server-reported name and version, when the handshake got that far. */
  serverInfo: z.object({ name: z.string(), version: z.string().optional() }).optional(),
  toolCount: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  /** Round-trip time in ms. Useful when a server "sometimes" works. */
  latencyMs: z.number().int().nonnegative(),
});
export type TestMcpServerResponse = z.infer<typeof testMcpServerResponseSchema>;

/**
 * GET /api/mcp/info
 *
 * LayerFlow's OWN tools, asked from its own server rather than hardcoded in
 * the UI. The integrations page used to list four tool names and descriptions
 * written by hand next to the server that implements them — the same drift
 * that left the agent builder offering six tools when nine existed.
 */
export const mcpServerInfoResponseSchema = z.object({
  name: z.string(),
  version: z.string(),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});
export type McpServerInfoResponse = z.infer<typeof mcpServerInfoResponseSchema>;
