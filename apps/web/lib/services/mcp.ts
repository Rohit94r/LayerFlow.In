import {
  callMcpToolResponseSchema,
  createMcpServerRequestSchema,
  deleteMcpServerResponseSchema,
  listMcpServersResponseSchema,
  listMcpToolsResponseSchema,
  mcpServerInfoResponseSchema,
  testMcpServerResponseSchema,
  updateMcpServerRequestSchema,
  upsertMcpServerResponseSchema,
  type McpServer,
  type McpTransport,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * MCP client — the servers *you* connect.
 *
 * Kept separate from the integrations page, which covers the other direction
 * (LayerFlow exposing its own spend tools at /api/mcp). Both are called "MCP"
 * and conflating them is how you end up configuring the wrong one.
 */

export interface KeyValueRow {
  key: string;
  value: string;
}

/** Drop half-filled rows rather than rejecting the form over an empty one. */
function toPairs(rows: KeyValueRow[] | undefined) {
  if (!rows) return undefined;
  const cleaned = rows
    .filter((row) => row.key.trim().length > 0)
    .map((row) => ({ key: row.key.trim(), value: row.value }));
  return cleaned.length > 0 ? cleaned : undefined;
}

export interface McpServerInput {
  name: string;
  transport?: McpTransport;
  url?: string | null;
  command?: string | null;
  args?: string[];
  headers?: KeyValueRow[];
  env?: KeyValueRow[];
  enabled?: boolean;
}

export const mcpClientService = {
  /** Server-component read — forwards the session cookie. */
  listServer: async (): Promise<McpServer[]> => {
    const headers = await getServerCookieHeader();
    const res = await apiFetch(
      "/api/v1/mcp/servers",
      { ...(headers.Cookie ? { headers } : {}) },
      listMcpServersResponseSchema,
    );
    return res.servers;
  },

  list: async (): Promise<McpServer[]> =>
    (await apiFetch("/api/v1/mcp/servers", {}, listMcpServersResponseSchema)).servers,

  create: async (input: McpServerInput): Promise<McpServer> => {
    // Strip headers/env before spreading.
    //
    // The form's rows are a working copy and always contain at least one blank
    // row, so spreading `input` and then *conditionally* overriding headers
    // passes the blank row straight through — `key: z.string().min(1)` rejects
    // it and the submit fails with no visible cause. Omitting the key
    // entirely is the only correct behaviour for "nothing entered".
    const { headers, env, ...rest } = input;
    const res = await apiFetch(
      "/api/v1/mcp/servers",
      {
        method: "POST",
        body: createMcpServerRequestSchema.parse({
          ...rest,
          ...(toPairs(headers) ? { headers: toPairs(headers) } : {}),
          ...(toPairs(env) ? { env: toPairs(env) } : {}),
        }),
      },
      upsertMcpServerResponseSchema,
    );
    return res.server;
  },

  update: async (id: string, input: Partial<McpServerInput>): Promise<McpServer> => {
    // Same reason as create: never let a half-filled row reach the schema.
    const { headers, env, ...rest } = input;
    const res = await apiFetch(
      `/api/v1/mcp/servers/${id}`,
      {
        method: "PATCH",
        body: updateMcpServerRequestSchema.parse({
          ...rest,
          ...(toPairs(headers) ? { headers: toPairs(headers) } : {}),
          ...(toPairs(env) ? { env: toPairs(env) } : {}),
        }),
      },
      upsertMcpServerResponseSchema,
    );
    return res.server;
  },

  remove: async (id: string): Promise<void> => {
    await apiFetch(`/api/v1/mcp/servers/${id}`, { method: "DELETE" }, deleteMcpServerResponseSchema);
  },

  /**
   * Ask the server whether it is reachable.
   *
   * Always resolves. The endpoint answers 200 with `ok: false` rather than
   * erroring, because a connectivity check that throws cannot be told apart
   * from the API being down — which is the one moment its answer matters.
   */
  test: async (id: string) =>
    apiFetch(`/api/v1/mcp/servers/${id}/test`, { method: "POST", body: {} }, testMcpServerResponseSchema),

  /**
   * Ask the server what tools it has.
   *
   * Never served from the cached `toolCount` on the list row: you cannot tell
   * "this server has no tools" from "we last checked last Tuesday", and that
   * ambiguity sends people to debug the wrong thing.
   */
  listTools: async (id: string) =>
    apiFetch(`/api/v1/mcp/servers/${id}/tools`, {}, listMcpToolsResponseSchema),

  /** `args` is the raw JSON text from the textarea, validated server-side. */
  callTool: async (id: string, tool: string, args: string) =>
    apiFetch(
      `/api/v1/mcp/servers/${id}/call`,
      { method: "POST", body: { tool, ...(args.trim() ? { args } : {}) } },
      callMcpToolResponseSchema,
    ),

  /**
   * LayerFlow's own tools, from the server that serves them.
   *
   * The integrations page used to carry a hand-written copy of these four
   * names — the same drift that left the agent builder offering six tools when
   * nine existed.
   */
  serverInfo: async () => apiFetch("/api/mcp/info", {}, mcpServerInfoResponseSchema),
};
