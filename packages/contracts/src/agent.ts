import { z } from "zod";
import { idSchema, paginationQuerySchema, timestampSchema } from "./common";

/**
 * LayerFlow Agents V2.
 *
 * Agents are durable AI workers: onboarding state, scoped permissions, run
 * steps, approvals, memory, documents, and downstream records all live outside
 * the transient model call so work can continue across sessions/devices.
 */

const jsonObjectSchema = z.record(z.string(), z.unknown());

export const agentRoleSchema = z.enum([
  "implement",
  "review",
  "test",
  "custom",
  "job_apply",
  "internship_hunter",
  "linkedin_outreach",
  "research",
  "scholarship",
  "startup_research",
  "content_repurposing",
  "meeting_followup",
]);
export type AgentRole = z.infer<typeof agentRoleSchema>;

/**
 * Templates offered for new cloud agents (V1, PRODUCT-V1 §5.4). Cloud agents
 * are read-only developer monitors; Plan/Build/Debug/Test/Review are CLI
 * profiles, not templates. Older rows may still carry a retired template id,
 * which is why `agentSchema.templateKey` is a plain string.
 */
export const agentTemplateKeySchema = z.enum([
  "common_assistant",
  "repo_monitor",
  "dependency_monitor",
  "documentation_agent",
  "website_monitor",
  "competitor_audit",
]);
export type AgentTemplateKey = z.infer<typeof agentTemplateKeySchema>;

export const agentStatusSchema = z.enum(["active", "paused"]);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const agentRunStatusSchema = z.enum([
  "queued",
  "running",
  /**
   * Stopped because it is missing information, and a human has been asked.
   *
   * Not a failure and not a success. Recording this run as `succeeded` — which
   * is what happened when an agent wrote "insufficient information" into its
   * output and carried on — is how an operator ends up with an email saying
   * "Completed" and nothing to act on.
   */
  "waiting_input",
  "succeeded",
  "failed",
]);
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;

export const agentPermissionModeSchema = z.enum([
  "allow_once",
  "allow_always",
  "deny",
]);
export type AgentPermissionMode = z.infer<typeof agentPermissionModeSchema>;

export const agentPermissionDefinitionSchema = z.object({
  key: z.string().min(2).max(80),
  label: z.string().min(2).max(140),
  description: z.string().max(500).optional(),
  category: z.string().max(80).optional(),
  mode: agentPermissionModeSchema.default("deny"),
});
export type AgentPermissionDefinition = z.infer<
  typeof agentPermissionDefinitionSchema
>;

export const agentMetricsSchema = z.object({
  jobsFound: z.number().int().nonnegative().default(0),
  jobsApplied: z.number().int().nonnegative().default(0),
  interviewsScheduled: z.number().int().nonnegative().default(0),
  pendingApprovals: z.number().int().nonnegative().default(0),
  responsesReceived: z.number().int().nonnegative().default(0),
  rejections: z.number().int().nonnegative().default(0),
  successScore: z.number().int().min(0).max(100).default(0),
});
export type AgentMetrics = z.infer<typeof agentMetricsSchema>;

export const agentSchema = z.object({
  id: idSchema,
  workspaceId: idSchema,
  name: z.string(),
  role: agentRoleSchema,
  /** A current template key, or a retired one on an agent created before V1. */
  templateKey: z.string().nullish(),
  goal: z.string().nullish(),
  systemPrompt: z.string(),
  modelId: z.string().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  status: agentStatusSchema,
  tools: z.array(z.string()),
  schedule: z.string().nullish(),
  scheduleCron: z.string().nullish(),
  scheduleTz: z.string().nullish(),
  schedulingEnabled: z.boolean().nullish(),
  expectedActivity: z.string().nullish(),
  estimatedUsage: z.string().nullish(),
  onboarding: jsonObjectSchema,
  metrics: agentMetricsSchema,
  isDemo: z.boolean().default(false),
  lastRunAt: timestampSchema.nullish(),
  /** V1: the project this agent works for (null = workspace-wide). */
  projectId: idSchema.nullish(),
  /** Website Monitor: the only URLs `website_check` may fetch. */
  monitorUrls: z.array(z.string()).default([]),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Agent = z.infer<typeof agentSchema>;

/** Agent + run summary for list views. */
export const agentWithUsageSchema = agentSchema.extend({
  runCount: z.number().int().nonnegative(),
  /** Total run cost in USD. */
  totalCost: z.number().nonnegative(),
  lastRunStatus: agentRunStatusSchema.nullish(),
});
export type AgentWithUsage = z.infer<typeof agentWithUsageSchema>;

export const agentRunSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  /**
   * Unified job this run serves (Phase 2). Present on every run — a
   * background agent with nobody watching still has to be attributable.
   */
  jobId: idSchema.nullish(),
  /** Job participant row, for per-agent cost attribution. */
  jobAgentId: idSchema.nullish(),
  /** Chat session this run continues, when started from a thread. */
  sessionId: idSchema.nullish(),
  input: z.string(),
  output: z.string().nullish(),
  status: agentRunStatusSchema,
  errorMessage: z.string().nullish(),
  provider: z.string().nullish(),
  model: z.string().nullish(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Cost in USD (converted from micro-dollars). */
  cost: z.number().nonnegative(),
  /** Cost in micro-dollars (1e-6 USD) — for charts. */
  costMicro: z.number().int().nonnegative(),
  runLatencyMs: z.number().int().nonnegative().nullish(),
  startedAt: timestampSchema.nullish(),
  completedAt: timestampSchema.nullish(),
  /** V1: copied from the agent when the run was created. */
  projectId: idSchema.nullish(),
  /**
   * V1: set when someone cancelled the run. A cancelled run ends as `failed`
   * with this set, so clients can show "Cancelled" without a new status.
   */
  cancelRequestedAt: timestampSchema.nullish(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type AgentRun = z.infer<typeof agentRunSchema>;

export const agentTemplateSchema = z.object({
  key: agentTemplateKeySchema,
  name: z.string(),
  description: z.string(),
  category: z.string(),
  permissions: z.array(agentPermissionDefinitionSchema),
  estimatedCost: z.string(),
  expectedOutcome: z.string(),
  defaultSchedule: z.string(),
  /** Cron the builder pre-fills when scheduling is switched on; null = on demand. */
  defaultCron: z.string().nullable(),
  /** The template's own system prompt, ending with the untrusted-content rules. */
  systemPrompt: z.string(),
  /**
   * What must be configured before the agent can do useful work: a GitHub
   * repository bound to its project, or a list of permitted URLs.
   */
  requires: z.array(z.enum(["github_repo", "monitor_urls"])),
  /**
   * Tools this template pre-selects.
   *
   * Declared here so the builder can pre-select them, rather than in the web
   * app. A template's whole value proposition is that it arrives knowing what
   * its work needs — and the work needs tools. Without this the builder either
   * grants nothing (the agent cannot search) or grants everything (the agent
   * can run shell commands because a list somewhere said to).
   */
  tools: z.array(z.string()),
});
export type AgentTemplate = z.infer<typeof agentTemplateSchema>;

export const agentPermissionSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  key: z.string(),
  label: z.string(),
  description: z.string().nullish(),
  category: z.string().nullish(),
  mode: agentPermissionModeSchema,
  grantedByUserId: z.string().nullish(),
  grantedAt: timestampSchema.nullish(),
  expiresAt: timestampSchema.nullish(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type AgentPermission = z.infer<typeof agentPermissionSchema>;

export const agentStepStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
]);
export type AgentStepStatus = z.infer<typeof agentStepStatusSchema>;

export const agentStepSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  runId: idSchema.nullish(),
  type: z.string(),
  title: z.string(),
  description: z.string().nullish(),
  status: agentStepStatusSchema,
  severity: z.enum(["info", "success", "warning", "danger"]).default("info"),
  data: jsonObjectSchema,
  occurredAt: timestampSchema,
  createdAt: timestampSchema,
});
export type AgentStep = z.infer<typeof agentStepSchema>;

export const agentApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "edited",
]);
export type AgentApprovalStatus = z.infer<typeof agentApprovalStatusSchema>;

export const agentApprovalSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  runId: idSchema.nullish(),
  targetType: z.string(),
  targetId: z.string().nullish(),
  title: z.string(),
  description: z.string().nullish(),
  riskLevel: z.enum(["low", "medium", "high"]),
  status: agentApprovalStatusSchema,
  payload: jsonObjectSchema,
  decisionNote: z.string().nullish(),
  decidedByUserId: z.string().nullish(),
  decidedAt: timestampSchema.nullish(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type AgentApproval = z.infer<typeof agentApprovalSchema>;

export const agentMemorySchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  data: jsonObjectSchema,
  importance: z.number().int().min(1).max(5),
  lastUsedAt: timestampSchema.nullish(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type AgentMemory = z.infer<typeof agentMemorySchema>;

export const agentDocumentSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  workspaceId: idSchema,
  fileId: idSchema.nullish(),
  documentType: z.enum([
    "resume",
    "cover_letter",
    "portfolio",
    "certificate",
    "other",
  ]),
  title: z.string(),
  fileName: z.string().nullish(),
  mimeType: z.string().nullish(),
  status: z.enum(["uploaded", "parsed", "failed"]),
  encrypted: z.boolean(),
  extraction: jsonObjectSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type AgentDocument = z.infer<typeof agentDocumentSchema>;

/** POST /api/agents */
export const createAgentRequestSchema = z.object({
  name: z.string().min(2).max(80),
  role: agentRoleSchema.optional(),
  templateKey: agentTemplateKeySchema.nullish(),
  goal: z.string().max(2_000).nullish(),
  systemPrompt: z.string().min(10).max(30_000),
  modelId: z.string().max(100).nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  tools: z.array(z.string().max(40)).max(16).optional(),
  schedule: z.string().max(300).nullish(),
  scheduleCron: z.string().max(64).nullish(),
  scheduleTz: z.string().max(64).nullish(),
  schedulingEnabled: z.boolean().optional(),
  expectedActivity: z.string().max(1_000).nullish(),
  estimatedUsage: z.string().max(500).nullish(),
  onboarding: jsonObjectSchema.optional(),
  metrics: agentMetricsSchema.partial().optional(),
  permissions: z.array(agentPermissionDefinitionSchema).max(24).optional(),
  /** V1: attach the agent to a project in the caller's workspace (null detaches on PATCH). */
  projectId: idSchema.nullish(),
  /** V1 Website Monitor: permitted http(s) URLs, at most 10. */
  monitorUrls: z.array(z.string().url().max(2_000)).max(10).optional(),
});
export type CreateAgentRequest = z.infer<typeof createAgentRequestSchema>;

export const createAgentResponseSchema = z.object({ agent: agentSchema });
export type CreateAgentResponse = z.infer<typeof createAgentResponseSchema>;

/** PATCH /api/agents/:id */
export const updateAgentRequestSchema = createAgentRequestSchema
  .partial()
  .extend({ status: agentStatusSchema.optional() });
export type UpdateAgentRequest = z.infer<typeof updateAgentRequestSchema>;

export const updateAgentResponseSchema = z.object({ agent: agentSchema });
export type UpdateAgentResponse = z.infer<typeof updateAgentResponseSchema>;

/** GET /api/agents/templates */
export const listAgentTemplatesResponseSchema = z.object({
  templates: z.array(agentTemplateSchema),
});
export type ListAgentTemplatesResponse = z.infer<
  typeof listAgentTemplatesResponseSchema
>;

/**
 * GET /api/agents/tools
 *
 * The catalog is served by the API rather than hardcoded in the web app
 * because the registry is the only thing that knows what actually exists.
 * A client-side copy drifts: a tool gets renamed or added server-side and the
 * picker keeps offering the old name, which then fails at run time with an
 * "unknown tool" error that surfaces only inside an agent's logs.
 */
export const agentToolCatalogResponseSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      /** Coarse blast radius, so a picker can group and warn without hardcoding. */
      risk: z.enum(["read", "write", "network", "execute", "delegate"]),
    }),
  ),
});
export type AgentToolCatalogResponse = z.infer<
  typeof agentToolCatalogResponseSchema
>;

/** GET /api/agents?projectId= */
export const listAgentsQuerySchema = paginationQuerySchema.extend({
  projectId: idSchema.optional(),
});
export type ListAgentsQuery = z.infer<typeof listAgentsQuerySchema>;

/** GET /api/agents */
export const listAgentsResponseSchema = z.object({
  agents: z.array(agentWithUsageSchema),
});
export type ListAgentsResponse = z.infer<typeof listAgentsResponseSchema>;

/** GET /api/agents/:id */
export const getAgentResponseSchema = z.object({
  agent: agentSchema,
  runs: z.array(agentRunSchema),
});
export type GetAgentResponse = z.infer<typeof getAgentResponseSchema>;

/** DELETE /api/agents/:id */
export const deleteAgentResponseSchema = z.object({
  id: idSchema,
  deleted: z.literal(true),
});
export type DeleteAgentResponse = z.infer<typeof deleteAgentResponseSchema>;

/** POST /api/agents/:id/start and POST /api/agents/:id/runs */
export const createAgentRunRequestSchema = z.object({
  input: z.string().min(1).max(24_000),
  /**
   * Run inside an existing job (Phase 2).
   *
   * The Agents dashboard sends this so a run started from a chat thread or a
   * terminal session joins that timeline instead of opening a disconnected
   * container. Omit it and the run gets its own job.
   */
  jobId: z.string().min(1).optional(),
});
export type CreateAgentRunRequest = z.infer<typeof createAgentRunRequestSchema>;

export const createAgentRunResponseSchema = z.object({ run: agentRunSchema });
export type CreateAgentRunResponse = z.infer<
  typeof createAgentRunResponseSchema
>;

export const startAgentResponseSchema = z.object({
  agent: agentSchema,
  run: agentRunSchema,
});
export type StartAgentResponse = z.infer<typeof startAgentResponseSchema>;

/** GET /api/agents/:id/runs */
export const listAgentRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListAgentRunsQuery = z.infer<typeof listAgentRunsQuerySchema>;

export const listAgentRunsResponseSchema = z.object({
  runs: z.array(agentRunSchema),
});
export type ListAgentRunsResponse = z.infer<typeof listAgentRunsResponseSchema>;

/** POST /api/agents/:id/runs/:runId/cancel */
export const cancelAgentRunResponseSchema = z.object({ run: agentRunSchema });
export type CancelAgentRunResponse = z.infer<typeof cancelAgentRunResponseSchema>;

/** GET /api/agents/runs/:runId */
export const getAgentRunResponseSchema = z.object({ run: agentRunSchema });
export type GetAgentRunResponse = z.infer<typeof getAgentRunResponseSchema>;

export const agentProgressOverviewSchema = z.object({
  status: z.string(),
  startedAt: timestampSchema.nullish(),
  lastAction: z.string().nullish(),
  nextAction: z.string().nullish(),
});
export type AgentProgressOverview = z.infer<typeof agentProgressOverviewSchema>;

/** GET /api/agents/:id/progress */
export const agentProgressResponseSchema = z.object({
  agent: agentSchema,
  overview: agentProgressOverviewSchema,
  metrics: agentMetricsSchema,
  timeline: z.array(agentStepSchema),
  pendingApprovals: z.array(agentApprovalSchema),
  memories: z.array(agentMemorySchema),
  documents: z.array(agentDocumentSchema),
});
export type AgentProgressResponse = z.infer<typeof agentProgressResponseSchema>;

/** GET /api/agents/:id/logs */
export const agentLogsResponseSchema = z.object({
  steps: z.array(agentStepSchema),
});
export type AgentLogsResponse = z.infer<typeof agentLogsResponseSchema>;

/** POST /api/agents/:id/approve */
export const agentApprovalDecisionRequestSchema = z.object({
  approvalId: idSchema,
  decision: z.enum(["approve", "reject", "edit", "approve_similar"]),
  note: z.string().max(2_000).optional(),
  editedPayload: jsonObjectSchema.optional(),
});
export type AgentApprovalDecisionRequest = z.infer<
  typeof agentApprovalDecisionRequestSchema
>;

export const agentApprovalDecisionResponseSchema = z.object({
  approval: agentApprovalSchema,
  agent: agentSchema,
});
export type AgentApprovalDecisionResponse = z.infer<
  typeof agentApprovalDecisionResponseSchema
>;

/** POST /api/agents/:id/upload-resume */
export const uploadAgentResumeRequestSchema = z.object({
  fileId: idSchema.nullish(),
  fileName: z.string().min(1).max(240),
  mimeType: z.string().max(120).nullish(),
  sizeBytes: z.number().int().nonnegative().optional(),
  extraction: jsonObjectSchema.optional(),
});
export type UploadAgentResumeRequest = z.infer<
  typeof uploadAgentResumeRequestSchema
>;

export const uploadAgentResumeResponseSchema = z.object({
  document: agentDocumentSchema,
});
export type UploadAgentResumeResponse = z.infer<
  typeof uploadAgentResumeResponseSchema
>;

/** GET/POST /api/agents/:id/schedule */
export const agentScheduleSchema = z.object({
  cron: z.string().nullish(),
  timezone: z.string().nullish(),
  enabled: z.boolean(),
});
export type AgentSchedule = z.infer<typeof agentScheduleSchema>;

export const setAgentScheduleRequestSchema = z.object({
  cron: z.string().min(3).max(64),
  timezone: z.string().min(1).max(64).default("UTC"),
  enabled: z.boolean().optional(),
});
export type SetAgentScheduleRequest = z.infer<
  typeof setAgentScheduleRequestSchema
>;

export const getAgentScheduleResponseSchema = z.object({
  schedule: agentScheduleSchema,
});
export type GetAgentScheduleResponse = z.infer<
  typeof getAgentScheduleResponseSchema
>;

export const setAgentScheduleResponseSchema = z.object({
  agent: agentSchema,
  schedule: agentScheduleSchema,
});
export type SetAgentScheduleResponse = z.infer<
  typeof setAgentScheduleResponseSchema
>;

// ── Read-only GitHub integration (V1, PRODUCT-V1 §2 P1) ────────────────────
//
// Lives with the agent contracts because cloud agents are its only consumer:
// a workspace saves one fine-grained, read-only token, and a project binds one
// repository that its agents may read.

/** GET/PUT /api/integrations/github — never carries the token itself. */
export const githubIntegrationStatusSchema = z.object({
  connected: z.boolean(),
  login: z.string().nullable(),
  /** Last 4 characters of the token, for recognising it. */
  tokenHint: z.string().nullable(),
  /** What the token could read on `testedRepo` when it was saved. */
  permissions: z.record(z.string(), z.boolean()),
  testedRepo: z.string().nullable(),
  tokenExpiresAt: timestampSchema.nullable(),
  lastValidatedAt: timestampSchema.nullable(),
  /** The read-only permissions to create the token with. */
  requiredPermissions: z.array(z.object({ key: z.string(), label: z.string() })),
});
export type GithubIntegrationStatus = z.infer<typeof githubIntegrationStatusSchema>;

/** PUT /api/integrations/github */
export const saveGithubTokenRequestSchema = z.object({
  token: z.string().min(20).max(300),
  /** owner/name to test read access against; defaults to the first repo the token can see. */
  testRepo: z.string().max(140).nullish(),
});
export type SaveGithubTokenRequest = z.infer<typeof saveGithubTokenRequestSchema>;

/** GET /api/integrations/github/repos — the repo picker. */
export const githubRepoListResponseSchema = z.object({
  repos: z.array(
    z.object({ fullName: z.string(), defaultBranch: z.string().nullable(), private: z.boolean() }),
  ),
});
export type GithubRepoListResponse = z.infer<typeof githubRepoListResponseSchema>;

/** GET/PUT /api/projects/:id/github-repo */
export const projectGithubRepoSchema = z.object({
  projectId: idSchema,
  githubRepo: z.string().nullable(),
  defaultBranch: z.string().nullable(),
});
export type ProjectGithubRepo = z.infer<typeof projectGithubRepoSchema>;

export const setProjectGithubRepoRequestSchema = z.object({
  /** "owner/name", or null to unbind. */
  repo: z.string().max(140).nullable(),
  defaultBranch: z.string().max(200).nullish(),
});
export type SetProjectGithubRepoRequest = z.infer<typeof setProjectGithubRepoRequestSchema>;
