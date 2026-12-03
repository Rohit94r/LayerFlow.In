import type { Job } from "bullmq";
import { and, eq, inArray } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { agentRuns, agents } from "../../db/schema/agents";
import { queueAgentRun } from "../../services/agents/agents";
import { agentWorkBlockedReason } from "../platform-flags";

/**
 * `agent-scheduled` processor (W3): fired by the per-agent BullMQ scheduler.
 * Skips when agents are paused, the agent is gone or paused, or the agent
 * already has a queued/running run (storm guard). Otherwise queues a normal
 * run through the same path as a manual one: its own job, the agent's
 * project, the worker-only claim.
 */
export interface AgentScheduledPayload {
  agentId: string;
  workspaceId: string;
}

export async function processAgentScheduled(job: Job<AgentScheduledPayload>): Promise<void> {
  const { agentId, workspaceId } = job.data;

  const blocked = await agentWorkBlockedReason(workspaceId);
  if (blocked) {
    logger.info({ agentId, reason: blocked }, "scheduled run skipped");
    return;
  }

  const agent = await db.query.agents.findFirst({
    where: and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)),
  });

  if (!agent) {
    logger.warn({ agentId }, "scheduled run: agent missing, skipping");
    return;
  }

  if (agent.status !== "active") {
    logger.info({ agentId, status: agent.status }, "scheduled run: agent not active, skipping");
    return;
  }

  // Storm guard: skip if there's already a queued or running run for this agent.
  const [active] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.agentId, agentId),
        eq(agentRuns.workspaceId, workspaceId),
        inArray(agentRuns.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  if (active) {
    logger.info({ agentId }, "scheduled run: active run exists, skipping");
    return;
  }

  const run = await queueAgentRun({
    workspaceId,
    agentId,
    content: `Scheduled run.\n\nGoal: ${agent.goal ?? "Scheduled background work cycle."}`,
  });

  logger.info({ agentId, agentRunId: run.id }, "scheduled run enqueued");
}
