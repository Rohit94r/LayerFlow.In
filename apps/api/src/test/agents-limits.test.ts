import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Plan limit on scheduled agents (free 1, pro 2, max 5, team 5, unknown 1).
 * The plan is mocked; schedulers go to the test Redis and are removed after.
 */

const M = vi.hoisted(() => ({ enqueue: vi.fn(), plan: "free" as string }));
vi.mock("../jobs/queues", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueue: M.enqueue,
}));
vi.mock("../services/platform/access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  effectivePlan: async () => M.plan,
}));

const stopDb = await startTestDb();

describe("scheduled agent plan limit", () => {
  const agentIds: string[] = [];

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    const { closeQueues, getQueue } = await import("../jobs/queues");
    const { agentSchedulerId } = await import("../jobs/agent-schedules");
    for (const id of agentIds) await getQueue().removeJobScheduler(agentSchedulerId(id)).catch(() => undefined);
    await closeQueues();
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  beforeEach(() => {
    M.enqueue.mockReset().mockResolvedValue("job-test");
    M.plan = "free";
  });

  async function session(name: string) {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const s = await createTestSession({ name });
    const app = createApp();
    const headers = { cookie: s.cookie, "content-type": "application/json" };
    const send = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const create = async (n: string, scheduled: boolean) => {
      const res = await send("POST", "/api/agents", {
        name: n,
        systemPrompt: "You are a test agent.",
        ...(scheduled ? { scheduleCron: "0 9 * * *", scheduleTz: "UTC", schedulingEnabled: true } : {}),
      });
      const body = (await res.json()) as any;
      if (body.agent) agentIds.push(body.agent.id);
      return { res, body };
    };
    return { s, send, create };
  }

  it("free allows one scheduled agent and refuses the second with a clear code, leaving nothing behind", async () => {
    const { create, send } = await session("LimitFree");
    expect((await create("One", true)).res.status).toBe(201);
    const second = await create("Two", true);
    expect(second.res.status).toBe(403);
    expect(second.body.error.code).toBe("scheduled_agent_limit");
    expect(second.body.error.message).toMatch(/Free plan allows 1 scheduled agent/);
    const list = (await (await send("GET", "/api/agents")).json()) as any;
    expect(list.agents.map((a: any) => a.name)).toEqual(["One"]);

    // On-demand agents are not limited.
    expect((await create("Manual", false)).res.status).toBe(201);
  });

  it("enabling a schedule by PATCH, schedule route or resume is refused over the limit; freeing a slot allows it", async () => {
    const { create, send } = await session("LimitPatch");
    const first = await create("First", true);
    const manual = await create("Manual", false);
    const id = manual.body.agent.id;

    const patched = await send("PATCH", `/api/agents/${id}`, { scheduleCron: "0 9 * * *", scheduleTz: "UTC", schedulingEnabled: true });
    expect(patched.status).toBe(403);
    expect(((await patched.json()) as any).error.code).toBe("scheduled_agent_limit");
    expect((await send("POST", `/api/agents/${id}/schedule`, { cron: "0 9 * * *", timezone: "UTC" })).status).toBe(403);

    // Editing the already-scheduled agent's cron does not take a new slot.
    expect((await send("PATCH", `/api/agents/${first.body.agent.id}`, { scheduleCron: "0 10 * * *" })).status).toBe(200);

    // Pause the first: its slot frees, so the second can be scheduled; resuming the first is then refused.
    expect((await send("POST", `/api/agents/${first.body.agent.id}/pause`)).status).toBe(200);
    expect((await send("POST", `/api/agents/${id}/schedule`, { cron: "0 9 * * *", timezone: "UTC" })).status).toBe(200);
    const resumed = await send("POST", `/api/agents/${first.body.agent.id}/resume`);
    expect(resumed.status).toBe(403);
  });

  it("pro allows two, max five; an unknown plan gets one", async () => {
    M.plan = "pro";
    const pro = await session("LimitPro");
    expect((await pro.create("Pa", true)).res.status).toBe(201);
    expect((await pro.create("Pb", true)).res.status).toBe(201);
    expect((await pro.create("Pc", true)).res.status).toBe(403);

    M.plan = "max";
    const max = await session("LimitMax");
    for (const n of ["M1", "M2", "M3", "M4", "M5"]) expect((await max.create(n, true)).res.status).toBe(201);
    expect((await max.create("M6", true)).res.status).toBe(403);

    const { scheduledAgentLimitFor } = await import("../services/agents/limits");
    expect(scheduledAgentLimitFor("team")).toBe(5);
    expect(scheduledAgentLimitFor("enterprise-ish")).toBe(1);
  });

  it("two concurrent enables cannot both take the last slot", async () => {
    const { create } = await session("LimitRace");
    const results = await Promise.all([create("R1", true), create("R2", true)]);
    expect(results.map((r) => r.res.status).sort()).toEqual([201, 403]);
  });
});
