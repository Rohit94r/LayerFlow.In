import { z } from "zod";
import { idSchema, timestampSchema } from "./common";

/**
 * V1 tasks: the hand-off from web Plan mode to the `lf` CLI (PRODUCT-V1 §5.3).
 *
 *   web (session)  POST /api/projects/:id/tasks      create (draft, or offered with `offer: true`)
 *                  POST /api/tasks/:id/offer          draft → offered
 *   lf  (lf_live_) GET  /api/tasks/offers?projectId=  offered tasks the key may see
 *                  POST /api/tasks/:id/accept         offered → accepted (device + expectedVersion)
 *                  POST /api/tasks/:id/events         progress, results, status changes (idempotent)
 *   both           GET  /api/projects/:id/tasks, GET /api/tasks/:id, GET /api/tasks/:id/events?after=
 *                  POST /api/tasks/:id/cancel
 *
 * Every task event gets a server cursor that is monotonic per project and
 * assigned in commit order, so `?after=<last cursor applied>` never skips one.
 */

export const TASK_STATUSES = [
  "draft",
  "offered",
  "accepted",
  "in_progress",
  "awaiting_approval",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const;
export const taskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled"];

/**
 * Allowed status transitions. `draft → offered` and `* → cancelled` are user
 * actions (offer, cancel endpoints); `offered → accepted` is the accept
 * endpoint; everything after acceptance is reported by the accepting device
 * through task events. Terminal states never change.
 */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  draft: ["offered", "cancelled"],
  offered: ["accepted", "cancelled"],
  accepted: ["in_progress", "awaiting_approval", "blocked", "completed", "failed", "cancelled"],
  in_progress: ["awaiting_approval", "blocked", "completed", "failed", "cancelled"],
  awaiting_approval: ["in_progress", "blocked", "completed", "failed", "cancelled"],
  blocked: ["in_progress", "awaiting_approval", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export const taskActorSchema = z.enum(["user", "device", "agent"]);
export type TaskActor = z.infer<typeof taskActorSchema>;

/** A file the plan expects to touch. */
export const taskProposedFileSchema = z.object({
  path: z.string().min(1).max(500),
  /** Why it changes (one line). */
  reason: z.string().max(500).optional(),
});
export type TaskProposedFile = z.infer<typeof taskProposedFileSchema>;

/** A file the run changed (reported by the CLI). */
export const taskFileChangeSchema = z.object({
  path: z.string().min(1).max(500),
  status: z.enum(["added", "modified", "deleted", "renamed"]).optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type TaskFileChange = z.infer<typeof taskFileChangeSchema>;

export const taskTestResultSchema = z.object({
  command: z.string().max(500).optional(),
  passed: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().optional(),
  /** Tail of the test output; redacted and capped server-side. */
  output: z.string().max(8_000).optional(),
});
export type TaskTestResult = z.infer<typeof taskTestResultSchema>;

/**
 * Structured event payload. Every field is optional; the server keeps the
 * known fields (and rolls files, tests and cost up onto the task) and drops
 * nothing else the CLI sends within the size cap.
 */
export const taskEventDataSchema = z
  .object({
    filesChanged: z.array(taskFileChangeSchema).max(500).optional(),
    diffStats: z
      .object({
        files: z.number().int().nonnegative().optional(),
        additions: z.number().int().nonnegative().optional(),
        deletions: z.number().int().nonnegative().optional(),
      })
      .optional(),
    tests: taskTestResultSchema.optional(),
    command: z.string().max(2_000).optional(),
    exitCode: z.number().int().optional(),
    tokens: z
      .object({
        input: z.number().int().nonnegative().optional(),
        output: z.number().int().nonnegative().optional(),
      })
      .optional(),
    costMicro: z.number().int().nonnegative().max(1_000_000_000_000).optional(),
    /** The `lf` session the work happened in. */
    sessionId: z.string().max(200).optional(),
    checkpoint: z.string().max(200).optional(),
    /** What is left to do, one item per line. */
    remaining: z.array(z.string().max(500)).max(50).optional(),
  })
  .catchall(z.unknown());
export type TaskEventData = z.infer<typeof taskEventDataSchema>;

export const taskEventSchema = z.object({
  id: idSchema,
  taskId: idSchema,
  projectId: idSchema,
  /** Monotonic per project; poll with ?after=<the last cursor you applied>. */
  cursor: z.number().int().positive(),
  idempotencyKey: z.string(),
  actor: taskActorSchema,
  deviceId: z.string().nullable(),
  /** e.g. created, offered, accepted, status, progress, file_changed, test_result, note, cancelled. */
  type: z.string(),
  /** Redacted, one-paragraph summary. */
  summary: z.string().nullable(),
  data: taskEventDataSchema.nullable(),
  /** Set when this event changed the task's status. */
  status: taskStatusSchema.nullable(),
  createdAt: timestampSchema,
});
export type TaskEvent = z.infer<typeof taskEventSchema>;

export const taskSchema = z.object({
  id: idSchema,
  workspaceId: idSchema,
  projectId: idSchema,
  createdBy: idSchema.nullable(),
  title: z.string(),
  requirements: z.string(),
  proposedFiles: z.array(taskProposedFileSchema),
  acceptanceTests: z.array(z.string()),
  baseBranch: z.string().nullable(),
  baseRevision: z.string().nullable(),
  budgetMicro: z.number().int().nullable(),
  status: taskStatusSchema,
  /** Bumped on every status change; send it back as expectedVersion. */
  version: z.number().int().positive(),
  sourceChatSessionId: idSchema.nullable(),
  /** The device that accepted the task. */
  deviceId: z.string().nullable(),
  /** Roll-ups from the task's events. */
  filesChanged: z.array(taskFileChangeSchema),
  tests: taskTestResultSchema.nullable(),
  costMicro: z.number().int().nonnegative(),
  lastCursor: z.number().int().nonnegative(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Task = z.infer<typeof taskSchema>;

const titleSchema = z.string().trim().min(1).max(200);

/** POST /api/projects/:id/tasks (session only) */
export const createTaskRequestSchema = z.object({
  title: titleSchema,
  requirements: z.string().max(20_000).default(""),
  proposedFiles: z.array(taskProposedFileSchema).max(200).default([]),
  acceptanceTests: z.array(z.string().trim().min(1).max(1_000)).max(100).default([]),
  baseBranch: z.string().max(200).optional(),
  baseRevision: z.string().max(200).optional(),
  budgetMicro: z.number().int().positive().max(1_000_000_000_000).optional(),
  /** The chat the plan came from (same workspace). */
  sourceChatSessionId: idSchema.optional(),
  /** Offer to the terminal right away (status offered instead of draft). */
  offer: z.boolean().optional(),
});
export type CreateTaskRequest = z.input<typeof createTaskRequestSchema>;

/** GET /api/projects/:id/tasks */
export const listTasksQuerySchema = z.object({
  status: taskStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;

export const listTasksResponseSchema = z.object({ tasks: z.array(taskSchema) });
export type ListTasksResponse = z.infer<typeof listTasksResponseSchema>;

/** GET /api/tasks/offers?projectId= (lf_live_ key or session) */
export const listTaskOffersQuerySchema = z.object({
  projectId: idSchema.optional(),
});
export type ListTaskOffersQuery = z.infer<typeof listTaskOffersQuerySchema>;

/** Response of create, offer, accept and cancel. */
export const taskResponseSchema = z.object({ task: taskSchema });
export type TaskResponse = z.infer<typeof taskResponseSchema>;

/** GET /api/tasks/:id */
export const taskDetailResponseSchema = z.object({
  task: taskSchema,
  events: z.array(taskEventSchema),
});
export type TaskDetailResponse = z.infer<typeof taskDetailResponseSchema>;

/** POST /api/tasks/:id/offer and /cancel */
export const taskVersionedRequestSchema = z.object({
  /** Optimistic concurrency: 409 when the task has moved on. */
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().max(1_000).optional(),
});
export type TaskVersionedRequest = z.infer<typeof taskVersionedRequestSchema>;

/** POST /api/tasks/:id/accept (lf_live_ key, enrolled device) */
export const acceptTaskRequestSchema = z.object({
  deviceId: z.string().min(1).max(128),
  expectedVersion: z.number().int().positive(),
});
export type AcceptTaskRequest = z.infer<typeof acceptTaskRequestSchema>;

/** POST /api/tasks/:id/events */
export const appendTaskEventRequestSchema = z.object({
  /** Unique per task; a replay returns the stored event (duplicate: true). */
  idempotencyKey: z.string().min(8).max(200),
  /** Required for key traffic: must be the device that accepted the task. */
  deviceId: z.string().min(1).max(128).optional(),
  actor: z.enum(["device", "agent"]).optional(),
  type: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_.]*$/, "lowercase letters, digits, _ and ."),
  summary: z.string().max(4_000).optional(),
  data: taskEventDataSchema.optional(),
  /** Move the task to this status (validated by the state machine). */
  status: taskStatusSchema.optional(),
  /** Required with `status`: 409 when the task has moved on. */
  expectedVersion: z.number().int().positive().optional(),
});
export type AppendTaskEventRequest = z.infer<typeof appendTaskEventRequestSchema>;

export const appendTaskEventResponseSchema = z.object({
  event: taskEventSchema,
  task: taskSchema,
  /** True when the idempotency key was already stored (nothing changed). */
  duplicate: z.boolean(),
});
export type AppendTaskEventResponse = z.infer<typeof appendTaskEventResponseSchema>;

/** GET /api/tasks/:id/events?after=&limit= */
export const listTaskEventsQuerySchema = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type ListTaskEventsQuery = z.infer<typeof listTaskEventsQuerySchema>;

export const listTaskEventsResponseSchema = z.object({
  events: z.array(taskEventSchema),
  /** Store this and send it back as `after`. */
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  task: taskSchema,
});
export type ListTaskEventsResponse = z.infer<typeof listTaskEventsResponseSchema>;
