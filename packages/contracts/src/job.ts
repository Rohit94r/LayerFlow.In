import { z } from "zod";
// Approvals live in ./business but are job mechanics; importing the schema
// rather than re-declaring it keeps the wire shape defined exactly once.
import { jobApprovalSchema } from "./business";

/**
 * Job contracts — Phase 2 unified job identity.
 *
 * A job is the single container that chat, terminal and agents all attach
 * to. These schemas are shared so the web client and the API agree on
 * shape without either side hand-writing it.
 */

export const JOB_STATES = [
  "open",
  "running",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const;
export type JobStateWire = (typeof JOB_STATES)[number];

export const JOB_ORIGINS = ["chat", "terminal", "agent", "api"] as const;
export type JobOriginWire = (typeof JOB_ORIGINS)[number];

export const JOB_AGENT_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
  // "waiting for a human". Distinct from "skipped" so a resume can find it.
  "blocked",
] as const;
export type JobAgentStatusWire = (typeof JOB_AGENT_STATUSES)[number];

export const BLACKBOARD_TYPES = [
  "plan",
  "research",
  "finding",
  "artifact",
  "decision",
  "constraint",
  "handoff",
  "result",
] as const;
export type BlackboardTypeWire = (typeof BLACKBOARD_TYPES)[number];

export const HANDOFF_STATUSES = [
  "proposed",
  "accepted",
  "rejected",
  "completed",
] as const;
export type HandoffStatusWire = (typeof HANDOFF_STATUSES)[number];

/** Micro-dollar helpers: the API stores integers, the wire sends integers. */
export const microUsdSchema = z.number().int().nonnegative();

export const jobSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string().nullable(),
  objective: z.string().nullable(),
  state: z.enum(JOB_STATES),
  origin: z.enum(JOB_ORIGINS),
  budgetMicro: z.number().int().nullable(),
  reservedMicro: z.number().int(),
  spentMicro: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type JobDto = z.infer<typeof jobSchema>;

export const jobAgentSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  role: z.string(),
  agentId: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  status: z.enum(JOB_AGENT_STATUSES),
  permissions: z.array(z.string()),
  costMicro: z.number().int(),
  /** A human must approve this step before the job continues. */
  requiresApproval: z.boolean(),
  /** Why the step is blocked. Null unless status is "blocked". */
  blockedReason: z.string().nullable(),
});
export type JobAgentDto = z.infer<typeof jobAgentSchema>;

export const blackboardRecordSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  key: z.string(),
  type: z.enum(BLACKBOARD_TYPES),
  version: z.number().int(),
  writtenBy: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type BlackboardRecordDto = z.infer<typeof blackboardRecordSchema>;

export const jobHandoffSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  fromAgentId: z.string(),
  toAgentId: z.string(),
  intent: z.string(),
  artifacts: z.array(z.string()),
  constraints: z.array(z.string()),
  budgetRemainingMicro: z.number().int().nullable(),
  status: z.enum(HANDOFF_STATUSES),
  rejectionReason: z.string().nullable(),
});
export type JobHandoffDto = z.infer<typeof jobHandoffSchema>;

export const jobTransitionSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  subjectId: z.string().nullable(),
  fromState: z.string().nullable(),
  toState: z.string(),
  reason: z.string().nullable(),
  costMicro: z.number().int(),
  createdAt: z.string(),
});
export type JobTransitionDto = z.infer<typeof jobTransitionSchema>;

// ── requests ──────────────────────────────────────────────────────────

export const createJobRequestSchema = z.object({
  title: z.string().trim().max(200).optional(),
  objective: z.string().trim().max(10_000).optional(),
  origin: z.enum(JOB_ORIGINS).default("chat"),
  /** Micro-dollar ceiling for the whole job. Enforced atomically. */
  budgetMicro: z.number().int().positive().max(10_000_000_000).optional(),
});
export type CreateJobRequest = z.infer<typeof createJobRequestSchema>;

export const transitionJobRequestSchema = z.object({
  toState: z.enum(JOB_STATES),
  reason: z.string().trim().max(500).optional(),
});

export const writeBlackboardRequestSchema = z.object({
  key: z.string().trim().min(1).max(200),
  type: z.enum(BLACKBOARD_TYPES).default("finding"),
  writtenBy: z.string().trim().min(1).max(200),
  payload: z.record(z.string(), z.unknown()).default({}),
  ttlSeconds: z.number().int().positive().max(60 * 60 * 24 * 30).optional(),
});
export type WriteBlackboardRequest = z.infer<typeof writeBlackboardRequestSchema>;

export const readBlackboardQuerySchema = z.object({
  key: z.string().trim().min(1).max(200),
  /** Serve the newest version by default. */
  version: z.coerce.number().int().positive().optional(),
  includeExpired: z.coerce.boolean().optional(),
});
export type ReadBlackboardQuery = z.infer<typeof readBlackboardQuerySchema>;

export const proposeHandoffRequestSchema = z.object({
  fromAgentId: z.string().trim().min(1),
  toAgentId: z.string().trim().min(1),
  intent: z.string().trim().min(1).max(4_000),
  artifacts: z.array(z.string().trim().max(200)).max(50).default([]),
  constraints: z.array(z.string().trim().max(500)).max(50).default([]),
});
export type ProposeHandoffRequest = z.infer<typeof proposeHandoffRequestSchema>;

export const respondHandoffRequestSchema = z.object({
  accept: z.boolean(),
  /** Machine-readable refusal, e.g. "insufficient_budget", "permission_denied". */
  reason: z.string().trim().max(500).optional(),
});

/**
 * Narrowed permissions for a participant. Must be a SUBSET of the parent's.
 * Enforced in services/jobs/permissions.ts — the schema cannot express it.
 */
export const setPermissionsRequestSchema = z.object({
  permissions: z.array(z.string().trim().max(200)).max(100),
});

// ── responses ─────────────────────────────────────────────────────────

export const jobResponseSchema = z.object({ job: jobSchema });
export type JobResponse = z.infer<typeof jobResponseSchema>;

export const listJobsResponseSchema = z.object({
  jobs: z.array(jobSchema),
});
export type ListJobsResponse = z.infer<typeof listJobsResponseSchema>;

export const jobAgentsResponseSchema = z.object({
  agents: z.array(jobAgentSchema),
});
export type JobAgentsResponse = z.infer<typeof jobAgentsResponseSchema>;

export const blackboardResponseSchema = z.object({
  records: z.array(blackboardRecordSchema),
});
export type BlackboardResponse = z.infer<typeof blackboardResponseSchema>;

export const handoffResponseSchema = z.object({ handoff: jobHandoffSchema });
export type HandoffResponse = z.infer<typeof handoffResponseSchema>;

/**
 * Everything needed to render one job, in a single request.
 *
 * The blackboard is included here rather than fetched separately because a
 * polling client re-reads this every few seconds — three round trips per poll
 * would triple the load on the exact endpoint a running job hits hardest.
 */
export const jobTimelineResponseSchema = z.object({
  job: jobSchema,
  agents: z.array(jobAgentSchema),
  transitions: z.array(jobTransitionSchema),
  /** Shared state, newest version per key. Empty before the first write. */
  blackboard: z.array(blackboardRecordSchema),
  /**
   * Open human decisions, newest last. Present on every poll so the job view
   * can render a "waiting on you" banner without a second request — and, more
   * importantly, so a client cannot show a job as simply "running" while it
   * is actually stopped on a person.
   */
  approvals: z.array(jobApprovalSchema),
  /** Budget position, so a client does not compute it from the job row. */
  budget: z.object({
    budgetMicro: z.number().int().nullable(),
    reservedMicro: z.number().int(),
    spentMicro: z.number().int(),
    remainingMicro: z.number().int().nullable(),
  }),
});
export type JobTimelineResponse = z.infer<typeof jobTimelineResponseSchema>;

export const listJobsQuerySchema = z.object({
  state: z.enum(JOB_STATES).optional(),
  origin: z.enum(JOB_ORIGINS).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;