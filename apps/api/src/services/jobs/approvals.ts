import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { jobAgents, jobApprovals, type JobApprovalStatus } from "../../db/schema/jobs";
import { recordTransition } from "./jobs";
import { AppError } from "../../middleware/app-error";
import { logger } from "../../config/logger";

/**
 * HUMAN APPROVALS — the pause a person resolves.
 *
 * This is not the `approver` agent role from the SEO blueprint. That role is
 * another model reading the board and forming an opinion. This is a person,
 * in the product, clicking a button. Only one of those can be trusted with
 * "are we shipping this to a customer".
 *
 * ── WHY THE APPROVAL IS NOT THE SAFETY MECHANISM ──
 *
 * A gated step holds no permission that could publish. So even a completely
 * broken approval flow can at worst publish an unapproved draft, never
 * something nobody looked at. That ordering is deliberate:
 *
 *     safety from the permission ceiling (structural)
 *     accountability from this table    (operational)
 *
 * Building it the other way round would mean the security property depends on
 * a UI button working.
 *
 * ── CONCURRENCY ──
 *
 * `decide` is a compare-and-set on `status = 'pending'`. Two people clicking
 * approve at the same moment produce one decision, and the second gets a 409
 * rather than silently overwriting. A partial unique index enforces the same
 * thing at the database level: one open decision per step.
 */

export interface ApprovalDto {
  id: string;
  jobId: string;
  jobAgentId: string;
  title: string;
  body: string | null;
  detail: Record<string, unknown>;
  status: JobApprovalStatus;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
}

function toDto(row: typeof jobApprovals.$inferSelect): ApprovalDto {
  return {
    id: row.id,
    jobId: row.jobId,
    jobAgentId: row.jobAgentId,
    title: row.title,
    body: row.body,
    detail: row.detail,
    status: row.status,
    decisionNote: row.decisionNote,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Open a decision point for a step that has just produced output.
 *
 * Idempotent per step: if an approval is already pending for this participant,
 * the existing one is returned rather than a second one being opened. Two
 * open rows would mean two people approving the same draft and two things
 * shipping.
 */
export async function raiseApproval(args: {
  workspaceId: string;
  jobId: string;
  participant: { id: string; role: string };
  summary: string;
  wrote: Array<{ key: string; type?: string; payload: Record<string, unknown> }>;
}): Promise<ApprovalDto> {
  const { workspaceId, jobId, participant, summary, wrote } = args;

  const existing = await db
    .select()
    .from(jobApprovals)
    .where(
      and(
        eq(jobApprovals.jobId, jobId),
        eq(jobApprovals.jobAgentId, participant.id),
        eq(jobApprovals.status, "pending"),
      ),
    );
  if (existing.length > 0) return toDto(existing[0]);

  // The approver should read the OUTPUT, not a label for it. `summary` is the
  // step's own words; the blackboard payload is what a human will actually
  // judge, so both are carried.
  const primary = wrote[0];
  const body = primary ? JSON.stringify(primary.payload, null, 2).slice(0, 20_000) : summary;

  const rows = await db
    .insert(jobApprovals)
    .values({
      jobId,
      workspaceId,
      jobAgentId: participant.id,
      title: `Approve "${participant.role}" output?`,
      body: body ?? null,
      detail: {
        role: participant.role,
        summary,
        // The blackboard key the output landed under, so the UI can link
        // straight to it instead of making the approver search.
        blackboardKeys: wrote.map((w) => w.key),
        ...(primary?.type ? { recordKey: primary.key, recordType: primary.type } : {}),
      },
    })
    .returning();

  logger.info({ jobId, role: participant.role }, "human approval requested");
  return toDto(rows[0]);
}

/** Every approval for a job, newest first. Includes decided ones — the audit
 *  trail is part of the product, not a log to be pruned. */
export async function listApprovals(
  workspaceId: string,
  jobId: string,
  status?: JobApprovalStatus,
): Promise<ApprovalDto[]> {
  const rows = await db
    .select()
    .from(jobApprovals)
    .where(
      and(
        eq(jobApprovals.workspaceId, workspaceId),
        eq(jobApprovals.jobId, jobId),
        ...(status ? [eq(jobApprovals.status, status)] : []),
      ),
    )
    .orderBy(desc(jobApprovals.createdAt));

  return rows.map(toDto);
}

export async function getPendingApproval(
  workspaceId: string,
  jobId: string,
): Promise<ApprovalDto | null> {
  const [row] = await listApprovals(workspaceId, jobId, "pending");
  return row ?? null;
}

/**
 * Record a human decision and release or stop the job accordingly.
 *
 * Approving flips the step back to `pending`, which is what makes the job
 * resumable: the orchestrator's `runnable()` selects pending steps, so the
 * same step that asked the question is the one that continues after the
 * answer. Rejecting marks it failed, because its output was thrown out — the
 * step is not "waiting", it produced something unusable.
 */
export async function decideApproval(args: {
  workspaceId: string;
  jobId: string;
  approvalId: string;
  userId: string;
  decision: "approved" | "rejected";
  note?: string;
}): Promise<{ approval: ApprovalDto; participantStatus: string }> {
  const { workspaceId, jobId, approvalId, userId, decision, note } = args;

  if (decision === "rejected" && !note?.trim()) {
    // A rejection with no reason is unusable — the step has to know what to
    // fix. Requiring it is cheaper than a follow-up conversation.
    throw new AppError(400, "approval_note_required", "Say why you are rejecting it.");
  }

  const [row] = await db
    .update(jobApprovals)
    .set({
      status: decision,
      decisionNote: note?.trim() || null,
      decidedByUserId: userId,
      decidedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(jobApprovals.id, approvalId),
        eq(jobApprovals.jobId, jobId),
        eq(jobApprovals.workspaceId, workspaceId),
        // Compare-and-set: a second click finds no row and 409s rather than
        // overwriting the first decision.
        eq(jobApprovals.status, "pending"),
      ),
    )
    .returning();

  if (!row) {
    throw new AppError(
      409,
      "approval_already_decided",
      "This approval has already been decided. Reload to see the decision.",
    );
  }

  // Approving marks the step COMPLETED, not pending.
  //
  // The step already did its work and wrote its output before the gate opened.
  // Sending it back to `pending` re-runs it, which regenerates a draft the
  // person has not seen, opens the gate again, and loops forever. Completing it
  // releases the work already done and lets the DOWNSTREAM steps proceed,
  // which is what "approved" means.
  const participantStatus = decision === "approved" ? "completed" : "failed";

  await db
    .update(jobAgents)
    .set({
      status: participantStatus,
      blockedReason: decision === "approved" ? null : (note?.trim() || "rejected by reviewer"),
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(jobAgents.id, row.jobAgentId), eq(jobAgents.jobId, jobId)));

  await recordTransition(jobId, {
    subjectId: row.jobAgentId,
    toState: participantStatus,
    reason: decision === "approved" ? "human_approved" : (note?.trim() || "rejected"),
  });

  logger.info({ jobId, approvalId, decision }, "approval decided");

  return { approval: toDto(row), participantStatus };
}

/**
 * Steps that are waiting on a human, with the reason.
 *
 * Used by the job view to render "waiting for you" without having to join
 * three tables in the UI.
 */
export async function blockedSteps(workspaceId: string, jobId: string) {
  return db
    .select({
      id: jobAgents.id,
      role: jobAgents.role,
      blockedReason: jobAgents.blockedReason,
      requiresApproval: jobAgents.requiresApproval,
    })
    .from(jobAgents)
    .where(
      and(
        eq(jobAgents.workspaceId, workspaceId),
        eq(jobAgents.jobId, jobId),
        eq(jobAgents.status, "blocked"),
      ),
    );
}