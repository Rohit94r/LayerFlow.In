import { Hono } from "hono";
import { z } from "zod";
import {
  createJobRequestSchema,
  listJobsQuerySchema,
  proposeHandoffRequestSchema,
  readBlackboardQuerySchema,
  setPermissionsRequestSchema,
  transitionJobRequestSchema,
  writeBlackboardRequestSchema,
  type BlackboardResponse,
  type JobResponse,
  type JobTimelineResponse,
  type ListJobsResponse,
} from "@layerflow/contracts";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { rateLimit } from "../../middleware/rate-limit";
import { requireSessionOrApiKey } from "../../services/context/auth";
import * as jobService from "../../services/jobs/jobs";
import * as blackboard from "../../services/jobs/blackboard";
import { assertCanNarrow } from "../../services/jobs/permissions";
import type { AppEnv } from "../../types";

export const jobsRouter = new Hono<AppEnv>();
jobsRouter.use(requireAuth);
jobsRouter.use(rateLimit({ requestsPerMinute: 120, scope: "jobs" }));

/**
 * Job READS, which also accept an `lf_live_` key (the `lf` CLI polls these).
 * Guards are per route, and routes/index.ts mounts this router at /api/jobs
 * BEFORE the session-only job routers: their bare `.use(requireAuth)` covers
 * every /api/jobs/* path, so a key would be refused before reaching a read.
 */
export const jobsReadRouter = new Hono<AppEnv>();
const readAuth = requireSessionOrApiKey;
const readLimit = rateLimit({ requestsPerMinute: 120, scope: "jobs-read" });

// ── jobs ──────────────────────────────────────────────────────────────

// GET /api/jobs — newest first, optional state/origin filter
jobsReadRouter.get("/", readAuth, readLimit, async (c) => {
  const query = listJobsQuerySchema.parse(c.req.query());
  const response: ListJobsResponse = { jobs: await jobService.listJobs(c.get("workspaceId"), query) };
  return c.json(response);
});

// POST /api/jobs — open a job from chat, terminal, agents or the API
jobsRouter.post("/", async (c) => {
  const body = createJobRequestSchema.parse(await c.req.json().catch(() => ({})));
  const job = await jobService.createJob(c.get("workspaceId"), c.get("userId"), body);
  const response: JobResponse = { job };
  return c.json(response, 201);
});

// GET /api/jobs/active — most recent open job, for the terminal hand-off.
// MUST stay above "/:jobId": Hono matches in registration order, so a
// ":jobId" route registered first would swallow the literal "active".
jobsReadRouter.get("/active", readAuth, readLimit, async (c) => {
  const rows = await jobService.listJobs(c.get("workspaceId"), {
    state: "open",
    limit: 1,
  });
  const job = rows[0] ?? null;
  return c.json({ job });
});

// GET /api/jobs/:jobId — the job plus its participants and transitions
jobsReadRouter.get("/:jobId", readAuth, readLimit, async (c) => {
  const response: JobTimelineResponse = await jobService.getJobTimeline(
    c.get("workspaceId"),
    c.req.param("jobId"),
  );
  return c.json(response);
});

// POST /api/jobs/:jobId/transition — guarded state machine
jobsRouter.post("/:jobId/transition", async (c) => {
  const body = transitionJobRequestSchema.parse(await c.req.json());
  const job = await jobService.transitionJob(
    c.get("workspaceId"),
    c.req.param("jobId"),
    body.toState,
    body.reason,
  );
  const response: JobResponse = { job };
  return c.json(response);
});

// ── participants ──────────────────────────────────────────────────────

// POST /api/jobs/:jobId/agents — add a participant (optionally a child agent)
jobsRouter.post("/:jobId/agents", async (c) => {
  const body = await c.req.json();
  const row = await jobService.addJobAgent(c.get("workspaceId"), c.req.param("jobId"), {
    role: String(body.role ?? ""),
    agentId: body.agentId ?? null,
    parentAgentId: body.parentAgentId ?? null,
    permissions: Array.isArray(body.permissions) ? body.permissions : [],
  });
  return c.json({ agent: row }, 201);
});

// PUT /api/jobs/:jobId/agents/:participantId/permissions
//
// The permission-attenuation endpoint. A child may only narrow; widening is
// a 403 naming exactly which permissions were refused.
jobsRouter.put("/:jobId/agents/:participantId/permissions", async (c) => {
  const body = setPermissionsRequestSchema.parse(await c.req.json());
  const permissions = await assertCanNarrow(
    c.req.param("jobId"),
    c.req.param("participantId"),
    body.permissions,
  );
  return c.json({ permissions });
});

// ── blackboard ────────────────────────────────────────────────────────

// GET /api/jobs/:jobId/blackboard — every live record, newest version per key
jobsReadRouter.get("/:jobId/blackboard", readAuth, readLimit, async (c) => {
  const response: BlackboardResponse = {
    records: await blackboard.readAll(c.get("workspaceId"), c.req.param("jobId")),
  };
  return c.json(response);
});

// PUT /api/jobs/:jobId/blackboard/:key — write a new version of a key
jobsRouter.put("/:jobId/blackboard/:key", async (c) => {
  const body = writeBlackboardRequestSchema.parse({
    ...(await c.req.json().catch(() => ({}))),
    key: c.req.param("key"),
  });
  const record = await blackboard.writeRecord(c.get("workspaceId"), c.req.param("jobId"), body);
  return c.json({ record });
});

// GET /api/jobs/:jobId/blackboard/:key — read a key (newest by default)
jobsReadRouter.get("/:jobId/blackboard/:key", readAuth, readLimit, async (c) => {
  const query = readBlackboardQuerySchema.parse({
    key: c.req.param("key"),
    version: c.req.query("version"),
    includeExpired: c.req.query("includeExpired"),
  });
  const record = await blackboard.readRecord(c.get("workspaceId"), c.req.param("jobId"), query);
  if (!record) return c.json({ error: { code: "record_not_found" } }, 404);
  return c.json({ record });
});

// ── instructions ──────────────────────────────────────────────────────

/**
 * POST /api/jobs/:jobId/instructions — give a running job new direction.
 *
 * WHY THE BLACKBOARD
 * ------------------
 * An instruction is not a new message and not a state change. It is a fact the
 * next step needs, so it lands on the blackboard under the reserved
 * `operator.instruction` key — the same versioned channel every step already
 * reads. That means an instruction delivered by `lf tell` over SSH and one
 * typed in the browser are the same object, ordered by version, and a step
 * already running sees the newest one on its next turn without any special
 * case.
 *
 * Reserved key, not a caller-chosen one: an agent cannot overwrite this by
 * writing its own key.
 */
const INSTRUCTION_KEY = "operator.instruction";

const instructionSchema = z.object({
  instruction: z.string().trim().min(1).max(8_000),
});

// POST /api/jobs/:jobId/instructions
jobsRouter.post("/:jobId/instructions", async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");
  const body = instructionSchema.parse(await c.req.json());

  // Only a live job can be redirected. Telling a completed or cancelled job
  // what to do is a no-op that would otherwise look like it worked.
  const job = await jobService.getJob(workspaceId, jobId);
  const state = (job as { state?: string }).state;
  if (state === "completed" || state === "cancelled") {
    throw new AppError(409, "job_not_running", `Job is ${state} — start a new one instead.`);
  }

  const record = await blackboard.writeRecord(workspaceId, jobId, {
    key: INSTRUCTION_KEY,
    // "decision", not "finding": a finding is something the job discovered,
    // a decision is something a human told it. The type is what tells a
    // reading agent which one it is looking at.
    type: "decision",
    payload: { instruction: body.instruction },
    writtenBy: "operator",
  });

  return c.json({ instruction: record }, 201);
});

// ── handoffs ──────────────────────────────────────────────────────────

// POST /api/jobs/:jobId/handoffs — propose a structured transfer
jobsRouter.post("/:jobId/handoffs", async (c) => {
  const body = proposeHandoffRequestSchema.parse(await c.req.json());
  const handoff = await blackboard.proposeHandoff(c.get("workspaceId"), c.req.param("jobId"), body);
  return c.json({ handoff }, 201);
});

// POST /api/jobs/:jobId/handoffs/:handoffId/respond — accept or refuse
jobsRouter.post("/:jobId/handoffs/:handoffId/respond", async (c) => {
  const body = (await c.req.json()) as { accept: boolean; reason?: string };
  const handoff = await blackboard.respondToHandoff(
    c.get("workspaceId"),
    c.req.param("jobId"),
    c.req.param("handoffId"),
    Boolean(body.accept),
    body.reason,
  );
  return c.json({ handoff });
});

// ── terminal hand-off ────────────────────────────────────────────────

/**
 * The terminal hand-off: pick up work started in the browser.
 *
 * GET /api/jobs/active is registered above, next to the other collection
 * routes, because a "/:jobId" route would otherwise match the literal
 * "active" and 404 it.
 *
 * This is the whole point of the unified container. Without it, a terminal
 * session is a parallel universe: its own history, its own cost, and no way
 * to continue the conversation you had open in the browser.
 */
/**
 * GET /api/jobs/:jobId/context — everything the terminal needs to continue
 * this job without re-explaining anything.
 *
 * The blackboard is the shared understanding: plans, findings and constraints
 * a previous participant wrote down. An agent joining mid-job reads this
 * instead of re-deriving context it was never told.
 */
jobsReadRouter.get("/:jobId/context", readAuth, readLimit, async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");
  const [timeline, records] = await Promise.all([
    jobService.getJobTimeline(workspaceId, jobId),
    blackboard.readAll(workspaceId, jobId),
  ]);
  const { getJobBudget } = await import("../../services/jobs/jobs");
  return c.json({
    job: timeline.job,
    agents: timeline.agents,
    transitions: timeline.transitions,
    blackboard: records,
    budget: await getJobBudget(jobId),
  });
});

/**
 * POST /api/jobs/:jobId/claim — continue this job from the terminal.
 *
 * Records the surface change so the timeline shows where work moved, and
 * refuses when the job is already finished — you cannot continue completed
 * work, and silently reopening it would corrupt the audit trail.
 */
jobsRouter.post("/:jobId/claim", async (c) => {
  const workspaceId = c.get("workspaceId");
  const jobId = c.req.param("jobId");

  const job = await jobService.getJob(workspaceId, jobId);
  if (job.state === "completed" || job.state === "cancelled") {
    throw new AppError(
      409,
      "job_not_claimable",
      `This job is ${job.state} and cannot be continued. Open a new one.`,
    );
  }

  await jobService.markJobOrigin(workspaceId, jobId, "terminal");
  if (job.state === "open") {
    await jobService.transitionJob(workspaceId, jobId, "running", "claimed from terminal");
  }

  return c.json({ job: await jobService.getJob(workspaceId, jobId) });
});

// ── dependencies ──────────────────────────────────────────────────────

// POST /api/jobs/:jobId/dependencies — agent B waits for agent A
jobsRouter.post("/:jobId/dependencies", async (c) => {
  const body = (await c.req.json()) as { agentId: string; dependsOnAgentId: string };
  const row = await blackboard.addDependency(
    c.get("workspaceId"),
    c.req.param("jobId"),
    body.agentId,
    body.dependsOnAgentId,
  );
  return c.json({ dependency: row }, row ? 201 : 200);
});