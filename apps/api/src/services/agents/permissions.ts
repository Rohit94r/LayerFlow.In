/**
 * Agent Permission Policy
 *
 * Defines a hierarchical permission model for agent tool access:
 * - network reads (fetch_url): allowed by default
 * - deploy/send_email/publish: blocked unless explicitly allowed
 * - shell and file tools: blocked always — they do not exist on the server (D1)
 */

import { and, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { agentPermissions } from "../../db/schema/agents";
import { logger } from "../../config/logger";
import { REMOVED_SERVER_TOOLS } from "./tools";

// -- Types ------------------------------------------------------------------

export type PermissionLevel =
  | "allow_always"   // No approval needed
  | "allow_once"     // Approved once per run
  | "allow_session"  // Approved for the current session
  | "deny"           // Requires explicit approval each time
  | "blocked";       // Always denied, cannot be overridden

export interface AgentPermission {
  key: string;
  label: string;
  description: string;
  level: PermissionLevel;
  category: string;
}

// -- Permission Registry -----------------------------------------------------

/**
 * Built-in permission categories with their default levels.
 * These are the canonical tool permission mappings.
 */
const PERMISSION_CATALOG: Record<string, { label: string; category: string; defaultLevel: PermissionLevel }> = {
  // Network reads -- always allowed
  fetch_url:     { label: "Fetch URLs",        category: "Read",        defaultLevel: "allow_always" },
  // Measured page audits: read-only network reads through the SSRF guard.
  audit_page:    { label: "Audit a page",      category: "Read",        defaultLevel: "allow_always" },
  compare_sites: { label: "Compare sites",     category: "Read",        defaultLevel: "allow_always" },
  // V1 developer monitors. Read-only by construction: GitHub tools read the
  // project's bound repository with a read-only token; the rest are fixed-host
  // or SSRF-guarded GETs (OSV's query is a POST that changes nothing).
  github_list_issues:        { label: "Read GitHub issues",        category: "GitHub",     defaultLevel: "allow_always" },
  github_list_pull_requests: { label: "Read GitHub pull requests", category: "GitHub",     defaultLevel: "allow_always" },
  github_list_workflow_runs: { label: "Read GitHub Actions runs",  category: "GitHub",     defaultLevel: "allow_always" },
  github_get_file:           { label: "Read a repository file",    category: "GitHub",     defaultLevel: "allow_always" },
  github_dependabot_alerts:  { label: "Read Dependabot alerts",    category: "GitHub",     defaultLevel: "allow_always" },
  npm_latest_version:        { label: "Check npm versions",        category: "Read",       defaultLevel: "allow_always" },
  osv_query:                 { label: "Check OSV advisories",      category: "Read",       defaultLevel: "allow_always" },
  rss_feed:                  { label: "Read RSS/Atom feeds",       category: "Read",       defaultLevel: "allow_always" },
  website_check:             { label: "Check permitted URLs",      category: "Monitoring", defaultLevel: "allow_always" },

  // Network side effects -- explicit approval required
  deploy:        { label: "Deploy code",       category: "Network",     defaultLevel: "blocked" },
  send_email:    { label: "Send email",        category: "Network",     defaultLevel: "blocked" },
  publish:       { label: "Publish content",   category: "Network",     defaultLevel: "blocked" },

  // Agent management
  modify_config: { label: "Modify agent config",category: "Agent",      defaultLevel: "deny" },
  create_agent:  { label: "Create agents",     category: "Agent",       defaultLevel: "deny" },
};

// -- Permission Check --------------------------------------------------------

export interface PermissionCheckResult {
  allowed: boolean;
  level: PermissionLevel;
  requiresApproval: boolean;
  reason?: string;
}

/**
 * Check if a tool action is permitted for a given agent.
 * Checks the agent's stored permissions, falling back to the catalog defaults.
 */
export async function checkToolPermission(
  agentId: string,
  workspaceId: string,
  toolName: string,
): Promise<PermissionCheckResult> {
  // Shell and file tools were removed from the server (D1). Whatever a stored
  // override or a client-sent `allow_always` says, they are blocked.
  if (REMOVED_SERVER_TOOLS.has(toolName)) {
    return {
      allowed: false,
      level: "blocked",
      requiresApproval: false,
      reason: `"${toolName}" is not available to cloud agents (it runs only in the lf CLI)`,
    };
  }

  // Look up the catalog entry.
  const catalogEntry = PERMISSION_CATALOG[toolName];
  if (!catalogEntry) {
    // Unknown tool: default to deny with explicit approval.
    return {
      allowed: false,
      level: "deny",
      requiresApproval: true,
      reason: `Unknown tool "${toolName}" — requires approval`,
    };
  }

  // Check the agent's stored permission override.
  const [stored] = await db
    .select({ mode: agentPermissions.mode })
    .from(agentPermissions)
    .where(
      and(
        eq(agentPermissions.agentId, agentId),
        eq(agentPermissions.workspaceId, workspaceId),
        eq(agentPermissions.key, toolName),
      ),
    )
    .limit(1);

  const effectiveLevel: PermissionLevel = stored
    ? mapStoredMode(stored.mode)
    : catalogEntry.defaultLevel;

  // `allow_once` and `allow_session` mean "permitted, but a human must say yes
  // first". They are NOT silently permitted.
  //
  // This used to read:
  //   allowed          = allow_always || allow_once || allow_session
  //   requiresApproval = deny || allow_once || allow_session
  //   → returns requiresApproval && !allowed
  //
  // which is always false, because allow_once and allow_session appear in BOTH
  // lists. Every `allow_once` permission therefore ran with no human in the loop
  // while the UI showed it as gated — the opposite of what the operator
  // configured. The templates depend on this: write_file is allow_once on most
  // of them, so the approval they advertise was decorative.
  const requiresHuman = effectiveLevel === "allow_once" || effectiveLevel === "allow_session";
  const allowed = effectiveLevel === "allow_always" || requiresHuman;
  const requiresApproval = effectiveLevel === "deny" || requiresHuman;

  logger.debug(
    { agentId, toolName, effectiveLevel, allowed, requiresApproval },
    "permission check",
  );

  return {
    allowed,
    // Deliberately separate from `allowed`: a caller that checks only `allowed`
    // runs the tool. A caller that checks both blocks and asks.
    requiresApproval,
    level: effectiveLevel,
    reason:
      effectiveLevel === "blocked"
        ? `"${toolName}" is blocked for this agent`
        : requiresHuman
          ? `"${toolName}" needs a one-time human approval (${effectiveLevel})`
          : undefined,
  };
}

function mapStoredMode(mode: string | null): PermissionLevel {
  switch (mode) {
    case "allow_always": return "allow_always";
    case "allow_once":   return "allow_once";
    default:             return "deny";
  }
}

// -- Default Permission Sets -------------------------------------------------

/**
 * Get the default permission set for a given agent role.
 */
export function defaultPermissionsForRole(role: string): AgentPermission[] {
  switch (role) {
    case "implement":
    case "custom":
    case "review":
    case "test":
      // Cloud agents read the network, nothing else (D1). Coding roles do
      // their file and shell work in the lf CLI.
      return [
        { key: "fetch_url",     label: "Fetch URLs",        description: "Fetch content from URLs",             category: "Read",        level: "allow_always" },
      ];

    default:
      return Object.entries(PERMISSION_CATALOG).map(([key, entry]) => ({
        key,
        label: entry.label,
        description: `${entry.category} operation`,
        category: entry.category,
        level: entry.defaultLevel,
      }));
  }
}
