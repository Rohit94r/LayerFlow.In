import { Queue } from "bullmq";
import { createBullConnection } from "../redis/client";

/**
 * BullMQ job plumbing. All jobs go through one "default" queue and are
 * dispatched by job name to a processor in src/jobs/processors/.

 */
export const DEFAULT_QUEUE = "layerflow";

/** Job names — add new ones here and register a processor for them. */
export type JobName =
  | "example"
  | "compare"
  | "embeddings"
  | "memory-extract"
  | "usage-rollup"
  | "budget-alerts"
  | "weekly-digest"
  | "rescue"
  | "agent"
  | "agent-maintenance"
  | "agent-scheduled"
  | "agent-reaper"
  | "embeddings-backfill"
  // Repository index (PRODUCT-V1 §5.2): chunk embeddings and the GitHub tree indexer.
  | "repo-embed"
  | "repo-index-github"
  // Multi-agent orchestration. Runs on the worker because a graph can take
  // minutes; the HTTP route only enqueues.
  | "orchestrate";

/**
 * Finished jobs are trimmed, never kept forever. Redis runs with `noeviction`,
 * so an ever-growing completed set is an outage on a timer. Applied as the
 * queue default and to every scheduler template.
 */
export const JOB_RETENTION = {
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
} as const;

let queue: Queue | undefined;

export function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(DEFAULT_QUEUE, {
      connection: createBullConnection(),
      defaultJobOptions: JOB_RETENTION,
    });
  }
  return queue;
}

/** Enqueue a job for the worker (src/worker.ts). */
export async function enqueue<T extends object>(
  name: JobName,
  payload: T,
  opts: { delay?: number; jobId?: string } = {},
): Promise<string> {
  const job = await getQueue().add(name, payload, {
    // A custom id makes the add idempotent: BullMQ ignores a second add with
    // an id it still holds. Ids must not contain ":" (BullMQ reserves it).
    ...(opts.jobId ? { jobId: opts.jobId } : {}),
    // An agent run is claimed exactly once (queued → running), so a BullMQ
    // retry could never re-claim it; retrying would only replay the email.
    attempts: name === "agent" ? 1 : 3,
    backoff: { type: "exponential", delay: 2_000 },
    ...(opts.delay ? { delay: opts.delay } : {}),
    ...JOB_RETENTION,
  });
  return job.id ?? "";
}

/**
 * Register repeatable jobs (idempotent — upsert by scheduler id). Called by
 * the worker on startup so exactly one schedule exists per job regardless of
 * how many workers run.
 *
 *   usage-rollup   hourly at :15  — recompute rollups + reconcile Redis
 *   budget-alerts  every 15 min   — 50/80/100% owner emails (DB-deduped)
 *   weekly-digest  Mondays 09:00Z — per-workspace usage summary (DB-deduped)
 *   agent-reaper   every 5 min    — fail agent runs whose worker died
 *
 * Legacy agent/embeddings schedulers are explicitly removed (not just unset)
 * so leftover repeatables from prior deploys stop firing.
 */
export async function registerScheduledJobs(): Promise<void> {
  const q = getQueue();
  const scheduled: Array<[id: string, pattern: string, name: JobName]> = [
    ["usage-rollup-hourly", "15 * * * *", "usage-rollup"],
    ["budget-alerts-15min", "*/15 * * * *", "budget-alerts"],
    ["weekly-digest-monday", "0 9 * * 1", "weekly-digest"],
    ["agent-reaper-5min", "*/5 * * * *", "agent-reaper"],
  ];
  for (const [id, pattern, name] of scheduled) {
    await q.upsertJobScheduler(id, { pattern }, { name, data: {}, opts: JOB_RETENTION });
  }
  // Wedge: no agent-maintenance / embeddings-backfill schedulers.
  await q.removeJobScheduler("agent-maintenance-hourly").catch(() => undefined);
  await q.removeJobScheduler("embeddings-backfill-daily").catch(() => undefined);
}

/** Graceful shutdown helper. */
export async function closeQueues(): Promise<void> {
  if (queue) await queue.close();
}
