import { bigint, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import type { TaskActor, TaskFileChange, TaskProposedFile, TaskStatus, TaskTestResult } from "@layerflow/contracts";
import { createdAtOnly, idColumn, microDollars, timestamps } from "./_helpers";
import { users } from "./auth";
import { aiChatSessions } from "./chat";
import { workspaces } from "./tenancy";
import { projects } from "./workspace";

/**
 * V1 tasks: a plan made in web chat (Plan mode), offered to the project's
 * `lf` devices, accepted by one of them and reported back as task events.
 * State machine and API contract: packages/contracts/src/task.ts.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: idColumn("task"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    requirements: text("requirements").notNull().default(""),
    proposedFiles: jsonb("proposed_files").$type<TaskProposedFile[]>().notNull().default([]),
    acceptanceTests: jsonb("acceptance_tests").$type<string[]>().notNull().default([]),
    baseBranch: text("base_branch"),
    baseRevision: text("base_revision"),
    budgetMicro: microDollars("budget_micro"),
    status: text("status").$type<TaskStatus>().notNull().default("draft"),
    /** Bumped on every status change (optimistic concurrency). */
    version: integer("version").notNull().default(1),
    sourceChatSessionId: text("source_chat_session_id").references(() => aiChatSessions.id, {
      onDelete: "set null",
    }),
    /** The `lf` device that accepted the task. */
    deviceId: text("device_id"),
    /** Roll-ups of the task's events, for list views. */
    filesChanged: jsonb("files_changed").$type<TaskFileChange[]>().notNull().default([]),
    testSummary: jsonb("test_summary").$type<TaskTestResult | null>(),
    costMicro: microDollars("cost_micro").notNull().default(0),
    lastCursor: bigint("last_cursor", { mode: "number" }).notNull().default(0),
    ...timestamps,
  },
  (t) => [
    index("tasks_workspace_project_idx").on(t.workspaceId, t.projectId, t.updatedAt),
    index("tasks_project_status_idx").on(t.projectId, t.status),
  ],
);

export type TaskRow = typeof tasks.$inferSelect;

export const taskEvents = pgTable(
  "task_events",
  {
    id: idColumn("tev"),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Client-chosen; unique per task. A replay returns the stored event. */
    idempotencyKey: text("idempotency_key").notNull(),
    /** Monotonic per project, assigned under a row lock in commit order. */
    cursor: bigint("cursor", { mode: "number" }).notNull(),
    actor: text("actor").$type<TaskActor>().notNull(),
    deviceId: text("device_id"),
    type: text("type").notNull(),
    /** Redacted before it is stored. */
    summary: text("summary"),
    data: jsonb("data").$type<Record<string, unknown> | null>(),
    /** The status this event moved the task to, if any. */
    status: text("status").$type<TaskStatus>(),
    ...createdAtOnly,
  },
  (t) => [
    uniqueIndex("task_events_task_idempotency_uq").on(t.taskId, t.idempotencyKey),
    uniqueIndex("task_events_project_cursor_uq").on(t.projectId, t.cursor),
    index("task_events_task_cursor_idx").on(t.taskId, t.cursor),
  ],
);

export type TaskEventRow = typeof taskEvents.$inferSelect;

/**
 * Per-project cursor counter for task_events. Incremented with
 * `UPDATE … SET value = value + 1 RETURNING value` inside the event's
 * transaction: the row lock is held until commit, so cursors commit in order
 * and a reader polling `?after=` can never skip an event that commits later
 * with a smaller cursor.
 */
export const projectTaskCursors = pgTable("project_task_cursors", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  value: bigint("value", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
