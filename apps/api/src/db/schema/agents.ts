import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAtOnly, idColumn, microDollars, timestamps } from "./_helpers";
import { users } from "./auth";
import { files } from "./files";
import { jobAgents, jobs } from "./jobs";
import { workspaces } from "./tenancy";
import { projects } from "./workspace";

export type AgentMetricsJson = {
  jobsFound: number;
  jobsApplied: number;
  interviewsScheduled: number;
  pendingApprovals: number;
  responsesReceived: number;
  rejections: number;
  successScore: number;
};

export const emptyAgentMetrics: AgentMetricsJson = {
  jobsFound: 0,
  jobsApplied: 0,
  interviewsScheduled: 0,
  pendingApprovals: 0,
  responsesReceived: 0,
  rejections: 0,
  successScore: 0,
};

/**
 * Build-your-own agents. V2 agents are long-running AI workers with onboarding
 * state, scoped permissions, durable progress, memory, and approval gates.
 */
export const agents = pgTable(
  "ai_agents",
  {
    id: idColumn("ag"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    role: text("role")
      .$type<
        | "implement"
        | "review"
        | "test"
        | "custom"
        | "job_apply"
        | "internship_hunter"
        | "linkedin_outreach"
        | "research"
        | "scholarship"
        | "startup_research"
        | "content_repurposing"
        | "meeting_followup"
      >()
      .notNull()
      .default("custom"),
    /**
     * A V1 template key (services/agents/templates.ts), or a retired one on an
     * agent created before V1 — those run as a general assistant.
     */
    templateKey: text("template_key"),
    goal: text("goal"),
    systemPrompt: text("system_prompt").notNull(),
    /** Model id from the registry; null -> cheapest usable model. */
    modelId: text("model_id"),
    temperature: doublePrecision("temperature"),
    status: text("status").$type<"active" | "paused">().notNull().default("active"),
    tools: text("tools").array().notNull().default([]),
    schedule: text("schedule"),
    /** Parsed schedule for repeatable runs (cron + IANA tz + enable flag). */
    scheduleCron: text("schedule_cron"),
    scheduleTz: text("schedule_tz"),
    schedulingEnabled: boolean("scheduling_enabled").notNull().default(false),
    expectedActivity: text("expected_activity"),
    estimatedUsage: text("estimated_usage"),
    onboarding: jsonb("onboarding").$type<Record<string, unknown>>().notNull().default({}),
    metrics: jsonb("metrics").$type<AgentMetricsJson>().notNull().default(emptyAgentMetrics),
    isDemo: boolean("is_demo").notNull().default(false),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    /** V1 shared context: the project this agent works for (null = workspace-wide). */
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    /**
     * Website Monitor: the only URLs `website_check` may fetch for this agent
     * (at most 10, http/https, still SSRF-guarded on every request).
     */
    monitorUrls: text("monitor_urls").array().notNull().default([]),
    ...timestamps,
  },
  (t) => [
    index("ai_agents_workspace_id_idx").on(t.workspaceId),
    index("ai_agents_template_key_idx").on(t.templateKey),
    index("ai_agents_project_id_idx").on(t.projectId),
  ],
);

/** Reusable marketplace templates. Static app templates can be mirrored here. */
export const agentTemplates = pgTable(
  "agent_templates",
  {
    id: idColumn("agtpl"),
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    category: text("category").notNull(),
    permissions: jsonb("permissions").$type<Record<string, unknown>[]>().notNull().default([]),
    estimatedCost: text("estimated_cost").notNull(),
    expectedOutcome: text("expected_outcome").notNull(),
    defaultSchedule: text("default_schedule").notNull(),
    ...timestamps,
  },
  (t) => [index("agent_templates_key_idx").on(t.key)],
);

/** One agent run: queued -> running -> waiting_input | succeeded | failed. */
export const agentRuns = pgTable(
  "ai_agent_runs",
  {
    id: idColumn("agr"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * Unified job this run serves (Phase 2). Set when the run is dispatched.
     *
     * A scheduled agent with no human present opens its own job, so every run
     * is attributable and budgeted even when nobody is watching — which is
     * precisely the case the kill switch exists for.
     */
    jobId: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
    /** Job participant row, for per-agent cost attribution. */
    jobAgentId: text("job_agent_id").references(() => jobAgents.id, { onDelete: "set null" }),
    /** Chat session this run continues, when it was started from a thread. */
    sessionId: text("session_id"),
    input: text("input").notNull(),
    output: text("output"),
    status: text("status")
      .$type<"queued" | "running" | "waiting_input" | "succeeded" | "failed">()
      .notNull()
      .default("queued"),
    errorMessage: text("error_message"),
    provider: text("provider"),
    model: text("model"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costMicro: microDollars("cost_micro").notNull().default(0),
    runLatencyMs: integer("run_latency_ms"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** Copied from the agent when the run is created, so project context survives agent edits. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    /** Touched by the worker between steps; the stale-run reaper fails a run whose heartbeat stopped. */
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    /** Set by the cancel endpoint; the worker checks it between steps. */
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    /** Claimed before the summary email is sent, so a run emails once. */
    emailSentAt: timestamp("email_sent_at", { withTimezone: true }),
    /**
     * Scheduled runs only: `<agentId>:<fire time ms>`. Unique, so a scheduler
     * fire delivered twice creates one run.
     */
    occurrenceKey: text("occurrence_key"),
    /** 1 on the first try; a transient failure re-queues the run once (attempt 2). */
    attempt: integer("attempt").notNull().default(1),
    /** Set when the run failed for good (after its retry, or on a permanent error). */
    deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
    /** Claimed before the in-app notification is written, so a run notifies once. */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    /** Claimed before the result is posted to the chat thread, so each run posts once. */
    chatPostedAt: timestamp("chat_posted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("ai_agent_runs_agent_id_idx").on(t.agentId),
    index("ai_agent_runs_workspace_status_idx").on(t.workspaceId, t.status),
    index("ai_agent_runs_project_id_idx").on(t.projectId),
    index("ai_agent_runs_workspace_id_idx").on(t.workspaceId),
    index("ai_agent_runs_status_idx").on(t.status),
    // Phase 2: "show me everything this job did", across all participants.
    index("ai_agent_runs_job_id_idx").on(t.jobId),
    uniqueIndex("ai_agent_runs_occurrence_key_uq").on(t.occurrenceKey).where(sql`${t.occurrenceKey} IS NOT NULL`),
  ],
);

/** Chronological progress events, suitable for polling or SSE replay. */
export const agentSteps = pgTable(
  "agent_steps",
  {
    id: idColumn("astep"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status")
      .$type<"queued" | "running" | "waiting" | "completed" | "failed">()
      .notNull()
      .default("completed"),
    severity: text("severity")
      .$type<"info" | "success" | "warning" | "danger">()
      .notNull()
      .default("info"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    ...createdAtOnly,
  },
  (t) => [
    index("agent_steps_agent_time_idx").on(t.agentId, t.occurredAt),
    index("agent_steps_workspace_idx").on(t.workspaceId),
  ],
);

/** Explicit action permissions granted per agent. */
export const agentPermissions = pgTable(
  "agent_permissions",
  {
    id: idColumn("aperm"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    label: text("label").notNull(),
    description: text("description"),
    category: text("category"),
    mode: text("mode")
      .$type<"allow_once" | "allow_always" | "deny">()
      .notNull()
      .default("deny"),
    grantedByUserId: text("granted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("agent_permissions_agent_key_uq").on(t.agentId, t.key),
    index("agent_permissions_workspace_idx").on(t.workspaceId),
  ],
);

/** Durable memory scoped to one agent. */
export const agentMemories = pgTable(
  "agent_memories",
  {
    id: idColumn("amem"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    importance: integer("importance").notNull().default(3),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("agent_memories_agent_idx").on(t.agentId),
    index("agent_memories_workspace_idx").on(t.workspaceId),
  ],
);

/** Agent-owned documents. File bytes remain in encrypted file storage/R2. */
export const agentDocuments = pgTable(
  "agent_documents",
  {
    id: idColumn("adoc"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    fileId: text("file_id").references(() => files.id, { onDelete: "set null" }),
    documentType: text("document_type")
      .$type<"resume" | "cover_letter" | "portfolio" | "certificate" | "other">()
      .notNull(),
    title: text("title").notNull(),
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    status: text("status").$type<"uploaded" | "parsed" | "failed">().notNull().default("uploaded"),
    encrypted: boolean("encrypted").notNull().default(true),
    extraction: jsonb("extraction").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [
    index("agent_documents_agent_idx").on(t.agentId),
    index("agent_documents_workspace_idx").on(t.workspaceId),
  ],
);

/** Human-in-the-loop approvals for high-risk actions. */
export const agentApprovals = pgTable(
  "agent_approvals",
  {
    id: idColumn("appr"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    title: text("title").notNull(),
    description: text("description"),
    riskLevel: text("risk_level").$type<"low" | "medium" | "high">().notNull().default("medium"),
    status: text("status")
      .$type<"pending" | "approved" | "rejected" | "edited">()
      .notNull()
      .default("pending"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    decisionNote: text("decision_note"),
    decidedByUserId: text("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("agent_approvals_agent_status_idx").on(t.agentId, t.status),
    index("agent_approvals_workspace_idx").on(t.workspaceId),
  ],
);

export const applicationRecords = pgTable(
  "application_records",
  {
    id: idColumn("apprec"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    approvalId: text("approval_id").references(() => agentApprovals.id, { onDelete: "set null" }),
    company: text("company").notNull(),
    roleTitle: text("role_title").notNull(),
    location: text("location"),
    jobUrl: text("job_url"),
    source: text("source"),
    status: text("status")
      .$type<
        | "discovered"
        | "matched"
        | "needs_approval"
        | "submitted"
        | "interview"
        | "rejected"
        | "withdrawn"
      >()
      .notNull()
      .default("discovered"),
    resumeScore: integer("resume_score"),
    coverLetter: text("cover_letter"),
    ...timestamps,
  },
  (t) => [
    index("application_records_agent_idx").on(t.agentId),
    index("application_records_workspace_status_idx").on(t.workspaceId, t.status),
  ],
);

export const interviewRecords = pgTable(
  "interview_records",
  {
    id: idColumn("intv"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    applicationId: text("application_id").references(() => applicationRecords.id, { onDelete: "set null" }),
    company: text("company").notNull(),
    roleTitle: text("role_title").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    timeZone: text("time_zone"),
    format: text("format"),
    status: text("status").$type<"scheduled" | "completed" | "cancelled">().notNull().default("scheduled"),
    feedback: text("feedback"),
    ...timestamps,
  },
  (t) => [
    index("interview_records_agent_idx").on(t.agentId),
    index("interview_records_workspace_idx").on(t.workspaceId),
  ],
);

export const recruiterContacts = pgTable(
  "recruiter_contacts",
  {
    id: idColumn("rec"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    company: text("company").notNull(),
    name: text("name"),
    email: text("email"),
    linkedinUrl: text("linkedin_url"),
    relationshipStage: text("relationship_stage"),
    lastContactAt: timestamp("last_contact_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("recruiter_contacts_agent_idx").on(t.agentId),
    index("recruiter_contacts_workspace_idx").on(t.workspaceId),
  ],
);

export const agentNotifications = pgTable(
  "agent_notifications",
  {
    id: idColumn("anot"),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    status: text("status").$type<"unread" | "read" | "dismissed">().notNull().default("unread"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [
    index("agent_notifications_agent_idx").on(t.agentId),
    index("agent_notifications_workspace_status_idx").on(t.workspaceId, t.status),
  ],
);

/**
 * One `website_check` result: what a permitted URL answered and a hash of its
 * body, so the next check can say "changed" and the report can show uptime.
 */
export const agentWebsiteSnapshots = pgTable(
  "agent_website_snapshots",
  {
    id: idColumn("aws"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    url: text("url").notNull(),
    /** null when the request failed before a response (DNS, timeout, refused). */
    statusCode: integer("status_code"),
    up: boolean("up").notNull(),
    responseMs: integer("response_ms"),
    /** sha256 of the response body; null when there was no body to hash. */
    contentHash: text("content_hash"),
    bytes: integer("bytes"),
    error: text("error"),
    ...createdAtOnly,
  },
  (t) => [index("agent_website_snapshots_agent_url_idx").on(t.agentId, t.url, t.createdAt)],
);

export type AgentRow = typeof agents.$inferSelect;
export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentStepRow = typeof agentSteps.$inferSelect;
export type AgentPermissionRow = typeof agentPermissions.$inferSelect;
export type AgentApprovalRow = typeof agentApprovals.$inferSelect;
export type AgentMemoryRow = typeof agentMemories.$inferSelect;
export type AgentDocumentRow = typeof agentDocuments.$inferSelect;
export type ApplicationRecordRow = typeof applicationRecords.$inferSelect;

export type BuilderStep =
  | "goal"
  | "ai_generate"
  | "review_tools"
  | "select_model"
  | "define_permissions"
  | "set_limits"
  | "save"
  | "deploy";

export interface BuilderDraft {
  name: string;
  description: string;
  role: string;
  systemPrompt: string;
  tools: string[];
  model: {
    modelId: string | null;
    provider: string | null;
    temperature: number;
    maxTokens: number;
    autoSwitch: boolean;
  };
  permissions: Record<string, string>;
  maxIterations: number;
  timeoutMs: number;
}

/**
 * Persisted agent builder sessions. Replaces the in-memory Map so drafts
 * survive server restarts and are workspace-scoped.
 */
export const agentBuilderSessions = pgTable(
  "agent_builder_sessions",
  {
    id: idColumn("bld"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    step: text("step").$type<BuilderStep>().notNull().default("goal"),
    goal: text("goal").notNull().default(""),
    draft: jsonb("draft").$type<BuilderDraft>().notNull().default({
      name: "",
      description: "",
      role: "custom",
      systemPrompt: "",
      tools: [],
      model: {
        modelId: null,
        provider: null,
        temperature: 0.7,
        maxTokens: 2048,
        autoSwitch: true,
      },
      permissions: {},
      maxIterations: 25,
      timeoutMs: 300_000,
    }),
    ...timestamps,
  },
  (t) => [
    index("agent_builder_sessions_workspace_id_idx").on(t.workspaceId),
    index("agent_builder_sessions_user_id_idx").on(t.userId),
  ],
);

export type AgentBuilderSessionRow = typeof agentBuilderSessions.$inferSelect;

/**
 * An agent run that stopped because it needs something from a human.
 *
 * The alternative — and what used to happen — is that the model notices it is
 * missing information, writes a sentence about it into its output, and finishes
 * with `succeeded`. That is the worst outcome available: the operator gets a
 * confident-looking email saying the run completed, and the only warning is
 * buried in prose they have no reason to distrust.
 *
 * This is the same shape as an approval gate on purpose. An approval asks
 * "may I?" and a clarification asks "what do you need?" — both block a run
 * until a human acts, and an operator who has met one meets the other
 * immediately.
 */
export const agentClarifications = pgTable(
  "agent_clarifications",
  {
    id: idColumn("aclar"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),

    /** What the agent was trying to do when it got stuck. */
    reason: text("reason").notNull(),
    /** `[{ id, question, hint?, example? }]` */
    questions: jsonb("questions")
      .$type<Array<{ id: string; question: string; hint?: string; example?: string }>>()
      .notNull()
      .default([]),
    status: text("status")
      .$type<"pending" | "answered" | "cancelled">()
      .notNull()
      .default("pending"),
    /** `[{ id, answer }]` */
    answers: jsonb("answers")
      .$type<Array<{ id: string; answer: string }>>()
      .notNull()
      .default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (t) => [
    // The dashboard's live question is "what is blocked right now".
    index("agent_clarifications_workspace_status_idx").on(
      t.workspaceId,
      t.status,
      t.createdAt,
    ),
    index("agent_clarifications_run_idx").on(t.runId),
    // One pending clarification per run. A retried tool call must not open a
    // second blocking prompt for the same blocked run.
    uniqueIndex("agent_clarifications_one_pending_per_run")
      .on(t.runId)
      .where(sql`${t.status} = 'pending'`),
  ],
);

export type AgentClarificationRow = typeof agentClarifications.$inferSelect;
