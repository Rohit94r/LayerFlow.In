import { and, eq, lt, sql } from "drizzle-orm";
import { getEnv } from "../../config/env";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { agentRuns } from "../../db/schema/agents";
import { jobAgents } from "../../db/schema/jobs";
import { recordTransition, settleAgentRunJob, transitionJob } from "../../services/jobs/jobs";

export const STALE_RUN_MESSAGE =
  "The run stopped responding (the worker restarted or crashed) and was marked failed.";

/**
 * `agent-reaper` (every 5 minutes, and once at worker start).
 *
 * A worker killed mid-run leaves rows that say "running" forever: the agent's
 * storm guard then skips every scheduled fire, the run holds one of its
 * workspace's concurrency slots, and an orchestrated job refuses a restart.
 *
 *  - Agent runs: `running` with no heartbeat for AGENT_RUN_STALE_MINUTES.
 *    The worker touches `heartbeat_at` between steps, and no single step
 *    (one model call, one tool call) comes close to that.
 *  - Orchestrated participants: `running` and untouched for as long, with no
 *    live agent run behind them. Their job fails with them.
 *
 * A reaped run is failed, never re-queued: its tools may already have run,
 * and running them again is the double execution D8 exists to prevent.
 */
export async function reapStaleRuns(now = new Date()): Promise<{ runs: number; participants: number }> {
  const cutoff = new Date(now.getTime() - getEnv().AGENT_RUN_STALE_MINUTES * 60_000);

  const staleRuns = await db
    .update(agentRuns)
    .set({ status: "failed", errorMessage: STALE_RUN_MESSAGE, completedAt: now })
    .where(
      and(
        eq(agentRuns.status, "running"),
        sql`coalesce(${agentRuns.heartbeatAt}, ${agentRuns.startedAt}, ${agentRuns.updatedAt}) < ${cutoff}`,
      ),
    )
    .returning({ id: agentRuns.id, workspaceId: agentRuns.workspaceId, jobId: agentRuns.jobId, jobAgentId: agentRuns.jobAgentId });

  for (const run of staleRuns) {
    await settleAgentRunJob(run, "failed", "stale run reaped");
  }

  const stranded = await db
    .update(jobAgents)
    .set({ status: "failed", blockedReason: "stranded: the worker stopped mid-step", completedAt: now })
    .where(
      and(
        eq(jobAgents.status, "running"),
        lt(jobAgents.updatedAt, cutoff),
        sql`not exists (select 1 from ai_agent_runs r where r.job_agent_id = ${jobAgents.id} and r.status = 'running')`,
      ),
    )
    .returning({ id: jobAgents.id, jobId: jobAgents.jobId, workspaceId: jobAgents.workspaceId });

  for (const participant of stranded) {
    await recordTransition(participant.jobId, {
      subjectId: participant.id,
      toState: "failed",
      reason: "stranded: the worker stopped mid-step",
    });
    await transitionJob(participant.workspaceId, participant.jobId, "failed", "a participant was stranded").catch(
      () => undefined, // already terminal, or not running: nothing to fail
    );
  }

  if (staleRuns.length || stranded.length) {
    logger.warn(
      { runs: staleRuns.map((r) => r.id), participants: stranded.map((p) => p.id) },
      "reaped stale agent work",
    );
  }
  return { runs: staleRuns.length, participants: stranded.length };
}

export async function processAgentReaper(): Promise<void> {
  await reapStaleRuns();
}
