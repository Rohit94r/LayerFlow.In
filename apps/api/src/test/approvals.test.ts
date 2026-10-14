import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * PHASE 6 — human approval, and the resume it has to make possible.
 *
 * The bug that motivated this phase was not a missing feature. It was that a
 * step which asked a human a question was written to the database as
 * `skipped` — and `runnable()` only ever selects `pending`. So a job that
 * stopped for approval was not paused, it was dead: approving it changed
 * nothing and the next step could never run.
 *
 * That makes resume the property worth testing, not the approval itself. An
 * approval you cannot act on is a comment in a database.
 */

const stopDb = await startTestDb();

describe("human approval (Phase 6)", () => {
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

  async function fixture(name: string) {
    const { createTestSession } = await import("./auth");
    const { createJob } = await import("../services/jobs/jobs");
    const s = await createTestSession({ name });
    const job = await createJob(s.workspaceId, s.userId, {
      origin: "agent",
      title: name,
      objective: "Write a post about widgets",
    });
    return { s, job };
  }

  async function gatedChain(name: string) {
    const { s, job } = await fixture(name);
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { addDependency } = await import("../services/jobs/blackboard");

    const writer = await addJobAgent(s.workspaceId, job.id, {
      role: "content_writer",
      permissions: ["read:files"],
      requiresApproval: true,
    });
    const after = await addJobAgent(s.workspaceId, job.id, {
      role: "approver",
      parentAgentId: writer.id,
      permissions: [],
    });
    await addDependency(s.workspaceId, job.id, after.id, writer.id);
    return { s, job, writer, after };
  }

  async function rows(jobId: string) {
    const { db } = await import("../db/client");
    const { jobAgents } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");
    return db.select().from(jobAgents).where(eq(jobAgents.jobId, jobId));
  }

  // ═══════════════════════════════════════════════════════════
  // 1. The gate holds
  // ═══════════════════════════════════════════════════════════

  it("a gated step pauses the job instead of completing it", async () => {
    const { s, job, writer } = await gatedChain("GateHolds");
    const { orchestrate } = await import("../services/jobs/orchestrator");

    const report = await orchestrate(s.workspaceId, job.id, {
      run: async () => ({
        status: "completed",
        summary: "drafted",
        wrote: [{ key: "content.draft.v1", type: "artifact", payload: { draft: "hello" } }],
      }),
    });

    expect(report.state).toBe("blocked");

    // The step is `blocked`, NOT `completed` — completed would let the next
    // step run on output nobody has seen.
    const [w] = (await rows(job.id)).filter((r) => r.id === writer.id);
    expect(w.status).toBe("blocked");
    expect(w.blockedReason).toBeTruthy();
  });

  it("a downstream step does NOT run while the gate is closed", async () => {
    const { s, job, after } = await gatedChain("DownstreamHeld");
    const { orchestrate } = await import("../services/jobs/orchestrator");

    const ran: string[] = [];
    await orchestrate(s.workspaceId, job.id, {
      run: async (p) => {
        ran.push(p.role);
        return { status: "completed" };
      },
    });

    // The approver must not have run. If it had, a model would be grading a
    // draft that no human has agreed to exist.
    expect(ran).toEqual(["content_writer"]);

    const [a] = (await rows(job.id)).filter((r) => r.id === after.id);
    expect(a.status).toBe("pending");
  });

  it("the draft is on the board before anyone is asked to judge it", async () => {
    const { s, job } = await gatedChain("OutputFirst");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals } = await import("../services/jobs/approvals");

    await orchestrate(s.workspaceId, job.id, {
      run: async () => ({
        status: "completed",
        summary: "drafted",
        wrote: [{ key: "content.draft.v1", type: "artifact", payload: { draft: "the words" } }],
      }),
    });

    const [approval] = await listApprovals(s.workspaceId, job.id);
    expect(approval.status).toBe("pending");
    // An approver shown a LABEL rather than the output cannot do their job.
    expect(approval.body).toContain("the words");
    expect(approval.detail.blackboardKeys).toContain("content.draft.v1");
  });

  // ═══════════════════════════════════════════════════════════
  // 2. The resume — the reason this phase exists
  // ═══════════════════════════════════════════════════════════

  it("approving completes the step and releases the downstream work", async () => {
    const { s, job, writer } = await gatedChain("Resume");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals, decideApproval } = await import("../services/jobs/approvals");

    await orchestrate(s.workspaceId, job.id, {
      run: async () => ({
        status: "completed",
        wrote: [{ key: "content.draft.v1", payload: {} }],
      }),
    });

    const [pending] = await listApprovals(s.workspaceId, job.id, "pending");
    await decideApproval({
      workspaceId: s.workspaceId,
      jobId: job.id,
      approvalId: pending.id,
      userId: s.userId,
      decision: "approved",
    });

    // COMPLETED, not pending. The step already did its work and wrote its
    // output before the gate opened. Sending it back to pending re-runs it,
    // which produces a draft nobody has seen, opens the gate again, and loops
    // forever. Completing it releases the work already done.
    const [w] = (await rows(job.id)).filter((r) => r.id === writer.id);
    expect(w.status).toBe("completed");
    expect(w.blockedReason).toBeNull();
  });

  it("the whole pipeline completes across the approval boundary", async () => {
    const { s, job } = await gatedChain("EndToEnd");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals, decideApproval } = await import("../services/jobs/approvals");

    // Pass 1: the writer runs, then blocks on the gate.
    const first = await orchestrate(s.workspaceId, job.id, {
      run: async (p) =>
        p.role === "content_writer"
          ? { status: "completed", wrote: [{ key: "content.draft.v1", payload: { d: 1 } }] }
          : { status: "completed" },
    });
    expect(first.state).toBe("blocked");

    // A person answers.
    const [pending] = await listApprovals(s.workspaceId, job.id, "pending");
    await decideApproval({
      workspaceId: s.workspaceId,
      jobId: job.id,
      approvalId: pending.id,
      userId: s.userId,
      decision: "approved",
    });

    // Pass 2: the job finishes. Only the remaining step runs — the writer is
    // NOT re-executed, which is the whole reason approval marks it completed
    // rather than pending. Re-running it would mint a fresh draft nobody has
    // approved and re-open the gate.
    const second = await orchestrate(s.workspaceId, job.id, {
      run: async (p) => ({ status: "completed", summary: `ran ${p.role}` }),
    });
    expect(second.state).toBe("completed");
    expect(second.steps.map((x) => x.role)).toEqual(["approver"]);

    // Both steps end up completed in the database, across the pause.
    const final = await rows(job.id);
    expect(final.every((r) => r.status === "completed")).toBe(true);
  });

  it("rejecting marks the step failed rather than leaving it waiting", async () => {
    const { s, job, writer } = await gatedChain("Reject");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals, decideApproval } = await import("../services/jobs/approvals");

    await orchestrate(s.workspaceId, job.id, {
      run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
    });

    const [pending] = await listApprovals(s.workspaceId, job.id, "pending");
    await decideApproval({
      workspaceId: s.workspaceId,
      jobId: job.id,
      approvalId: pending.id,
      userId: s.userId,
      decision: "rejected",
      note: "The claim about delivery times is not in the source.",
    });

    // `failed`, not `pending` — the output was thrown out. Leaving it pending
    // would re-run the writer and quietly produce a second draft.
    const [w] = (await rows(job.id)).filter((r) => r.id === writer.id);
    expect(w.status).toBe("failed");
    expect(w.blockedReason).toContain("delivery times");
  });

  it("refuses a rejection with no reason", async () => {
    const { s, job } = await gatedChain("NoReason");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals, decideApproval } = await import("../services/jobs/approvals");

    await orchestrate(s.workspaceId, job.id, {
      run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
    });

    const [pending] = await listApprovals(s.workspaceId, job.id, "pending");
    // A rejection with no reason tells the writer nothing about what to fix.
    await expect(
      decideApproval({
        workspaceId: s.workspaceId,
        jobId: job.id,
        approvalId: pending.id,
        userId: s.userId,
        decision: "rejected",
      }),
    ).rejects.toThrow(/why you are rejecting/i);
  });

  // ═══════════════════════════════════════════════════════════
  // 3. Concurrency — the part that quietly ships twice
  // ═══════════════════════════════════════════════════════════

  it("records exactly one decision when two people click at once", async () => {
    const { s, job } = await gatedChain("DoubleClick");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals, decideApproval } = await import("../services/jobs/approvals");

    await orchestrate(s.workspaceId, job.id, {
      run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
    });

    const [pending] = await listApprovals(s.workspaceId, job.id, "pending");

    const results = await Promise.allSettled([
      decideApproval({
        workspaceId: s.workspaceId,
        jobId: job.id,
        approvalId: pending.id,
        userId: s.userId,
        decision: "approved",
      }),
      decideApproval({
        workspaceId: s.workspaceId,
        jobId: job.id,
        approvalId: pending.id,
        userId: s.userId,
        decision: "rejected",
        note: "changed my mind",
      }),
    ]);

    // Exactly one wins. Without the compare-and-set the second write
    // overwrites the first and a rejected draft ships anyway.
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);

    const all = await listApprovals(s.workspaceId, job.id);
    expect(all).toHaveLength(1);
    expect(all[0].status).not.toBe("pending");
  });

  it("opens only ONE approval per step, however many times the run happens", async () => {
    const { s, job } = await gatedChain("OneApproval");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { listApprovals } = await import("../services/jobs/approvals");

    // Re-entering the gate is a normal thing for a retry to do.
    for (let i = 0; i < 3; i++) {
      await orchestrate(s.workspaceId, job.id, {
        run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
      });
    }

    const approvals = await listApprovals(s.workspaceId, job.id);
    // Two open rows would mean two reviewers can clear the same draft and two
    // things get shipped from it.
    expect(approvals).toHaveLength(1);
  });

  it("keeps approvals tenant-isolated", async () => {
    const a = await gatedChain("TenantA");
    const { createTestSession } = await import("./auth");
    const b = await createTestSession({ name: "TenantB" });

    const { orchestrate } = await import("../services/jobs/orchestrator");
    await orchestrate(a.s.workspaceId, a.job.id, {
      run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
    });

    const { listApprovals } = await import("../services/jobs/approvals");
    // Same job id, different workspace — must see nothing.
    expect(await listApprovals(b.workspaceId, a.job.id)).toEqual([]);
    expect((await listApprovals(a.s.workspaceId, a.job.id)).length).toBe(1);
  });

  it("blocks rather than deadlocks when a step is waiting on a person", async () => {
    const { s, job } = await gatedChain("NotDeadlock");
    const { orchestrate } = await import("../services/jobs/orchestrator");

    const report = await orchestrate(s.workspaceId, job.id, {
      run: async () => ({ status: "completed", wrote: [{ key: "k", payload: {} }] }),
    });

    // The distinction matters operationally: "deadlock" sends someone hunting
    // a dependency bug that does not exist. "blocked" says a person is needed.
    expect(report.deadlock).toBeUndefined();
    expect(report.state).toBe("blocked");
  });

  it("the blueprint carries its approval requirement onto the participant row", async () => {
    const { s, job } = await fixture("BlueprintFlag");
    const { findBlueprint, applyBlueprint } = await import("../services/business/blueprints");

    await applyBlueprint(s.workspaceId, job.id, findBlueprint("competitor-audit")!);

    const list = await rows(job.id);
    const writer = list.find((r) => r.role === "content_writer")!;
    const analyst = list.find((r) => r.role === "analyst")!;

    // Persisted on the row, not read back from the blueprint at run time —
    // a job that outlives its definition must not lose its gate.
    expect(writer.requiresApproval).toBe(true);
    expect(analyst.requiresApproval).toBe(false);
  });
});