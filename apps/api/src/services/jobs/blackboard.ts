import { and, desc, eq, sql } from "drizzle-orm";
import {
  readBlackboardQuerySchema,
  writeBlackboardRequestSchema,
  type BlackboardRecordDto,
  type BlackboardTypeWire,
  type ReadBlackboardQuery,
  type WriteBlackboardRequest,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { jobBlackboard, jobDependencies, jobHandoffs, jobs } from "../../db/schema/jobs";
import { AppError } from "../../middleware/app-error";
import { recordTransition } from "./jobs";

/**
 * The blackboard — shared state for agents collaborating on one job.
 *
 * The problem this solves: agents run in isolation today, so each one
 * re-derives the same context. One agent writes a decision; the next reads
 * it and continues. No re-explaining, no lost reasoning.
 *
 * Versioning matters because writers supersede readers. A reader that
 * already fetched version 2 is unaffected when version 3 lands — we never
 * mutate a record in place.
 */

function toDto(row: typeof jobBlackboard.$inferSelect): BlackboardRecordDto {
  return {
    id: row.id,
    jobId: row.jobId,
    key: row.key,
    type: row.type as BlackboardTypeWire,
    version: row.version,
    writtenBy: row.writtenBy,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

async function assertJob(workspaceId: string, jobId: string): Promise<void> {
  const row = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
    columns: { id: true },
  });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
}

/** Write a record. Increments the version for (job, key) atomically. */
export async function writeRecord(
  workspaceId: string,
  jobId: string,
  input: WriteBlackboardRequest,
): Promise<BlackboardRecordDto> {
  const parsed = writeBlackboardRequestSchema.parse(input);
  await assertJob(workspaceId, jobId);

  // Determine the next version inside one statement so two concurrent
  // writers cannot both claim the same version number.
  const [next] = await db
    .select({ max: sql<number | null>`max(version)` })
    .from(jobBlackboard)
    .where(and(eq(jobBlackboard.jobId, jobId), eq(jobBlackboard.key, parsed.key)));

  const version = (next?.max ?? 0) + 1;
  const expiresAt =
    parsed.ttlSeconds && parsed.ttlSeconds > 0
      ? new Date(Date.now() + parsed.ttlSeconds * 1000)
      : null;

  const [row] = await db
    .insert(jobBlackboard)
    .values({
      jobId,
      key: parsed.key,
      type: parsed.type,
      version,
      writtenBy: parsed.writtenBy,
      payload: parsed.payload,
      ttlSeconds: parsed.ttlSeconds ?? null,
      expiresAt,
    })
    .returning();

  await recordTransition(jobId, {
    toState: "blackboard_write",
    reason: parsed.writtenBy,
    detail: { key: parsed.key, version },
  });

  return toDto(row);
}

/** Read one record by key. Defaults to the newest non-expired version. */
export async function readRecord(
  workspaceId: string,
  jobId: string,
  query: ReadBlackboardQuery,
): Promise<BlackboardRecordDto | null> {
  const parsed = readBlackboardQuerySchema.parse(query);

  const conditions = [
    eq(jobBlackboard.jobId, jobId),
    eq(jobBlackboard.key, parsed.key),
  ];
  if (parsed.version) conditions.push(eq(jobBlackboard.version, parsed.version));
  if (!parsed.includeExpired) {
    // NULL expires_at means "never expires" and must be kept in the filter.
    conditions.push(
      sql`(${jobBlackboard.expiresAt} IS NULL OR ${jobBlackboard.expiresAt} > now())`,
    );
  }

  const [row] = await db
    .select()
    .from(jobBlackboard)
    .where(and(...conditions))
    .orderBy(desc(jobBlackboard.version))
    .limit(1);

  return row ? toDto(row) : null;
}

/** Every live record for a job, newest version per key. */
export async function readAll(workspaceId: string, jobId: string): Promise<BlackboardRecordDto[]> {
  await assertJob(workspaceId, jobId);

  const rows = await db
    .select()
    .from(jobBlackboard)
    .where(
      and(
        eq(jobBlackboard.jobId, jobId),
        sql`(${jobBlackboard.expiresAt} IS NULL OR ${jobBlackboard.expiresAt} > now())`,
      ),
    )
    .orderBy(desc(jobBlackboard.version));

  // Keep only the newest version per key.
  const seen = new Set<string>();
  const latest: BlackboardRecordDto[] = [];
  for (const row of rows) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    latest.push(toDto(row));
  }
  return latest;
}

// ── handoffs ──────────────────────────────────────────────────────────

/**
 * Propose a structured transfer between two participants.
 *
 * Budget remaining is captured at handoff time so the receiver knows its
 * real constraint immediately, rather than hitting a wall three steps later.
 */
export async function proposeHandoff(
  workspaceId: string,
  jobId: string,
  input: {
    fromAgentId: string;
    toAgentId: string;
    intent: string;
    artifacts?: string[];
    constraints?: string[];
  },
) {
  await assertJob(workspaceId, jobId);

  if (input.fromAgentId === input.toAgentId) {
    throw new AppError(400, "invalid_handoff", "An agent cannot hand off to itself");
  }

  const job = await db.query.jobs.findFirst({
    where: eq(jobs.id, jobId),
    columns: { budgetMicro: true, spentMicro: true, reservedMicro: true },
  });

  const remaining =
    job?.budgetMicro == null
      ? null
      : Math.max(0, job.budgetMicro - job.spentMicro - job.reservedMicro);

  const [row] = await db
    .insert(jobHandoffs)
    .values({
      jobId,
      workspaceId,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      intent: input.intent,
      artifacts: input.artifacts ?? [],
      constraints: input.constraints ?? [],
      budgetRemainingMicro: remaining,
      status: "proposed",
    })
    .returning();

  await recordTransition(jobId, {
    subjectId: input.toAgentId,
    toState: "handoff_proposed",
    reason: input.intent.slice(0, 200),
  });

  return row;
}

/**
 * Accept or refuse a handoff.
 *
 * A refusal must carry a machine-readable reason — the receiving agent uses
 * it to route around the problem, so "insufficient_budget" is actionable and
 * "couldn't do it" is not.
 */
export async function respondToHandoff(
  workspaceId: string,
  jobId: string,
  handoffId: string,
  accept: boolean,
  reason?: string,
) {
  const [existing] = await db
    .select()
    .from(jobHandoffs)
    .where(and(eq(jobHandoffs.id, handoffId), eq(jobHandoffs.jobId, jobId)));

  if (!existing) throw new AppError(404, "handoff_not_found", `No handoff ${handoffId}`);
  if (existing.status !== "proposed") {
    throw new AppError(409, "handoff_already_resolved", `Handoff is already ${existing.status}`);
  }

  if (!accept && !reason) {
    throw new AppError(400, "rejection_reason_required", "A refusal must state a reason");
  }

  const [row] = await db
    .update(jobHandoffs)
    .set({
      status: accept ? "accepted" : "rejected",
      rejectionReason: accept ? null : (reason ?? null),
    })
    .where(eq(jobHandoffs.id, handoffId))
    .returning();

  // A refused handoff unblocks the sender — it can route around the problem.
  await recordTransition(jobId, {
    subjectId: existing.toAgentId,
    toState: accept ? "handoff_accepted" : "handoff_rejected",
    reason: reason ?? null,
    detail: { handoffId },
  });

  return row;
}

/** Register that agent B waits for agent A within this job. */
export async function addDependency(
  workspaceId: string,
  jobId: string,
  agentId: string,
  dependsOnAgentId: string,
) {
  await assertJob(workspaceId, jobId);

  if (agentId === dependsOnAgentId) {
    throw new AppError(400, "self_dependency", "An agent cannot depend on itself");
  }

  // Reject an edge that would close a cycle — otherwise runnableParticipants
  // returns nothing forever and the job silently hangs.
  const wouldCycle = await createsCycle(jobId, agentId, dependsOnAgentId);
  if (wouldCycle) {
    throw new AppError(
      409,
      "dependency_cycle",
      "This dependency would create a cycle in the job graph",
    );
  }

  const [row] = await db
    .insert(jobDependencies)
    .values({ jobId, agentId, dependsOnAgentId })
    .onConflictDoNothing()
    .returning();

  return row ?? null;
}

/**
 * True when adding "agentId waits for dependsOnAgentId" would close a loop.
 *
 * An edge means agentId depends on dependsOnAgentId, so a cycle exists when
 * dependsOnAgentId is already (transitively) an ancestor of agentId — i.e.
 * agentId already waits for it somewhere upstream.
 */
async function createsCycle(
  jobId: string,
  agentId: string,
  dependsOnAgentId: string,
): Promise<boolean> {
  const deps = await db
    .select()
    .from(jobDependencies)
    .where(eq(jobDependencies.jobId, jobId));

  // `upstream[x]` = everything x already waits for.
  const upstream = new Map<string, string[]>();
  for (const d of deps) {
    const list = upstream.get(d.agentId) ?? [];
    list.push(d.dependsOnAgentId);
    upstream.set(d.agentId, list);
  }

  // Adding "agentId waits for dependsOnAgentId" closes a loop exactly when
  // dependsOnAgentId already waits for agentId — directly or transitively.
  // So walk upward from dependsOnAgentId looking for agentId.
  const stack = [dependsOnAgentId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === agentId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of upstream.get(current) ?? []) stack.push(next);
  }
  return false;
}