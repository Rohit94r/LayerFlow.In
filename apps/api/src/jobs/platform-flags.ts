/**
 * Operator kill switches the worker and the agent API consult before doing
 * agent work.
 *
 * When agents are paused: manual run requests get 503, scheduled fires are
 * skipped, and queued runs are failed with a clear reason instead of being
 * retried.
 */
export async function isAgentsPaused(): Promise<boolean> {
  // TODO(merge): read (await getPlatformSettings()).agentsPaused from services/platform/settings
  return process.env.AGENTS_PAUSED === "true";
}

export const AGENTS_PAUSED_MESSAGE = "Agents are paused by the operator. Try again later.";
