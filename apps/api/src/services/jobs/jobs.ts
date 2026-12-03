import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  createJobRequestSchema,
  listJobsQuerySchema,
  type CreateJobRequest,
  type JobDto,
  type JobTimelineResponse,
  type ListJobsQuery,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import {
  jobAgents,
  jobBlackboard,
  jobDependencies,
  jobHandoffs,
  jobTransitions,
  jobs,
  type JobAgentStatus,
  type JobOrigin,
  type JobState,
} from "../../db/schema/jobs";
import { logger } from "../../config/logger";
import { AppError } from "../../middleware/app-error";
import { trackEvent } from "../analytics/posthog";
import { readAll } from "./blackboard";
import { listApprovals } from "./approvals";

/**
 * Unified job lifecycle — Phase 2.
 *
 * Every piece of work in LayerFlow gets a job row: a chat exchange, a
 * terminal command, an agent run. That single container is what lets a job
 * started in the browser be finished in the terminal, and what makes cost
 * attributable to one number instead of three histories.
 */

// ── mapping ───────────────────────────────────────────────────────────

function toJobDto(row: typeof jobs.$inferSelect): JobDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    objective: row.objective,
    state: row.state as JobState,
    origin: row.origin as JobOrigin,
    budgetMicro: row.budgetMicro,
    reservedMicro: row.reservedMicro,
    spentMicro: row.spentMicro,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

// ── create / read ─────────────────────────────────────────────────────

export async function createJob(
  workspaceId: string,
  userId: string | undefined,
  input: CreateJobRequest,
): Promise<JobDto> {
  const parsed = createJobRequestSchema.parse(input);

  const [row] = await db
    .insert(jobs)
    .values({
      workspaceId,
      title: parsed.title ?? null,
      objective: parsed.objective ?? null,
      origin: parsed.origin,
      budgetMicro: parsed.budgetMicro ?? null,
    })
    .returning();

  await recordTransition(row.id, {
    toState: "open",
    reason: "created",
    detail: { origin: parsed.origin, userId: userId ?? null },
  });

  trackEvent({
    distinctId: userId || workspaceId,
    workspaceId,
    event: "job.created",
    properties: { origin: parsed.origin, hasBudget: parsed.budgetMicro != null },
  });

  return toJobDto(row);
}

export async function getJob(workspaceId: string, jobId: string): Promise<JobDto> {
  const row = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
  });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
  return toJobDto(row);
}

export async function listJobs(
  workspaceId: string,
  query: Partial<ListJobsQuery> = {},
): Promise<JobDto[]> {
  const parsed = listJobsQuerySchema.parse(query);

  const conditions = [eq(jobs.workspaceId, workspaceId)];
  if (parsed.state) conditions.push(eq(jobs.state, parsed.state));
  if (parsed.origin) conditions.push(eq(jobs.origin, parsed.origin));

  const rows = await db
    .select()
    .from(jobs)
    .where(and(...conditions))
    .orderBy(desc(jobs.createdAt))
    .limit(parsed.limit)
    .offset(parsed.offset);

  return rows.map(toJobDto);
}

/**
 * Record the objective once the user states it.
 *
 * Set on the first message of a chat thread, and by the terminal when a run
 * is claimed for an existing job. Kept separate from createJob because at
 * creation time we usually only have a title — the objective is what the user
 * actually asked for.
 */
export async function setJobObjective(
  workspaceId: string,
  jobId: string,
  objective: string,
): Promise<void> {
  const [row] = await db
    .update(jobs)
    .set({ objective: objective.slice(0, 10_000) })
    .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)))
    .returning({ id: jobs.id });

  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);

  await recordTransition(jobId, {
    toState: "objective_set",
    reason: objective.slice(0, 200),
  });
}

/**
 * Move a job between origins when work continues on another surface.
 *
 * This is the terminal hand-off: a thread opened in the browser, picked up
 * with `lf`, records that the job is now terminal-driven rather than starting
 * a second, disconnected container.
 */
export async function markJobOrigin(
  workspaceId: string,
  jobId: string,
  origin: JobOrigin,
): Promise<void> {
  await db
    .update(jobs)
    .set({ origin })
    .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)));
}

/**
 * Full timeline for one job: the job, its participants, and every state
 * change. This is what the UI renders as a single connected view across
 * chat, terminal and agents.
 */
export async function getJobTimeline(
  workspaceId: string,
  jobId: string,
): Promise<JobTimelineResponse> {
  const job = await getJob(workspaceId, jobId);

  const [agentRows, transitionRows, board, budget, approvals] = await Promise.all([
    db
      .select()
      .from(jobAgents)
      .where(eq(jobAgents.jobId, jobId))
      // Stored composition order, not createdAt — participants added in the
      // same millisecond share a timestamp and the pipeline came back shuffled.
      .orderBy(jobAgents.position),
    db
      .select()
      .from(jobTransitions)
      .where(eq(jobTransitions.jobId, jobId))
      .orderBy(jobTransitions.createdAt),
    // The shared state is the reason multi-agent exists, so it ships with the
    // timeline rather than costing a second request.
    readAll(workspaceId, jobId),
    getJobBudget(jobId),
    // Shipped with the timeline for the same reason as the blackboard: a
    // client polling a running job must be able to tell "running" from
    // "stopped waiting for a person" without a second request.
    listApprovals(workspaceId, jobId),
  ]);

  return {
    job,
    budget,
    approvals,
    blackboard: board,
    agents: agentRows.map((a) => ({
      id: a.id,
      jobId: a.jobId,
      role: a.role,
      agentId: a.agentId,
      parentAgentId: a.parentAgentId,
      status: a.status,
      permissions: a.permissions,
      costMicro: a.costMicro,
      requiresApproval: a.requiresApproval,
      blockedReason: a.blockedReason,
    })),
    transitions: transitionRows.map((t) => ({
      id: t.id,
      jobId: t.jobId,
      subjectId: t.subjectId,
      fromState: t.fromState,
      toState: t.toState,
      reason: t.reason,
      costMicro: t.costMicro,
      createdAt: t.createdAt.toISOString(),
    })),
  };
}

// ── state machine ─────────────────────────────────────────────────────

/** Legal moves. Anything else is a 409, not a silent no-op. */
const ALLOWED_TRANSITIONS: Record<JobState, JobState[]> = {
  open: ["running", "blocked", "cancelled"],
  running: ["blocked", "completed", "failed", "cancelled"],
  blocked: ["running", "cancelled", "failed"],
  completed: [],
  failed: [],
  cancelled: [],
};

export async function transitionJob(
  workspaceId: string,
  jobId: string,
  toState: JobState,
  reason?: string,
): Promise<JobDto> {
  const current = await getJob(workspaceId, jobId);

  if (current.state === toState) return current;

  if (!ALLOWED_TRANSITIONS[current.state as JobState].includes(toState)) {
    throw new AppError(
      409,
      "invalid_job_transition",
      `A job in "${current.state}" cannot move to "${toState}".`,
    );
  }

  const [updated] = await db
    .update(jobs)
    .set({
      state: toState,
      // Null rather than undefined: we must not clear a timestamp on a
      // transition that does not finish the job.
      completedAt:
        toState === "completed" || toState === "failed" || toState === "cancelled"
          ? new Date()
          : current.completedAt
            ? new Date(current.completedAt)
            : null,
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)))
    .returning();

  await recordTransition(jobId, {
    fromState: current.state,
    toState,
    reason,
  });

  return toJobDto(updated);
}

/** Append-only. Never updated, never deleted — this is the audit record. */
export async function recordTransition(
  jobId: string,
  input: {
    subjectId?: string | null;
    fromState?: string | null;
    toState: string;
    reason?: string | null;
    costMicro?: number;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(jobTransitions).values({
    jobId,
    subjectId: input.subjectId ?? null,
    fromState: input.fromState ?? null,
    toState: input.toState,
    reason: input.reason ?? null,
    costMicro: input.costMicro ?? 0,
    detail: input.detail ?? {},
  });
}

// ── participants ──────────────────────────────────────────────────────

export async function addJobAgent(
  workspaceId: string,
  jobId: string,
  input: {
    role: string;
    agentId?: string | null;
    parentAgentId?: string | null;
    permissions?: string[];
    /**
     * Composition order. Defaults to the next slot so callers that do not care
     * still get a stable, monotonic order.
     */
    position?: number;
    /** A human must sign off this step before the job continues. */
    requiresApproval?: boolean;
  },
) {
  // Next slot after whatever is already composed, so a caller that does not
  // pass a position still gets a monotonic order.
  let position = input.position;
  if (position === undefined) {
    const [{ max }] = await db
      .select({ max: sql<number | null>`max(position)` })
      .from(jobAgents)
      .where(eq(jobAgents.jobId, jobId));
    position = (max ?? -1) + 1;
  }

  const [row] = await db
    .insert(jobAgents)
    .values({
      jobId,
      workspaceId,
      role: input.role,
      position,
      agentId: input.agentId ?? null,
      parentAgentId: input.parentAgentId ?? null,
      permissions: input.permissions ?? [],
      requiresApproval: input.requiresApproval ?? false,
    })
    .returning();

  await recordTransition(jobId, {
    subjectId: row.id,
    toState: "pending",
    reason: "participant_added",
    detail: { role: input.role },
  });

  return row;
}

export async function setJobAgentStatus(
  workspaceId: string,
  jobId: string,
  participantId: string,
  status: JobAgentStatus,
  reason?: string,
) {
  const [row] = await db
    .update(jobAgents)
    .set({
      status,
      startedAt: status === "running" ? new Date() : undefined,
      completedAt:
        status === "completed" || status === "failed" || status === "skipped"
          ? new Date()
          : undefined,
      // Persist the reason alongside the status. Without it a blocked step can
      // only say "blocked", which is the one thing the person looking at it
      // most needs to know more of.
      blockedReason:
        status === "blocked" ? (reason ?? "blocked") : status === "running" ? null : undefined,
    })
    .where(
      and(
        eq(jobAgents.id, participantId),
        eq(jobAgents.jobId, jobId),
        eq(jobAgents.workspaceId, workspaceId),
      ),
    )
    .returning();

  if (!row) throw new AppError(404, "participant_not_found", `No participant ${participantId}`);

  await recordTransition(jobId, {
    subjectId: participantId,
    toState: status,
    reason,
  });

  return row;
}

/** Settle cost onto one participant. Answers "which agent is expensive?". */
export async function chargeJobAgent(
  jobId: string,
  participantId: string,
  costMicro: number,
): Promise<void> {
  if (costMicro <= 0) return;
  await db
    .update(jobAgents)
    .set({ costMicro: sql`${jobAgents.costMicro} + ${costMicro}` })
    .where(and(eq(jobAgents.id, participantId), eq(jobAgents.jobId, jobId)));
}

/** Roll cost up onto the job, used when a job settles. */
export async function chargeJob(jobId: string, costMicro: number): Promise<void> {
  if (costMicro <= 0) return;
  await db
    .update(jobs)
    .set({ spentMicro: sql`${jobs.spentMicro} + ${costMicro}` })
    .where(eq(jobs.id, jobId));
}

/**
 * Participants whose dependencies are all satisfied — i.e. who may run now.
 *
 * Parallel where independent, blocking where required. Returns an empty
 * array when nothing is runnable, which is how the orchestrator detects a
 * deadlock (no runnable participant and none completed).
 */
export async function runnableParticipants(
  workspaceId: string,
  jobId: string,
): Promise<{ id: string; role: string; agentId: string | null }[]> {
  const all = await db
    .select()
    .from(jobAgents)
    .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.workspaceId, workspaceId)));

  const deps = await db
    .select()
    .from(jobDependencies)
    .where(eq(jobDependencies.jobId, jobId));
  const byId = new Map(all.map((a) => [a.id, a]));

  const pending = all.filter((a) => a.status === "pending");
  const ready = pending.filter((a) => {
    const blockers = deps.filter((d) => d.agentId === a.id);
    return blockers.every((b) => {
      const upstream = byId.get(b.dependsOnAgentId);
      return !upstream || upstream.status === "completed" || upstream.status === "skipped";
    });
  });

  return ready.map((a) => ({ id: a.id, role: a.role, agentId: a.agentId }));
}

export async function getJobBudget(jobId: string) {
  const row = await db.query.jobs.findFirst({ where: eq(jobs.id, jobId) });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
  return {
    budgetMicro: row.budgetMicro,
    reservedMicro: row.reservedMicro,
    spentMicro: row.spentMicro,
    remainingMicro:
      row.budgetMicro === null
        ? null
        : Math.max(0, row.budgetMicro - row.spentMicro - row.reservedMicro),
  };
}

/**
 * RULE 2 — ONE BUDGET ACROSS THE FLEET.
 *
 * Claim a slice of the job's shared pool before work starts.
 *
 * Deliberately a SQL compare-and-set rather than a read-then-write: the
 * remaining figure is computed in the UPDATE's WHERE clause, so twenty
 * concurrent agents cannot each read "10 left" and all claim it. That is the
 * same class of bug the request-level budget engine exists to prevent, and it
 * would be absurd to reintroduce it one layer up.
 *
 * A job with no budgetMicro is unlimited, and any claim succeeds.
 */
export async function reserveJobBudget(
  jobId: string,
  estimateMicro: number,
): Promise<{ allowed: boolean; remainingMicro: number | null; reason?: string }> {
  const estimate = Math.max(0, Math.floor(estimateMicro));

  const [row] = await db
    .update(jobs)
    .set({ reservedMicro: sql`${jobs.reservedMicro} + ${estimate}` })
    .where(
      and(
        eq(jobs.id, jobId),
        // Unlimited jobs, or jobs with room, pass. The comparison happens
        // inside the statement so the read and the increment cannot interleave.
        sql`(${jobs.budgetMicro} IS NULL OR ${jobs.budgetMicro} >= ${jobs.spentMicro} + ${jobs.reservedMicro} + ${estimate})`,
      ),
    )
    .returning({ budgetMicro: jobs.budgetMicro, reservedMicro: jobs.reservedMicro, spentMicro: jobs.spentMicro });

  if (!row) {
    // Either the job has no room, or it does not exist. Distinguish so the
    // caller gets an accurate reason instead of blaming the budget for a
    // missing job.
    const current = await db.query.jobs.findFirst({
      where: eq(jobs.id, jobId),
      columns: { budgetMicro: true },
    });
    if (!current) {
      throw new AppError(404, "job_not_found", `No job ${jobId}`);
    }
    return {
      allowed: false,
      remainingMicro: 0,
      reason: "job_budget_exceeded",
    };
  }

  await recordTransition(jobId, {
    toState: "budget_reserved",
    costMicro: estimate,
    reason: "reserve",
  });

  return {
    allowed: true,
    remainingMicro:
      row.budgetMicro === null
        ? null
        : Math.max(0, row.budgetMicro - row.spentMicro - row.reservedMicro),
  };
}

/**
 * Give an unspent reservation back. Called when work fails before spending.
 *
 * Without this a failed attempt silently eats the job's budget, and a job
 * with a tight cap starves itself through no fault of its own.
 */
export async function releaseJobBudget(jobId: string, estimateMicro: number): Promise<void> {
  const amount = Math.max(0, Math.floor(estimateMicro));
  if (amount === 0) return;
  await db
    .update(jobs)
    .set({ reservedMicro: sql`greatest(0, ${jobs.reservedMicro} - ${amount})` })
    .where(eq(jobs.id, jobId));
}

// ── agent runs ────────────────────────────────────────────────────────

/** The job links an agent run carries. */
export interface AgentRunJobLink {
  workspaceId: string;
  jobId: string | null;
  jobAgentId: string | null;
}

/** Participant states that still have work ahead of them. */
const LIVE_PARTICIPANT_STATES: JobAgentStatus[] = ["pending", "running", "blocked"];

/**
 * An agent run started: its participant is running, and so is a job the run
 * opened for itself (origin "agent"). Best-effort: job bookkeeping must never
 * fail the run.
 */
export async function startAgentRunJob(run: AgentRunJobLink): Promise<void> {
  if (!run.jobId) return;
  try {
    if (run.jobAgentId) {
      await setJobAgentStatus(run.workspaceId, run.jobId, run.jobAgentId, "running", "agent run started");
    }
    const job = await getJob(run.workspaceId, run.jobId);
    if (job.origin === "agent" && (job.state === "open" || job.state === "blocked")) {
      await transitionJob(run.workspaceId, run.jobId, "running", "agent run started");
    }
  } catch (err) {
    logger.warn({ err, jobId: run.jobId }, "job start bookkeeping failed for agent run");
  }
}

/**
 * An agent run ended: settle its participant, then the job, when the run
 * opened that job and nothing else in it is still live. A run that joined a
 * chat's job settles only its own participant: the conversation goes on.
 *
 * `blocked` is a run waiting on a human (clarification); its job waits too.
 */
export async function settleAgentRunJob(
  run: AgentRunJobLink,
  outcome: "completed" | "failed" | "blocked",
  reason?: string,
): Promise<void> {
  if (!run.jobId) return;
  try {
    if (run.jobAgentId) {
      await setJobAgentStatus(run.workspaceId, run.jobId, run.jobAgentId, outcome, reason);
    }
    const job = await getJob(run.workspaceId, run.jobId);
    if (job.origin !== "agent") return;

    if (outcome === "blocked") {
      if (job.state === "running") await transitionJob(run.workspaceId, run.jobId, "blocked", reason);
      return;
    }

    const [live] = await db
      .select({ id: jobAgents.id })
      .from(jobAgents)
      .where(and(eq(jobAgents.jobId, run.jobId), inArray(jobAgents.status, LIVE_PARTICIPANT_STATES)))
      .limit(1);
    if (live) return;

    // A run that never started (queue down, agents paused) leaves its job
    // open, and open → completed/failed is not a legal move.
    if (job.state === "open" || job.state === "blocked") {
      await transitionJob(run.workspaceId, run.jobId, "running", "agent run finished");
    }
    if (job.state !== "completed" && job.state !== "failed" && job.state !== "cancelled") {
      await transitionJob(run.workspaceId, run.jobId, outcome, reason);
    }
  } catch (err) {
    logger.warn({ err, jobId: run.jobId }, "job settle bookkeeping failed for agent run");
  }
}

export { jobBlackboard, jobHandoffs };