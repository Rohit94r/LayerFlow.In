import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Phase 2 wiring: does cost actually land on the job?
 *
 * The schema and endpoints can be perfect while nothing calls them. These
 * tests go through the real settle path — the single chokepoint every model
 * call in the product funnels through — and assert the money ends up on the
 * job and the participant, not just the workspace total.
 */

const stopDb = await startTestDb();

describe("job wiring — cost attribution (Phase 2)", () => {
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

  async function job(workspaceId: string, budgetMicro?: number) {
    const { createJob } = await import("../services/jobs/jobs");
    return createJob(workspaceId, "user_test_wiring", {
      origin: "chat",
      title: "Wiring",
      ...(budgetMicro ? { budgetMicro } : {}),
    });
  }

  it("settles cost onto the job and the participant", async () => {
    const { createTestSession } = await import("./auth");
    const s = await createTestSession({ name: "Wiring A" });

    const { reserveJobBudget } = await import("../services/jobs/jobs");
    const { addJobAgent } = await import("../services/jobs/jobs");

    const j = await job(s.workspaceId, 50_000_000);
    const participant = await addJobAgent(s.workspaceId, j.id, {
      role: "coder",
      permissions: [],
    });

    // Claim, then settle as the gateway would.
    await reserveJobBudget(j.id, 1_000_000);
    const { settleBudget, releaseBudget } = await import("../services/budgets/enforce");
    const reservation = await (
      await import("../services/budgets/enforce")
    ).reserveBudget({
      workspaceId: s.workspaceId,
      estimateMicro: 1_000_000,
    });

    await settleBudget({
      reservationId: reservation.reservationId,
      actualMicro: 250_000,
      provider: "openai",
      model: "gpt-4o-mini",
      source: "gateway",
      inputTokens: 1000,
      outputTokens: 500,
      jobId: j.id,
      jobAgentId: participant.id,
    });

    // Job-level accounting reflects the settled amount.
    const svc = await import("../services/jobs/jobs");
    const budget = await svc.getJobBudget(j.id);
    expect(budget.spentMicro).toBe(250_000);
    expect(budget.reservedMicro).toBe(1_000_000);

    // Participant-level: the whole point of "which agent is expensive?".
    const { db } = await import("../db/client");
    const { jobAgents } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");
    const rows = await db
      .select({ cost: jobAgents.costMicro })
      .from(jobAgents)
      .where(eq(jobAgents.id, participant.id));
    expect(rows[0].cost).toBe(250_000);

    await releaseBudget({
      reservationId: reservation.reservationId,
      jobId: j.id,
      jobReservedMicro: reservation.jobReservedMicro ?? 0,
    });
  });

  it("attributes the ledger row to the job, so cost is queryable per job", async () => {
    const { createTestSession } = await import("./auth");
    const s = await createTestSession({ name: "Wiring B" });
    const j = await job(s.workspaceId);

    const { reserveBudget, settleBudget } = await import("../services/budgets/enforce");
    const reservation = await reserveBudget({
      workspaceId: s.workspaceId,
      estimateMicro: 500_000,
      jobId: j.id,
    });

    // The reservation itself claims from the job pool — that is Rule 2.
    expect(reservation.jobId).toBe(j.id);
    expect(reservation.jobReservedMicro).toBe(500_000);

    await settleBudget({
      reservationId: reservation.reservationId,
      actualMicro: 120_000,
      provider: "openai",
      model: "gpt-4o-mini",
      source: "gateway",
      jobId: j.id,
    });

    const { db } = await import("../db/client");
    const { usageLedger } = await import("../db/schema/cost");
    const { eq } = await import("drizzle-orm");
    const rows = await db
      .select({ jobId: usageLedger.jobId, cost: usageLedger.costMicro })
      .from(usageLedger)
      .where(eq(usageLedger.jobId, j.id));

    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].jobId).toBe(j.id);
    expect(rows[0].cost).toBe(120_000);
  });

  it("refuses a reserve against an exhausted job pool and leaves the workspace cap alone", async () => {
    const { createTestSession } = await import("./auth");
    const s = await createTestSession({ name: "Wiring C" });
    const j = await job(s.workspaceId, 100_000); // $0.10 — deliberately tiny

    const { reserveBudget } = await import("../services/budgets/enforce");
    const { getJobBudget } = await import("../services/jobs/jobs");

    // First claim takes the whole job budget.
    const first = await reserveBudget({
      workspaceId: s.workspaceId,
      estimateMicro: 100_000,
      jobId: j.id,
    });
    expect(first.jobReservedMicro).toBe(100_000);

    // Second claim has no room. The job pool refuses even though the
    // workspace cap is untouched.
    await expect(
      reserveBudget({
        workspaceId: s.workspaceId,
        estimateMicro: 100_000,
        jobId: j.id,
      }),
    ).rejects.toThrow();

    const budget = await getJobBudget(j.id);
    expect(budget.reservedMicro).toBe(100_000);
    expect(budget.remainingMicro).toBe(0);
  });

  it("exposes the chat session's job id so the client can dispatch into it", async () => {
    // Without jobId on the session DTO the web client cannot tell which
    // timeline to join, so every agent run opened a parallel job — the exact
    // fragmentation Phase 2 exists to remove.
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const app = createApp();
    const s = await createTestSession({ name: "Wiring DTO" });

    const created = await app.request("/api/chat", {
      method: "POST",
      headers: { cookie: s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Dispatchable thread" }),
    });
    expect(created.status).toBe(201);

    const body = (await created.json()) as any;
    expect(body.session.jobId).toBeTruthy();

    // And that job really exists and is claimable by the terminal.
    const { getJob } = await import("../services/jobs/jobs");
    const linked = await getJob(s.workspaceId, body.session.jobId);
    expect(linked.title).toBe("Dispatchable thread");
  });

  it("a chat session is created with a job attached", async () => {
    const { createTestSession } = await import("./auth");
    const s = await createTestSession({ name: "Wiring D" });

    const { createChatSession } = await import("../services/chat/store");
    const sess = await createChatSession({
      workspaceId: s.workspaceId,
      userId: s.userId,
      title: "Browser thread",
      source: "new",
    });

    // The thread IS a job — that is what lets the terminal continue it.
    expect(sess.jobId).toBeTruthy();

    const { getJob } = await import("../services/jobs/jobs");
    const linked = await getJob(s.workspaceId, sess.jobId!);
    expect(linked.title).toBe("Browser thread");
    expect(linked.origin).toBe("chat");
  });

  it("an agent run is created with a job and a participant", async () => {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const app = createApp();
    const s = await createTestSession({ name: "Wiring E" });
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Coder", role: "implement", systemPrompt: "Write code." }),
    });
    expect(created.status).toBe(201);
    const agentId = ((await created.json()) as any).agent.id;

    const run = await app.request(`/api/agents/${agentId}/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "Refactor the auth middleware" }),
    });
    expect(run.status).toBe(202);
    const runBody = (await run.json()) as any;

    // An unattended scheduled run still gets a job — otherwise a background
    // agent is unattributable, which is exactly when it matters most.
    expect(runBody.run.jobId).toBeTruthy();
    expect(runBody.run.jobAgentId).toBeTruthy();

    const { getJob } = await import("../services/jobs/jobs");
    const linked = await getJob(s.workspaceId, runBody.run.jobId);
    expect(linked.origin).toBe("agent");
    expect(linked.objective).toBe("Refactor the auth middleware");
  });

  it("an agent run joins an existing job when the caller supplies one", async () => {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const app = createApp();
    const s = await createTestSession({ name: "Wiring F" });
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const j = await job(s.workspaceId);

    const created = await app.request("/api/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Tester", role: "test", systemPrompt: "Test things." }),
    });
    const agentId = ((await created.json()) as any).agent.id;

    const run = await app.request(`/api/agents/${agentId}/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "Add coverage", jobId: j.id }),
    });
    expect(run.status).toBe(202);
    expect(((await run.json()) as any).run.jobId).toBe(j.id);
  });
});