/**
 * Agent Tool Execution Framework
 *
 * The tools a cloud agent may call while it runs in the worker. Each tool is
 * an async function that receives a workspace-scoped context and returns a
 * structured result; results are recorded as agent steps for auditability.
 *
 * Server agents get network and read-only tools only (V1 decision D1): no
 * shell, no file writes, no reads of the server's own filesystem. Coding work
 * that needs those runs in the `lf` CLI on the user's machine, with approvals.
 */
import { logger } from "../../config/logger";

// ── Types ────────────────────────────────────────────────────────

export interface ToolContext {
  workspaceId: string;
  agentId: string;
  agentRunId: string;
  /**
   * The job this run serves, when there is one. Absent for a run started from
   * the agent panel rather than from a chat or a pipeline — a tool that needs
   * a job (delegation) must refuse rather than guess one.
   */
  jobId?: string | null;
  /**
   * This agent's participant row within that job. Distinguishes "agent A in
   * job 1" from the same agent in another job, and is the parent link a
   * delegated child is created under.
   */
  jobAgentId?: string | null;
}

export interface ToolInput {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  error?: string;
}

type ToolHandler = (
  ctx: ToolContext,
  args: Record<string, unknown>,
) => Promise<ToolResult>;

/**
 * Blast radius of a tool, declared next to the handler it describes.
 *
 * This lives here rather than in the web app because the registry is the only
 * place that knows what the tool actually does. A client-side list of tool
 * names drifts the moment a tool is added or renamed, and the failure is not a
 * 404 — it is an agent that confidently calls a tool that no longer exists and
 * fails somewhere far from the edit that caused it.
 */
export type ToolRisk = "read" | "write" | "network" | "execute" | "delegate";

// ── Registry ─────────────────────────────────────────────────────

const toolRegistry = new Map<
  string,
  { handler: ToolHandler; description: string; risk: ToolRisk }
>();

/**
 * Tools that used to run on the server and were removed in V1 (D1): a shell
 * (execSync behind a denylist, which is not a boundary), file write/edit, and
 * reads/greps of the server's filesystem. An agent spec or a model may still
 * name them; the call is refused with a warning instead of failing the run.
 */
export const REMOVED_SERVER_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "bash",
  "run_command",
  "run_code",
  "write_file",
  "edit_file",
  "patch_file",
  "delete_file",
  "read_file",
  "list_files",
  "search",
]);

export function registerTool(
  name: string,
  description: string,
  handler: ToolHandler,
  risk: ToolRisk = "read",
): void {
  if (REMOVED_SERVER_TOOLS.has(name) || risk === "execute") {
    throw new Error(`"${name}" cannot be registered on the server: cloud agents get no shell or file tools (D1)`);
  }
  toolRegistry.set(name, { handler, description, risk });
}

export function getToolSpecs(): Array<{ name: string; description: string }> {
  return Array.from(toolRegistry.entries()).map(([name, spec]) => ({
    name,
    description: spec.description,
  }));
}

/** The catalog the web tool-picker reads. Sorted for a stable UI. */
export function getToolCatalog(): Array<{
  name: string;
  description: string;
  risk: ToolRisk;
}> {
  return Array.from(toolRegistry.entries())
    .map(([name, spec]) => ({
      name,
      description: spec.description,
      risk: spec.risk,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function executeTool(
  ctx: ToolContext,
  input: ToolInput,
): Promise<ToolResult> {
  if (REMOVED_SERVER_TOOLS.has(input.name)) {
    logger.warn(
      { tool: input.name, agentId: ctx.agentId },
      "agent named a tool that cloud agents no longer have; ignored",
    );
    return {
      ok: false,
      output: "",
      error: `Tool "${input.name}" is not available to cloud agents. Shell and file tools run only in the lf CLI on your machine. Continue without it.`,
    };
  }
  const entry = toolRegistry.get(input.name);
  if (!entry) {
    return { ok: false, output: "", error: `Unknown tool "${input.name}"` };
  }
  try {
    const result = await entry.handler(ctx, input.args);
    logger.info(
      { tool: input.name, agentId: ctx.agentId, ok: result.ok },
      "tool executed",
    );
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      { tool: input.name, agentId: ctx.agentId, err: message },
      "tool failed",
    );
    return { ok: false, output: "", error: message };
  }
}

export async function executeToolChain(
  ctx: ToolContext,
  tools: ToolInput[],
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  for (const tool of tools) {
    const result = await executeTool(ctx, tool);
    results.push(result);
    if (!result.ok) break; // stop on first failure
  }
  return results;
}

// ── Built-in tools ───────────────────────────────────────────────

// fetch_url — fetch a URL with SSRF protection
registerTool(
  "fetch_url",
  "Fetch the contents of a URL (HTTP/HTTPS only, private IPs blocked)",
  async (_ctx, args) => {
    const url = String(args.url ?? "");
    if (!url) return { ok: false, output: "", error: "Missing 'url' argument" };
    const { safeFetch } = await import("./ssrf");
    const result = await safeFetch(url);
    if (!result.ok) return { ok: false, output: "", error: result.error };
    return { ok: true, output: result.body.slice(0, 50_000) };
  },
  "network",
);
