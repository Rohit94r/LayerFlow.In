import { Hono } from "hono";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { agents } from "../../db/schema/agents";
import { jobAgents } from "../../db/schema/jobs";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { rateLimit } from "../../middleware/rate-limit";
import { orchestrate } from "../../services/jobs/orchestrator";
import { agentRunner } from "../../services/jobs/agent-adapter";
import { addDependency } from "../../services/jobs/blackboard";
import { addJobAgent, getJob } from "../../services/jobs/jobs";
import { enqueue } from "../../jobs/queues";
import type { AppEnv } from "../../types";

/**
 * ORCHESTRATION CONTROL PLANE.
 *
 * The orchestrator is synchronous and can run for minutes, so starting one is
 * always queued. The route composes the graph, enqueues, and returns — a
 * request that blocks on a model call would time out, and a dropped request
 * would leave a job half-run with nobody watching.
 *
 * Composing (/steps) is deliberately separate from starting (/start). Laying
 * out a pipeline is free; running one costs real model spend, so a team should
 * be able to review the graph before it spends.
 */

export const orchestrationRouter = new Hono<AppEnv>();
orchestrationRouter.use(requireAuth);

// Starting a run costs money — limit it far harder than reads.
orchestrationRouter.use("/:jobId/start", rateLimit({ requestsPerMinute: 5 }));

const stepSchema = z.object({
  role: z.string().trim().min(1).max(64),
  agentId: z.string().trim().min(1).nullable().optional(),
  /** Narrower than the parent. Never wider — enforced in permissions.ts. */
  permissions: z.array(z.string().trim().max(200)).max(100).default([]),
  /** When true this step waits for the previous one; when false it runs
   *  in parallel with anything else that is ready. */
  afterPrevious: z.boolean().default(true),
});

const startSchema = z.object({
  /** Directory tools are confined to. Defaults to the server's repo root. */
  cwd: z.string().trim().max(1000).optional(),
  /** Run inline instead of on the queue. Dev/debug only. */
  inline: z.boolean().default(false),
});

// ── compose ────────────────────────────────────────────────────────

/**
 * POST /api/jobs/:jobId/steps — declare the participants and their order.
 */
orchestrationRouter.post("/:jobId/steps", async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");

  const job = await getJob(workspaceId, jobId);
  if (job.state === "completed" || job.state === "cancelled") {
    throw new AppError(
      409,
      "job_not_extendable",
      `This job is ${job.state}. Open a new one rather than adding steps to finished work.`,
    );
  }

  const raw = await c.req.json().catch(() => ({}));
  const parsed = z.object({ steps: z.array(stepSchema).min(1).max(12) }).safeParse(raw);
  if (!parsed.success) {
    throw new AppError(400, "invalid_steps", parsed.error.issues[0]?.message ?? "Invalid steps");
  }

  // A mid-flight participant would be inserted after the orchestrator's pass
  // counter and silently never dispatch, so composition happens once only.
  const existing = await db
    .select({ id: jobAgents.id })
    .from(jobAgents)
    .where(eq(jobAgents.jobId, jobId));
  if (existing.length > 0) {
    throw new AppError(
      409,
      "job_already_has_steps",
      "This job already has participants. Compose before starting a run, not during.",
    );
  }

  // Verify every referenced agent belongs to THIS workspace before creating
  // anything, so a typo fails loudly instead of producing a participant that
  // is skipped at run time with no explanation.
  const referenced = parsed.data.steps.map((s) => s.agentId).filter((id): id is string => !!id);
  if (referenced.length > 0) {
    const found = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.status, "active")));
    const usable = new Set(found.map((a) => a.id));
    const unknown = referenced.filter((id) => !usable.has(id));
    if (unknown.length > 0) {
      throw new AppError(
        400,
        "unknown_agent",
        `Unknown or paused agent: ${unknown.join(", ")}. Create it first.`,
      );
    }
  }

  const created: string[] = [];
  for (const [index, step] of parsed.data.steps.entries()) {
    const participant = await addJobAgent(workspaceId, jobId, {
      role: step.role,
      position: index,
      agentId: step.agentId ?? null,
      // Every step chains to the FIRST participant so permissions always
      // attenuate from one root, whatever order they end up running in.
      parentAgentId: created[0] ?? null,
      permissions: step.permissions,
    });

    if (step.afterPrevious && created.length > 0) {
      await addDependency(workspaceId, jobId, participant.id, created[created.length - 1]);
    }

    created.push(participant.id);
  }

  return c.json({ steps: created.length, participantIds: created }, 201);
});

// ── run ────────────────────────────────────────────────────────────

/**
 * POST /api/jobs/:jobId/start — dispatch the graph.
 *
 * Queued by default so the request never holds a connection open for the
 * length of a model run.
 */
orchestrationRouter.post("/:jobId/start", async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");

  const job = await getJob(workspaceId, jobId);
  if (job.state === "running") {
    throw new AppError(409, "job_already_running", "This job is already running");
  }

  const body = startSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) {
    throw new AppError(400, "invalid_request", body.error.issues[0]?.message ?? "Invalid body");
  }

  const run = agentRunner({
    workspaceId,
    userId: c.get("userId"),
    ...(body.data.cwd ? { cwd: body.data.cwd } : {}),
  });

  // Dev escape hatch: inline, so failures surface without a worker running.
  if (body.data.inline) {
    const report = await orchestrate(workspaceId, jobId, { run });
    return c.json({ report });
  }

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
});

// ── observe ───────────────────────────────────────────────────────

/**
 * GET /api/jobs/:jobId/status — compact poll target.
 *
 * Deliberately small: a client polling this every second should not re-read
 * the whole timeline each time.
 */
orchestrationRouter.get("/:jobId/status", async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");

  const job = await getJob(workspaceId, jobId);
  const participants = await db
    .select({
      role: jobAgents.role,
      status: jobAgents.status,
      costMicro: jobAgents.costMicro,
    })
    .from(jobAgents)
    .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.workspaceId, workspaceId)))
    // Stored composition order — two participants added in the same
    // millisecond share a createdAt, so ordering by time shuffled the
    // pipeline between polls.
    .orderBy(jobAgents.position);

  return c.json({
    jobId,
    state: job.state,
    spentMicro: job.spentMicro,
    reservedMicro: job.reservedMicro,
    budgetMicro: job.budgetMicro,
    participants,
  });
});