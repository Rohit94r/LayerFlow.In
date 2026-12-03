import { getPlatformSettings } from "../services/platform/settings";
import { isWorkspaceOwnerSuspended } from "../services/platform/suspension";

/**
 * Operator kill switches the worker and the agent API consult before doing
 * agent work.
 *
 * When agents are paused: manual run requests get 503, scheduled fires are
 * skipped, and queued runs are failed with a clear reason instead of being
 * retried. `AGENTS_PAUSED=true` in the environment pauses regardless of the
 * admin setting (break-glass when the DB is unhappy).
 */
export async function isAgentsPaused(): Promise<boolean> {
  if (process.env.AGENTS_PAUSED === "true") return true;
  return (await getPlatformSettings()).agentsPaused;
}

export const AGENTS_PAUSED_MESSAGE = "Agents are paused by the operator. Try again later.";
export const OWNER_SUSPENDED_MESSAGE = "This workspace's account is suspended.";

/** Why agent work for this workspace must not run right now, or null when it may. */
export async function agentWorkBlockedReason(workspaceId: string): Promise<string | null> {
  if (await isAgentsPaused()) return AGENTS_PAUSED_MESSAGE;
  if (await isWorkspaceOwnerSuspended(workspaceId)) return OWNER_SUSPENDED_MESSAGE;
  return null;
}
