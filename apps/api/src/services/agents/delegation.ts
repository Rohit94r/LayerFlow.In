import { z } from "zod";
import { registerTool, type ToolContext } from "./tools";
import { AppError } from "../../middleware/app-error";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { and, eq } from "drizzle-orm";
import { agents } from "../../db/schema/agents";
import { jobAgents } from "../../db/schema/jobs";
import { addJobAgent } from "../jobs/jobs";
import { proposeHandoff, addDependency } from "../jobs/blackboard";
import { effectivePermissions, escalations } from "../jobs/permissions";

/**
 * Delegation — one agent handing work to another.
 *
 * WHY THIS IS A TOOL AND NOT A MESSAGE
 * -----------------------------------
 * Before this, `job_handoffs` existed as a table and two HTTP endpoints, and
 * no agent could ever reach them. A multi-agent job could only be composed by
 * a human over HTTP, which makes "multi-agent" something you set up rather
 * than something the agents do.
 *
 * This is the muscle on those bones. An agent that decides the work has
 * moved past its own reach calls this, and a child participant is composed
 * under it — with the conversation already in that child's context, because
 * the parent hands over its blackboard records as `artifacts`.
 *
 * RULE 1 IS NOT NEGOTIABLE
 * ------------------------
 * A child may only ever NARROW its parent's permissions. `isNarrowed` is
 * checked before anything is written; if the model asks for a permission the
 * parent does not hold, the call is refused and nothing is created. An agent
 * cannot escalate by delegating, which is the entire reason this is safe to
 * let an LLM call it.
 *
 * THE CHILD IS NARROWED TWICE, DELIBERATELY
 * ------------------------------------------
 * The child is granted `requested ∩ parent`. The caller can therefore ask for
 * less, never for more, and the permission set that lands in the database is
 * already the narrowed one rather than being checked again later.
 *
 * HUMAN GATE
 * ----------
 * The handoff is recorded `proposed`, not applied. `respondToHandoff` is what
 * accepts it, and no orchestrator path calls that automatically. So a chain of
 * agents cannot grow without a human seeing it. This is the same posture as
 * customer-visible output: the block is structural, not a prompt.
 *
 * NOT AVAILABLE WITHOUT A JOB
 * ---------------------------
 * A run started from the agent panel is not part of a job, so there is no
 * participant to parent the child to. The tool refuses with a reason rather
 * than silently creating an orphan.
 */

const DELEGATE_INPUT = z.object({
  /** The workspace agent to hand the work to. */
  to_agent_id: z.string().min(1),
  /** What the child is being asked to do, in one or two sentences. */
  intent: z.string().min(1).max(2_000),
  /** Anything the child must not do. Passed through to the handoff record. */
  constraints: z.array(z.string().max(500)).max(20).optional(),
  /**
   * Permissions for the child. Narrowed against the caller's own, so asking
   * for more is refused rather than granted.
   */
  permissions: z.array(z.string().max(200)).max(30).optional(),
  /** The child's role in the job, e.g. "researcher" or "content_writer". */
  role: z.string().min(1).max(64).optional(),
  /** A human must accept the handoff before the child runs. Default true. */
  requires_approval: z.boolean().optional(),
});

/** Cap delegation depth so a pair of agents cannot build an unbounded chain. */
const MAX_DELEGATION_DEPTH = 3;

function ok(output: string) {
  return { ok: true, output };
}
function fail(error: string) {
  return { ok: false, output: "", error };
}

export function registerDelegationTools(): void {
  registerTool(
    "delegate_to_agent",
    "Hand a piece of work to another agent in your workspace. The child starts with YOUR permissions or fewer, never more, and a human approves the handoff before it runs. Use this when the work is outside what you can or should do yourself.",
    async (ctx: ToolContext, rawArgs: Record<string, unknown>) => {
      const parsed = DELEGATE_INPUT.safeParse(rawArgs);
      if (!parsed.success) {
        return fail(`invalid_arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const args = parsed.data;

      // ── preconditions ────────────────────────────────────────────────
      if (!ctx.jobId || !ctx.jobAgentId) {
        return fail(
          "no_job: delegation composes a participant inside a job, and this run is not part of one. Start it from a chat thread or a pipeline.",
        );
      }

      const parent = await db.query.jobAgents.findFirst({
        where: and(
          eq(jobAgents.id, ctx.jobAgentId),
          eq(jobAgents.jobId, ctx.jobId),
        ),
      });
      if (!parent) {
        return fail("parent_not_found: this run is not a participant in its job.");
      }

      // Depth guard: a chain of agents must terminate.
      let depth = 0;
      let cursor: string | null = parent.parentAgentId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        depth += 1;
        const row: { parentAgentId: string | null } | undefined =
          await db.query.jobAgents.findFirst({
            where: and(eq(jobAgents.id, cursor), eq(jobAgents.jobId, ctx.jobId)),
            columns: { parentAgentId: true },
          });
        cursor = row?.parentAgentId ?? null;
      }
      if (depth >= MAX_DELEGATION_DEPTH) {
        return fail(
          `max_depth: this branch is already ${depth} delegations deep. Do the work yourself or ask the operator.`,
        );
      }

      // ── Rule 1: the child may only NARROW ────────────────────────────
      const parentPerms = await effectivePermissions(ctx.jobId, ctx.jobAgentId);
      const requested = args.permissions ?? [];

      // null means UNRESTRICTED root. An unrestricted parent can hand down
      // anything, which is exactly what `null` documents in isNarrowed — but
      // for a root there is nothing to intersect against, so the child is
      // granted the caller's request as-is rather than an empty set.
      const parentSet = parentPerms ?? null;

      if (parentSet && requested.length > 0) {
        const grown = escalations(requested, parentSet);
        if (grown.length > 0) {
          throw new AppError(
            403,
            "permission_escalation",
            `A child agent may not hold permissions its parent lacks. Refused: ${grown.join(", ")}`,
          );
        }
      }

      // Narrow explicitly, so what lands in the DB is already the narrowed set.
      const childPerms =
        requested.length === 0
          ? [...(parentPerms ?? [])]
          : parentSet
            ? requested.filter((p) => parentSet.includes(p))
            : [...requested];

      // ── the child must exist and be in this workspace ────────────────
      const target = await db.query.agents.findFirst({
        where: and(eq(agents.id, args.to_agent_id), eq(agents.workspaceId, ctx.workspaceId)),
      });
      if (!target) {
        return fail(`unknown_agent: no agent "${args.to_agent_id}" in this workspace.`);
      }
      if (args.to_agent_id === ctx.agentId) {
        return fail("self_delegation: an agent cannot delegate to itself.");
      }
      if (target.status === "paused") {
        return fail(`agent_paused: "${target.name}" is paused. Ask the operator to resume it.`);
      }

      // ── compose the child under this participant ─────────────────────
      const child = await addJobAgent(ctx.workspaceId, ctx.jobId, {
        role: args.role ?? target.templateKey ?? "assistant",
        agentId: target.id,
        parentAgentId: parent.id,
        permissions: childPerms,
        requiresApproval: args.requires_approval ?? true,
      });

      // It runs after its parent, never concurrently with it.
      await addDependency(ctx.workspaceId, ctx.jobId, child.id, parent.id);

      // ── record the handoff, proposed not applied ─────────────────────
      // Carry the parent's blackboard across so the child inherits context
      // rather than starting cold.
      const { readAll } = await import("../jobs/blackboard");
      const parentBoard = await readAll(ctx.workspaceId, ctx.jobId);
      const artifacts = parentBoard.map((r) => r.key);

      await proposeHandoff(ctx.workspaceId, ctx.jobId, {
        fromAgentId: parent.id,
        toAgentId: child.id,
        intent: args.intent,
        artifacts,
        constraints: args.constraints ?? [],
      });

      logger.info(
        {
          jobId: ctx.jobId,
          from: parent.id,
          to: child.id,
          agentId: ctx.agentId,
          depth: depth + 1,
          permissions: childPerms.length,
        },
        "agent delegated",
      );

      return ok(
        [
          `Delegated to "${target.name}" (${child.id}).`,
          `Intent: ${args.intent}`,
          childPerms.length
            ? `Child permissions (narrowed from yours): ${childPerms.join(", ")}`
            : "Child inherited your permissions unchanged — it was scoped by what you hold.",
          artifacts.length
            ? `Handing over ${artifacts.length} blackboard record(s): ${artifacts.join(", ")}`
            : "Nothing on the blackboard to hand over yet.",
          args.requires_approval === false
            ? "Handoff recorded as proposed. A human still accepts it before the child runs."
            : "Handoff recorded as proposed and the child is gated on human approval.",
          "It will not run until the handoff is accepted.",
        ].join("\n"),
      );
    },
    "delegate",
  );
}

// Registration is an import side effect, so this must run on import.
registerDelegationTools();
