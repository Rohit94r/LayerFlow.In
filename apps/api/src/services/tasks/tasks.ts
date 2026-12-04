import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import {
  TERMINAL_TASK_STATUSES,
  canTransitionTask,
  type AppendTaskEventRequest,
  type CreateTaskRequest,
  type Task,
  type TaskActor,
  type TaskEvent,
  type TaskFileChange,
  type TaskStatus,
  type TaskTestResult,
} from "@layerflow/contracts";
import { createTaskRequestSchema } from "@layerflow/contracts";
import { db, type Db } from "../../db/client";
import { aiChatSessions } from "../../db/schema/chat";
import { syncDevices } from "../../db/schema/sync";
import { projectTaskCursors, taskEvents, tasks, type TaskEventRow, type TaskRow } from "../../db/schema/tasks";
import { projects } from "../../db/schema/workspace";
import { AppError } from "../../middleware/app-error";
import { recordActivity } from "../workspace/activity";
import { redactData, redactText } from "./redact";

/**
 * Tasks: plan in web chat → offer → accept on an `lf` device → events.
 * Contract and state machine: packages/contracts/src/task.ts.
 *
 * Authorization is resolved here, never trusted from the client:
 *   - every lookup is scoped by the caller's workspace (cookie membership or
 *     the `lf_live_` key's workspace); another workspace's task is a 404;
 *   - a key bound to a project only sees that project's tasks;
 *   - accept needs a device registered with the workspace (sync handshake);
 *   - after acceptance only that device may report events or cancel by key.
 *
 * Every event gets a per-project cursor from `project_task_cursors`, bumped
 * under the row lock inside the same transaction as the insert, so cursors
 * become visible in order and `?after=` polling never skips one.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface TaskScope {
  workspaceId: string;
  /** Set when the caller is an API key bound to one project. */
  apiKeyProjectId?: string | null;
}

export type TaskCaller =
  | { kind: "user"; userId: string }
  | { kind: "key"; apiKeyId: string; deviceId?: string | null };

const MAX_FILES = 500;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_TEST_OUTPUT = 8_000;
const DETAIL_EVENT_LIMIT = 500;

// ── DTOs ─────────────────────────────────────────────────────────────

export function toTaskDto(row: TaskRow): Task {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    createdBy: row.createdBy ?? null,
    title: row.title,
    requirements: row.requirements,
    proposedFiles: row.proposedFiles ?? [],
    acceptanceTests: row.acceptanceTests ?? [],
    baseBranch: row.baseBranch ?? null,
    baseRevision: row.baseRevision ?? null,
    budgetMicro: row.budgetMicro ?? null,
    status: row.status,
    version: row.version,
    sourceChatSessionId: row.sourceChatSessionId ?? null,
    deviceId: row.deviceId ?? null,
    filesChanged: row.filesChanged ?? [],
    tests: row.testSummary ?? null,
    costMicro: Math.max(0, Number(row.costMicro ?? 0)),
    lastCursor: Number(row.lastCursor ?? 0),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toTaskEventDto(row: TaskEventRow): TaskEvent {
  return {
    id: row.id,
    taskId: row.taskId,
    projectId: row.projectId,
    cursor: Number(row.cursor),
    idempotencyKey: row.idempotencyKey,
    actor: row.actor,
    deviceId: row.deviceId ?? null,
    type: row.type,
    summary: row.summary ?? null,
    data: (row.data as TaskEvent["data"]) ?? null,
    status: row.status ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

// ── Internals ────────────────────────────────────────────────────────

function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

/** Next cursor for the project; the counter row stays locked until commit. */
async function nextCursor(tx: Tx, projectId: string): Promise<number> {
  const result = await tx.execute<{ value: string | number }>(sql`
    INSERT INTO ${projectTaskCursors} (project_id, value, updated_at)
    VALUES (${projectId}, 1, now())
    ON CONFLICT (project_id)
    DO UPDATE SET value = ${projectTaskCursors.value} + 1, updated_at = now()
    RETURNING value
  `);
  return Number(result.rows[0]!.value);
}

interface NewEvent {
  task: TaskRow;
  idempotencyKey: string;
  actor: TaskActor;
  deviceId?: string | null;
  type: string;
  summary?: string | null;
  data?: Record<string, unknown> | null;
  status?: TaskStatus | null;
}

/** Insert one event (cursor assigned here) and advance the task's last cursor. */
async function insertEvent(tx: Tx, e: NewEvent): Promise<TaskEventRow> {
  const cursor = await nextCursor(tx, e.task.projectId);
  const [row] = await tx
    .insert(taskEvents)
    .values({
      taskId: e.task.id,
      projectId: e.task.projectId,
      workspaceId: e.task.workspaceId,
      idempotencyKey: e.idempotencyKey,
      cursor,
      actor: e.actor,
      deviceId: e.deviceId ?? null,
      type: e.type,
      summary: e.summary ? redactText(e.summary).slice(0, 4_000) : null,
      data: e.data ? (redactData(e.data) as Record<string, unknown>) : null,
      status: e.status ?? null,
    })
    .returning();
  await tx
    .update(tasks)
    .set({ lastCursor: sql`GREATEST(${tasks.lastCursor}, ${cursor})` })
    .where(eq(tasks.id, e.task.id));
  return row!;
}

function serverKey(kind: string, task: TaskRow): string {
  return `srv:${kind}:${task.id}:v${task.version}`;
}

/** Load a task in scope (404 otherwise), optionally locking its row. */
async function loadTask(executor: Db | Tx, scope: TaskScope, id: string, lock = false): Promise<TaskRow> {
  const base = executor
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, scope.workspaceId)))
    .limit(1);
  const [row] = lock ? await base.for("update") : await base;
  if (!row || (scope.apiKeyProjectId && row.projectId !== scope.apiKeyProjectId)) {
    throw new AppError(404, "not_found", "Task not found");
  }
  return row;
}

async function assertProjectInScope(scope: TaskScope, projectId: string) {
  if (scope.apiKeyProjectId && scope.apiKeyProjectId !== projectId) {
    throw new AppError(404, "not_found", "Project not found");
  }
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.workspaceId, scope.workspaceId)),
  });
  if (!project) throw new AppError(404, "not_found", "Project not found");
  return project;
}

function versionConflict(task: TaskRow): AppError {
  return new AppError(
    409,
    "version_conflict",
    `The task changed (now version ${task.version}, status ${task.status}); reload it and retry`,
  );
}

function assertTransition(task: TaskRow, to: TaskStatus) {
  if (!canTransitionTask(task.status, to)) {
    throw new AppError(409, "invalid_transition", `A task cannot go from ${task.status} to ${to}`);
  }
}

function mergeFiles(current: TaskFileChange[], incoming: TaskFileChange[]): TaskFileChange[] {
  const byPath = new Map(current.map((f) => [f.path, f]));
  for (const f of incoming) byPath.set(f.path, { ...byPath.get(f.path), ...f });
  return [...byPath.values()].slice(0, MAX_FILES);
}

function capTests(tests: TaskTestResult): TaskTestResult {
  const out = { ...tests };
  if (out.output && out.output.length > MAX_TEST_OUTPUT) out.output = out.output.slice(-MAX_TEST_OUTPUT);
  if (out.output) out.output = redactText(out.output);
  if (out.command) out.command = redactText(out.command);
  return out;
}

async function activity(task: TaskRow, input: { userId?: string | null; type: string; title: string; meta?: Record<string, unknown> }) {
  await recordActivity({
    workspaceId: task.workspaceId,
    userId: input.userId || undefined,
    projectId: task.projectId,
    type: input.type,
    title: input.title,
    meta: { taskId: task.id, projectId: task.projectId, ...(input.meta ?? {}) },
  });
}

// ── Commands ─────────────────────────────────────────────────────────

export async function createTask(
  scope: TaskScope,
  userId: string,
  projectId: string,
  rawInput: CreateTaskRequest,
): Promise<Task> {
  const input = createTaskRequestSchema.parse(rawInput);
  await assertProjectInScope(scope, projectId);
  if (input.sourceChatSessionId) {
    const chat = await db.query.aiChatSessions.findFirst({
      where: and(eq(aiChatSessions.id, input.sourceChatSessionId), eq(aiChatSessions.workspaceId, scope.workspaceId)),
      columns: { id: true },
    });
    if (!chat) throw new AppError(404, "not_found", "Chat session not found");
  }

  const task = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(tasks)
      .values({
        workspaceId: scope.workspaceId,
        projectId,
        createdBy: userId || null,
        title: input.title,
        requirements: input.requirements,
        proposedFiles: input.proposedFiles,
        acceptanceTests: input.acceptanceTests,
        baseBranch: input.baseBranch ?? null,
        baseRevision: input.baseRevision ?? null,
        budgetMicro: input.budgetMicro ?? null,
        sourceChatSessionId: input.sourceChatSessionId ?? null,
        status: "draft",
      })
      .returning();
    let row = created!;
    await insertEvent(tx, {
      task: row,
      idempotencyKey: serverKey("created", row),
      actor: "user",
      type: "created",
      summary: `Task created: ${input.title}`,
      status: "draft",
    });
    if (input.offer) {
      const [offered] = await tx
        .update(tasks)
        .set({ status: "offered", version: row.version + 1 })
        .where(eq(tasks.id, row.id))
        .returning();
      await insertEvent(tx, {
        task: offered!,
        idempotencyKey: serverKey("offered", offered!),
        actor: "user",
        type: "offered",
        summary: "Offered to the project's lf devices",
        status: "offered",
      });
      row = offered!;
    }
    return (await tx.select().from(tasks).where(eq(tasks.id, row.id)))[0]!;
  });

  await activity(task, {
    userId,
    type: "task.created",
    title: `Planned task "${task.title}"${task.status === "offered" ? " and offered it to the terminal" : ""}`,
  });
  return toTaskDto(task);
}

export async function listProjectTasks(
  scope: TaskScope,
  projectId: string,
  opts: { status?: TaskStatus; limit?: number } = {},
): Promise<Task[]> {
  await assertProjectInScope(scope, projectId);
  const rows = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, scope.workspaceId),
        eq(tasks.projectId, projectId),
        opts.status ? eq(tasks.status, opts.status) : undefined,
      ),
    )
    .orderBy(desc(tasks.updatedAt))
    .limit(opts.limit ?? 50);
  return rows.map(toTaskDto);
}

/** Recent tasks across the workspace (terminal page), optionally by status. */
export async function listWorkspaceTasks(
  scope: TaskScope,
  opts: { statuses?: TaskStatus[]; limit?: number } = {},
): Promise<Task[]> {
  const rows = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, scope.workspaceId),
        scope.apiKeyProjectId ? eq(tasks.projectId, scope.apiKeyProjectId) : undefined,
        opts.statuses?.length ? inArray(tasks.status, opts.statuses) : undefined,
      ),
    )
    .orderBy(desc(tasks.updatedAt))
    .limit(opts.limit ?? 50);
  return rows.map(toTaskDto);
}

export async function getTask(scope: TaskScope, id: string): Promise<{ task: Task; events: TaskEvent[] }> {
  const task = await loadTask(db, scope, id);
  const events = await db
    .select()
    .from(taskEvents)
    .where(eq(taskEvents.taskId, task.id))
    .orderBy(asc(taskEvents.cursor))
    .limit(DETAIL_EVENT_LIMIT);
  return { task: toTaskDto(task), events: events.map(toTaskEventDto) };
}

export async function listTaskEvents(
  scope: TaskScope,
  id: string,
  opts: { after: number; limit: number },
): Promise<{ events: TaskEvent[]; cursor: number; hasMore: boolean; task: Task }> {
  const task = await loadTask(db, scope, id);
  const rows = await db
    .select()
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), gt(taskEvents.cursor, opts.after)))
    .orderBy(asc(taskEvents.cursor))
    .limit(opts.limit + 1);
  const page = rows.slice(0, opts.limit);
  return {
    events: page.map(toTaskEventDto),
    cursor: page.length > 0 ? Number(page.at(-1)!.cursor) : opts.after,
    hasMore: rows.length > opts.limit,
    task: toTaskDto(task),
  };
}

/** Offered tasks the caller may pick up, oldest first (the CLI's inbox). */
export async function listTaskOffers(scope: TaskScope, projectId?: string): Promise<Task[]> {
  if (projectId) await assertProjectInScope(scope, projectId);
  const only = projectId ?? scope.apiKeyProjectId ?? null;
  const rows = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, scope.workspaceId),
        eq(tasks.status, "offered"),
        only ? eq(tasks.projectId, only) : undefined,
      ),
    )
    .orderBy(asc(tasks.updatedAt))
    .limit(100);
  return rows.map(toTaskDto);
}

export async function offerTask(
  scope: TaskScope,
  id: string,
  userId: string,
  opts: { expectedVersion?: number } = {},
): Promise<Task> {
  const updated = await db.transaction(async (tx) => {
    const task = await loadTask(tx, scope, id, true);
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== task.version) throw versionConflict(task);
    assertTransition(task, "offered");
    const [row] = await tx
      .update(tasks)
      .set({ status: "offered", version: task.version + 1 })
      .where(eq(tasks.id, task.id))
      .returning();
    await insertEvent(tx, {
      task: row!,
      idempotencyKey: serverKey("offered", row!),
      actor: "user",
      type: "offered",
      summary: "Offered to the project's lf devices",
      status: "offered",
    });
    return (await tx.select().from(tasks).where(eq(tasks.id, task.id)))[0]!;
  });
  await activity(updated, { userId, type: "task.offered", title: `Offered task "${updated.title}" to the terminal` });
  return toTaskDto(updated);
}

/**
 * offered → accepted by one enrolled device. Optimistic concurrency: the
 * caller sends the version it saw; a second accept (or a stale version) is a
 * 409 and changes nothing.
 */
export async function acceptTask(
  scope: TaskScope,
  id: string,
  input: { deviceId: string; expectedVersion: number },
): Promise<Task> {
  const updated = await db.transaction(async (tx) => {
    const task = await loadTask(tx, scope, id, true);
    const device = await tx.query.syncDevices.findFirst({
      where: and(eq(syncDevices.workspaceId, scope.workspaceId), eq(syncDevices.deviceId, input.deviceId)),
      columns: { id: true },
    });
    if (!device) {
      throw new AppError(
        403,
        "device_not_enrolled",
        "This device is not registered with the workspace; run `lf sync` (or `lf login`) on it first",
      );
    }
    if (task.status !== "offered") {
      throw new AppError(
        409,
        task.status === "accepted" || task.deviceId ? "already_accepted" : "invalid_transition",
        task.deviceId
          ? `Task already accepted by device ${task.deviceId} (status ${task.status})`
          : `Only an offered task can be accepted (status ${task.status})`,
      );
    }
    if (input.expectedVersion !== task.version) throw versionConflict(task);
    const [row] = await tx
      .update(tasks)
      .set({ status: "accepted", deviceId: input.deviceId, version: task.version + 1 })
      .where(and(eq(tasks.id, task.id), eq(tasks.version, task.version), eq(tasks.status, "offered")))
      .returning();
    if (!row) throw versionConflict(task);
    await insertEvent(tx, {
      task: row,
      idempotencyKey: serverKey("accepted", row),
      actor: "device",
      deviceId: input.deviceId,
      type: "accepted",
      summary: `Accepted on device ${input.deviceId}`,
      status: "accepted",
    });
    await tx
      .update(syncDevices)
      .set({ lastSeenAt: new Date() })
      .where(and(eq(syncDevices.workspaceId, scope.workspaceId), eq(syncDevices.deviceId, input.deviceId)));
    return (await tx.select().from(tasks).where(eq(tasks.id, task.id)))[0]!;
  });
  await activity(updated, {
    type: "task.accepted",
    title: `Task "${updated.title}" accepted in the terminal`,
    meta: { deviceId: input.deviceId },
  });
  return toTaskDto(updated);
}

/**
 * Append one event. Idempotent per (task, idempotencyKey): a replay returns
 * the stored event and changes nothing. A `status` is validated against the
 * state machine and needs `expectedVersion`; it bumps the task's version.
 */
export async function appendTaskEvent(
  scope: TaskScope,
  id: string,
  caller: TaskCaller,
  input: AppendTaskEventRequest,
): Promise<{ event: TaskEvent; task: Task; duplicate: boolean }> {
  if (input.data && JSON.stringify(input.data).length > MAX_DATA_BYTES) {
    throw new AppError(413, "payload_too_large", "Event data exceeds 64 KB");
  }

  const result = await db.transaction(async (tx) => {
    const task = await loadTask(tx, scope, id, true);

    const existing = await tx.query.taskEvents.findFirst({
      where: and(eq(taskEvents.taskId, task.id), eq(taskEvents.idempotencyKey, input.idempotencyKey)),
    });
    if (existing) return { event: existing, task, duplicate: true };

    let actor: TaskActor = "user";
    let deviceId: string | null = null;
    if (caller.kind === "key") {
      deviceId = input.deviceId ?? caller.deviceId ?? null;
      if (!deviceId) throw new AppError(400, "validation_error", "deviceId is required");
      if (!task.deviceId) {
        throw new AppError(409, "not_accepted", "Accept the task before reporting events");
      }
      if (task.deviceId !== deviceId) {
        throw new AppError(403, "wrong_device", "Only the device that accepted this task can report on it");
      }
      actor = input.actor ?? "device";
    } else if (input.status) {
      throw new AppError(403, "forbidden", "Status changes are reported by the device; use cancel to stop a task");
    }

    if (isTerminal(task.status) && caller.kind === "key") {
      throw new AppError(409, "task_closed", `The task is ${task.status}`);
    }

    const set: {
      status?: TaskStatus;
      version?: number;
      filesChanged?: TaskFileChange[];
      testSummary?: TaskTestResult;
      costMicro?: SQL;
    } = {};
    if (input.status && input.status !== task.status) {
      if (input.expectedVersion === undefined) {
        throw new AppError(400, "validation_error", "expectedVersion is required with status");
      }
      if (input.expectedVersion !== task.version) throw versionConflict(task);
      assertTransition(task, input.status);
      set.status = input.status;
      set.version = task.version + 1;
    }

    const data = input.data ? { ...input.data } : null;
    if (data?.tests) data.tests = capTests(data.tests);
    if (data?.command) data.command = redactText(data.command);
    if (data?.filesChanged?.length) set.filesChanged = mergeFiles(task.filesChanged ?? [], data.filesChanged);
    if (data?.tests) set.testSummary = data.tests;
    if (data?.costMicro) set.costMicro = sql`${tasks.costMicro} + ${data.costMicro}`;

    let current = task;
    if (Object.keys(set).length > 0) {
      const [row] = await tx.update(tasks).set(set).where(eq(tasks.id, task.id)).returning();
      current = row!;
    }
    const event = await insertEvent(tx, {
      task: current,
      idempotencyKey: input.idempotencyKey,
      actor,
      deviceId,
      type: input.type,
      summary: input.summary ?? null,
      data,
      status: set.status ?? null,
    });
    const fresh = (await tx.select().from(tasks).where(eq(tasks.id, task.id)))[0]!;
    return { event, task: fresh, duplicate: false, statusChanged: Boolean(set.status) };
  });

  if (!result.duplicate && "statusChanged" in result && result.statusChanged) {
    await activity(result.task, {
      userId: caller.kind === "user" ? caller.userId : null,
      type: `task.${result.task.status}`,
      title: `Task "${result.task.title}" is ${result.task.status.replace(/_/g, " ")}`,
      meta: { cursor: Number(result.event.cursor) },
    });
  }
  return { event: toTaskEventDto(result.event), task: toTaskDto(result.task), duplicate: result.duplicate };
}

/**
 * Cancel a task that is not finished. A user may cancel any of the
 * workspace's tasks; a key may cancel only a task its device accepted.
 */
export async function cancelTask(
  scope: TaskScope,
  id: string,
  caller: TaskCaller,
  opts: { expectedVersion?: number; reason?: string; deviceId?: string | null } = {},
): Promise<Task> {
  const updated = await db.transaction(async (tx) => {
    const task = await loadTask(tx, scope, id, true);
    let deviceId: string | null = null;
    if (caller.kind === "key") {
      deviceId = opts.deviceId ?? caller.deviceId ?? null;
      if (!task.deviceId || task.deviceId !== deviceId) {
        throw new AppError(403, "wrong_device", "Only the device that accepted this task can cancel it with a key");
      }
    }
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== task.version) throw versionConflict(task);
    assertTransition(task, "cancelled");
    const [row] = await tx
      .update(tasks)
      .set({ status: "cancelled", version: task.version + 1 })
      .where(eq(tasks.id, task.id))
      .returning();
    await insertEvent(tx, {
      task: row!,
      idempotencyKey: serverKey("cancelled", row!),
      actor: caller.kind === "user" ? "user" : "device",
      deviceId,
      type: "cancelled",
      summary: opts.reason ? `Cancelled: ${opts.reason}` : "Cancelled",
      status: "cancelled",
    });
    return (await tx.select().from(tasks).where(eq(tasks.id, task.id)))[0]!;
  });
  await activity(updated, {
    userId: caller.kind === "user" ? caller.userId : null,
    type: "task.cancelled",
    title: `Cancelled task "${updated.title}"`,
  });
  return toTaskDto(updated);
}
