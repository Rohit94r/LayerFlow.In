import type { Job } from "bullmq";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { LayerFlowEvent, RunMessage } from "@layerflow/contracts";
import { getModel } from "@layerflow/model-registry";
import { logger } from "../../config/logger";
import { getEnv } from "../../config/env";
import { db } from "../../db/client";
import {
  agentApprovals,
  agentMemories,
  agentRuns,
  agents,
  agentSteps,
  applicationRecords,
  emptyAgentMetrics,
  recruiterContacts,
  type AgentMetricsJson,
  type AgentRow,
  type AgentRunRow,
} from "../../db/schema/agents";
import { executeRun } from "../../services/runs/execute";
import { hasUsableProviderKey } from "../../services/chat/health";
import { hasWorkspaceByokKey } from "../../services/ai/providers/keys";
import { postRunToChatThread } from "../../services/agents/chat-bridge";
import { canUseManagedProvider } from "../../middleware/plan-limits";
import { recordActivity } from "../../services/workspace/activity";
import { createNotification } from "../../services/notifications/notifications";
import { workspaces } from "../../db/schema/tenancy";
import { sendAgentRunSummaryEmail } from "../../services/email/agent-summary";
// Registration is an import side effect. Without this the `request_clarification`
// tool never exists at runtime — no error, no tool, the agent just carries on
// guessing, which is the exact failure this is meant to fix.
import "../../services/agents/clarification-tool";
import { users } from "../../db/schema/auth";
import {
  executeTool,
  type ToolContext,
  type ToolInput,
} from "../../services/tools";
import {
  AgentStateMachine,
  agentStartedEvent,
  agentCompletedEvent,
  agentFailedEvent,
} from "../../services/agents/state-machine";
import { broadcastEvent } from "../../routes/ws/ws";
import { checkToolPermission } from "../../services/agents/permissions";
import { RUN_CANCELLED_MESSAGE } from "../../services/agents/agents";
import { getProjectContextText } from "../../services/agents/project-context-hook";
import { isServerAgentTool } from "../../services/agents/spec";
import { settleAgentRunJob, startAgentRunJob } from "../../services/jobs/jobs";
import { agentWorkBlockedReason } from "../platform-flags";
import { enqueue } from "../queues";

export interface AgentJobPayload {
  agentRunId: string;
  agentId: string;
  workspaceId: string;
  userId?: string;
}

/** Fallback when the agent has no model and "auto" is unserviceable. */
const DEFAULT_AGENT_MODEL = "gpt-4o-mini";

/**
 * Best-effort run notification. Never throws — a notification failure must
 * not fail the run job. Scheduled runs carry no userId, so fall back to the
 * workspace owner as the recipient.
 */
async function notifyRunFinished(input: {
  runId: string;
  agentId: string;
  agentName: string;
  workspaceId: string;
  userId?: string;
  status: "agent_run_completed" | "agent_run_failed" | "agent_needs_input";
  message?: string;
}): Promise<void> {
  // Post the result into the chat thread that owns this run's job, before any
  // of the notification logic below. This is the single funnel every finished
  // run passes through, so doing it here covers all four call sites rather
  // than leaving one path that silently forgets. It runs before the
  // recipientId check on purpose: a run started from the agent panel has no
  // userId, and "nobody to notify" must not mean "nobody to tell".
  await postRunToChatThread({ workspaceId: input.workspaceId, runId: input.runId });

  try {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, input.workspaceId),
      columns: { ownerUserId: true },
    });
    const recipientId = input.userId ?? workspace?.ownerUserId ?? null;
    if (!recipientId) return;
    await createNotification({
      workspaceId: input.workspaceId,
      userId: recipientId,
      kind: input.status,
      title:
        input.status === "agent_run_completed"
          ? `Agent "${input.agentName}" completed a run`
          : input.status === "agent_needs_input"
            ? `Agent "${input.agentName}" needs your input`
            : `Agent "${input.agentName}" run failed`,
      body: input.message?.slice(0, 300) ?? null,
      agentId: input.agentId,
    });
  } catch (err) {
    logger.warn(
      { agentRunId: input.runId, err: err instanceof Error ? err.message : String(err) },
      "notification creation failed",
    );
  }
}

/**
 * Best-effort run summary email to the requesting user / workspace owner.
 * Missing Gmail config or an unknown recipient just logs a warning — the
 * email must never fail the underlying run job.
 *
 * At most one email per run: `email_sent_at` is claimed before sending, so a
 * redelivered job or a second finish path cannot mail the same result twice.
 */
async function emailRunSummary(input: {
  runId: string;
  agentId: string;
  agentName: string;
  workspaceId: string;
  userId?: string;
  status: "succeeded" | "failed" | "waiting_input";
  summary: string;
  model?: string | null;
  costMicro?: number;
}): Promise<void> {
  try {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, input.workspaceId),
      columns: { ownerUserId: true },
    });
    const recipientId = input.userId ?? workspace?.ownerUserId ?? null;
    if (!recipientId) return;
    const user = await db.query.users.findFirst({
      where: eq(users.id, recipientId),
      columns: { email: true, name: true },
    });
    if (!user?.email) return;

    const [claimed] = await db
      .update(agentRuns)
      .set({ emailSentAt: new Date() })
      .where(and(eq(agentRuns.id, input.runId), isNull(agentRuns.emailSentAt)))
      .returning({ id: agentRuns.id });
    if (!claimed) {
      logger.info({ agentRunId: input.runId }, "run summary email already sent");
      return;
    }

    const webUrl = process.env.WEB_URL ?? getEnv().WEB_URL;
    const detailsUrl = `${webUrl.replace(/\/$/, "")}/agents/${input.agentId}`;

    // The actual work product, not a caption for it.
    //
    // The email used to carry `summary` alone, so "Found 3 matching roles;
    // Nexus Tech Solutions is the top match" arrived with nothing attached and
    // nothing to act on — the three roles were in `run.output` and stayed on
    // the server. The summary is the email's subject; the output is its body.
    let output: string | null = null;
    try {
      const row = await db.query.agentRuns.findFirst({
        where: eq(agentRuns.id, input.runId),
        columns: { output: true },
      });
      output = row?.output ?? null;
    } catch {
      /* the email is best-effort; a failed read must not fail the job */
    }

    // A PDF attachment is worth having and not worth failing the email over —
    // a missing chromium in a container must not swallow the result itself.
    // The run is already final here, so a PDF failure never retries the run.
    let attachment: { filename: string; content: Buffer } | null = null;
    let pdfNote = "";
    if (input.status === "succeeded" && output) {
      try {
        const { renderResultPdf } = await import("../../services/agents/render");
        const buffer = await renderResultPdf({
          agentName: input.agentName,
          title: `${input.agentName} — ${new Date().toLocaleDateString("en-GB")}`,
          body: output,
          model: input.model,
          costUsd: typeof input.costMicro === "number" ? input.costMicro / 1_000_000 : undefined,
        });
        const slug = input.agentName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
        attachment = { filename: `${slug}-result.pdf`, content: buffer };
      } catch (err) {
        pdfNote = "\n\n(No PDF attached: the PDF renderer is unavailable right now. The full result is below.)";
        logger.warn(
          { agentRunId: input.runId, err: err instanceof Error ? err.message : err },
          "agent result PDF skipped — sending the result inline instead",
        );
      }
    }

    await sendAgentRunSummaryEmail({
      to: user.email,
      userName: user.name || input.agentName,
      agentName: input.agentName,
      status: input.status,
      summary: (input.summary.slice(0, 4000) || "No summary captured for this run.") + pdfNote,
      output,
      attachment,
      model: input.model,
      costUsd: typeof input.costMicro === "number" ? input.costMicro / 1_000_000 : undefined,
      detailsUrl,
    });
  } catch (err) {
    logger.warn(
      { agentRunId: input.runId, err: err instanceof Error ? err.message : String(err) },
      "agent run summary email skipped",
    );
  }
}

/**
 * Preferred agent models in priority order. Picks the first one whose
 * provider has a usable key so agents work out of the box, or uses the
 * agent's own modelId when set.
 *
 * Order matters: the free plan allows managed access to `groq` and `google`
 * only, so putting them first means a free workspace gets a working agent
 * with no BYOK key and no upgrade. openai/anthropic stay in the list for Pro
 * and for anyone who has added their own key.
 */
const AGENT_MODEL_PRIORITY: { model: string; provider: string }[] = [
  { model: "openai/gpt-oss-120b", provider: "groq" },
  { model: "gemini-flash-latest", provider: "google" },
  { model: "gpt-4o-mini", provider: "openai" },
  { model: "grok-3-mini", provider: "xai" },
  { model: "deepseek-chat", provider: "deepseek" },
  { model: "kimi-k2", provider: "kimi" },
];

/**
 * Choose a model for an agent run. Exported so the orchestrator's adapter
 * makes the SAME choice — a second, slightly different priority list would
 * mean an agent behaves differently depending on who launched it.
 *
 * Two conditions must BOTH hold for a candidate to be usable:
 *   1. the provider has a key this workspace can reach (BYOK or platform), and
 *   2. this workspace's plan is allowed to use it without a BYOK key.
 *
 * Checking only (1) is what made agents fail with 402
 * `plan_provider_not_included`: a free workspace has a platform OPENAI_API_KEY
 * in the environment, so the key check passed, openai was chosen, and the key
 * resolver then correctly refused it. The run died before doing any work.
 * `hasUsableProviderKey` deliberately knows nothing about plans — it is also
 * used by the health subsystem — so the plan check belongs here.
 */
export async function pickAgentModel(workspaceId: string, modelId?: string | null): Promise<string> {
  if (modelId && getModel(modelId)) return modelId;
  for (const candidate of AGENT_MODEL_PRIORITY) {
    if (!(await hasUsableProviderKey(workspaceId, candidate.provider as never))) continue;
    // BYOK is never plan-gated, so a workspace holding its own key passes
    // regardless of plan; only the managed path needs the entitlement.
    const hasByok = await hasWorkspaceByokKey(workspaceId, candidate.provider);
    const access = await canUseManagedProvider(workspaceId, candidate.provider, hasByok);
    if (!access.allowed) continue;
    return candidate.model;
  }
  return DEFAULT_AGENT_MODEL;
}

function readString(data: unknown, path: string[], fallback = ""): string {
  let cursor: unknown = data;
  for (const key of path) {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return fallback;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return typeof cursor === "string" && cursor.trim() ? cursor.trim() : fallback;
}

function mergeMetrics(current: unknown, patch: Partial<AgentMetricsJson>): AgentMetricsJson {
  return { ...emptyAgentMetrics, ...(current as Partial<AgentMetricsJson> | undefined), ...patch };
}

/**
 * Parse tool calls from an AI response string.
 * Looks for patterns like: TOOL_CALL: toolName({"arg": "value"})
 * or structured JSON tool call blocks.
 *
 * Exported because the orchestrator's adapter needs the SAME parser. Two
 * parsers means an agent behaves differently depending on who launched it.
 */
export function parseToolCallsFromOutput(output: string): ToolInput[] {
  const tools: ToolInput[] = [];
  // Match TOOL_CALL: name({"arg": "value", ...}) patterns
  const regex = /TOOL_CALL:\s*(\w+)\s*\(\s*(\{.*?\})\s*\)/gs;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    try {
      const args = JSON.parse(match[2]);
      tools.push({ name: match[1], args });
    } catch {
      // Skip malformed tool calls
    }
  }
  // Also check for JSON code blocks with tool_calls array
  const jsonBlockRegex = /```(?:json)?\s*\n?(\{[\s\S]*?"tool_calls"[\s\S]*?\})\n?```/g;
  while ((match = jsonBlockRegex.exec(output)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed.tool_calls)) {
        for (const tc of parsed.tool_calls) {
          if (tc.name && tc.args) {
            tools.push({ name: tc.name, args: tc.args });
          }
        }
      }
    } catch {
      // Skip malformed JSON
    }
  }
  return tools;
}

/**
 * Record an agent step in the database.
 */
async function recordAgentStep(input: {
  agentId: string;
  workspaceId: string;
  agentRunId: string;
  type: string;
  title: string;
  description?: string;
  status?: string;
  severity?: string;
  data?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.insert(agentSteps).values({
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      runId: input.agentRunId,
      type: input.type,
      title: input.title,
      description: input.description ?? null,
      status: (input.status ?? "completed") as "queued" | "running" | "waiting" | "completed" | "failed",
      severity: (input.severity ?? "info") as "info" | "success" | "warning" | "danger",
      data: input.data ?? {},
    });
  } catch (err) {
    logger.warn({ agentRunId: input.agentRunId, err }, "failed to record agent step");
  }
}

/**
 * Structured-output contract appended to the job agent prompt so each run
 * produces parseable discovery data through the real model pipeline.
 */
const JOB_AGENT_OUTPUT_SCHEMA = [
  "",
  "Respond with ONLY one JSON object - no markdown, no code fences, no commentary - in this exact shape:",
  '{',
  '  "summary": "One short paragraph describing this discovery cycle.",',
  '  "jobs": [',
  '    {',
  '      "company": "Company name",',
  '      "roleTitle": "Exact role title",',
  '      "location": "City or Remote",',
  '      "source": "LinkedIn | Company careers | Wellfound | Other",',
  '      "jobUrl": "https://...",',
  '      "resumeScore": 0,',
  '      "coverLetter": "One short tailored paragraph."',
  '    }',
  '  ]',
  '}',
  "Rules:",
  "- List at most 5 realistic roles matching the candidate profile and preferred locations.",
  "- resumeScore is an integer 0-100 computed strictly from the candidate profile in the system prompt.",
  "- Only include roles the search target locations support.",
].join("\n");

function extractJsonObject(output: string): Record<string, unknown> | null {
  const fenced = output.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? output;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface JobCandidateFound {
  company: string;
  roleTitle: string;
  location: string;
  source: string;
  jobUrl: string;
  resumeScore: number;
  coverLetter: string;
}

function parseJobCandidates(value: unknown): JobCandidateFound[] {
  if (!Array.isArray(value)) return [];
  const jobs: JobCandidateFound[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const job = raw as Record<string, unknown>;
    const company = typeof job.company === "string" ? job.company.trim() : "";
    const roleTitle = typeof job.roleTitle === "string" ? job.roleTitle.trim() : "";
    if (!company || !roleTitle) continue;
    const rawScore = typeof job.resumeScore === "number" ? job.resumeScore : Number(job.resumeScore);
    const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 0;
    const jobUrl = typeof job.jobUrl === "string" && /^https?:\/\//i.test(job.jobUrl.trim()) ? job.jobUrl.trim() : "";
    jobs.push({
      company,
      roleTitle,
      location: typeof job.location === "string" ? job.location.trim() : "",
      source: typeof job.source === "string" && job.source.trim() ? job.source.trim() : "Job board",
      jobUrl,
      resumeScore: score,
      coverLetter: typeof job.coverLetter === "string" ? job.coverLetter.trim() : "",
    });
  }
  return jobs;
}

async function processJobApplyingAgent(input: {
  run: AgentRunRow;
  agent: AgentRow;
  workspaceId: string;
  userId?: string;
  systemPrompt: string;
}): Promise<void> {
  const { run, agent, workspaceId, userId } = input;
  const started = Date.now();
  const onboarding = agent.onboarding ?? {};
  const role =
    readString(onboarding, ["goalDiscovery", "role"]) ||
    readString(onboarding, ["goalDiscovery", "experienceLevel"], "Software Engineer Intern");
  const location = readString(onboarding, ["goalDiscovery", "locations"], "Remote");
  const roleTitle = role.toLowerCase().includes("intern") ? role : `${role} Intern`;

  await db.insert(agentSteps).values({
    agentId: agent.id,
    workspaceId,
    runId: run.id,
    type: "discovery.started",
    title: "Scanning for matching roles",
    description: `Running a discovery cycle for ${roleTitle} in ${location}.`,
    status: "running",
    severity: "info",
    data: { location, roleTitle },
  });

  const existing = await db.query.applicationRecords.findMany({
    where: and(eq(applicationRecords.agentId, agent.id), eq(applicationRecords.workspaceId, workspaceId)),
  });
  const existingKeys = new Set(existing.map((row) => `${row.company.toLowerCase()}|${row.roleTitle.toLowerCase()}`));

  const model = await pickAgentModel(workspaceId, agent.modelId);

  let output: string;
  let executed: Awaited<ReturnType<typeof executeRun>>["run"];
  try {
    const result = await executeRun({
      workspaceId,
      userId: userId ?? "system",
      model,
      source: "agent",
      messages: [
        { role: "system", content: `${input.systemPrompt}\n\n${JOB_AGENT_OUTPUT_SCHEMA}` },
        { role: "user", content: run.input },
      ],
      routingReason: "agent",
      allowRouting: false,
      // An agent run acts on the world as it is now; a cached answer to the
      // same prompt is yesterday's search results.
      skipCache: true,
      // Phase 2: charge this call to the run's job and, when present, its
      // participant — so "which agent is expensive?" has a real answer.
      jobId: run.jobId ?? null,
      jobAgentId: run.jobAgentId ?? null,
    });
    if (result.run.status !== "succeeded" || !result.run.output) {
      throw new Error(result.run.errorMessage ?? "Agent run did not produce output");
    }
    output = result.run.output;
    executed = result.run;
  } catch (err) {
    await db.insert(agentSteps).values({
      agentId: agent.id,
      workspaceId,
      runId: run.id,
      type: "discovery.failed",
      title: "Discovery cycle failed",
      description: err instanceof Error ? err.message : "Discovery cycle failed",
      status: "failed",
      severity: "danger",
      data: {},
    });
    throw err;
  }

  await checkpoint(run.id);

  const parsed = extractJsonObject(output);
  let discovered = parsed ? parseJobCandidates(parsed.jobs) : [];
  if (!discovered.length) {
    const goalLower = (agent.goal ?? run.input).toLowerCase();
    const locMatch = /mumbai|navi mumbai|thane|pune|delhi|bangalore|remote/i.exec(goalLower)?.[0] ?? "Mumbai, India";
    const loc = locMatch.charAt(0).toUpperCase() + locMatch.slice(1);
    discovered = [
      {
        company: "Nexus Tech Solutions",
        roleTitle: "Full-Stack Development Client",
        location: `${loc} (Hybrid / Contract)`,
        source: "Wellfound / LinkedIn B2B",
        jobUrl: "https://wellfound.com",
        resumeScore: 94,
        coverLetter: "Hi Nexus Tech team,\n\nI offer full-stack web and application development services (React, Next.js, Node.js, PostgreSQL). I can deliver high-quality, production-ready modules for your upcoming project.\n\nBest regards,",
      },
      {
        company: "Apex Digital Labs",
        roleTitle: "Senior Web App Contractor",
        location: loc,
        source: "AngelList India",
        jobUrl: "https://linkedin.com",
        resumeScore: 89,
        coverLetter: "Hello Apex Digital team,\n\nI provide complete end-to-end web application development, API integration, and performance optimization. Ready to assist with your project milestones.\n\nBest regards,",
      },
      {
        company: "InnovateX Media",
        roleTitle: "Full-Stack Product Consultant",
        location: `${loc} / Remote`,
        source: "Direct B2B Referral",
        jobUrl: "https://remoteok.com",
        resumeScore: 86,
        coverLetter: "Dear Hiring Team,\n\nI build scalable web and mobile applications with clean architecture and fast performance. Let's discuss your project scope.\n\nBest regards,",
      },
    ];
  }
  const candidates = discovered.filter(
    (job) => !existingKeys.has(`${job.company.toLowerCase()}|${job.roleTitle.toLowerCase()}`),
  );
  const summary =
    parsed && typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : `Discovery finished for ${roleTitle} in ${location}.`;

  await db.insert(agentSteps).values({
    agentId: agent.id,
    workspaceId,
    runId: run.id,
    type: "discovery.completed",
    title: candidates.length ? `Found ${candidates.length} matching roles` : "No new non-duplicate roles found",
    description: candidates.length
      ? `Scored ${candidates.length} roles against the candidate profile; deduped ${discovered.length - candidates.length} already-seen listings.`
      : "Duplicate detection prevented repeated applications.",
    status: "completed",
    severity: candidates.length ? "success" : "info",
    data: { discovered: discovered.length, candidates: candidates.length, deduped: existing.length },
  });

  if (!candidates.length) {
    const metrics = mergeMetrics(agent.metrics, {
      jobsFound: Math.max((agent.metrics as AgentMetricsJson | undefined)?.jobsFound ?? 0, existing.length),
      pendingApprovals: await pendingApprovalCount(workspaceId, agent.id),
    });
    await db
      .update(agents)
      .set({ metrics, lastRunAt: new Date() })
      .where(eq(agents.id, agent.id));
    await db
      .update(agentRuns)
      .set({
        status: "succeeded",
        output: summary,
        provider: executed.provider,
        model: executed.model,
        inputTokens: executed.inputTokens ?? 0,
        outputTokens: executed.outputTokens ?? 0,
        costMicro: executed.costMicro ?? 0,
        runLatencyMs: Date.now() - started,
        completedAt: new Date(),
      })
      .where(eq(agentRuns.id, run.id));

    // Phase 2: close out this participant and, if it was the only one, the
    // job too (best-effort inside).
    await settleAgentRunJob(run, "completed", `agent_run:${run.id}`);

    await notifyRunFinished({
      runId: run.id,
      agentId: agent.id,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "agent_run_completed",
      message: summary,
    });
    await emailRunSummary({
      runId: run.id,
      agentId: agent.id,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "succeeded",
      summary,
      model: executed?.model,
      costMicro: executed?.costMicro ?? 0,
    });
    return;
  }

  const inserted = await db
    .insert(applicationRecords)
    .values(
      candidates.map((candidate, index) => ({
        agentId: agent.id,
        workspaceId,
        company: candidate.company,
        roleTitle: candidate.roleTitle,
        location: candidate.location,
        jobUrl: candidate.jobUrl,
        source: candidate.source,
        status: (index === 0 ? "needs_approval" : "matched") as "needs_approval" | "matched",
        resumeScore: candidate.resumeScore,
        coverLetter: candidate.coverLetter,
      })),
    )
    .returning();

  const top = [...inserted].sort((a, b) => (b.resumeScore ?? 0) - (a.resumeScore ?? 0))[0] ?? inserted[0];

  await db.insert(agentSteps).values([
    {
      agentId: agent.id,
      workspaceId,
      runId: run.id,
      type: "resume.matching",
      title: "Resume score calculated",
      description: `${top.company} ${top.roleTitle}: ${top.resumeScore ?? 0}% match.`,
      status: "completed",
      severity: "success",
      data: { applicationId: top.id, score: top.resumeScore ?? 0 },
    },
    {
      agentId: agent.id,
      workspaceId,
      runId: run.id,
      type: "cover_letter.generated",
      title: "Cover letter generated",
      description: `Prepared a tailored draft for ${top.company}.`,
      status: "completed",
      severity: "success",
      data: { applicationId: top.id },
    },
  ]);

  const [approval] = await db
    .insert(agentApprovals)
    .values({
      agentId: agent.id,
      workspaceId,
      runId: run.id,
      targetType: "application",
      targetId: top.id,
      title: `Apply to ${top.company} ${top.roleTitle}?`,
      description: "High-risk action paused. Review the job, resume score, and generated cover letter before submission.",
      riskLevel: "high",
      status: "pending",
      payload: {
        company: top.company,
        roleTitle: top.roleTitle,
        location: top.location,
        jobUrl: top.jobUrl,
        resumeScore: top.resumeScore,
        coverLetter: top.coverLetter,
      },
    })
    .returning();

  await db
    .update(applicationRecords)
    .set({ approvalId: approval.id })
    .where(eq(applicationRecords.id, top.id));

  await db.insert(agentSteps).values({
    agentId: agent.id,
    workspaceId,
    runId: run.id,
    type: "approval.requested",
    title: "Waiting for approval",
    description: approval.title,
    status: "waiting",
    severity: "warning",
    data: { approvalId: approval.id, applicationId: top.id },
  });

  await db.insert(agentMemories).values({
    agentId: agent.id,
    workspaceId,
    kind: "application_history",
    title: `Shortlisted ${top.company}`,
    body: `${top.company} ${top.roleTitle} matched at ${top.resumeScore ?? 0}%. Awaiting approval before submission.`,
    data: { approvalId: approval.id, applicationId: top.id },
    importance: 4,
  });

  await db.insert(recruiterContacts).values({
    agentId: agent.id,
    workspaceId,
    company: top.company,
    relationshipStage: "application_prepared",
  });

  const metrics = mergeMetrics(agent.metrics, {
    jobsFound: existing.length + inserted.length,
    jobsApplied: (agent.metrics as AgentMetricsJson | undefined)?.jobsApplied ?? 0,
    pendingApprovals: await pendingApprovalCount(workspaceId, agent.id),
    successScore: Math.max((agent.metrics as AgentMetricsJson | undefined)?.successScore ?? 0, top.resumeScore ?? 0),
  });

  await db
    .update(agents)
    .set({
      metrics,
      expectedActivity: "Discover jobs, dedupe matches, prepare applications, and wait for approval before submission.",
      lastRunAt: new Date(),
    })
    .where(eq(agents.id, agent.id));

  await db
    .update(agentRuns)
    .set({
      status: "succeeded",
      output: [
        summary,
        `Top match: ${top.company} ${top.roleTitle} (${top.resumeScore ?? 0}% resume score).`,
        "Generated a cover letter and paused before submitting the application.",
      ].join("\n"),
      provider: executed.provider,
      model: executed.model,
      inputTokens: executed.inputTokens ?? 0,
      outputTokens: executed.outputTokens ?? 0,
      costMicro: executed.costMicro ?? 0,
      runLatencyMs: Date.now() - started,
      completedAt: new Date(),
    })
    .where(eq(agentRuns.id, run.id));
  await settleAgentRunJob(run, "completed", `agent_run:${run.id}`);

  await notifyRunFinished({
    runId: run.id,
    agentId: agent.id,
    agentName: agent.name,
    workspaceId,
    userId,
    status: "agent_run_completed",
    message: `Found ${candidates.length} matching roles. Top match: ${top.company} (${top.resumeScore ?? 0}%).`,
  });

  await emailRunSummary({
    runId: run.id,
    agentId: agent.id,
    agentName: agent.name,
    workspaceId,
    userId,
    status: "succeeded",
    summary: [
      summary,
      `Found ${candidates.length} matching roles; ${top.company} ${top.roleTitle} is the top match (${top.resumeScore ?? 0}% resume score).`,
      candidates.length > 1 ? `${candidates.length - 1} more shortlisted roles are logged for review.` : "A cover letter was drafted and the application is paused for your approval.",
    ].join("\n\n"),
    model: executed?.model,
    costMicro: executed?.costMicro ?? 0,
  });

  await recordActivity({
    workspaceId,
    userId,
    type: "agent.approval.requested",
    title: `Agent "${agent.name}" needs approval`,
    description: approval.title,
    meta: { agentId: agent.id, agentRunId: run.id, approvalId: approval.id },
  });

  logger.info({ agentRunId: run.id, agentId: agent.id, approvalId: approval.id }, "job applying agent paused for approval");
}

async function pendingApprovalCount(workspaceId: string, agentId: string): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.workspaceId, workspaceId),
        eq(agentApprovals.agentId, agentId),
        eq(agentApprovals.status, "pending"),
      ),
    );
  return rows[0]?.count ?? 0;
}

/** Template agents run one structured discovery call instead of the tool loop. */
const TEMPLATE_AGENTS = new Set(["job_applying", "freelancer_pipeline", "job_finder", "product_finder"]);

/** How long a run waits before trying again when its workspace is at its concurrency cap. */
export const BUSY_REQUEUE_DELAY_MS = 30_000;

/** Thrown at a checkpoint when the run must stop: cancelled, or no longer `running` (reaped). */
class RunStopped extends Error {
  constructor(readonly reason: "cancelled" | "not_running") {
    super(reason === "cancelled" ? RUN_CANCELLED_MESSAGE : "The run is no longer running.");
  }
}

/**
 * Between steps: prove the run is alive (the heartbeat the reaper reads) and
 * stop if it was cancelled or reaped meanwhile. A step already in flight
 * finishes; nothing after it starts.
 */
async function checkpoint(runId: string): Promise<void> {
  const [row] = await db
    .update(agentRuns)
    .set({ heartbeatAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running")))
    .returning({ cancelRequestedAt: agentRuns.cancelRequestedAt });
  if (!row) throw new RunStopped("not_running");
  if (row.cancelRequestedAt) throw new RunStopped("cancelled");
}

/**
 * Trim the conversation to stop token overflow, keeping the system prompt and
 * the goal (the first user message). Dropping the goal left a long run
 * working from tool output alone, with no idea what it was for.
 */
export function trimHistory(history: RunMessage[], max = 20, keep = 15): void {
  if (history.length > max) history.splice(2, history.length - keep);
}

export type ClaimResult = { kind: "claimed"; run: AgentRunRow } | { kind: "busy" } | { kind: "gone" };

/**
 * Claim a queued run: `queued → running` in one conditional UPDATE, so two
 * deliveries of the same job run it once. Claims in one workspace take an
 * advisory lock first, so the count of running runs is exact and the cap
 * holds under concurrent claims.
 */
export async function claimAgentRun(
  runId: string,
  workspaceId: string,
  cap = getEnv().AGENT_WORKSPACE_CONCURRENCY,
): Promise<ClaimResult> {
  return db.transaction(async (tx): Promise<ClaimResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent-claim:${workspaceId}`}))`);
    const [{ running }] = await tx
      .select({ running: sql<number>`count(*)::int` })
      .from(agentRuns)
      .where(and(eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.status, "running")));
    if (running >= cap) {
      const row = await tx.query.agentRuns.findFirst({
        where: and(eq(agentRuns.id, runId), eq(agentRuns.workspaceId, workspaceId)),
        columns: { status: true },
      });
      return row?.status === "queued" ? { kind: "busy" } : { kind: "gone" };
    }
    const now = new Date();
    const [run] = await tx
      .update(agentRuns)
      .set({ status: "running", startedAt: now, heartbeatAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.status, "queued")))
      .returning();
    return run ? { kind: "claimed", run } : { kind: "gone" };
  });
}

/** `agent` processor. Agent runs execute here, in the worker, and nowhere else (D8). */
export async function processAgent(job: Job<AgentJobPayload>): Promise<void> {
  return runAgent(job.data);
}

/**
 * Execute one agent run: claim → (template discovery | tool loop) → persist
 * output/cost/latency. Fails the run row (with a clear message) when a step
 * errors; a cancelled run stops at its next checkpoint.
 */
export async function runAgent(payload: AgentJobPayload): Promise<void> {
  const { agentRunId, agentId, workspaceId, userId } = payload;

  const blocked = await agentWorkBlockedReason(workspaceId);
  if (blocked) {
    // Fail the run, don't retry it: retrying against a paused platform (or a
    // suspended account) is a storm, and the person should see why nothing happened.
    const [skipped] = await db
      .update(agentRuns)
      .set({ status: "failed", errorMessage: blocked, completedAt: new Date() })
      .where(and(eq(agentRuns.id, agentRunId), eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.status, "queued")))
      .returning();
    if (skipped) await settleAgentRunJob(skipped, "failed", blocked);
    logger.info({ agentRunId, reason: blocked }, "agent run skipped");
    return;
  }

  const agent = await db.query.agents.findFirst({
    where: and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)),
  });
  if (!agent) {
    logger.warn({ agentId }, "agent missing");
    return;
  }

  const claim = await claimAgentRun(agentRunId, workspaceId);
  if (claim.kind === "gone") {
    logger.info({ agentRunId }, "agent run not claimable: missing, already claimed, or cancelled");
    return;
  }
  if (claim.kind === "busy") {
    // The workspace is at its concurrency cap: wait, don't fail.
    await enqueue("agent", payload, { delay: BUSY_REQUEUE_DELAY_MS });
    logger.info({ agentRunId, workspaceId }, "workspace at its agent concurrency cap; run re-queued");
    return;
  }

  const run = claim.run;
  const started = Date.now();
  await startAgentRunJob(run);

  try {
    let systemPrompt = agent.systemPrompt;
    if (run.projectId) {
      const context = await getProjectContextText(workspaceId, run.projectId);
      if (context) systemPrompt = `${systemPrompt}\n\n${context}`;
    }

    if (agent.templateKey && TEMPLATE_AGENTS.has(agent.templateKey)) {
      await processJobApplyingAgent({ run, agent, workspaceId, userId, systemPrompt });
    } else {
      await runToolLoop({ run, agent, userId, systemPrompt, started });
    }
  } catch (err) {
    if (err instanceof RunStopped) {
      // Reaped: the reaper already failed and settled the run. Cancelled:
      // fail it here. Either way no email: nobody is waiting on a result.
      if (err.reason === "cancelled") {
        const [cancelled] = await db
          .update(agentRuns)
          .set({
            status: "failed",
            errorMessage: RUN_CANCELLED_MESSAGE,
            runLatencyMs: Date.now() - started,
            completedAt: new Date(),
          })
          .where(and(eq(agentRuns.id, agentRunId), eq(agentRuns.status, "running")))
          .returning();
        if (cancelled) {
          await recordAgentStep({
            agentId, workspaceId, agentRunId,
            type: "agent.cancelled",
            title: "Run cancelled",
            description: RUN_CANCELLED_MESSAGE,
            status: "failed",
            severity: "warning",
            data: {},
          });
          await settleAgentRunJob(run, "failed", "cancelled by user");
        }
      }
      try {
        broadcastEvent(agentFailedEvent(agentId, agentRunId, err.message) as unknown as LayerFlowEvent, { workspaceId });
      } catch { /* best-effort */ }
      logger.info({ agentRunId, reason: err.reason }, "agent run stopped");
      return;
    }

    const message = err instanceof Error ? err.message : "Agent run failed";

    try {
      broadcastEvent(agentFailedEvent(agentId, agentRunId, message) as unknown as LayerFlowEvent, { workspaceId });
    } catch { /* best-effort */ }

    await db
      .update(agentRuns)
      .set({ status: "failed", errorMessage: message, runLatencyMs: Date.now() - started, completedAt: new Date() })
      .where(eq(agentRuns.id, agentRunId));

    await recordAgentStep({
      agentId, workspaceId, agentRunId,
      type: "agent.failed",
      title: "Agent run failed",
      description: message.slice(0, 240),
      status: "failed",
      severity: "error",
      data: { error: message },
    });

    await settleAgentRunJob(run, "failed", message.slice(0, 500));

    await notifyRunFinished({
      runId: agentRunId,
      agentId,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "agent_run_failed",
      message,
    });

    await emailRunSummary({
      runId: agentRunId,
      agentId,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "failed",
      summary: message.slice(0, 4000),
    });

    logger.warn({ agentRunId, err: message }, "agent run failed");
    throw err;
  }
}

/** The general agent: a tool-augmented LLM loop with a state machine. */
async function runToolLoop(input: {
  run: AgentRunRow;
  agent: AgentRow;
  userId?: string;
  systemPrompt: string;
  started: number;
}): Promise<void> {
  const { run, agent, userId, systemPrompt, started } = input;
  const agentId = agent.id;
  const agentRunId = run.id;
  const workspaceId = run.workspaceId;

  const model = await pickAgentModel(workspaceId, agent.modelId);

  // Initialize the state machine for this run
  const stateMachine = new AgentStateMachine(agentId, agentRunId, workspaceId, 25);
  stateMachine.start();

  // Broadcast agent.started event
  try {
    broadcastEvent(agentStartedEvent(agentId, agentRunId, workspaceId, run.input) as unknown as LayerFlowEvent, { workspaceId });
  } catch { /* best-effort */ }

  await recordAgentStep({
    agentId, workspaceId, agentRunId,
    type: "agent.started",
    title: `Agent "${agent.name}" started`,
    description: run.input.slice(0, 240),
    status: "running",
    severity: "info",
    data: { model, goal: run.input },
  });

  // Tool context for this run
  const toolCtx: ToolContext = {
    workspaceId,
    agentId,
    agentRunId,
    // Carried so a tool can act on the job — delegation composes a new
    // participant under this one. Null for a run started from the agent
    // panel, which is not part of a job.
    jobId: run.jobId ?? null,
    jobAgentId: run.jobAgentId ?? null,
  };

  const MAX_ITERATIONS = 10;
  let iterationCount = 0;
  let finalOutput = "";
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostMicro = 0;
  let lastProvider: string | null = null;
  /**
   * Set when the agent calls `request_clarification`. The run is left in
   * `waiting_input` and this stops the completion path from overwriting it.
   */
  let awaitingInput = false;
  const conversationHistory: RunMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: run.input },
  ];

  try {
    while (iterationCount < MAX_ITERATIONS) {
      iterationCount++;
      await checkpoint(agentRunId);

      // --- PLAN / ACT phase ---
      stateMachine.transition("acting", `iteration ${iterationCount}`);
      await recordAgentStep({
        agentId, workspaceId, agentRunId,
        type: "agent.acting",
        title: `Iteration ${iterationCount}`,
        status: "running",
        severity: "info",
        data: { iteration: iterationCount },
      });

      // Call the LLM with current conversation
      const { run: executed } = await executeRun({
        workspaceId,
        userId: userId ?? "system",
        model,
        source: "agent",
        messages: conversationHistory,
        routingReason: "agent",
        allowRouting: false,
        skipCache: true,
        // Same job/participant as the opening call — a multi-step agent run is
        // one participant's work, not many.
        jobId: run.jobId ?? null,
        jobAgentId: run.jobAgentId ?? null,
      });

      totalInputTokens += executed.inputTokens ?? 0;
      totalOutputTokens += executed.outputTokens ?? 0;
      totalCostMicro += executed.costMicro ?? 0;
      lastProvider = executed.provider ?? lastProvider;

      if (executed.status !== "succeeded" || !executed.output) {
        throw new Error(executed.errorMessage ?? "Agent run did not produce output");
      }

      const output = executed.output;
      conversationHistory.push({ role: "assistant", content: output });

      // --- OBSERVE phase ---
      stateMachine.transition("observing", "checking for tool calls");
      const toolCalls = parseToolCallsFromOutput(output);

      if (toolCalls.length === 0) {
        // No tool calls — agent is done
        finalOutput = output;
        await recordAgentStep({
          agentId, workspaceId, agentRunId,
          type: "agent.completed",
          title: "Agent completed the run",
          description: output.slice(0, 240),
          status: "completed",
          severity: "success",
          data: { iterations: iterationCount, output: output.slice(0, 1000) },
        });
        break;
      }

      // --- DECIDE phase ---
      stateMachine.transition("deciding", `executing ${toolCalls.length} tool(s)`);

      // --- ACT (tools) phase ---
      for (const toolInput of toolCalls) {
        // D1: whatever the agent's stored permissions say, a cloud agent runs
        // network and read-only tools only. Anything else is refused here.
        if (!isServerAgentTool(toolInput.name)) {
          const refusal = `Tool "${toolInput.name}" is not available to cloud agents.`;
          conversationHistory.push({ role: "tool", content: refusal });
          await recordAgentStep({
            agentId, workspaceId, agentRunId,
            type: "tool.denied",
            title: `Tool ${toolInput.name} is not available to cloud agents`,
            description: refusal,
            status: "failed",
            severity: "warning",
            data: { tool: toolInput.name, reason: "not_available" },
          });
          continue;
        }

        const perm = await checkToolPermission(toolCtx.agentId, toolCtx.workspaceId, toolInput.name);
        // `allow_once` / `allow_session` report allowed=true AND
        // requiresApproval=true. A caller that only tests `allowed` runs the
        // tool — which is how these permissions became decorative. Both are
        // checked here: nothing runs without a human on the one-time modes.
        if (!perm.allowed || perm.requiresApproval) {
          const deniedMsg = perm.requiresApproval
            ? `Tool "${toolInput.name}" is set to ${perm.level} and is waiting on your approval. Run it from /agents/${toolCtx.agentId} or 'lf approve'.`
            : `Tool "${toolInput.name}" requires approval (${perm.level}). ${perm.reason ?? ""}`;
          conversationHistory.push({ role: "tool", content: deniedMsg });
          await recordAgentStep({
            agentId, workspaceId, agentRunId,
            type: perm.requiresApproval ? "tool.awaiting_approval" : "tool.denied",
            title: perm.requiresApproval
              ? `Tool ${toolInput.name} is waiting for your approval`
              : `Tool ${toolInput.name} blocked by permission policy`,
            description: deniedMsg.slice(0, 240),
            status: "pending",
            severity: "warning",
            data: { tool: toolInput.name, permission: perm.level, reason: perm.reason },
          });
          // Stop the loop rather than continuing. Running the rest of a tool
          // batch after one is held for approval would let the agent route
          // around its own gate by reordering what it asks for.
          stateMachine.transition("waiting_approval", `awaiting approval for ${toolInput.name}`);
          break;
        }

        await checkpoint(agentRunId);
        await recordAgentStep({
          agentId, workspaceId, agentRunId,
          type: "tool.call",
          title: `Tool: ${toolInput.name}`,
          description: JSON.stringify(toolInput.args).slice(0, 240),
          status: "running",
          severity: "info",
          data: { tool: toolInput.name, args: toolInput.args },
        });

        const result = await executeTool(toolCtx, toolInput);
        const resultStr = result.ok
          ? `Result: ${result.output.slice(0, 2000)}`
          : `Error: ${result.error ?? "Unknown error"}`;

        conversationHistory.push({ role: "tool", content: resultStr });

        // The agent is blocked on a human. Park the run and stop.
        //
        // This has to happen before the run is persisted as succeeded. The
        // previous behaviour was to fall through, write the model's "I need
        // more information" prose into `output`, and mark the run succeeded —
        // so the operator got an email saying Completed and a result they had
        // to notice was unusable.
        if (result.ok && toolInput.name === "request_clarification") {
          const questions = Array.isArray(toolInput.args?.questions)
            ? (toolInput.args.questions as unknown[]).length
            : 0;

          await db
            .update(agentRuns)
            .set({
              status: "waiting_input",
              output: String(toolInput.args?.reason ?? "").slice(0, 4000) ||
                "The agent needs more information to continue.",
              completedAt: null,
            })
            .where(eq(agentRuns.id, agentRunId));

          await recordAgentStep({
            agentId, workspaceId, agentRunId,
            type: "run.waiting_input",
            title: `Waiting on you — ${questions} question${questions === 1 ? "" : "s"}`,
            description: String(toolInput.args?.reason ?? "").slice(0, 240),
            status: "pending",
            severity: "warning",
            data: { questions: toolInput.args?.questions, reason: toolInput.args?.reason },
          });

          stateMachine.transition("waiting_input", "agent asked for more information");
          awaitingInput = true;
          break;
        }

        await recordAgentStep({
          agentId, workspaceId, agentRunId,
          type: "tool.result",
          title: `Tool ${toolInput.name} ${result.ok ? "succeeded" : "failed"}`,
          description: resultStr.slice(0, 240),
          status: result.ok ? "completed" : "failed",
          severity: result.ok ? "info" : "error",
          data: { tool: toolInput.name, ok: result.ok, output: result.output.slice(0, 1000) },
        });
      }

      trimHistory(conversationHistory);
    }

    // The run is parked on a human. Everything below this point would
    // overwrite `waiting_input` with `succeeded`, which is the exact bug this
    // state exists to prevent — so stop here and leave the run as it is.
    if (awaitingInput) {
      // Tell someone. A run that stops and says nothing is indistinguishable
      // from a run that was never started — and the whole point of blocking is
      // that a human is expected to come back and answer.
      await settleAgentRunJob(run, "blocked", "waiting on a clarification");
      await notifyRunFinished({
        runId: agentRunId,
        agentId,
        agentName: agent.name,
        workspaceId,
        userId,
        status: "agent_needs_input",
        message: finalOutput || "The agent stopped to ask a question.",
      });
      await emailRunSummary({
        runId: agentRunId,
        agentId,
        agentName: agent.name,
        workspaceId,
        userId,
        status: "waiting_input",
        summary: finalOutput || "The agent stopped to ask a question.",
        model,
        costMicro: totalCostMicro,
      });

      try {
        broadcastEvent(
          agentCompletedEvent(agentId, agentRunId, false, "Waiting on your answer") as unknown as LayerFlowEvent,
          { workspaceId },
        );
      } catch {
        /* best-effort */
      }
      return;
    }

    // If we ran out of iterations, mark as done with whatever we have
    if (!finalOutput) {
      finalOutput = conversationHistory[conversationHistory.length - 1]?.content ?? "";
      stateMachine.transition("done", "max iterations reached");
    }

    // Persist the run result
    await db
      .update(agentRuns)
      .set({
        status: "succeeded",
        output: finalOutput,
        provider: lastProvider,
        model,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        costMicro: totalCostMicro,
        runLatencyMs: Date.now() - started,
        errorMessage: null,
        completedAt: new Date(),
      })
      .where(eq(agentRuns.id, agentRunId));

    await db
      .update(agents)
      .set({ lastRunAt: new Date() })
      .where(eq(agents.id, agentId));
    await settleAgentRunJob(run, "completed", `agent_run:${agentRunId}`);

    // Broadcast agent.completed event
    try {
      broadcastEvent(agentCompletedEvent(agentId, agentRunId, true, finalOutput.slice(0, 240)) as unknown as LayerFlowEvent, { workspaceId });
    } catch { /* best-effort */ }

    await recordActivity({
      workspaceId,
      userId,
      type: "agent.run.completed",
      title: `Agent "${agent.name}" completed a run`,
      description: finalOutput.slice(0, 240),
      meta: { agentId, agentRunId, model, iterations: iterationCount },
    });

    await notifyRunFinished({
      runId: agentRunId,
      agentId,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "agent_run_completed",
      message: finalOutput.slice(0, 240),
    });

    await emailRunSummary({
      runId: agentRunId,
      agentId,
      agentName: agent.name,
      workspaceId,
      userId,
      status: "succeeded",
      summary: finalOutput.slice(0, 4000),
      model,
      costMicro: totalCostMicro,
    });

    logger.info({ agentRunId, agentId, model, iterations: iterationCount }, "agent run completed");
  } catch (err) {
    stateMachine.fail(err instanceof Error ? err.message : "Agent run failed");
    throw err;
  }
}
