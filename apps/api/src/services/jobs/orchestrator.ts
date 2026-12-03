import { and, eq, inArray, sql } from "drizzle-orm";
import {
  jobAgents,
  jobDependencies,
  jobs,
  type JobAgentStatus,
} from "../../db/schema/jobs";
import { AppError } from "../../middleware/app-error";
import { db } from "../../db/client";
import { logger } from "../../config/logger";
// The agent tool policy lives in services/agents/permissions.ts and returns a
// richer result (level + requiresApproval). The jobs permissions module
// exports a same-named boolean check — importing the wrong one silently drops
// the approval gate, so this alias is deliberate.
import { checkToolPermission as checkAgentToolPolicy } from "../agents/permissions";
import { addJobAgent, recordTransition, reserveJobBudget, setJobAgentStatus } from "./jobs";

/**
 * MULTI-AGENT ORCHESTRATION.
 *
 * Runs the participants of a job as a dependency graph rather than as
 * independent agents: a planner writes a plan to the blackboard, a researcher
 * reads it, a coder reads both and implements, a tester checks. Nothing
 * re-derives what the previous participant already established.
 *
 * Two guarantees hold throughout:
 *
 *   Rule 1 — permissions attenuate. A child participant may only narrow what
 *            its parent holds. Enforced on every tool call, not just at
 *            wiring time, because a prompt-injected agent could otherwise ask
 *            for a tool it was never granted.
 *
 *   Rule 2 — one budget. Every participant draws from the job's shared pool,
 *            claimed atomically before work and released on failure.
 *
 * This module is the orchestrator. The rules themselves live in permissions.ts
 * and jobs.ts; this is what sequences them.
 */

export interface OrchestrateOptions {
  /** Cap on passes, so a dependency loop cannot spin forever. */
  maxPasses?: number;
  /** Per-participant work. Returning "skip" leaves it unrun. */
  run: (participant: Participant, ctx: RunContext) => Promise<RunOutcome>;
}

export interface Participant {
  id: string;
  role: string;
  agentId: string | null;
  permissions: string[];
  /** Effective permissions after intersecting the parent chain. */
  effectivePermissions: string[];
  /** Blackboard keys this participant may read. Empty = all. */
  reads: string[];
  costMicro: number;
  /**
   * A human must approve this step's output before the job continues.
   *
   * Read from the participant row rather than the blueprint that created it,
   * so the rule survives the job outliving its definition.
   */
  requiresApproval: boolean;
}

export interface RunContext {
  jobId: string;
  workspaceId: string;
  /** The job's objective, restated to every participant. */
  jobObjective: string;
  /** Shared state, already trimmed to what this participant may read. */
  context: Record<string, unknown>;
  /** Budget remaining in the shared pool, in micro-dollars. Null = unlimited. */
  budgetRemainingMicro: number | null;
}

export type RunOutcome =
  | { status: "completed"; summary?: string; wrote?: BlackboardWrite[] }
  | { status: "skipped"; reason: string }
  | { status: "blocked"; reason: string };

export interface BlackboardWrite {
  key: string;
  type?: "plan" | "research" | "finding" | "artifact" | "decision" | "constraint" | "handoff" | "result";
  payload: Record<string, unknown>;
  ttlSeconds?: number;
}

export interface OrchestrationReport {
  jobId: string;
  /** Job state at the end: completed, failed, or blocked. */
  state: "completed" | "failed" | "blocked";
  /** Per-participant outcome, in execution order. */
  steps: {
    role: string;
    status: JobAgentStatus;
    reason?: string;
    costMicro: number;
  }[];
  spentMicro: number;
  /** Set when the graph could not progress. */
  deadlock?: { waitingOn: string[]; reason: string };
}

const DEFAULT_MAX_PASSES = 25;

/**
 * Participants whose dependencies are all satisfied.
 *
 * Returns [] when nothing is runnable. Combined with "no participant is
 * still running", that is how a deadlock is detected rather than hung on.
 */
async function runnable(workspaceId: string, jobId: string): Promise<Participant[]> {
  const rows = await db
    .select()
    .from(jobAgents)
    .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.workspaceId, workspaceId)));

  const deps = await db
    .select()
    .from(jobDependencies)
    .where(eq(jobDependencies.jobId, jobId));

  const byId = new Map(rows.map((r) => [r.id, r]));
  // Only `pending`. A `blocked` step becomes runnable again when a human
  // decides, which flips it back to pending — so it is deliberately NOT
  // selected here, and selecting it would dispatch work the human has not
  // cleared yet.
  const pending = rows.filter((r) => r.status === "pending");

  return pending
    .filter((a) => {
      const blockers = deps.filter((d) => d.agentId === a.id);
      return blockers.every((b) => {
        const upstream = byId.get(b.dependsOnAgentId);
        // An unknown or already-finished upstream does not block. A `blocked`
        // or `failed` upstream DOES — this is what stops the approver's
        // downstream step from running on output nobody has cleared.
        return (
          !upstream ||
          upstream.status === "completed" ||
          upstream.status === "skipped"
        );
      });
    })
    .map((a) => toParticipant(a));
}

function toParticipant(row: typeof jobAgents.$inferSelect): Participant {
  return {
    id: row.id,
    role: row.role,
    agentId: row.agentId,
    permissions: row.permissions,
    requiresApproval: row.requiresApproval,
    // Populated by the caller; kept here so the shape is one place.
    effectivePermissions: row.permissions,
    reads: [],
    costMicro: row.costMicro,
  };
}

/** Everyone still running — used to distinguish "waiting" from "deadlocked". */
async function running(jobId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(jobAgents)
    .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.status, "running")));
  return Number(row?.n ?? 0);
}

/** Blackboard contents, newest version per key. */
async function readBlackboard(
  workspaceId: string,
  jobId: string,
): Promise<Record<string, unknown>> {
  const { readAll } = await import("./blackboard");
  // The workspace id is required: readAll scopes by it to stop one workspace
  // reading another's shared state. Passing an empty string silently returned
  // nothing, which looked exactly like "agents do not share context".
  const records = await readAll(workspaceId, jobId);
  const out: Record<string, unknown> = {};
  for (const r of records) out[r.key] = r.payload;
  return out;
}

/**
 * Orchestrate a job.
 *
 * Runs every participant in dependency order, handing each one the shared
 * context and a slice of the one budget. A participant that fails is recorded
 * and does not abort the run: the whole point of a graph is that a failed
 * tester should not lose the coder's work.
 */
export async function orchestrate(
  workspaceId: string,
  jobId: string,
  opts: OrchestrateOptions,
): Promise<OrchestrationReport> {
  const maxPasses = opts.maxPasses ?? DEFAULT_MAX_PASSES;
  const report: OrchestrationReport = {
    jobId,
    state: "completed",
    steps: [],
    spentMicro: 0,
  };

  const job = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
  });
  if (!job) throw new AppError(404, "job_not_found", `No job ${jobId}`);

  await transitionIfAllowed(workspaceId, jobId, "running", "orchestration started");

  for (let pass = 0; pass < maxPasses; pass++) {
    const ready = await runnable(workspaceId, jobId);

    if (ready.length === 0) {
      // Nothing runnable. Participants run one at a time and are awaited, so
      // a step still marked running here belongs to another attempt (or was
      // stranded by a dead worker, which the stale-run reaper fails). Waiting
      // on it would only spin; stop, and do not report the job complete.
      const stillRunning = await running(jobId);
      const pending = await db
        .select({ role: jobAgents.role })
        .from(jobAgents)
        .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.status, "pending")));

      // A blocked step is not progress and not a deadlock — it is a question
      // for a person. Reporting it as "finished" would hand back a completed
      // report for a job that plainly did not finish.
      const waiting = await db
        .select({ role: jobAgents.role })
        .from(jobAgents)
        .where(and(eq(jobAgents.jobId, jobId), eq(jobAgents.status, "blocked")));

      if (stillRunning > 0) break;
      if (waiting.length > 0) {
        report.state = "blocked";
        await transitionIfAllowed(
          workspaceId,
          jobId,
          "blocked",
          `waiting on ${waiting.length} approval(s)`,
        );
        break;
      }
      if (pending.length > 0) {
        report.state = report.state === "completed" ? "blocked" : report.state;
        report.deadlock = {
          waitingOn: pending.map((p) => p.role),
          reason: "Every remaining participant is waiting on an upstream step that will not run.",
        };
        if (report.state === "blocked") {
          await transitionIfAllowed(workspaceId, jobId, "blocked", report.deadlock.reason);
        }
        break;
      }
      break; // everyone finished
    }

    // A failed or blocked step stops the run. Dispatching past it would mean
    // running a tester against work that never happened, which produces a
    // green check on a broken build — a false pass, worse than stopping.
    if (report.state !== "completed") break;

    for (const participant of ready) {
      await setJobAgentStatus(workspaceId, jobId, participant.id, "running", "dispatched");

      // RULE 2: claim from the shared pool before any work happens.
      const estimate = estimateFor(participant);
      const claim = await reserveJobBudget(jobId, estimate);
      if (!claim.allowed) {
        await setJobAgentStatus(workspaceId, jobId, participant.id, "skipped", "job budget exhausted");
        await recordTransition(jobId, {
          subjectId: participant.id,
          toState: "skipped",
          reason: "job_budget_exceeded",
        });
        report.steps.push({
          role: participant.role,
          status: "skipped",
          reason: "job budget exhausted",
          costMicro: 0,
        });
        continue;
      }

      const ctx: RunContext = {
        jobId,
        workspaceId,
        // Restated to every participant: a downstream agent that only sees
        // the blackboard does not know what the whole job was for.
        jobObjective: job.objective ?? job.title ?? "Continue the job.",
        context: await readBlackboard(workspaceId, jobId),
        budgetRemainingMicro: claim.remainingMicro,
      };

      try {
        const outcome = await opts.run(participant, ctx);

        if (outcome.status === "skipped") {
          await setJobAgentStatus(workspaceId, jobId, participant.id, "skipped", outcome.reason);
          report.steps.push({ role: participant.role, status: "skipped", reason: outcome.reason, costMicro: 0 });
          continue;
        }

        if (outcome.status === "blocked") {
          // `blocked`, NOT `skipped`. The difference is resumability: a
          // skipped step is dead to the graph forever, so storing a blocked
          // step as skipped meant a job that asked a human a question could
          // never be continued.
          await setJobAgentStatus(workspaceId, jobId, participant.id, "blocked", outcome.reason);
          await recordTransition(jobId, { subjectId: participant.id, toState: "blocked", reason: outcome.reason });
          report.state = "blocked";
          report.steps.push({ role: participant.role, status: "blocked", reason: outcome.reason, costMicro: 0 });
          continue;
        }

        // Anything the participant wrote becomes shared state for the next one.
        const wrote = outcome.wrote ?? [];
        for (const w of wrote) {
          await writeBlackboardRecord(workspaceId, jobId, participant.role, w);
        }

        // ── HUMAN APPROVAL GATE ──
        //
        // The work is done and written to the board BEFORE this check, so the
        // approver sees the real output rather than a description of it. What
        // the gate holds back is the STEP ITSELF: it stays `blocked` rather
        // than `completed`, so nothing downstream runs until a person decides.
        //
        // The gate is belt-and-braces over the permission ceiling — a gated
        // step holds no permission that could publish on its own. This makes
        // the pause visible, attributable to a person, and resumable.
        if (participant.requiresApproval) {
          await raiseApproval({
            workspaceId,
            jobId,
            participant,
            summary: outcome.summary ?? "",
            wrote,
          });
          await setJobAgentStatus(
            workspaceId,
            jobId,
            participant.id,
            "blocked",
            "waiting for human approval",
          );
          await recordTransition(jobId, {
            subjectId: participant.id,
            toState: "blocked",
            reason: "approval_requested",
          });
          report.state = "blocked";
          report.steps.push({
            role: participant.role,
            status: "blocked",
            reason: "waiting for human approval",
            costMicro: 0,
          });
          continue;
        }

        await setJobAgentStatus(workspaceId, jobId, participant.id, "completed", outcome.summary);
        await recordTransition(jobId, {
          subjectId: participant.id,
          toState: "completed",
          reason: outcome.summary,
        });
        report.steps.push({ role: participant.role, status: "completed", costMicro: 0 });

        // HANDOFF: tell the next step what it inherited, and what is left.
        //
        // Without this a downstream agent sees its upstream completed but
        // has to guess what it is being handed. The handoff carries the keys
        // written and the budget remaining at transfer time, so the receiver
        // knows its real constraint immediately rather than hitting a wall
        // three steps later.
        await emitHandoff(workspaceId, jobId, participant.id, wrote);
      } catch (err) {
        // A failed participant is recorded, not fatal. A broken tester must
        // not discard the coder's work.
        const reason = err instanceof Error ? err.message : "participant failed";
        logger.warn({ err, jobId, role: participant.role }, "participant failed");
        await setJobAgentStatus(workspaceId, jobId, participant.id, "failed", reason);
        await recordTransition(jobId, { subjectId: participant.id, toState: "failed", reason });
        report.steps.push({ role: participant.role, status: "failed", reason, costMicro: 0 });
      }
    }
  }

  const after = await db.query.jobs.findFirst({ where: eq(jobs.id, jobId) });
  report.spentMicro = after?.spentMicro ?? 0;

  // A step that actually failed outranks "blocked": the failure is the cause,
  // and the run being stuck is the symptom. Reporting only "blocked" would
  // send an operator looking for a dependency problem that does not exist.
  const anyFailed = report.steps.some((s) => s.status === "failed");
  if (anyFailed) {
    report.state = "failed";
    await transitionIfAllowed(workspaceId, jobId, "failed", "a participant failed");
  } else if (report.state === "completed") {
    // Finished work has to say so: a job left "running" after its last step
    // refuses a restart with 409 forever. Only when nothing is left live,
    // though — a step stranded by another attempt is not finished.
    const [unfinished] = await db
      .select({ id: jobAgents.id })
      .from(jobAgents)
      .where(and(eq(jobAgents.jobId, jobId), inArray(jobAgents.status, ["pending", "running", "blocked"])))
      .limit(1);
    if (unfinished) {
      report.state = "blocked";
    } else {
      await transitionIfAllowed(workspaceId, jobId, "completed", "all participants finished");
    }
  }

  return report;
}

/**
 * Record the transfer from a finished participant to whichever steps depend
 * on it.
 *
 * Best-effort: a handoff that fails to write must not fail the run, because
 * the work itself already completed and the blackboard already carries the
 * shared state. The handoff is a record of the transfer, not the mechanism.
 */
async function emitHandoff(
  workspaceId: string,
  jobId: string,
  fromParticipantId: string,
  wrote: BlackboardWrite[],
) {
  try {
    const { proposeHandoff } = await import("./blackboard");
    const deps = await db
      .select({
        agentId: jobDependencies.agentId,
        dependsOnAgentId: jobDependencies.dependsOnAgentId,
      })
      .from(jobDependencies)
      .where(eq(jobDependencies.jobId, jobId));

    const dependents = new Set(
      deps.filter((d) => d.dependsOnAgentId === fromParticipantId).map((d) => d.agentId),
    );
    if (dependents.size === 0) return;

    const keys = wrote.map((w) => w.key);
    const constraintNote =
      "Everything above is verified output. Use it; do not re-derive it.";

    for (const to of dependents) {
      await proposeHandoff(workspaceId, jobId, {
        fromAgentId: fromParticipantId,
        toAgentId: to,
        intent: `Continue from ${keys.join(", ") || "shared context"}.`,
        artifacts: keys,
        constraints: [constraintNote],
      });
    }
  } catch (err) {
    logger.warn({ err, jobId, fromParticipantId }, "handoff record failed");
  }
}

/**
 * Open a human decision point. Thin wrapper so the run loop does not reach
 * into the approvals module directly, and so the import stays lazy.
 */
async function raiseApproval(args: {
  workspaceId: string;
  jobId: string;
  participant: { id: string; role: string };
  summary: string;
  wrote: BlackboardWrite[];
}) {
  const { raiseApproval: raise } = await import("./approvals");
  return raise(args);
}

async function writeBlackboardRecord(
  workspaceId: string,
  jobId: string,
  writtenBy: string,
  w: BlackboardWrite,
) {
  const { writeRecord } = await import("./blackboard");
  await writeRecord(workspaceId, jobId, {
    key: w.key,
    type: w.type ?? "finding",
    writtenBy,
    payload: w.payload,
    ...(w.ttlSeconds ? { ttlSeconds: w.ttlSeconds } : {}),
  });
}

/**
 * Pre-flight permission check for a tool call inside a job.
 *
 * Rule 1 is enforced HERE, at call time, not only when permissions are
 * assigned. An agent that is talked into calling a tool it was never granted
 * is stopped here — the check does not trust the agent's own belief about
 * what it may do.
 *
 * Two gates must both pass: the participant's job permissions (attenuated
 * down the parent chain) AND the agent's own tool policy.
 */
export async function authorizeToolCall(args: {
  workspaceId: string;
  jobId: string;
  participantId: string;
  /** "<action>:<resource>" — e.g. "write:users". */
  permission: string;
  /** The concrete tool name, checked against the agent's own policy. */
  toolName?: string;
  agentId?: string | null;
}): Promise<{ allowed: boolean; reason?: string }> {
  const participant = await db.query.jobAgents.findFirst({
    where: and(eq(jobAgents.id, args.participantId), eq(jobAgents.jobId, args.jobId)),
  });
  if (!participant) {
    return { allowed: false, reason: "participant_not_found" };
  }

  const { effectivePermissions } = await import("./permissions");
  const effective = await effectivePermissions(args.jobId, args.participantId);

  // Only a PARENTLESS root is unrestricted. An empty array here is a step
  // that may use no tools, and every request from it is denied — the check
  // used to be `effective.length > 0`, which waved those steps straight
  // through to a shell.
  if (effective !== null && !effective.includes(args.permission)) {
    return {
      allowed: false,
      reason: `permission_denied:${args.permission}`,
    };
  }

  // Second gate: the agent's own tool policy still applies on top. This is
  // independent of the job permission set — a participant may hold "write:*"
  // and still be blocked from a specific tool the agent policy denies.
  if (args.agentId && args.toolName) {
    const check = await checkAgentToolPolicy(args.agentId, args.workspaceId, args.toolName);
    if (check.level === "blocked") {
      return { allowed: false, reason: `tool_policy_denied:${args.toolName}` };
    }
    if (!check.allowed && check.requiresApproval) {
      // Allowed only through an explicit human approval, which the caller
      // must obtain. Not silently permitted here.
      return {
        allowed: false,
        reason: `approval_required:${args.toolName}`,
      };
    }
  }

  return { allowed: true };
}

/** A rough per-step estimate. Deliberately generous — a cap must not be the
 *  thing that surprises a team mid-run. */
function estimateFor(p: Participant): number {
  return p.agentId ? 200_000 : 100_000; // $0.20 / $0.10
}

async function transitionIfAllowed(
  workspaceId: string,
  jobId: string,
  to: "running" | "completed" | "failed" | "blocked",
  reason: string,
) {
  try {
    const { transitionJob } = await import("./jobs");
    await transitionJob(workspaceId, jobId, to, reason);
  } catch (err) {
    // An illegal transition (e.g. already terminal) is not an orchestration
    // failure — the state is simply where it needed to be.
    logger.debug({ err, jobId, to }, "job transition skipped");
  }
}

/**
 * Convenience: build a linear pipeline (each step waits for the previous) so
 * a caller does not have to hand-write N dependency rows for the common case.
 */
export async function chain(
  workspaceId: string,
  jobId: string,
  roles: { role: string; agentId?: string | null; permissions?: string[] }[],
): Promise<void> {
  const { addDependency } = await import("./blackboard");
  const created: string[] = [];

  for (const r of roles) {
    const participant = await addJobAgent(workspaceId, jobId, {
      role: r.role,
      agentId: r.agentId ?? null,
      parentAgentId: created[0] ?? null,
      permissions: r.permissions ?? [],
    });
    if (created.length > 0) {
      await addDependency(workspaceId, jobId, participant.id, created[created.length - 1]);
    }
    created.push(participant.id);
  }
}

