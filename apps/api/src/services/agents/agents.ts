import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type {
  AgentMetrics,
  AgentPermissionDefinition,
  AgentSchedule,
  AgentTemplate,
  SetAgentScheduleRequest,
  UploadAgentResumeRequest,
} from "@layerflow/contracts";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import {
  agentApprovals,
  agentClarifications,
  agentDocuments,
  agentMemories,
  agentPermissions,
  agentRuns,
  agents,
  agentSteps,
  applicationRecords,
  emptyAgentMetrics,
  type AgentApprovalRow,
  type AgentDocumentRow,
  type AgentMemoryRow,
  type AgentMetricsJson,
  type AgentRow,
  type AgentRunRow,
  type AgentStepRow,
  type ApplicationRecordRow,
} from "../../db/schema/agents";
import { projects } from "../../db/schema/workspace";
import { checkAgentSchedule, removeAgentFromQueue, syncAgentSchedule } from "../../jobs/agent-schedules";
import { AGENTS_PAUSED_MESSAGE, isAgentsPaused } from "../../jobs/platform-flags";
import { enqueue } from "../../jobs/queues";
import { AppError } from "../../middleware/app-error";
import { recordActivity } from "../workspace/activity";
import { isServerAgentTool } from "./spec";

export const RUN_CANCELLED_MESSAGE = "Cancelled by user.";

/**
 * Agents — V2 CRUD + durable orchestration support. The full execution engine
 * lives in jobs/processors/agent.ts and runs only in the worker (D8); this
 * service owns persistence, marketplace metadata, progress projections,
 * approvals, and document links.
 */

/**
 * D1: a cloud agent's tool list is cut to what the server may run, whatever
 * the client sent. Shell, file writes and server file reads are dropped.
 */
export function serverTools(tools: string[] | undefined): string[] {
  return [...new Set((tools ?? []).filter(isServerAgentTool))];
}

/**
 * D1: a permission for a tool outside SERVER_AGENT_TOOLS is stored as `deny`,
 * ignoring the mode the client sent. `shell: allow_always` in a crafted
 * request is how a cloud agent used to get a shell on the worker.
 */
export function serverPermissions(
  permissions: AgentPermissionDefinition[] | undefined,
): AgentPermissionDefinition[] {
  return (permissions ?? []).map((permission) =>
    isServerAgentTool(permission.key) ? permission : { ...permission, mode: "deny" },
  );
}

/** 404 unless the project exists in this workspace (never leak another's). */
async function assertProjectInWorkspace(workspaceId: string, projectId: string): Promise<void> {
  const row = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)),
    columns: { id: true },
  });
  if (!row) throw new AppError(404, "project_not_found", "Project not found");
}

/** 400 for a cron the scheduler would refuse: unparseable, under 15 minutes, or a bad zone. */
function assertValidSchedule(cron: string | null | undefined, tz: string | null | undefined): void {
  if (!cron && !tz) return;
  // A zone set on its own is still checked, against a harmless hourly cron.
  const problem = checkAgentSchedule(cron || "0 * * * *", tz);
  if (problem) throw new AppError(400, problem.code, problem.message);
}

/**
 * `tools` is omitted here on purpose — it is derived from `permissions` in
 * listAgentTemplates so the two can never disagree.
 */
export const AGENT_MARKETPLACE_TEMPLATES: Array<Omit<AgentTemplate, "tools">> = [
  {
    key: "common_assistant",
    name: "Common Assistant",
    description: "The everyday helper — research, drafting, summaries, and quick tasks for anyone. Start here.",
    category: "General",
    estimatedCost: "~$0.50 per task",
    expectedOutcome: "A reliable AI worker that researches, drafts, and answers with your saved tools.",
    defaultSchedule: "On demand",
    permissions: [
      { key: "fetch_url", label: "Open pages", description: "Visit and read web pages in a safe sandbox.", category: "Research", mode: "allow_always" },
    ],
  },
  {
    key: "freelancer_pipeline",
    name: "Freelance Prospector",
    description: "Finds freelance gigs and clients, drafts tailored proposals, and tracks follow-ups — built for freelancing, not job boards.",
    category: "Freelancing",
    estimatedCost: "$2-$8 per active week",
    expectedOutcome: "A pipeline of freelance opportunities with proposal drafts and follow-up reminders.",
    defaultSchedule: "Weekdays at 09:00 and 15:00",
    permissions: [
      { key: "fetch_url", label: "Read listings", description: "Open gig and client listings to extract requirements.", category: "Discovery", mode: "allow_always" },
    ],
  },
  {
    key: "job_finder",
    name: "Job Finder",
    description: "Searches job listings, scores fit against your resume, and prepares applications that always wait for your approval.",
    category: "Career",
    estimatedCost: "$3-$12 per active search week",
    expectedOutcome: "A tracked pipeline of matching jobs with approval-ready applications.",
    defaultSchedule: "Weekdays at 09:00, 13:00, and 18:00",
    permissions: [
      { key: "fetch_url", label: "Read job posts", description: "Open job posts and company career pages.", category: "Discovery", mode: "allow_always" },
    ],
  },
  {
    key: "product_finder",
    name: "Product Finder",
    description: "Finds products, suppliers, and leads; compares specs and prices; and builds a shortlist you can act on fast.",
    category: "Research",
    estimatedCost: "$2-$8 per scan",
    expectedOutcome: "A ranked product/supplier shortlist with specs, pricing, and notes.",
    defaultSchedule: "On demand",
    permissions: [
      { key: "fetch_url", label: "Open listings", description: "Open product and supplier listing pages.", category: "Discovery", mode: "allow_always" },
    ],
  },
  {
    key: "content_creator",
    name: "Content Creator",
    description: "Turns your ideas into posts, threads, and newsletters with on-brand drafts ready to publish after your review.",
    category: "Content",
    estimatedCost: "$1-$5 per content batch",
    expectedOutcome: "A reviewable content queue with channel-specific variants.",
    defaultSchedule: "On demand",
    permissions: [
      { key: "fetch_url", label: "Read sources", description: "Open source articles and trend pages.", category: "Research", mode: "allow_always" },
    ],
  },
  {
    key: "startup_research",
    name: "Startup Research",
    description: "Builds company and market maps, competitor signals, and opportunity briefs for founders and freelancers.",
    category: "Research",
    estimatedCost: "$3-$12 per scan",
    expectedOutcome: "A ranked startup list with funding, hiring, and opportunity signals.",
    defaultSchedule: "Twice weekly",
    permissions: [
      { key: "fetch_url", label: "Open company pages", description: "Open company and funding pages.", category: "Research", mode: "allow_always" },
    ],
  },
  {
    key: "competitor_audit",
    name: "Competitor Audit",
    description:
      "Measures your site against the competitors you name, pulls the real on-page numbers for each, and returns a ranked list of where they beat you — every figure traceable to the page it came from.",
    category: "Research",
    estimatedCost: "$0.30-$1.50 per audit",
    expectedOutcome:
      "A ranked competitive gap list: who outranks you, on what, and the evidence behind each claim.",
    defaultSchedule: "On demand",
    permissions: [
      { key: "audit_page", label: "Measure a page", description: "Pull real on-page signals — title, meta, canonical, headings, word count, structured data — instead of guessing what a page contains.", category: "Measurement", mode: "allow_always" },
      { key: "compare_sites", label: "Compare against rivals", description: "Audit your site against up to 12 competitors and get measured gaps in priority order.", category: "Measurement", mode: "allow_always" },
      { key: "fetch_url", label: "Open pages", description: "Read a page directly when the measured signals are not enough.", category: "Discovery", mode: "allow_always" },
    ],
  },
];

function normalizeMetrics(input?: Partial<AgentMetrics> | null): AgentMetricsJson {
  return { ...emptyAgentMetrics, ...(input ?? {}) };
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export async function listAgentTemplates(): Promise<AgentTemplate[]> {
  // Tools are derived from each template's own permissions rather than listed
  // a second time. Two lists for one fact is a list that disagrees with
  // itself: the web app would offer `write_file` for a template whose
  // permissions deny it, or withhold `read_file` from a template that grants
  // it, and neither would error. A permission whose mode is `deny` is not
  // something the builder should pre-select, so it is excluded.
  return AGENT_MARKETPLACE_TEMPLATES.map((template) => ({
    ...template,
    tools: [
      ...new Set(
        template.permissions
          .filter((permission) => permission.mode !== "deny")
          .map((permission) => permission.key),
      ),
    ],
  }));
}

export async function listAgents(
  workspaceId: string,
  opts: { limit?: number; offset?: number; projectId?: string } = {},
): Promise<AgentRow[]> {
  return db.query.agents.findMany({
    where: and(
      eq(agents.workspaceId, workspaceId),
      opts.projectId ? eq(agents.projectId, opts.projectId) : undefined,
    ),
    orderBy: [desc(agents.createdAt)],
    limit: opts.limit,
    offset: opts.offset,
  });
}

export async function getAgent(workspaceId: string, id: string): Promise<AgentRow | null> {
  const row = await db.query.agents.findFirst({
    where: and(eq(agents.id, id), eq(agents.workspaceId, workspaceId)),
  });
  return row ?? null;
}

export async function createAgent(
  workspaceId: string,
  input: {
    userId?: string;
    name: string;
    role: string;
    templateKey?: string | null;
    goal?: string | null;
    systemPrompt: string;
    modelId?: string | null;
    temperature?: number | null;
    tools?: string[];
    schedule?: string | null;
    scheduleCron?: string | null;
    scheduleTz?: string | null;
    schedulingEnabled?: boolean;
    expectedActivity?: string | null;
    estimatedUsage?: string | null;
    onboarding?: Record<string, unknown>;
    metrics?: Partial<AgentMetrics>;
    permissions?: AgentPermissionDefinition[];
    projectId?: string | null;
  },
): Promise<AgentRow> {
  // Validate before writing anything: a bad cron used to leave an orphan
  // agent behind a 500.
  assertValidSchedule(input.scheduleCron, input.scheduleTz);
  if (input.projectId) await assertProjectInWorkspace(workspaceId, input.projectId);

  const agent = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(agents)
      .values({
        workspaceId,
        name: input.name,
        role: input.role as AgentRow["role"],
        templateKey: (input.templateKey ?? null) as AgentRow["templateKey"],
        goal: input.goal ?? null,
        systemPrompt: input.systemPrompt,
        modelId: input.modelId ?? null,
        temperature: input.temperature ?? null,
        tools: serverTools(input.tools),
        schedule: input.schedule ?? null,
        scheduleCron: input.scheduleCron ?? null,
        scheduleTz: input.scheduleTz ?? null,
        schedulingEnabled: input.schedulingEnabled ?? false,
        expectedActivity: input.expectedActivity ?? null,
        estimatedUsage: input.estimatedUsage ?? null,
        onboarding: input.onboarding ?? {},
        metrics: normalizeMetrics(input.metrics),
        projectId: input.projectId ?? null,
      })
      .returning();

    const permissions = serverPermissions(input.permissions);
    if (permissions.length) {
      await tx.insert(agentPermissions).values(
        permissions.map((permission) => ({
          agentId: row.id,
          workspaceId,
          key: permission.key,
          label: permission.label,
          description: permission.description ?? null,
          category: permission.category ?? null,
          mode: permission.mode,
          grantedByUserId: permission.mode === "deny" ? null : input.userId ?? null,
          grantedAt: permission.mode === "deny" ? null : new Date(),
        })),
      );
    }

    if (row.templateKey === "job_applying") {
      await tx.insert(agentMemories).values({
        agentId: row.id,
        workspaceId,
        kind: "instruction",
        title: "Initial hiring brief",
        body: input.goal ?? "Find relevant job opportunities and pause before applications.",
        data: input.onboarding ?? {},
        importance: 5,
      });
    }
    return row;
  });

  // Register the BullMQ scheduler if this agent was born scheduled. An agent
  // whose schedule cannot be registered is removed again rather than left
  // showing a schedule that never fires.
  if (agent.schedulingEnabled && agent.scheduleCron) {
    try {
      await syncAgentSchedule(agent);
    } catch (err) {
      await db.delete(agents).where(eq(agents.id, agent.id));
      throw err;
    }
  }

  await recordActivity({
    workspaceId,
    userId: input.userId,
    type: "agent.created",
    title: `Created agent "${input.name}"`,
    meta: { agentId: agent.id, role: agent.role, templateKey: agent.templateKey },
  });

  return agent;
}

export async function updateAgent(
  workspaceId: string,
  id: string,
  input: Partial<{
    name: string;
    role: string;
    templateKey: string | null;
    goal: string | null;
    systemPrompt: string;
    modelId: string | null;
    temperature: number | null;
    tools: string[];
    schedule: string | null;
    scheduleCron: string | null;
    scheduleTz: string | null;
    schedulingEnabled: boolean;
    expectedActivity: string | null;
    estimatedUsage: string | null;
    onboarding: Record<string, unknown>;
    metrics: Partial<AgentMetrics>;
    status: "active" | "paused";
    projectId: string | null;
  }>,
): Promise<AgentRow | null> {
  const current = await getAgent(workspaceId, id);
  if (!current) return null;

  const scheduleChanged =
    input.scheduleCron !== undefined || input.scheduleTz !== undefined || input.schedulingEnabled !== undefined;
  if (input.scheduleCron !== undefined || input.scheduleTz !== undefined) {
    assertValidSchedule(
      input.scheduleCron !== undefined ? input.scheduleCron : current.scheduleCron,
      input.scheduleTz !== undefined ? input.scheduleTz : current.scheduleTz,
    );
  }
  if (input.projectId) await assertProjectInWorkspace(workspaceId, input.projectId);

  const patch: Partial<typeof agents.$inferInsert> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.role !== undefined) patch.role = input.role as AgentRow["role"];
  if (input.templateKey !== undefined) patch.templateKey = input.templateKey as AgentRow["templateKey"];
  if (input.goal !== undefined) patch.goal = input.goal;
  if (input.systemPrompt !== undefined) patch.systemPrompt = input.systemPrompt;
  if (input.modelId !== undefined) patch.modelId = input.modelId;
  if (input.temperature !== undefined) patch.temperature = input.temperature;
  if (input.tools !== undefined) patch.tools = serverTools(input.tools);
  if (input.schedule !== undefined) patch.schedule = input.schedule;
  if (input.scheduleCron !== undefined) patch.scheduleCron = input.scheduleCron;
  if (input.scheduleTz !== undefined) patch.scheduleTz = input.scheduleTz;
  if (input.schedulingEnabled !== undefined) patch.schedulingEnabled = input.schedulingEnabled;
  if (input.expectedActivity !== undefined) patch.expectedActivity = input.expectedActivity;
  if (input.estimatedUsage !== undefined) patch.estimatedUsage = input.estimatedUsage;
  if (input.onboarding !== undefined) patch.onboarding = input.onboarding;
  if (input.metrics !== undefined) patch.metrics = normalizeMetrics(input.metrics);
  if (input.status !== undefined) patch.status = input.status;
  if (input.projectId !== undefined) patch.projectId = input.projectId;

  const rows = await db
    .update(agents)
    .set(patch)
    .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId)))
    .returning();
  const updated = rows[0] ?? null;
  // Keep the BullMQ scheduler in sync: schedule edits, and pause/resume (a
  // paused agent has no scheduler; resuming registers it again).
  if (updated && (scheduleChanged || input.status !== undefined)) {
    await syncAgentSchedule(updated);
  }
  return updated;
}

/**
 * Delete an agent. Its runs, permissions, approvals and memories go with the
 * row (FK cascade); Redis is told separately: the scheduler and any agent job
 * still waiting are removed, so a deleted agent never fires again. Jobs its
 * unfinished runs opened are settled as failed.
 */
export async function deleteAgent(workspaceId: string, id: string): Promise<boolean> {
  const unfinished = await db
    .select({ workspaceId: agentRuns.workspaceId, jobId: agentRuns.jobId, jobAgentId: agentRuns.jobAgentId })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.agentId, id),
        eq(agentRuns.workspaceId, workspaceId),
        inArray(agentRuns.status, ["queued", "running", "waiting_input"]),
      ),
    );

  const rows = await db
    .delete(agents)
    .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId)))
    .returning({ id: agents.id });
  if (rows.length === 0) return false;

  const { settleAgentRunJob } = await import("../jobs/jobs");
  for (const run of unfinished) await settleAgentRunJob(run, "failed", "agent deleted");

  try {
    await removeAgentFromQueue(id);
  } catch (err) {
    // The worker's schedule rebuild removes an orphaned scheduler on its next
    // start, and an agent job for a deleted agent finds no run to claim.
    logger.warn({ err, agentId: id }, "could not clear a deleted agent from the queue");
  }
  return true;
}

/** Run usage summary per agent (count, total cost, last run status). */
export async function agentUsage(workspaceId: string): Promise<
  Map<string, { runCount: number; totalCostMicro: number; lastRunStatus: string | null }>
> {
  const rows = await db
    .select({
      agentId: agentRuns.agentId,
      runCount: sql<number>`count(*)::int`,
      totalCostMicro: sql<number>`coalesce(sum(cost_micro), 0)::int`,
      lastRunStatus: sql<string | null>`(
        SELECT status FROM ai_agent_runs last_r
        WHERE last_r.agent_id = ai_agent_runs.agent_id
          AND last_r.workspace_id = ${workspaceId}
        ORDER BY last_r.created_at DESC, last_r.id DESC
        LIMIT 1
      )`,
    })
    .from(agentRuns)
    .where(eq(agentRuns.workspaceId, workspaceId))
    .groupBy(agentRuns.agentId);

  return new Map(
    rows.map((r) => [
      r.agentId,
      {
        runCount: Number(r.runCount || 0),
        totalCostMicro: Number(r.totalCostMicro || 0),
        lastRunStatus: r.lastRunStatus ?? null,
      },
    ]),
  );
}

export async function listAgentRuns(
  workspaceId: string,
  agentId: string,
  limit = 30,
  offset = 0,
) {
  return db.query.agentRuns.findMany({
    where: and(eq(agentRuns.agentId, agentId), eq(agentRuns.workspaceId, workspaceId)),
    orderBy: [desc(agentRuns.createdAt)],
    limit,
    offset,
  });
}

export async function getAgentRun(workspaceId: string, runId: string) {
  return db.query.agentRuns.findFirst({
    where: and(eq(agentRuns.id, runId), eq(agentRuns.workspaceId, workspaceId)),
  });
}

/**
 * Create a queued run row and enqueue the worker job. Runs execute only in the
 * worker (D8): when the queue is unreachable the run is failed and the caller
 * gets a 503, never an in-process run inside the API.
 */
export async function queueAgentRun(input: {
  workspaceId: string;
  /** Absent for a scheduled run: nobody pressed the button. */
  userId?: string;
  agentId: string;
  content: string;
  /**
   * Continue an existing job instead of opening a new one (Phase 2). Set when
   * an agent is dispatched from inside a chat thread or a terminal session, so
   * its work and cost join that timeline instead of living in isolation.
   */
  jobId?: string | null;
}) {
  if (await isAgentsPaused()) throw new AppError(503, "agents_paused", AGENTS_PAUSED_MESSAGE);

  const agent = await getAgent(input.workspaceId, input.agentId);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");
  if (agent.status === "paused") {
    throw new AppError(409, "agent_paused", "Agent is paused - resume it before running.");
  }

  // Phase 2: every agent run belongs to a job. When the caller supplied one
  // we join it (after checking it is this workspace's); otherwise we open a
  // fresh job so an unattended scheduled run is still attributable and budgeted.
  const jobService = await import("../jobs/jobs");
  const jobId = input.jobId
    ? (await jobService.getJob(input.workspaceId, input.jobId)).id
    : (
        await jobService.createJob(input.workspaceId, input.userId, {
          origin: "agent",
          title: agent.name,
          objective: input.content,
        })
      ).id;

  // Register this agent as a participant so its cost is separable from the
  // rest of the job. A standalone run has no parent, so it is an unrestricted
  // root and may delegate anything in a later phase.
  const participant = await jobService.addJobAgent(input.workspaceId, jobId, {
    role: agent.role ?? agent.name,
    agentId: input.agentId,
    parentAgentId: null,
    permissions: [],
  });

  const [run] = await db
    .insert(agentRuns)
    .values({
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      jobId,
      jobAgentId: participant.id,
      projectId: agent.projectId,
      input: input.content,
      status: "queued",
    })
    .returning();

  await jobService.recordTransition(jobId, {
    subjectId: participant.id,
    toState: "queued",
    reason: `agent_run:${run.id}`,
  });

  try {
    await enqueue("agent", {
      agentRunId: run.id,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      userId: input.userId,
    });
  } catch (err) {
    logger.error({ err, agentRunId: run.id }, "agent run could not be queued");
    const message = "The job queue is unavailable, so the run did not start. Try again shortly.";
    await db
      .update(agentRuns)
      .set({ status: "failed", errorMessage: message, completedAt: new Date() })
      .where(eq(agentRuns.id, run.id));
    await jobService.settleAgentRunJob(run, "failed", "queue unavailable");
    throw new AppError(503, "queue_unavailable", message);
  }

  return run;
}

/**
 * Cancel a run. A run that has not started (queued) or is waiting on a human
 * (waiting_input) is failed at once. A running run is flagged: the worker
 * checks the flag between steps and stops there, so a tool call already in
 * flight finishes but nothing after it starts. A cancelled run is `failed`
 * with `cancelRequestedAt` set.
 */
export async function cancelAgentRun(
  workspaceId: string,
  agentId: string,
  runId: string,
): Promise<AgentRunRow> {
  const scope = and(eq(agentRuns.id, runId), eq(agentRuns.agentId, agentId), eq(agentRuns.workspaceId, workspaceId));
  const run = await db.query.agentRuns.findFirst({ where: scope });
  if (!run) throw new AppError(404, "not_found", "Run not found");

  const now = new Date();
  const [stopped] = await db
    .update(agentRuns)
    .set({ status: "failed", errorMessage: RUN_CANCELLED_MESSAGE, cancelRequestedAt: now, completedAt: now })
    .where(and(scope, inArray(agentRuns.status, ["queued", "waiting_input"])))
    .returning();
  if (stopped) {
    await db
      .update(agentClarifications)
      .set({ status: "cancelled", answeredAt: now })
      .where(and(eq(agentClarifications.runId, runId), eq(agentClarifications.status, "pending")));
    await db
      .update(agentApprovals)
      .set({ status: "rejected", decisionNote: RUN_CANCELLED_MESSAGE, decidedAt: now })
      .where(and(eq(agentApprovals.runId, runId), eq(agentApprovals.status, "pending")));
    const { settleAgentRunJob } = await import("../jobs/jobs");
    await settleAgentRunJob(stopped, "failed", "cancelled by user");
    return stopped;
  }

  const [flagged] = await db
    .update(agentRuns)
    .set({ cancelRequestedAt: now })
    .where(and(scope, eq(agentRuns.status, "running"), isNull(agentRuns.cancelRequestedAt)))
    .returning();
  if (flagged) return flagged;

  const current = await db.query.agentRuns.findFirst({ where: scope });
  if (current?.status === "running") return current; // already flagged
  throw new AppError(409, "run_finished", "This run has already finished.");
}

export async function startAgent(input: {
  workspaceId: string;
  userId: string;
  agentId: string;
}) {
  const agent = await getAgent(input.workspaceId, input.agentId);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");
  const goal = agent.goal ?? "Start the agent's next background work cycle.";
  return queueAgentRun({
    workspaceId: input.workspaceId,
    userId: input.userId,
    agentId: input.agentId,
    content: `Start background execution.\n\nGoal: ${goal}`,
  });
}

export async function listAgentLogs(workspaceId: string, agentId: string, limit = 100): Promise<AgentStepRow[]> {
  return db.query.agentSteps.findMany({
    where: and(eq(agentSteps.agentId, agentId), eq(agentSteps.workspaceId, workspaceId)),
    orderBy: [desc(agentSteps.occurredAt), desc(agentSteps.createdAt)],
    limit,
  });
}

export async function getAgentProgress(workspaceId: string, agentId: string): Promise<{
  agent: AgentRow;
  timeline: AgentStepRow[];
  pendingApprovals: AgentApprovalRow[];
  applications: ApplicationRecordRow[];
  memories: AgentMemoryRow[];
  documents: AgentDocumentRow[];
  overview: {
    status: string;
    startedAt: Date | null;
    lastAction: string | null;
    nextAction: string | null;
  };
}> {
  const agent = await getAgent(workspaceId, agentId);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");

  const [timeline, pendingApprovals, applications, memories, documents] = await Promise.all([
    listAgentLogs(workspaceId, agentId, 100),
    db.query.agentApprovals.findMany({
      where: and(
        eq(agentApprovals.agentId, agentId),
        eq(agentApprovals.workspaceId, workspaceId),
        eq(agentApprovals.status, "pending"),
      ),
      orderBy: [desc(agentApprovals.createdAt)],
      limit: 20,
    }),
    db.query.applicationRecords.findMany({
      where: and(eq(applicationRecords.agentId, agentId), eq(applicationRecords.workspaceId, workspaceId)),
      orderBy: [desc(applicationRecords.createdAt)],
      limit: 30,
    }),
    db.query.agentMemories.findMany({
      where: and(eq(agentMemories.agentId, agentId), eq(agentMemories.workspaceId, workspaceId)),
      orderBy: [desc(agentMemories.importance), desc(agentMemories.createdAt)],
      limit: 12,
    }),
    db.query.agentDocuments.findMany({
      where: and(eq(agentDocuments.agentId, agentId), eq(agentDocuments.workspaceId, workspaceId)),
      orderBy: [desc(agentDocuments.createdAt)],
      limit: 12,
    }),
  ]);

  const latest = timeline[0] ?? null;
  const earliest = timeline[timeline.length - 1] ?? null;
  const activeStep = timeline.find((step) => step.status === "running" || step.status === "waiting");
  const nextAction =
    pendingApprovals[0]?.title ??
    activeStep?.title ??
    (agent.templateKey === "job_applying" ? "Continue scheduled job discovery" : "Queue the next run");
  const status =
    agent.status === "paused"
      ? "Paused"
      : pendingApprovals.length > 0
        ? "Waiting for approval"
        : activeStep?.status === "running"
          ? "Running"
          : latest
            ? "Active"
            : "Ready";

  return {
    agent,
    timeline,
    pendingApprovals,
    applications,
    memories,
    documents,
    overview: {
      status,
      startedAt: earliest?.occurredAt ?? agent.createdAt ?? null,
      lastAction: latest?.title ?? null,
      nextAction,
    },
  };
}

export async function decideAgentApproval(input: {
  workspaceId: string;
  userId: string;
  agentId: string;
  approvalId: string;
  decision: "approve" | "reject" | "edit" | "approve_similar";
  note?: string;
  editedPayload?: Record<string, unknown>;
}): Promise<{ approval: AgentApprovalRow; agent: AgentRow }> {
  const approval = await db.query.agentApprovals.findFirst({
    where: and(
      eq(agentApprovals.id, input.approvalId),
      eq(agentApprovals.agentId, input.agentId),
      eq(agentApprovals.workspaceId, input.workspaceId),
    ),
  });
  if (!approval) throw new AppError(404, "not_found", "Approval not found");
  if (approval.status !== "pending") {
    throw new AppError(409, "approval_closed", "This approval has already been decided.");
  }

  const nextStatus =
    input.decision === "reject"
      ? "rejected"
      : input.decision === "edit"
        ? "edited"
        : "approved";

  // Atomic claim: only a still-pending approval can be decided. The WHERE on
  // status is the real guard (action-replay protection) — a second, racing
  // tap on the same approval updates zero rows and gets a 409 instead of
  // double-submitting the application.
  const [updated] = await db
    .update(agentApprovals)
    .set({
      status: nextStatus,
      decisionNote: input.note ?? null,
      decidedByUserId: input.userId,
      decidedAt: new Date(),
      payload: input.editedPayload ? { ...asJsonObject(approval.payload), edited: input.editedPayload } : approval.payload,
    })
    .where(
      and(
        eq(agentApprovals.id, input.approvalId),
        eq(agentApprovals.agentId, input.agentId),
        eq(agentApprovals.workspaceId, input.workspaceId),
        eq(agentApprovals.status, "pending"),
      ),
    )
    .returning();

  if (!updated) {
    throw new AppError(409, "approval_closed", "This approval has already been decided.");
  }

  const agent = await getAgent(input.workspaceId, input.agentId);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");
  const metrics = normalizeMetrics(agent.metrics);
  metrics.pendingApprovals = Math.max(0, metrics.pendingApprovals - 1);

  if (approval.targetType === "application" && approval.targetId) {
    if (input.decision === "reject") {
      await db
        .update(applicationRecords)
        .set({ status: "withdrawn" })
        .where(eq(applicationRecords.id, approval.targetId));
      await db.insert(agentSteps).values({
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        runId: approval.runId ?? null,
        type: "approval.rejected",
        title: "Application rejected by user",
        description: approval.title,
        status: "completed",
        severity: "warning",
        data: { approvalId: approval.id, decision: input.decision },
      });
    } else {
      const payload = asJsonObject(input.editedPayload);
      await db
        .update(applicationRecords)
        .set({
          status: "submitted",
          coverLetter:
            typeof payload.coverLetter === "string"
              ? payload.coverLetter
              : undefined,
        })
        .where(eq(applicationRecords.id, approval.targetId));
      metrics.jobsApplied += 1;
      await db.insert(agentSteps).values({
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        runId: approval.runId ?? null,
        type: "application.submitted",
        title: "Application submitted after approval",
        description: approval.title,
        status: "completed",
        severity: "success",
        data: { approvalId: approval.id, decision: input.decision },
      });
    }
  }

  const [nextAgent] = await db
    .update(agents)
    .set({ metrics, lastRunAt: new Date() })
    .where(and(eq(agents.id, input.agentId), eq(agents.workspaceId, input.workspaceId)))
    .returning();

  await recordActivity({
    workspaceId: input.workspaceId,
    userId: input.userId,
    type: "agent.approval.decided",
    title: `${input.decision === "reject" ? "Rejected" : "Approved"} agent action`,
    description: approval.title,
    meta: { agentId: input.agentId, approvalId: approval.id, decision: input.decision },
  });

  return { approval: updated, agent: nextAgent };
}

export async function recordAgentResume(input: {
  workspaceId: string;
  userId: string;
  agentId: string;
  body: UploadAgentResumeRequest;
}): Promise<AgentDocumentRow> {
  const agent = await getAgent(input.workspaceId, input.agentId);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");

  const [document] = await db
    .insert(agentDocuments)
    .values({
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      fileId: input.body.fileId ?? null,
      documentType: "resume",
      title: "Primary resume",
      fileName: input.body.fileName,
      mimeType: input.body.mimeType ?? null,
      status: input.body.extraction ? "parsed" : "uploaded",
      encrypted: true,
      extraction: input.body.extraction ?? {},
    })
    .returning();

  await db.insert(agentSteps).values({
    agentId: input.agentId,
    workspaceId: input.workspaceId,
    type: "document.resume_uploaded",
    title: "Resume added to agent",
    description: input.body.fileName,
    status: "completed",
    severity: "success",
    data: {
      documentId: document.id,
      encrypted: true,
      sizeBytes: input.body.sizeBytes ?? null,
    },
  });

  await recordActivity({
    workspaceId: input.workspaceId,
    userId: input.userId,
    type: "agent.resume.uploaded",
    title: "Resume linked to agent",
    description: input.body.fileName,
    meta: { agentId: input.agentId, documentId: document.id },
  });

  return document;
}

/**
 * Repeatable-run schedule (W3): persist a validated cron + IANA timezone and
 * keep the BullMQ per-agent scheduler in sync. Reused by GET/POST /:id/schedule.
 */
export async function getAgentSchedule(
  workspaceId: string,
  id: string,
): Promise<AgentSchedule> {
  const agent = await getAgent(workspaceId, id);
  if (!agent) throw new AppError(404, "not_found", "Agent not found");
  return {
    cron: agent.scheduleCron ?? null,
    timezone: agent.scheduleTz ?? null,
    enabled: agent.schedulingEnabled ?? false,
  };
}

export async function setAgentSchedule(workspaceId: string, id: string, input: SetAgentScheduleRequest) {
  if (!input.cron) throw new AppError(400, "invalid_cron", "schedule.cron is required.");
  assertValidSchedule(input.cron, input.timezone);
  const enabled = input.enabled ?? true;
  const [agent] = await db
    .update(agents)
    .set({
      scheduleCron: input.cron,
      scheduleTz: input.timezone,
      schedulingEnabled: enabled,
    })
    .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId)))
    .returning();
  if (!agent) throw new AppError(404, "not_found", "Agent not found");

  await syncAgentSchedule(agent);
  return { agent, schedule: { cron: agent.scheduleCron, timezone: agent.scheduleTz, enabled: agent.schedulingEnabled } };
}
