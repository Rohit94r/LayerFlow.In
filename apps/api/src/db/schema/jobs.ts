import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { idColumn, microDollars, timestamps } from "./_helpers";
import { workspaces } from "./tenancy";
import { projects } from "./workspace";

/**
 * Unified job identity — Phase 2.
 *
 * The problem this solves: chat, terminal and agents are three surfaces that
 * each had their own notion of "a piece of work", so a job started in the
 * browser could not be continued in the terminal, and cost had to be
 * reconciled across three separate histories.
 *
 * A `job` is the single container. Every chat session, terminal command and
 * agent run attaches to exactly one job id. Once that exists:
 *   - cost can be attributed per job (one number, not three)
 *   - the audit trail covers all three surfaces
 *   - Phase 4 multi-agent collaboration hangs off the same row
 *
 * All job columns are nullable-on-purpose. A plain chat message with no
 * agent involvement still gets a job row so the timeline is complete, but
 * we never force callers to supply an agent or a session.
 */

// ── jobs ──────────────────────────────────────────────────────────────

export type JobState =
  | "open"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Where the job was started. Lets the UI badge a job with its origin
 * surface and lets us answer "does the terminal hand-off actually work?".
 */
export type JobOrigin = "chat" | "terminal" | "agent" | "api";

export const jobs = pgTable(
  "jobs",
  {
    id: idColumn("job"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** V1: the project this work belongs to (chat sessions and agent runs in a project). */
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    /** Short human title, e.g. "Refactor auth middleware". */
    title: text("title"),
    /** The original ask, verbatim. Shared context every participant reads. */
    objective: text("objective"),
    state: text("state")
      .$type<JobState>()
      .notNull()
      .default("open"),
    origin: text("origin").$type<JobOrigin>().notNull().default("chat"),
    /**
     * Shared budget in micro-dollars ($1 = 1_000_000), enforced by the same
     * atomic reserve/settle primitive as a single request. Phase 4 makes every
     * agent in the job draw from this one pool.
     */
    budgetMicro: microDollars("budget_micro"),
    /** Running total committed against budgetMicro by reserve(). */
    reservedMicro: microDollars("reserved_micro").notNull().default(0),
    /** Running total actually settled. */
    spentMicro: microDollars("spent_micro").notNull().default(0),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("jobs_workspace_id_idx").on(t.workspaceId),
    index("jobs_workspace_state_idx").on(t.workspaceId, t.state),
    index("jobs_workspace_created_idx").on(t.workspaceId, t.createdAt),
    index("jobs_workspace_project_idx").on(t.workspaceId, t.projectId),
  ],
);

// ── job_agents ────────────────────────────────────────────────────────

/**
 * A participant in a job: one agent, running one step of it.
 *
 * `blocked` is distinct from `skipped` and the difference is what makes a job
 * resumable. `skipped` means "will never run" — no agent attached, budget
 * gone. `blocked` means "cannot proceed until a human says so", and a resume
 * must pick it back up. Collapsing the two, as this enum did, meant a step
 * that raised an approval was permanently dead and the job could never
 * continue.
 */
export type JobAgentStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "blocked";

export const jobAgents = pgTable(
  "job_agents",
  {
    id: idColumn("jag"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Role in the job: planner, coder, reviewer, ... */
    role: text("role").notNull(),
    /**
     * Position in the composition order.
     *
     * Stored rather than inferred from createdAt: two participants added in
     * the same millisecond get identical timestamps, so a status endpoint
     * ordering by time returned the pipeline shuffled. Order is data.
     */
    position: integer("position").notNull().default(0),
    /** Agent id when this participant is a real agent. Null for a human. */
    agentId: text("agent_id"),
    /**
     * Parent participant id. Set when one agent handed off to another.
     *
     * THIS is the permission-inheritance edge: a child's scope is derived
     * from its parent's and may only ever narrow. Never widen.
     */
    parentAgentId: text("parent_agent_id"),
    status: text("status").$type<JobAgentStatus>().notNull().default("pending"),
    /**
     * Narrowed tool permissions for this participant, e.g.
     * ["read:users","write:orders"]. Must be a subset of the parent's.
     */
    permissions: text("permissions").array().notNull().default([]),
    /**
     * A human must approve this step's output before the job continues.
     *
     * Persisted per participant rather than looked up from the blueprint that
     * created it, so the rule survives the job outliving its definition. A
     * job composed by hand can be gated too.
     */
    requiresApproval: boolean("requires_approval").notNull().default(false),
    /** Why this participant is blocked. Null unless status is "blocked". */
    blockedReason: text("blocked_reason"),
    /** Micro-dollars this participant has settled. Answers "which agent is expensive?". */
    costMicro: microDollars("cost_micro").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("job_agents_job_id_idx").on(t.jobId),
    index("job_agents_job_position_idx").on(t.jobId, t.position),
    index("job_agents_workspace_id_idx").on(t.workspaceId),
    uniqueIndex("job_agents_job_role_agent_uq").on(t.jobId, t.role, t.agentId),
  ],
);

// ── job_dependencies ──────────────────────────────────────────────────

/**
 * Directed edge: this participant waits for that one.
 * Parallel where independent, blocking where required.
 */
export const jobDependencies = pgTable(
  "job_dependencies",
  {
    id: idColumn("jdep"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** job_agents.id that must finish first. */
    dependsOnAgentId: text("depends_on_agent_id").notNull(),
    /** job_agents.id that is waiting. */
    agentId: text("agent_id").notNull(),
    ...timestamps,
  },
  (t) => [
    index("job_dependencies_job_id_idx").on(t.jobId),
    uniqueIndex("job_dependencies_edge_uq").on(t.jobId, t.agentId, t.dependsOnAgentId),
  ],
);

// ── job_blackboard ────────────────────────────────────────────────────

/** Type tag on a blackboard record, so readers know how to interpret it. */
export type BlackboardRecordType =
  | "plan"
  | "research"
  | "finding"
  | "artifact"
  | "decision"
  | "constraint"
  | "handoff"
  | "result";

/**
 * The shared state layer. One agent writes a decision; the next agent reads
 * it instead of re-deriving it. This is what stops every agent re-explaining
 * the same context.
 *
 * Keyed by (job, key, version) so writers can supersede readers safely —
 * a reader that already fetched version 2 is unaffected when v3 lands.
 */
export const jobBlackboard = pgTable(
  "job_blackboard",
  {
    id: idColumn("jbb"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** Dotted key, e.g. "plan.v3" or "research.competitors". */
    key: text("key").notNull(),
    type: text("type").$type<BlackboardRecordType>().notNull().default("finding"),
    /** Monotonic per (job, key). Starts at 1. */
    version: integer("version").notNull().default(1),
    /** Which participant wrote it. Free text — an agent role or "human". */
    writtenBy: text("written_by").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Seconds until this record is considered stale. Null = never expires.
     * Keeps a job from accumulating context that contradicts reality a week
     * later.
     */
    ttlSeconds: integer("ttl_seconds"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("job_blackboard_job_id_idx").on(t.jobId),
    uniqueIndex("job_blackboard_job_key_version_uq").on(t.jobId, t.key, t.version),
  ],
);

// ── job_handoffs ──────────────────────────────────────────────────────

export type HandoffStatus = "proposed" | "accepted" | "rejected" | "completed";

/**
 * A structured transfer from one participant to the next.
 *
 * Carries the budget left at handoff time so the receiver knows its real
 * constraint, not a surprise three steps later.
 */
export const jobHandoffs = pgTable(
  "job_handoffs",
  {
    id: idColumn("jho"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** job_agents.id of the sender. */
    fromAgentId: text("from_agent_id").notNull(),
    /** job_agents.id of the receiver. */
    toAgentId: text("to_agent_id").notNull(),
    /** What the receiver is being asked to do. */
    intent: text("intent").notNull(),
    /** Blackboard keys the sender is passing along. */
    artifacts: text("artifacts").array().notNull().default([]),
    /** Constraints that survive the handoff, e.g. "zero downtime". */
    constraints: text("constraints").array().notNull().default([]),
    /** Budget remaining in the shared pool at handoff time. */
    budgetRemainingMicro: microDollars("budget_remaining_micro"),
    status: text("status").$type<HandoffStatus>().notNull().default("proposed"),
    /** Why a receiving agent refused. Machine-readable reason, not prose. */
    rejectionReason: text("rejection_reason"),
    ...timestamps,
  },
  (t) => [
    index("job_handoffs_job_id_idx").on(t.jobId),
    index("job_handoffs_workspace_id_idx").on(t.workspaceId),
    index("job_handoffs_status_idx").on(t.status),
  ],
);

// ── job_transitions ───────────────────────────────────────────────────

/**
 * Append-only history of every state change on a job.
 *
 * Also the audit record: it is what the UI replays to explain how a job
 * reached its current state, and what a support answer quotes when a user
 * asks why an agent was blocked.
 */
export const jobTransitions = pgTable(
  "job_transitions",
  {
    id: idColumn("jtr"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** Entity that moved: "job", or a job_agents.id. */
    subjectId: text("subject_id"),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    /** Why it moved — blocked, budget_exceeded, completed, etc. */
    reason: text("reason"),
    /** Cost delta in micro-dollars attributed to this transition. */
    costMicro: microDollars("cost_micro").notNull().default(0),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("job_transitions_job_id_idx").on(t.jobId),
    index("job_transitions_created_at_idx").on(t.createdAt),
  ],
);

// ── job_approvals ──────────────────────────────────────────────────────

export type JobApprovalStatus = "pending" | "approved" | "rejected";

/**
 * A human decision point inside a job.
 *
 * This is NOT the same thing as the `approver` role in the SEO blueprint. That
 * role is another agent reading the board and writing an opinion; this row is
 * a person, in the product, clicking a button. Both exist because they answer
 * different questions — "does this read well?" versus "are we shipping this
 * to a customer?" — and only one of them can be trusted with the second.
 *
 * The approval gate does not RELY on this table for safety: a step that needs
 * approval has no permission that could publish, so the worst case for a
 * bypassed approval is an unpublished draft, not a published one. This table
 * is what makes the pause visible, attributable, and resumable.
 */
export const jobApprovals = pgTable(
  "job_approvals",
  {
    id: idColumn("jap"),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The step that produced the output being approved. */
    jobAgentId: text("job_agent_id")
      .notNull()
      .references(() => jobAgents.id, { onDelete: "cascade" }),
    /** What is being asked of the human. One line, shown in the UI. */
    title: text("title").notNull(),
    /** The output under review, so the approver never has to go looking. */
    body: text("body"),
    /** Machine-readable context: which blackboard key, which role. */
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<JobApprovalStatus>().notNull().default("pending"),
    /** Why the approver said yes or no. Required on a rejection. */
    decisionNote: text("decision_note"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("job_approvals_job_id_idx").on(t.jobId),
    index("job_approvals_workspace_id_idx").on(t.workspaceId),
    index("job_approvals_status_idx").on(t.status),
    // One open decision per step. A second pending row for the same step
    // would mean two people clicking approve and two things getting shipped.
    uniqueIndex("job_approvals_open_per_agent_uq")
      .on(t.jobId, t.jobAgentId)
      .where(sql`status = 'pending'`),
  ],
);
