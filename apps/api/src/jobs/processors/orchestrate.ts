import type { Job } from "bullmq";
import { logger } from "../../config/logger";
import { orchestrate } from "../../services/jobs/orchestrator";
import { agentRunner } from "../../services/jobs/agent-adapter";

/**
 * Worker entry point for multi-agent orchestration.
 *
 * Runs on the worker rather than in the request because a graph can span many
 * model calls and would exceed any HTTP timeout. The route enqueues; this
 * executes.
 */

export interface OrchestratePayload {
  workspaceId: string;
  jobId: string;
  userId?: string | null;
  cwd?: string | null;
}

export async function processOrchestrate(job: Job<OrchestratePayload>): Promise<void> {
  const { workspaceId, jobId, userId, cwd } = job.data;

  logger.info({ workspaceId, jobId }, "orchestration started");

  const report = await orchestrate(workspaceId, jobId, {
    run: agentRunner({
      workspaceId,
      ...(userId ? { userId } : {}),
      ...(cwd ? { cwd } : {}),
    }),
  });

  logger.info(
    {
      workspaceId,
      jobId,
      state: report.state,
      steps: report.steps.length,
      spentMicro: report.spentMicro,
    },
    "orchestration finished",
  );

  // A blocked or failed graph is a real outcome, not a crash — throwing here
  // would make BullMQ retry the whole graph, re-running steps that already
  // spent money. The job row already records what happened.
  if (report.deadlock) {
    logger.warn({ jobId, deadlock: report.deadlock }, "orchestration deadlocked");
  }
}