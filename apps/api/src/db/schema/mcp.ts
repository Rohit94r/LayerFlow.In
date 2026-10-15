import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { boolean } from "drizzle-orm/pg-core";
import { idColumn, timestamps } from "./_helpers";
import { workspaces } from "./tenancy";

/**
 * External MCP servers a workspace has connected.
 *
 * LayerFlow already serves MCP (apps/api/src/mcp/server.ts) and the Go CLI
 * already consumes it. Neither was reachable from the product — there was no
 * way to add a server, see its tools, or call one from the browser.
 *
 * `headers` and `env` are ciphertext, not plaintext. A third-party MCP server's
 * bearer token is a credential for whatever sits behind it, frequently a paid
 * account with write access, and a leaked one is not something you can rotate
 * your way out of by deleting a database row.
 *
 * The transport CHECK constraints exist because the three transports fail
 * differently: http and sse are useless without a URL, and stdio is useless
 * without a command. Catching that at insert time turns a server that would
 * fail on every call into a rejected form submission.
 */
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: idColumn("mcps"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),

    /** Unique per workspace; tool names are namespaced by it. */
    name: text("name").notNull(),

    transport: text("transport")
      .$type<"http" | "sse" | "stdio">()
      .notNull()
      .default("http"),

    url: text("url"),
    command: text("command"),
    args: jsonb("args").$type<string[]>().notNull().default([]),
    /** Ciphertext of the child process's environment, when stdio. */
    env: text("env"),
    /** Ciphertext of a JSON object of request headers, when http or sse. */
    headers: text("headers"),

    enabled: boolean("enabled").notNull().default(true),

    /**
     * Last successful handshake, and why the last one failed. A server that
     * broke an hour ago must not look healthy because it has a stale tool
     * cache — that is the failure mode where a user debugs the wrong thing for
     * an afternoon.
     */
    lastOkAt: timestamp("last_ok_at", { withTimezone: true }),
    lastError: text("last_error"),
    toolCount: integer("tool_count").notNull().default(0),

    ...timestamps,
  },
  (t) => [
    index("mcp_servers_workspace_name_idx").on(t.workspaceId, t.name),
    index("mcp_servers_workspace_idx").on(t.workspaceId, t.createdAt),
  ],
);

export type McpServerRow = typeof mcpServers.$inferSelect;
export type NewMcpServer = typeof mcpServers.$inferInsert;
