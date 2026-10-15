import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { boolean, bigint } from "drizzle-orm/pg-core";
import { idColumn, timestamps } from "./_helpers";
import { workspaces } from "./tenancy";

/**
 * Remote-control commands for CLI devices ("driver / car").
 *
 * A user issues a command from the web dashboard; the next `lf` daemon that
 * polls claims it (status pending -> running), executes it locally on that
 * machine (default cwd), streams output back, and marks it succeeded/failed.
 *
 * `device_id` is null when "any available device" may pick it up; otherwise
 * only the named device can claim it.
 */
export const deviceCommands = pgTable(
  "device_commands",
  {
    id: idColumn("cmd"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Creator user when issued from the dashboard; empty for API-key clients. */
    userId: text("user_id"),
    /** Target device. Null = any available daemon may claim. */
    deviceId: text("device_id"),
    /** Shell command string executed via the shell. */
    command: text("command").notNull(),
    /** Working directory on the device; defaults to the daemon cwd. */
    cwd: text("cwd"),
    status: text("status")
      .$type<"pending" | "running" | "succeeded" | "failed" | "cancelled">()
      .notNull()
      .default("pending"),
    exitCode: integer("exit_code"),
    /** Accumulated stdout+stderr from the daemon. */
    output: text("output").notNull().default(""),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("device_commands_workspace_status_idx").on(t.workspaceId, t.status),
    index("device_commands_workspace_created_idx").on(t.workspaceId, t.createdAt),
  ],
);

export type DeviceCommandRow = typeof deviceCommands.$inferSelect;

/**
 * AI-generated patches from the web Virtual Terminal.
 *
 * A patch used to exist only in the browser tab that generated it. That is
 * fine at a desk and useless on a train: a locked phone screen, a killed tab,
 * a flat battery, and an hour of paid model output disappears with no trace.
 * Making it a row is what turns "generate a change" into a workflow you can
 * come back to — list it, rename it, re-run it with better context, download
 * it, or apply it to a device now or when you get home.
 *
 * The diff is stored inline rather than as a file because it is a review
 * artifact: a human approves it before it reaches a repository. Keeping it in
 * the database makes it listable and auditable without a storage bucket, and
 * without a file that outlives the decision about it.
 */
export const terminalPatches = pgTable(
  "terminal_patches",
  {
    id: idColumn("tpatch"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),

    /** Short label for the list. Defaults to the model's summary. */
    title: text("title").notNull(),
    /** What was asked for — kept so the same ask can be re-run with new context. */
    instruction: text("instruction").notNull(),
    /** The unified diff. */
    patch: text("patch").notNull(),
    summary: text("summary").notNull().default(""),

    provider: text("provider").notNull(),
    model: text("model").notNull(),
    costMicro: bigint("cost_micro", { mode: "number" }).notNull().default(0),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),

    /**
     * Whether this looks like a real unified diff. Recorded at creation so a
     * bad generation is visibly bad in the list rather than only failing when
     * someone tries to `git apply` it.
     */
    looksValid: boolean("looks_valid").notNull().default(false),

    state: text("state")
      .$type<"ready" | "applied" | "failed" | "discarded">()
      .notNull()
      .default("ready"),

    deviceId: text("device_id"),
    repoPath: text("repo_path"),
    branch: text("branch"),
    commitMessage: text("commit_message"),
    commandId: text("command_id").references(() => deviceCommands.id, {
      onDelete: "set null",
    }),
    errorMessage: text("error_message"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),

    ...timestamps,
  },
  (t) => [
    index("terminal_patches_workspace_created_idx").on(t.workspaceId, t.createdAt),
    index("terminal_patches_workspace_state_idx").on(
      t.workspaceId,
      t.state,
      t.createdAt,
    ),
  ],
);

export type TerminalPatchRow = typeof terminalPatches.$inferSelect;