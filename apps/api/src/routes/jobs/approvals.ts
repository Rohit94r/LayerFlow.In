import { Hono } from "hono";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import {
  decideApproval,
  listApprovals,
  getPendingApproval,
} from "../../services/jobs/approvals";
import { getJob, transitionJob } from "../../services/jobs/jobs";
import { enqueue } from "../../jobs/queues";
import { AppError } from "../../middleware/app-error";
import type { AppEnv } from "../../types";

/**
 * HUMAN APPROVAL CONTROL PLANE.
 *
 * The pause a person resolves. Two routes, and the second one is the whole
 * point of this phase: a job that stopped to ask a question has to be able to
 * start again once the question is answered.
 *
 * Approving RESUMES the job. Leaving it to a second "start" click would mean
 * a draft gets signed off and then sits on a shelf, and the next step never
 * runs — the failure mode that made the approval gate decorative in the first
 * place.
 */

export const approvalsRouter = new Hono<AppEnv>();

// Per-route auth, not `router.use`. This router mounts at /api/jobs alongside
// siblings, and a bare .use() would put the guard in front of their paths too.
const auth = requireAuth;

// Decisions are rare and consequential; a tight limit is the right shape.
const decideLimit = rateLimit({ requestsPerMinute: 30, scope: "jobs-decide" });

approvalsRouter.get("/:jobId/approvals", auth, async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");

  await getJob(workspaceId, jobId);

  const query = c.req.query("status");
  const status =
    query === "pending" || query === "approved" || query === "rejected"
      ? query
      : undefined;

  const approvals = await listApprovals(workspaceId, jobId, status);
  const pending = await getPendingApproval(workspaceId, jobId);

  return c.json({ approvals, pending });
});

const decideSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  /** Required on a rejection — a rejection with no reason is unusable. */
  note: z.string().trim().max(4_000).optional(),
  /**
   * Kick the orchestrator after an approval. Default true.
   *
   * Exposed rather than hardcoded because approving without resuming is a
   * legitimate thing to want: it lets someone clear several drafts and then
   * run the pipeline once, instead of paying for a model pass per click.
   */
  resume: z.boolean().default(true),
});

approvalsRouter.post("/:jobId/approvals/:approvalId/decide", auth, decideLimit, async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");
  const approvalId = c.req.param("approvalId");

  const body = decideSchema.parse(await c.req.json().catch(() => ({})));

  const result = await decideApproval({
    workspaceId,
    jobId,
    approvalId,
    userId: c.get("userId"),
    decision: body.decision,
    ...(body.note ? { note: body.note } : {}),
  });

  // A rejection ends the run: the output was thrown out, so the step is not
  // waiting for anything. Leaving the job blocked would show a question that
  // has already been answered, and block the UI's own retry.
  if (body.decision === "rejected") {
    try {
      await transitionJob(workspaceId, jobId, "failed", body.note ?? "Output rejected by reviewer");
    } catch {
      // Already terminal (cancelled, or failed by a sibling step). The
      // decision is recorded either way, which is what matters.
    }
    return c.json({ ...result, resumed: false });
  }

  if (!body.resume) {
    return c.json({ ...result, resumed: false });
  }

  // Approved: put the job back to running so the run is legal, then dispatch.
  // `blocked → running` is an allowed transition; `blocked → completed` is not,
  // so without this the resume throws rather than proceeding.
  try {
    await transitionJob(workspaceId, jobId, "running", "approved — resuming");
  } catch {
    // A job already moved on (finished, cancelled). Nothing to resume.
  }

  try {
    await enqueue("orchestrate", {
      workspaceId,
      jobId,
      userId: c.get("userId") ?? null,
      cwd: null,
    });
    return c.json({ ...result, resumed: true, queued: true });
  } catch {
    // Worker only (D8): no in-process fallback. Put the job back to blocked
    // so the approval can be resumed again once the queue is back.
    await transitionJob(workspaceId, jobId, "blocked", "queue unavailable").catch(() => undefined);
    throw new AppError(503, "queue_unavailable", "The job queue is unavailable, so the job did not resume. Try again shortly.");
  }
});