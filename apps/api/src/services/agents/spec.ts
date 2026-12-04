/**
 * Agent Specification Interface
 *
 * Defines the complete agent spec including:
 * - Identity (id, workspace, name, description, goal)
 * - Model policy (model selection, temperature, provider)
 * - Tool policy (which tools are enabled)
 * - Permission policy (what the agent can/cannot do)
 * - Budget (max spend per run/month)
 * - Limits (max iterations, timeout)
 * - Memory policy (how the agent stores/retrieves memory)
 * - Status (active, paused, archived)
 */

export type AgentStatus = "active" | "paused" | "archived";
export type AgentRole =
  | "implement" | "review" | "test" | "custom"
  | "job_apply" | "internship_hunter" | "linkedin_outreach"
  | "research" | "scholarship" | "startup_research"
  | "content_repurposing" | "meeting_followup";

export interface ModelPolicy {
  /** Model ID from the registry, or null for auto-select (cheapest capable). */
  modelId: string | null;
  /** Provider hint (e.g. "openai", "anthropic"), or null for auto. */
  provider: string | null;
  /** Temperature override (0-2), or null for default. */
  temperature: number | null;
  /** Max output tokens per LLM call. */
  maxTokens: number;
  /** Allow automatic failover to other models when the primary is unavailable. */
  autoSwitch: boolean;
}

export interface ToolPolicy {
  /** Enabled tool names; always a subset of SERVER_AGENT_TOOLS (e.g. "fetch_url"). */
  enabledTools: string[];
  /** Per-tool permission overrides. Keys are tool names, values are permission levels. */
  permissions: Record<string, "allow_always" | "allow_once" | "deny" | "blocked">;
}

export interface BudgetPolicy {
  /** Max micro-dollars per single run. Null = unlimited. */
  maxPerRun: number | null;
  /** Max micro-dollars per month. Null = unlimited. */
  maxPerMonth: number | null;
  /** Max API calls per run. */
  maxApiCalls: number;
}

export interface MemoryPolicy {
  /** Whether the agent can create/retrieve memories. */
  enabled: boolean;
  /** Max memories to retrieve per context building. */
  maxRetrieved: number;
  /** Memory retention in days. */
  ttlDays: number;
}

export interface AgentSpec {
  // Identity
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  goal: string;
  role: AgentRole;

  // Model
  model: ModelPolicy;

  // Tools
  tools: ToolPolicy;

  // Permissions
  permissions: BudgetPolicy;

  // Limits
  maxIterations: number;
  timeoutMs: number;

  // Memory
  memory: MemoryPolicy;

  // Schedule
  schedule: {
    cron: string | null;
    timezone: string;
    enabled: boolean;
  };

  // Status
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * D1: the only tools a cloud agent may use. Network and read-only work that
 * never touches the server: no shell, no file writes, no server filesystem
 * reads (`read_file` and `search` read the worker's own disk, so they are out
 * too). Coding runs in the `lf` CLI on the user's machine instead.
 *
 * An allowlist, not a denylist: a tool added to the registry later is refused
 * for cloud agents until someone decides it belongs here.
 */
export const SERVER_AGENT_TOOLS: readonly string[] = [
  "fetch_url",
  "audit_page",
  "compare_sites",
  "request_clarification",
  "delegate_to_agent",
  // V1 developer monitors (services/tools/*). GitHub tools read only the
  // repository bound to the agent's project, with the workspace's read-only
  // token; the registry/feed/website tools go through the SSRF guard.
  "github_list_issues",
  "github_list_pull_requests",
  "github_list_workflow_runs",
  "github_get_file",
  "github_dependabot_alerts",
  "npm_latest_version",
  "osv_query",
  "rss_feed",
  "website_check",
];

export function isServerAgentTool(name: string): boolean {
  return SERVER_AGENT_TOOLS.includes(name);
}

/**
 * Default spec for a role. Every role gets the same tool policy: reading the
 * web. The role changes the prompt, not what the agent can reach.
 */
export function defaultSpecForRole(role: AgentRole, workspaceId: string, name: string): Omit<AgentSpec, "id" | "createdAt" | "updatedAt"> {
  return {
    workspaceId,
    name,
    description: "",
    goal: "",
    role,
    model: {
      modelId: null,
      provider: null,
      temperature: 0.7,
      maxTokens: 2048,
      autoSwitch: true,
    },
    tools: {
      enabledTools: ["fetch_url"],
      permissions: { fetch_url: "allow_always" },
    },
    permissions: {
      maxPerRun: 500_000, // $0.50 per run
      maxPerMonth: 10_000_000, // $10 per month
      maxApiCalls: 100,
    },
    maxIterations: 25,
    timeoutMs: 300_000, // 5 minutes
    memory: {
      enabled: true,
      maxRetrieved: 5,
      ttlDays: 90,
    },
    schedule: {
      cron: null,
      timezone: "UTC",
      enabled: false,
    },
    status: "active",
  };
}
