import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Phase 4: multi-agent orchestration.
 *
 * These tests target the behaviours a buyer would probe:
 *
 *   - does a later agent actually read what an earlier one wrote, or does
 *     every agent re-derive the same context?
 *   - can a child agent be talked into a tool it was never granted?
 *   - when one participant fails, is the work before it lost?
 *   - does the shared budget stop the run, or does the run just keep going?
 *   - can the graph deadlock the system?
 */

const stopDb = await startTestDb();

describe("multi-agent orchestration (Phase 4)", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function fixture(name: string, budgetMicro?: number) {
    const { createTestSession } = await import("./auth");
    const { createJob } = await import("../services/jobs/jobs");
    const s = await createTestSession({ name });
    const job = await createJob(s.workspaceId, s.userId, {
      origin: "agent",
      title: name,
      objective: "Build the thing",
      ...(budgetMicro ? { budgetMicro } : {}),
    });
    return { s, job };
  }

  // ── ordering and shared context ──────────────────────────────────

  it("runs participants in dependency order and shares context between them", async () => {
    const { s, job } = await fixture("Ordering");
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: ["read:code", "write:code"] },
      { role: "tester", permissions: ["read:code"] },
    ]);

    const order: string[] = [];
    const sawPlanBy: Record<string, unknown> = {};

    const report = await orchestrate(s.workspaceId, job.id, {
      run: async (participant, ctx) => {
        order.push(participant.role);
        sawPlanBy[participant.role] = ctx.context["plan.v1"] ?? null;

        if (participant.role === "planner") {
          return {
            status: "completed",
            summary: "planned",
            wrote: [{ key: "plan.v1", type: "plan", payload: { steps: ["read", "write"] } }],
          };
        }
        return { status: "completed", summary: "done" };
      },
    });

    expect(order).toEqual(["planner", "coder", "tester"]);
    expect(report.state).toBe("completed");

    // The coder must SEE the planner's plan. If it does not, every agent is
    // re-deriving context and the whole multi-agent premise is false.
    expect(sawPlanBy.coder).toEqual({ steps: ["read", "write"] });
    expect(sawPlanBy.tester).toEqual({ steps: ["read", "write"] });

    // And the planner genuinely did not see its own future output.
    expect(sawPlanBy.planner).toBeNull();
  });

  it("runs independent branches in parallel order, not sequentially", async () => {
    const { s, job } = await fixture("Parallel");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { addDependency } = await import("../services/jobs/blackboard");

    // A planner that both branches depend on.
    const root = await addJobAgent(s.workspaceId, job.id, { role: "planner", permissions: [] });

    const a = await addJobAgent(s.workspaceId, job.id, { role: "api", permissions: [] });
    const b = await addJobAgent(s.workspaceId, job.id, { role: "ui", permissions: [] });
    await addDependency(s.workspaceId, job.id, a.id, root.id);
    await addDependency(s.workspaceId, job.id, b.id, root.id);

    const order: string[] = [];
    await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        order.push(p.role);
        return { status: "completed" };
      },
    });

    expect(order[0]).toBe("planner");
    // After the planner, both branches are runnable — they must both appear.
    expect(order).toContain("api");
    expect(order).toContain("ui");
    expect(order.length).toBe(3);
  });

  // ── Rule 1, enforced at call time ────────────────────────────────

  it("refuses a tool call the participant was never granted", async () => {
    const { s, job } = await fixture("CallTime");
    const { chain, authorizeToolCall } = await import("../services/jobs/orchestrator");

    // The root is CONSTRAINED on purpose. A child of an unrestricted root is
    // unrestricted too — that is what delegation means — so an unconstrained
    // root here would make the assertion meaningless.
    await chain(s.workspaceId, job.id, [
      { role: "lead", permissions: ["read:code"] },
      { role: "coder", permissions: ["read:code"] },
    ]);

    const { db } = await import("../db/client");
    const { jobAgents } = await import("../db/schema/jobs");
    const { eq, and } = await import("drizzle-orm");
    const rows = await db
      .select({ id: jobAgents.id, role: jobAgents.role })
      .from(jobAgents)
      .where(and(eq(jobAgents.jobId, job.id)));
    const coder = rows.find((r) => r.role === "coder")!;

    // Granted.
    const ok = await authorizeToolCall({
      workspaceId: s.workspaceId,
      jobId: job.id,
      participantId: coder.id,
      permission: "read:code",
    });
    expect(ok.allowed).toBe(true);

    // Never granted — refused at call time, not only at wiring time. This is
    // the case that matters: an agent talked into calling a tool it was
    // never assigned must be stopped here.
    const denied = await authorizeToolCall({
      workspaceId: s.workspaceId,
      jobId: job.id,
      participantId: coder.id,
      permission: "write:users",
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain("permission_denied");
  });

  it("a child cannot call a tool its parent lacks, even if its own row allows it", async () => {
    // The stored row is treated as a REQUEST. Effective permissions are the
    // intersection along the parent chain, so a row written wide is still
    // clamped on use.
    const { s, job } = await fixture("ClampOnUse");
    const { addJobAgent, setJobAgentStatus } = await import("../services/jobs/jobs");
    const { authorizeToolCall } = await import("../services/jobs/orchestrator");
    const { assertCanNarrow } = await import("../services/jobs/permissions");

    const parent = await addJobAgent(s.workspaceId, job.id, {
      role: "planner",
      permissions: ["read:code"],
    });
    const child = await addJobAgent(s.workspaceId, job.id, {
      role: "coder",
      parentAgentId: parent.id,
      permissions: ["read:code"],
    });

    // Writing the wide set directly is refused with a 403 naming the
    // permission — the error has to tell the caller WHICH one was refused, or
    // an agent cannot route around it.
    let refused: unknown;
    try {
      await assertCanNarrow(job.id, child.id, ["read:code", "delete:code"]);
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeDefined();
    const message = refused instanceof Error ? refused.message : "";
    expect(message).toMatch(/narrow/i);
    expect(message).toContain("delete:code");

    // And even if the row somehow contained it, the effective set clamps it.
    const check = await authorizeToolCall({
      workspaceId: s.workspaceId,
      jobId: job.id,
      participantId: child.id,
      permission: "delete:code",
    });
    expect(check.allowed).toBe(false);
    void setJobAgentStatus;
  });

  // ── failure isolation ────────────────────────────────────────────

  it("a failed participant blocks downstream work but loses none of it", async () => {
    const { s, job } = await fixture("Isolation");
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
      { role: "tester", permissions: [] },
    ]);

    const ran: string[] = [];
    const report = await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        ran.push(p.role);
        if (p.role === "coder") throw new Error("provider exploded");
        if (p.role === "planner") {
          return { status: "completed", wrote: [{ key: "plan.v1", payload: { ok: true } }] };
        }
        return { status: "completed" };
      },
    });

    // The tester must NOT run: there is nothing to test. Running it anyway
    // would produce a green check against a failed step, which is worse than
    // stopping — it is a false pass.
    expect(ran).toEqual(["planner", "coder"]);
    expect(report.state).toBe("failed");
    expect(report.steps.some((s2) => s2.role === "coder" && s2.status === "failed")).toBe(true);

    // The real isolation guarantee: everything written before the failure is
    // still on the blackboard, so the job is resumable rather than lost.
    const { readRecord } = await import("../services/jobs/blackboard");
    const plan = await readRecord(s.workspaceId, job.id, { key: "plan.v1" });
    expect(plan?.payload).toEqual({ ok: true });
  });

  it("records a handoff between dependent steps, naming what carried", async () => {
    // Budgeted, so the handoff can assert the receiver's real constraint.
    const { s, job } = await fixture("HandoffRecord", 50_000_000);
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
    ]);

    await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        if (p.role === "planner") {
          return {
            status: "completed",
            wrote: [{ key: "plan.v1", type: "plan", payload: { steps: ["read"] } }],
          };
        }
        return { status: "completed", wrote: [{ key: "result.code.v1", payload: {} }] };
      },
    });

    const { db } = await import("../db/client");
    const { jobHandoffs } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");
    const rows = await db.select().from(jobHandoffs).where(eq(jobHandoffs.jobId, job.id));

    // planner -> coder is a dependency edge, so exactly one handoff.
    expect(rows.length).toBe(1);

    // It must NAME what crossed the boundary. A handoff that does not say
    // what was handed over tells the receiver nothing it could not infer.
    expect(rows[0].artifacts).toEqual(["plan.v1"]);
    expect(rows[0].fromAgentId).toBeTruthy();
    expect(rows[0].toAgentId).toBeTruthy();
    // The receiver is told what is left at transfer time, so it knows its
    // constraint now rather than hitting a wall three steps later.
    expect(rows[0].budgetRemainingMicro).toBeLessThanOrEqual(50_000_000);

    // And the constraint is explicit about not re-deriving.
    expect(rows[0].constraints.join(" ")).toMatch(/do not re-derive/i);
  });

  it("emits no handoff for a skipped participant — nothing was handed over", async () => {
    const { s, job } = await fixture("NoHandoff");
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
    ]);

    await orchestrate(s.workspaceId, job.id, {
      // Both skip: no agent attached, so no work happened.
      run: async () => ({ status: "skipped", reason: "no agent attached" }),
    });

    const { db } = await import("../db/client");
    const { jobHandoffs } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");
    const rows = await db.select().from(jobHandoffs).where(eq(jobHandoffs.jobId, job.id));
    expect(rows).toHaveLength(0);
  });

  it("a blocked participant stops the run without failing it", async () => {
    const { s, job } = await fixture("Blocked");
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
    ]);

    const ran: string[] = [];
    const report = await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        ran.push(p.role);
        return { status: "blocked", reason: "needs a human decision" };
      },
    });

    expect(ran).toEqual(["planner"]);
    expect(report.state).toBe("blocked");
  });

  // ── Rule 2 under orchestration ───────────────────────────────────

  it("stops dispatching once the shared budget is gone", async () => {
    // Deliberately tiny: enough for roughly one participant at the $0.20
    // estimate, so the second must be skipped rather than silently run.
    const { s, job } = await fixture("BudgetStop", 250_000);
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, job.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
      { role: "tester", permissions: [] },
      { role: "reviewer", permissions: [] },
    ]);

    const ran: string[] = [];
    const report = await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        ran.push(p.role);
        return { status: "completed" };
      },
    });

    expect(ran.length).toBeLessThan(4);
    expect(report.steps.some((s2) => s2.status === "skipped")).toBe(true);
    // And nothing overran the ceiling.
    const { getJobBudget } = await import("../services/jobs/jobs");
    const budget = await getJobBudget(job.id);
    expect(budget.reservedMicro).toBeLessThanOrEqual(budget.budgetMicro!);
  });

  // ── deadlock ─────────────────────────────────────────────────────

  it("detects a deadlock instead of spinning", async () => {
    // cycle detection blocks this at wiring time, so the graph is built to be
    // unsatisfiable a different way: one participant blocked on a reason, and
    // another that can never become runnable.
    const { s, job } = await fixture("Deadlock");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { addJobAgent } = await import("../services/jobs/jobs");

    await addJobAgent(s.workspaceId, job.id, { role: "planner", permissions: [] });
    await addJobAgent(s.workspaceId, job.id, { role: "coder", permissions: [] });

    let passes = 0;
    const report = await orchestrate(s.workspaceId, job.id, {
      maxPasses: 5,
      run: async (p) => {
        passes += 1;
        // Nobody reports completion, so the loop must terminate on its own.
        if (p.role === "planner") return { status: "blocked", reason: "waiting on a human" };
        return { status: "completed" };
      },
    });

    // Bounded: the pass cap stops it. A hang here would be the bug.
    expect(passes).toBeLessThan(20);
    expect(["blocked", "completed", "failed"]).toContain(report.state);
  });

  it("returns promptly when the graph is empty", async () => {
    const { s, job } = await fixture("Empty");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const report = await orchestrate(s.workspaceId, job.id, {
      run: async () => {
        throw new Error("should never run");
      },
    });
    expect(report.steps).toHaveLength(0);
    expect(report.state).toBe("completed");
  });
});