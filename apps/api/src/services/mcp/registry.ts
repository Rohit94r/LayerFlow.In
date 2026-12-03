import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { mcpServers, type McpServerRow } from "../../db/schema/mcp";
import { AppError } from "../../middleware/app-error";
import { encryptSecret } from "../crypto";
import { validateUrl } from "../agents/ssrf";
import { STDIO_REFUSED_MESSAGE } from "./client";

/**
 * CRUD for connected MCP servers.
 *
 * Deliberately separate from services/mcp/client.ts. That file knows how to
 * speak the protocol and has no opinion about storage; this one knows where
 * rows live and has no opinion about JSON-RPC. Keeping them apart means the
 * protocol half stays testable with no database, and the storage half stays
 * readable without a transport in view.
 */

/**
 * Everything except the name.
 *
 * Split from the name because create requires it and update does not, and
 * collapsing them into one optional-everything interface is how a PATCH ends
 * up typed to accept a nameless row that the database would then reject.
 */
export interface McpServerFields {
  transport?: McpServerRow["transport"] | undefined;
  url?: string | null | undefined;
  command?: string | null | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | null | undefined;
  headers?: Record<string, string> | null | undefined;
  enabled?: boolean | undefined;
}

export interface CreateMcpServerInput extends McpServerFields {
  name: string;
}

export interface UpdateMcpServerInput extends McpServerFields {
  name?: string | undefined;
}

export async function listMcpServers(workspaceId: string): Promise<McpServerRow[]> {
  return db.query.mcpServers.findMany({
    where: eq(mcpServers.workspaceId, workspaceId),
    orderBy: [desc(mcpServers.createdAt)],
  });
}

export async function getMcpServer(
  workspaceId: string,
  id: string,
): Promise<McpServerRow | null> {
  const row = await db.query.mcpServers.findFirst({
    where: and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, id)),
  });
  return row ?? null;
}

/**
 * Validate a transport's shape before it is stored.
 *
 * The database has CHECK constraints for this too, but those fire as an
 * opaque constraint violation. A user who typed a URL into the "command" field
 * should be told which field was wrong, not shown a 500.
 */
function assertTransportShape(
  transport: McpServerRow["transport"],
  input: { url?: string | null; command?: string | null },
): void {
  if (transport === "http" || transport === "sse") {
    if (!input.url || !input.url.trim()) {
      throw new AppError(422, "mcp_no_url", "This transport needs a URL.");
    }
    let parsed: URL;
    try {
      parsed = new URL(input.url.trim());
    } catch {
      throw new AppError(422, "mcp_bad_url", `"${input.url}" is not a valid URL.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError(
        422,
        "mcp_bad_scheme",
        "The URL must start with http:// or https://",
      );
    }
    return;
  }

  if (transport === "stdio" && !input.command?.trim()) {
    throw new AppError(422, "mcp_no_command", "A stdio server needs a command to run.");
  }
}

/**
 * Server-side policy (D2), checked after the shape: no stdio, and an http/sse
 * URL must pass the same SSRF guard as `fetch_url` — a URL that names or
 * resolves to a private, loopback, link-local or metadata address is refused
 * up front instead of being saved and probed later.
 */
function refuseStdio(transport: McpServerRow["transport"]): void {
  if (transport === "stdio") {
    throw new AppError(400, "mcp_stdio_disabled", STDIO_REFUSED_MESSAGE);
  }
}

async function assertUrlAllowed(url: string | null | undefined): Promise<void> {
  const checked = await validateUrl((url ?? "").trim());
  if (!checked.ok) throw new AppError(400, "mcp_url_blocked", checked.error);
}

export async function createMcpServer(
  workspaceId: string,
  userId: string,
  input: CreateMcpServerInput,
): Promise<McpServerRow> {
  const name = input.name.trim();
  if (!name) throw new AppError(422, "mcp_no_name", "Give the server a name.");
  if (name.length > 60) {
    throw new AppError(422, "mcp_name_too_long", "Names are limited to 60 characters.");
  }

  const transport = input.transport ?? "http";
  refuseStdio(transport);
  assertTransportShape(transport, input);
  await assertUrlAllowed(input.url);

  const existing = await db.query.mcpServers.findFirst({
    where: and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.name, name)),
  });
  if (existing) {
    // Tool names are namespaced by server name, so two servers sharing one is
    // not a cosmetic problem — it makes every tool on one of them unreachable
    // by an unambiguous name.
    throw new AppError(
      409,
      "mcp_duplicate_name",
      `You already have a server called "${name}".`,
    );
  }

  const [row] = await db
    .insert(mcpServers)
    .values({
      workspaceId,
      userId,
      name,
      transport,
      url: transport === "stdio" ? null : (input.url?.trim() ?? null),
      command: transport === "stdio" ? (input.command?.trim() ?? null) : null,
      args: transport === "stdio" ? (input.args ?? []) : [],
      headers: input.headers ? encryptSecret(JSON.stringify(input.headers)) : null,
      env: input.env ? encryptSecret(JSON.stringify(input.env)) : null,
      enabled: input.enabled ?? true,
    })
    .returning();

  if (!row) throw new AppError(500, "insert_failed", "Could not save the server");
  return row;
}

export async function updateMcpServer(
  workspaceId: string,
  id: string,
  patch: UpdateMcpServerInput,
): Promise<McpServerRow | null> {
  const current = await getMcpServer(workspaceId, id);
  if (!current) return null;

  const transport = patch.transport ?? current.transport;
  const url = patch.url !== undefined ? patch.url : current.url;
  const command = patch.command !== undefined ? patch.command : current.command;
  // A legacy stdio row cannot be edited back into use; switch it to http/sse
  // or delete it.
  refuseStdio(transport);
  assertTransportShape(transport, { url, command });
  await assertUrlAllowed(url);

  const values: Partial<McpServerRow> = { updatedAt: new Date() };
  if (patch.name) values.name = patch.name.trim();
  if (patch.transport !== undefined) values.transport = patch.transport;
  if (patch.url !== undefined) values.url = transport === "stdio" ? null : patch.url?.trim() ?? null;
  if (patch.command !== undefined) values.command = transport === "stdio" ? patch.command?.trim() ?? null : null;
  if (patch.args !== undefined && transport === "stdio") values.args = patch.args;
  if (patch.enabled !== undefined) values.enabled = patch.enabled;
  // Only overwrite stored credentials when new ones are supplied. A form that
  // does not echo secrets back must not blank them on every unrelated edit —
  // that is how people accidentally disconnect a working integration.
  if (patch.headers) values.headers = encryptSecret(JSON.stringify(patch.headers));
  if (patch.env) values.env = encryptSecret(JSON.stringify(patch.env));

  const [row] = await db
    .update(mcpServers)
    .set(values)
    .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, id)))
    .returning();

  return row ?? null;
}

export async function deleteMcpServer(workspaceId: string, id: string): Promise<boolean> {
  const deleted = await db
    .delete(mcpServers)
    .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, id)))
    .returning({ id: mcpServers.id });
  return deleted.length > 0;
}

/** Record the outcome of a connection attempt, so the list reflects reality. */
export async function recordConnection(
  workspaceId: string,
  id: string,
  outcome: { ok: boolean; toolCount?: number; error?: string },
): Promise<void> {
  await db
    .update(mcpServers)
    .set({
      lastOkAt: outcome.ok ? new Date() : null,
      lastError: outcome.ok ? null : (outcome.error ?? "unknown error"),
      toolCount: outcome.toolCount ?? undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, id)))
    .catch(() => undefined);
}
