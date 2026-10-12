# 05 — Background jobs

**Read this when:** you are wondering why a button in the UI returned before
anything happened, or you need to add a new background task and want to know
every file that has to change.

There is one queue. It is called `layerflow`. It lives in Redis. A separate
process — `apps/api/src/worker.ts` — consumes it. That is the whole system, and
almost everything else in this file is detail about it.

Versions, read from `apps/api/node_modules`:

| Package | `package.json` range | Installed |
|---|---|---|
| `bullmq` | `^5.80.8` | 5.81.5 |
| `ioredis` | `^5.11.1` | 5.11.1 |

---

## Why work goes in the background

Four reasons, and this repo needs all four.

### 1. HTTP requests time out

The app sets a hard deadline on every route:

```ts
// apps/api/src/app.ts
// Hard request deadline. SSE routes return their Response immediately and
// stream afterwards, so this only bounds time-to-first-byte for them.
app.use("/api/*", timeout(120_000));
app.use("/v1/*", timeout(120_000));
```

120 seconds. A multi-agent graph with a planner, a researcher, a coder and a
reviewer does not fit in that, and the platform would cut it off anyway — Next
declares `maxDuration = 120` to match.

### 2. The user should not be watching a spinner

The orchestration route says it plainly:

```ts
// apps/api/src/routes/jobs/orchestration.ts
// POST /api/jobs/:jobId/start — dispatch the graph.
//
// Queued by default so the request never holds a connection open for the
// length of a model run.
orchestrationRouter.post("/:jobId/start", async (c) => {
```

### 3. Work survives the request

If the browser tab closes, the HTTP request is gone and so is the work. A job in
Redis keeps running.

### 4. Retries and scheduling need somewhere to live

`attempts: 3` with exponential backoff is meaningless without a queue that owns
the job after the response is sent. Same for `15 * * * *`.

---

## BullMQ, concretely

BullMQ is a Redis-backed job queue. Three abstractions:

| Concept | What it is | Here |
|---|---|---|
| **Queue** | the named list of jobs | `layerflow`, constant `DEFAULT_QUEUE` |
| **Job** | one unit of work: a name + a JSON payload + options | `{ name: "orchestrate", data: {...} }` |
| **Worker** | a process that pulls jobs off the queue and runs them | `apps/api/src/worker.ts` |

BullMQ stores everything in Redis under a namespaced key prefix. The default
prefix is `bull`, and the queue name becomes the next segment — so this repo's
keys are `bull:layerflow:*`. You can verify this against a live box:

```bash
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

(from `infra/README.md`). Lists like `bull:layerflow:wait`, `:active`,
`:delayed`, `:completed`, `:failed`, `:repeat` are the queue's state.

### Two Redis connections, on purpose

BullMQ requires `maxRetriesPerRequest: null`. The shared client cannot provide
that, so there are two:

```ts
// apps/api/src/redis/client.ts
/**
 * Shared Redis client for budgets, rate limits, and caching.
 * BullMQ gets its own connections (it requires maxRetriesPerRequest: null).
 */
export const redis = new Redis(getEnv().REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  retryStrategy(times: number) {
    const delay = Math.min(500 * 2 ** Math.min(times, 6), 30_000);
    if (times > 120) {
      // ~25 minutes of attempts; stop retrying and surface a fatal error.
      return null;
    }
    return delay;
  },
  enableOfflineQueue: true,
});

/** Fresh connection with BullMQ-compatible settings. */
export function createBullConnection(): Redis {
  return new Redis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
}
```

BullMQ uses blocking commands (`BRPOPLPUSH` and friends) to wait for work.
ioredis requires `maxRetriesPerRequest: null` for those, because a retry timer
against a blocking command deadlocks the worker. Everything else — rate limits,
budgets, the cache — uses the shared client with `maxRetriesPerRequest: 2` and a
bounded retry budget, so a dead Redis cannot spin the API process forever.

### The whole producer module

`apps/api/src/jobs/queues.ts` is 126 lines and contains everything on the
producer side:

```ts
import { Queue } from "bullmq";
import { createBullConnection } from "../redis/client";
import type { AgentRow } from "../db/schema/agents";

/**
 * BullMQ job plumbing. All jobs go through one "default" queue and are
 * dispatched by job name to a processor in src/jobs/processors/.
 *
 * NOTE: deviation from docs — we use BullMQ on Redis instead of Upstash
 * QStash + a separate worker app. See apps/api/README.md.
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
  | "embeddings-backfill"
  // Multi-agent orchestration. Runs on the worker because a graph can take
  // minutes; the HTTP route only enqueues.
  | "orchestrate";

let queue: Queue | undefined;

export function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(DEFAULT_QUEUE, { connection: createBullConnection() });
  }
  return queue;
}

/** Enqueue a job for the worker (src/worker.ts). */
export async function enqueue<T extends object>(name: JobName, payload: T): Promise<string> {
  const job = await getQueue().add(name, payload, {
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: { count: 1_000 },
    removeOnFail: { count: 5_000 },
  });
  return job.id ?? "";
}
```

That comment about Upstash QStash is worth keeping in mind: this was a
deliberate architecture change, not the original plan.

### The `JobName` union — all 14, from source

`JobName` is a TypeScript string-literal union. That is not decoration: it is
what makes `processors[job.name as JobName]` return a typed function, and what
makes a typo in an `enqueue()` call a compile error rather than a job that sits
in Redis forever.

| Job name | What it does |
|---|---|
| `example` | no-op; the template for new processors |
| `compare` | model comparison |
| `embeddings` | embed memories |
| `memory-extract` | pull facts out of a session |
| `usage-rollup` | recompute `usage_rollups` from the ledger + reconcile Redis |
| `budget-alerts` | 50/80/100% owner emails, DB-deduped |
| `weekly-digest` | per-workspace usage summary, Mondays |
| `rescue` | rescue a stuck run |
| `agent` | run one agent run |
| `agent-maintenance` | prune/decay agent memory |
| `agent-scheduled` | fired by a per-agent cron scheduler |
| `embeddings-backfill` | backfill embeddings for old rows |
| `orchestrate` | run a multi-agent graph |

`orchestrate` has a comment on it that explains the whole file:

```ts
  // Multi-agent orchestration. Runs on the worker because a graph can take
  // minutes; the HTTP route only enqueues.
  | "orchestrate";
```

---

## Producer: `enqueue()` in practice

The signature is `enqueue(name, payload)` and it returns the job id. Three real
call sites.

### From an HTTP route — orchestration start

```ts
// apps/api/src/routes/jobs/orchestration.ts
try {
  await enqueue("orchestrate", {
    workspaceId,
    jobId,
    userId: c.get("userId") ?? null,
    cwd: body.data.cwd ?? null,
  });
  return c.json({ queued: true, jobId }, 202);
} catch {
  // No worker available. Running inline beats leaving a job that looks
  // started and never dispatches — the exact failure the audit flagged.
  const report = await orchestrate(workspaceId, jobId, { run });
  return c.json({ report, ranInline: true, reason: "queue unavailable" });
}
```

The payload is **flat and self-contained**. `workspaceId`, `jobId`, `userId`,
`cwd` — everything the worker needs to reconstruct context, with no dependency
on a request context that no longer exists. This is not incidental. A worker
executing this minutes later has no access to the Hono context.

### From a route — resuming after an approval

```ts
// apps/api/src/routes/jobs/approvals.ts
const run = agentRunner({ workspaceId, userId: c.get("userId") });

try {
  await enqueue("orchestrate", {
    workspaceId,
    jobId,
    userId: c.get("userId") ?? null,
    cwd: null,
  });
  return c.json({ ...result, resumed: true, queued: true });
} catch {
  // No worker. Running inline beats leaving an approved draft stranded.
  const report = await orchestrate(workspaceId, jobId, { run });
  return c.json({ ...result, resumed: true, queued: false, report });
}
```

Same fallback, same reasoning. An approval that does not resume is the failure
mode that made the gate decorative in the first place — the module comment in
`approvals.ts` says exactly that.

### From a processor — chaining

```ts
// apps/api/src/jobs/processors/agent-scheduled.ts
const [run] = await db
  .insert(agentRuns)
  .values({ agentId, workspaceId, input: `Scheduled run.\n\nGoal: ${goal}`, status: "queued" })
  .returning();

await enqueue("agent", { agentRunId: run.id, agentId, workspaceId });
```

A processor can enqueue. `agent-scheduled` does the bookkeeping (guard against
storms, insert the run row) and hands the actual work to `agent`.

### The lazy singleton

```ts
let queue: Queue | undefined;

export function getQueue(): Queue {
  if (!queue) {
    queue = new Queue(DEFAULT_QUEUE, { connection: createBullConnection() });
  }
  return queue;
}
```

Module-level cache. Constructing a `Queue` opens a Redis connection, so doing it
per-call would exhaust connections under load. `closeQueues()` closes it on
shutdown:

```ts
/** Graceful shutdown helper. */
export async function closeQueues(): Promise<void> {
  if (queue) await queue.close();
}
```

Called from both `apps/api/src/index.ts` and `apps/api/src/worker.ts`.

---

## Consumer: the worker process

`apps/api/src/worker.ts` is a separate entry point (`npm run worker`), a separate
Docker container (`lf-worker` in `infra/compose.vps.yml`), and the only thing
that runs processors.

### Dispatch by name

```ts
const worker = new Worker(
  DEFAULT_QUEUE,
  async (job) => {
    const processor = processors[job.name as JobName];
    if (!processor) {
      throw new Error(`No processor registered for job "${job.name}"`);
    }
    await processor(job);
  },
  {
    connection: createBullConnection(),
    concurrency: 5,
  },
);
```

`processors` is a plain map, `Partial<Record<JobName, JobProcessor>>`:

```ts
// apps/api/src/jobs/processors/index.ts
export type JobProcessor = (job: Job) => Promise<void>;

/** Map job name → processor. The worker dispatches by job.name. */
export const processors: Partial<Record<JobName, JobProcessor>> = {
  example: processExample,
  compare: processCompare,
  embeddings: processEmbeddings,
  "memory-extract": processMemoryExtract,
  "usage-rollup": processUsageRollup,
  "budget-alerts": processBudgetAlerts,
  "weekly-digest": processWeeklyDigest,
  rescue: processRescue,
  agent: processAgent,
  "agent-maintenance": processAgentMaintenance,
  "agent-scheduled": processAgentScheduled,
  "embeddings-backfill": processEmbeddingsBackfill,
  orchestrate: processOrchestrate,
};
```

`Partial` is deliberate — it is what lets the worker check `if (!processor)`
instead of crashing on `undefined`. The `as JobName` cast is needed because
`job.name` is typed as `string` by BullMQ; it is the one place in this pipeline
where a typo would not be caught by the compiler, which is exactly why the
explicit `if (!processor) throw` follows it.

### `concurrency: 5`

Five jobs run at once per worker process. Three things follow:

| Consequence | Detail |
|---|---|
| A long `orchestrate` occupies a slot | With 5 slots, five concurrent graph runs starve every other job type |
| Concurrency is **per process** | Running two workers gives 10, and job ordering across them is not guaranteed |
| It is not per-queue | BullMQ has no built-in per-job-name concurrency; the orchestration module handles its own parallelism internally |

The memory limit on the worker container is 384 MB, and the command caps the
heap:

```yaml
# infra/compose.vps.yml
worker:
  command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

### Events

```ts
worker.on("completed", (job) => {
  logger.info({ jobId: job.id, name: job.name }, "job completed");
});

worker.on("failed", (job, err) => {
  logger.error({ jobId: job?.id, name: job?.name, err }, "job failed");
  captureException(err, { jobId: job?.id, jobName: job?.name });
});
```

Every failure goes to Sentry with the job id and name attached, which is what
makes a stuck job traceable after the fact.

### Graceful shutdown

```ts
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("worker shutting down");
  await worker.close();
  await closeQueues().catch(() => undefined);
  await flushSentry();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
```

`worker.close()` waits for in-flight jobs to finish rather than killing them.
The `shuttingDown` guard makes a second `SIGTERM` (Docker does send one) a
no-op. `flushSentry()` before exit matters — without it, the error that caused
the shutdown is the one that never gets reported.

---

## Job options, and what each one buys

From `enqueue()`:

```ts
const job = await getQueue().add(name, payload, {
  attempts: 3,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
});
```

### `attempts: 3`

Three tries total, not three retries. The job runs; on throw, it is rescheduled;
if it throws again, rescheduled again; the third throw is terminal.

### `backoff: { type: "exponential", delay: 2_000 }`

| Attempt | Wait before it | Cumulative |
|---|---|---|
| 1st | — | 0 |
| 2nd | 2 s | 2 s |
| 3rd | 4 s | 6 s |

The point of backoff is not politeness — it is that a provider that returned
503 thirty seconds ago will probably return 503 for the next few seconds.
Retrying instantly converts a transient blip into a burst that keeps the
provider down.

### `removeOnComplete: { count: 1_000 }`

Keep the **last 1 000** completed jobs, drop older ones. Completed jobs are
useless for correctness but useful for "did this run?" and "how long did it
take?". Without this, Redis grows without bound; a queue that has been up for a
year will eventually exhaust the 256 MB the container is capped at.

### `removeOnFail: { count: 5_000 }`

Keep the last 5 000 **failed** jobs. This is the closest thing this repo has to
a dead-letter queue — see the section below.

### Options this repo does *not* use

| Option | Status here | When you would want it |
|---|---|---|
| `delay` | not used in `enqueue()` | "run this in 20 minutes" as a one-shot; repeatable schedules use `JobScheduler` instead |
| `jobId` | not used | dedup: adding a job with an id that already exists is a no-op |
| `repeat` / `pattern` | replaced by `upsertJobScheduler` | cron; `JobScheduler` is the newer API and is idempotent by scheduler id |
| `priority` | not used | run approval-driven jobs before rollups |

---

## At-least-once delivery, and why handlers must be idempotent

**BullMQ delivers each job at least once, and possibly more than once.** Not
"exactly once". Not "at most once". At least once.

Three separate things cause a duplicate:

1. **A retry after a partial failure.** The processor did the work, then threw
   on a `logger.info` at the end. The job failed, BullMQ retries, the work
   happens again.
2. **A worker crash mid-job.** The work was done; the process died before
   acknowledging. BullMQ re-delivers.
3. **A stalled-job reclaim.** A job that has been `active` too long is assumed
   dead and returned to the queue.

So: **a processor must be safe to run twice.** This is not optional advice; it
is the contract. The codebase says so in several places:

```ts
// apps/api/src/jobs/processors/usage-rollup.ts
/**
 * `usage-rollup` job: recompute usage_rollups from the immutable ledger and
 * reconcile Redis budget counters against Postgres.
 *
 * Payload (all optional): { days?: string[]; reconcile?: boolean; heal?: boolean }
 * Defaults to [yesterday, today] UTC with healing reconciliation — the whole
 * operation is idempotent, so overlapping runs are harmless.
 */
```

```ts
// apps/api/src/jobs/processors/budget-alerts.ts
/**
 * `budget-alerts` job: evaluate every workspace budget for the current
 * period and email owners at the warning (alertAtPct, default 80%) and
 * blocked (100%) thresholds. Duplicate suppression is DB-backed
 * (email_events.dedupe_key), so this can run as often as needed.
 */
```

```ts
// apps/api/src/jobs/processors/weekly-digest.ts
/**
 * `weekly-digest` job: one usage summary email per workspace per ISO week.
 * Deduped in Postgres (email_events), safe to re-run.
 */
```

### The techniques, in this repo

| Technique | Example |
|---|---|
| **Rebuild, do not increment** | `usage-rollup` deletes and re-derives from the immutable ledger |
| **Unique natural key** | `email_events.dedupe_key` — `budget-alert:ws_x:2026-07:80` |
| **Compare-and-set** | `job_approvals` partial unique index: one pending decision per step |
| **Insert-if-absent** | `raiseApproval` returns the existing pending approval rather than opening a second |
| **Early return** | `processAgentScheduled` returns without doing anything if the agent is not active |

`raiseApproval` is the clearest one:

```ts
// apps/api/src/services/jobs/approvals.ts
const existing = await db.select().from(jobApprovals).where(
  and(
    eq(jobApprovals.jobId, jobId),
    eq(jobApprovals.jobAgentId, participant.id),
    eq(jobApprovals.status, "pending"),
  ),
);
if (existing.length > 0) return toDto(existing[0]);
```

Idempotent per step: if an approval is already pending for this participant,
the existing one is returned rather than a second one being opened. Two open
rows would mean two people approving the same draft and two things shipping.

### The one place that deliberately does *not* retry

```ts
// apps/api/src/jobs/processors/orchestrate.ts
// A blocked or failed graph is a real outcome, not a crash — throwing here
// would make BullMQ retry the whole graph, re-running steps that already
// spent money. The job row already records what happened.
if (report.deadlock) {
  logger.warn({ jobId, deadlock: report.deadlock }, "orchestration deadlocked");
}
```

This is the correct instinct and worth internalising: **throwing is a signal to
retry**, so throw only for transient failures. A business outcome — a deadlocked
graph, a blocked step — is not a crash. Rethrowing it would re-run steps that
already spent real money.

---

## Scheduled and repeatable jobs

### Three core schedules, registered at worker startup

```ts
// apps/api/src/jobs/queues.ts
/**
 * Register repeatable jobs (idempotent — upsert by scheduler id). Called by
 * the worker on startup so exactly one schedule exists per job regardless of
 * how many workers run.
 *
 * The AI-spend-firewall wedge only runs the core spend jobs:
 *
 *   usage-rollup   hourly at :15  — recompute rollups + reconcile Redis
 *   budget-alerts  every 15 min   — 50/80/100% owner emails (DB-deduped)
 *   weekly-digest  Mondays 09:00Z — per-workspace usage summary (DB-deduped)
 *
 * Legacy agent/embeddings schedulers are explicitly removed (not just unset)
 * so leftover repeatables from prior deploys stop firing.
 */
export async function registerScheduledJobs(): Promise<void> {
  const q = getQueue();
  await q.upsertJobScheduler("usage-rollup-hourly", { pattern: "15 * * * *" }, {
    name: "usage-rollup",
    data: {},
  });
  await q.upsertJobScheduler("budget-alerts-15min", { pattern: "*/15 * * * *" }, {
    name: "budget-alerts",
    data: {},
  });
  await q.upsertJobScheduler("weekly-digest-monday", { pattern: "0 9 * * 1" }, {
    name: "weekly-digest",
    data: {},
  });
  // Wedge: no agent-maintenance / embeddings-backfill schedulers.
  await q.removeJobScheduler("agent-maintenance-hourly").catch(() => undefined);
  await q.removeJobScheduler("embeddings-backfill-daily").catch(() => undefined);
}
```

Four things to copy:

| Detail | Why |
|---|---|
| **Idempotent by scheduler id** | `upsertJobScheduler("usage-rollup-hourly", …)` — three workers starting simultaneously still produce one schedule |
| **`pattern`, not `every`** | Cron patterns survive DST and are readable six months later. `every: 3600000` drifts. |
| **Off the hour** | `15 * * * *`, not `0 * * * *`. Every deploy, every agent, every `usage-rollup` would fire at `:00` and stampede Redis. |
| **`removeJobScheduler`, not "don't add it"** | Un-adding a schedule in code does not remove the one BullMQ already stored. It has to be explicitly removed or it fires forever. |

The last row is a real bug class and the comment names it: *"Legacy
agent/embeddings schedulers are explicitly removed (not just unset) so leftover
repeatables from prior deploys stop firing."*

Registration happens in `worker.ts`:

```ts
registerScheduledJobs()
  .then(() => logger.info("repeatable jobs registered (usage-rollup, budget-alerts, weekly-digest)"))
  .catch((err) => {
    logger.error({ err }, "failed to register repeatable jobs");
    captureException(err);
  });
```

Note it does **not** block startup — a scheduler failure must not stop the
worker from consuming jobs.

### Per-agent scheduling

```ts
// apps/api/src/jobs/queues.ts
/**
 * Keep the BullMQ per-agent scheduler in sync with the agent's stored
 * scheduleCron / scheduleTz / schedulingEnabled columns.
 *
 * - enabled + valid cron → upsert a JobScheduler that enqueues `agent-scheduled`
 * - disabled / no cron   → remove the scheduler so the agent stops firing
 *
 * The scheduler ID is deterministic (`agent:<agentId>`) so multiple workers
 * calling upsertJobScheduler is idempotent (BullMQ guarantees).
 */
export async function syncAgentSchedule(agent: AgentRow, enabledOverride?: boolean): Promise<void> {
  const q = getQueue();
  const schedulerId = `agent:${agent.id}`;
  const enabled = enabledOverride ?? agent.schedulingEnabled;

  if (enabled && agent.scheduleCron) {
    await q.upsertJobScheduler(
      schedulerId,
      { pattern: agent.scheduleCron, tz: agent.scheduleTz ?? undefined },
      {
        name: "agent-scheduled",
        data: { agentId: agent.id, workspaceId: agent.workspaceId },
      },
    );
  } else {
    await q.removeJobScheduler(schedulerId).catch(() => undefined);
  }
}
```

The user configures a cron in the database; this function mirrors it into
BullMQ. The **deterministic scheduler id** (`agent:<agentId>`) is what makes it
idempotent — two workers syncing the same agent both upsert the same id, and one
schedule results.

And `agent-scheduled` is a storm guard, because a cron that fires while the
previous run is still going would pile up work:

```ts
// apps/api/src/jobs/processors/agent-scheduled.ts
// Storm guard: skip if there's already a queued or running job for this agent.
const active = await db
  .select({ count: sql<number>`count(*)::int` })
  .from(agentRuns)
  .where(
    and(
      eq(agentRuns.agentId, agentId),
      eq(agentRuns.workspaceId, workspaceId),
      sql`${agentRuns.status} IN ('queued', 'running')`,
    ),
  );
if ((active[0]?.count ?? 0) > 0) {
  logger.info({ agentId }, "scheduled run: active run exists, skipping");
  return;
}
```

Three guards in one processor: agent missing, agent not active, run already in
flight. Each is an early `return`, which is also what makes the processor safe
to run twice.

---

## Failed jobs and the dead-letter question

**This repo has no explicit dead-letter queue.** Being precise about what
exists instead:

1. A job that throws is retried (`attempts: 3`, exponential backoff).
2. After the third failure it moves to BullMQ's `failed` set.
3. `removeOnFail: { count: 5_000 }` keeps the most recent 5 000 there — they are
   inspectable via the Redis list, and they age out.
4. `worker.on("failed")` logs the error **and** sends it to Sentry.

So a permanently failing job is: in Redis (up to 5 000 of them), in the logs,
and in Sentry. Nobody is emailed, and nothing retries on a schedule.

The practical consequence: **if a job is failing and nothing is watching
Sentry, it will fail forever quietly.** For the jobs in this repo that is
partly mitigated by their own idempotency and self-correction:

| Job | Why a permanent failure is survivable |
|---|---|
| `usage-rollup` | Runs hourly; the next run recomputes from the immutable ledger and reconciles Redis, so a missed hour heals itself |
| `budget-alerts` | Runs every 15 min, deduped by `dedupe_key` — a missed alert still goes out next time |
| `weekly-digest` | Monday 09:00Z; a failure costs one week's summary |
| `orchestrate` | Does **not** self-heal. The job row records the failure; a human or a retry has to look |

If you add a job where a permanent failure is not acceptable, the honest options
are: send to Sentry with an alert rule on it, or add a `failed` handler that
emails. Neither exists as a shared mechanism today.

### Inspecting the queue by hand

```bash
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

`LLEN` on the wait list is the queue depth. The worker's own health endpoint
reports it too:

```ts
// apps/api/src/worker.ts
healthApp.get("/health", async (c) => {
  const checks: { redis: boolean; queueDepth: number } = { redis: false, queueDepth: 0 };
  try {
    const pong = await redis.ping();
    checks.redis = pong === "PONG";
  } catch {
    checks.redis = false;
  }
  try {
    const queue = getQueue();
    const jobCounts = await queue.getJobCounts("waiting", "active", "delayed");
    checks.queueDepth = (jobCounts.waiting ?? 0) + (jobCounts.active ?? 0);
  } catch {
    checks.queueDepth = -1;
  }
  const ok = checks.redis;
  return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);
});
```

---

## The worker healthcheck is disabled, on purpose

This is the operational fact most likely to confuse you on day one.

The image's `HEALTHCHECK` probes port 8787 — the API port:

```dockerfile
# apps/api/Dockerfile
# Container-level liveness probe.
#
# NOTE: this probes the API port. The worker process does not listen on 8787,
# so when the image runs as the worker this reports unhealthy forever. The
# compose file disables the healthcheck for that reason rather than leaving a
# permanently-red status on a container that is working fine.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
```

And the compose file turns it off for the worker container:

```yaml
# infra/compose.vps.yml
worker:
  image: layerflow/worker:latest
  container_name: lf-worker
  command: ["node", "--max-old-space-size=256", "dist/worker.js"]
  # The image HEALTHCHECK probes 8787, which the worker never listens on, so
  # it reports unhealthy forever. Disabled rather than left lying.
  healthcheck:
    disable: true
```

One image serves both processes; the default `CMD` is the API; the worker
overrides it. The healthcheck was written for the API and is meaningless for the
worker.

### The worker *does* have a health endpoint — on a different port

```ts
// apps/api/src/worker.ts
// Start health server on a separate port so the worker's health is reachable
// independently of the API process.
const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT ?? 9091);
serve({ fetch: healthApp.fetch, port: HEALTH_PORT }, (info) => {
  logger.info({ port: info.port }, "worker health endpoint started");
});
```

Port 9091 by default, overridable with `WORKER_HEALTH_PORT`. It is **not
published** in `compose.vps.yml` — the worker service has no `ports:` entry at
all, because it is reachable only on the Docker network.

### What this means operationally

| Fact | Consequence |
|---|---|
| `docker ps` shows the worker as running | **Not** evidence that the BullMQ consumer is alive |
| The healthcheck is `disable: true` | Docker will not restart it even if it wedges |
| The real check is `GET :9091/health` on the Docker network | reports `redis` and `queueDepth` |
| `infra/README.md` says it explicitly | *"A container being `Up` is not proof the worker works."* |

The documented manual check:

```bash
docker logs --tail 50 lf-worker
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

And `pnpm check:vps` automates it, including *"worker logs contain no error /
fatal / ECONNREFUSED"*. This is a genuine gap — a dead consumer means jobs
accumulate in Redis until memory runs out and nothing tells anyone.

---

## Adding a new job type — the full checklist

Seven files. In order:

**1. `apps/api/src/jobs/queues.ts` — add the name to the union.**

```ts
export type JobName =
  | "example"
  // …
  | "your-new-job";        // ← here
```

This is what makes `enqueue("your-new-job", …)` compile.

**2. `apps/api/src/jobs/processors/your-new-job.ts` — write the handler.**

Start from the template, which exists precisely so you do not have to guess:

```ts
// apps/api/src/jobs/processors/example.ts
/**
 * No-op example processor showing the pattern: one file per job, exporting
 * a handler. Register it in processors/index.ts under its job name.
 */
export async function processExample(job: Job): Promise<void> {
  logger.info({ jobId: job.id, data: job.data }, "example job processed");
}
```

Declare the payload type — `OrchestratePayload` and `AgentJobPayload` are both
exported interfaces:

```ts
export interface OrchestratePayload {
  workspaceId: string;
  jobId: string;
  userId?: string | null;
  cwd?: string | null;
}
```

**Make it idempotent.** Ask: if this runs twice, what happens twice? Rebuild
rather than increment; use a unique natural key; early-return on work already
done.

**Decide what happens on business failure.** `processOrchestrate` deliberately
does not throw when the graph deadlocks, because throwing means retry and a
retry re-spends. That judgement belongs to you, per job.

**3. `apps/api/src/jobs/processors/index.ts` — import and register.**

```ts
import { processYourNewJob } from "./your-new-job";

export const processors: Partial<Record<JobName, JobProcessor>> = {
  // …
  "your-new-job": processYourNewJob,
};
```

**4. Enqueue it** from a route or another processor:

```ts
await enqueue("your-new-job", { workspaceId, someId });
```

**5. If it is scheduled**, add to `registerScheduledJobs()`:

```ts
await q.upsertJobScheduler("your-job-hourly", { pattern: "30 * * * *" }, {
  name: "your-new-job",
  data: {},
});
```

Pick an off-the-hour minute. Use a stable scheduler id so the upsert is
idempotent.

**6. Add a rate limit** if the route that enqueues it can be spammed. Starting
a run spends money: `/api/jobs/:jobId/start` is limited to 5/min.

**7. Test it.** `apps/api/src/test/worker-jobs.test.ts` is the pattern; its
header states the requirement:

```ts
/**
 * … must be idempotent (safe to re-run / run from many workers) and must claim a
 * … keeps the dedupe row on disk so idempotency is testable.
 */
```

Run it twice. Assert the state is the same.

### Things that will bite you

| Trap | What to do |
|---|---|
| Payload references something not in Redis | Pass ids. The worker cannot reach your process memory. |
| Handler throws on a business outcome | Do not throw. Throw only for transient failures. |
| Scheduler added in code but never removed | Old ones keep firing. `removeJobScheduler` explicitly. |
| Cron at `:00` | Stampede. Use `:15`, `:30`. |
| Processor is not idempotent | Duplicate delivery will find it. |
| No Sentry alert on a permanently failing job | It fails silently. Watch the `failed` event. |
| Assuming `docker ps` proves the worker works | It does not. Check `:9091/health` or the Redis wait list. |

---

## A summary to remember

| Topic | The point |
|---|---|
| Why background work | 120 s HTTP deadline, user should not wait, survives the tab, enables retries and cron |
| BullMQ | Redis-backed queue: Queue (the list), Job (one unit), Worker (the process) |
| Queue name | `DEFAULT_QUEUE = "layerflow"` |
| Redis key prefix | `bull:layerflow:*` — `docker exec lf-redis redis-cli LLEN bull:layerflow:wait` |
| Two Redis clients | BullMQ needs `maxRetriesPerRequest: null` for blocking commands |
| `JobName` union | 14 literal names; a typo in `enqueue()` is a compile error |
| `getQueue()` | lazy singleton; `closeQueues()` on shutdown |
| `enqueue(name, payload)` | flat, self-contained payload; returns job id |
| Worker dispatch | `processors[job.name as JobName]`, `Partial` so a missing one throws cleanly |
| `concurrency: 5` | per process, not per job name; long graphs starve other types |
| `attempts: 3` | three total tries |
| `backoff: exponential, 2_000` | 2 s then 4 s; instant retry keeps a provider down |
| `removeOnComplete: { count: 1_000 }` | bounded Redis growth |
| `removeOnFail: { count: 5_000 }` | the closest thing to a dead-letter queue |
| At-least-once delivery | partial failure, crash, or stalled-job reclaim all re-deliver |
| Handler rule | be safe to run twice; throw only for transient failures |
| Idempotency techniques | rebuild-not-increment, unique natural key, compare-and-set, insert-if-absent |
| `orchestrate` does not throw on deadlock | a retry would re-run steps that already spent money |
| `upsertJobScheduler` | idempotent by scheduler id; safe from N workers |
| Cron, not `every` | survives DST, readable later |
| Off the hour | `15 * * * *` not `0 * * * *`; avoids the deploy stampede |
| `removeJobScheduler` | un-adding a schedule in code does not remove the stored one |
| `syncAgentSchedule` | DB cron mirrored into BullMQ; deterministic id `agent:<agentId>` |
| Storm guard | `agent-scheduled` skips when a run is already queued or running |
| No explicit DLQ | failed jobs live in the `failed` list, logs, and Sentry; nobody is emailed |
| Worker healthcheck disabled | the image probes 8787; the worker listens on 9091 (`WORKER_HEALTH_PORT`) |
| `docker ps` is not proof | *"A container being Up is not proof the worker works"* |
| Manual check | `docker logs --tail 50 lf-worker` + `redis-cli LLEN bull:layerflow:wait` |
| New job checklist | union → processor file → `processors/index.ts` → enqueue → schedule → rate limit → test |
| Cache stamps | spend the same; off the hour; idempotent handler |

---

**Next:** [06 — Auth and tenancy](06-auth-and-tenancy.md) →
then [07 — Security](07-security.md)

API conventions: [03 — API design](03-api-design.md) ·
Framework: [02 — Hono](02-hono.md) ·
Runtime: [01 — Node and HTTP](01-node-and-http.md)
