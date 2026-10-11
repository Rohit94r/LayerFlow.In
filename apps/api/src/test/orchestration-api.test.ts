import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Orchestration over HTTP, driven against real agents.
 *
 * `live: false` makes the adapter return a stub result without calling a
 * provider, so this exercises the whole control plane — routes, graph
 * composition, the worker processor, Rule 1, Rule 2 — with no model spend.
 *
 * The point is to prove the wiring exists, not the model quality. A control
 * plane that silently does nothing is the failure mode worth guarding: every
 * test would pass and no agent would ever run.
 */

const stopDb = await startTestDb();

describe("orchestration control plane (Phase 4)", () => {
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

  async function harness(name: string, budgetMicro?: number) {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const { createJob } = await import("../services/jobs/jobs");
    const s = await createTestSession({ name });
    const app = createApp();
    const job = await createJob(s.workspaceId, s.userId, {
      origin: "agent",
      title: name,
      objective: "Ship the feature",
      ...(budgetMicro ? { budgetMicro } : {}),
    });
    return { app, s, job, headers: { cookie: s.cookie, "content-type": "application/json" } };
  }

  it("composes a graph, then runs it end to end", async () => {
    const { app, s, job, headers } = await harness("ControlPlane");

    // Two real agents so participants have something to dispatch.
    const a = await app.request("/api/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Planner",
        role: "implement",
        systemPrompt: "Plan the work.",
      }),
    });
    const plannerId = ((await a.json()) as any).agent.id;

    const b = await app.request("/api/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Coder",
        role: "implement",
        systemPrompt: "Implement it.",
      }),
    });
    const coderId = ((await b.json()) as any).agent.id;

    // Compose.
    const steps = await app.request(`/api/jobs/${job.id}/steps`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        steps: [
          { role: "planner", agentId: plannerId, permissions: ["read:files"] },
          { role: "coder", agentId: coderId, permissions: ["read:files"], afterPrevious: true },
        ],
      }),
    });
    expect(steps.status).toBe(201);
    expect(((await steps.json()) as any).steps).toBe(2);

    // Refuses a second composition — a mid-flight participant would never
    // dispatch because the pass counter has moved on.
    const again = await app.request(`/api/jobs/${job.id}/steps`, {
      method: "POST",
      headers,
      body: JSON.stringify({ steps: [{ role: "extra" }] }),
    });
    expect(again.status).toBe(409);

    // Run inline so the assertion does not need a worker.
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { agentRunner } = await import("../services/jobs/agent-adapter");
    const report = await orchestrate(s.workspaceId, job.id, {
      run: agentRunner({ workspaceId: s.workspaceId, live: false }),
    });

    expect(report.state).toBe("completed");
    expect(report.steps.map((st) => st.role)).toEqual(["planner", "coder"]);

    // Both participants wrote to the blackboard, in order.
    const board = await app.request(`/api/jobs/${job.id}/blackboard`, {
      headers: { cookie: s.cookie },
    });
    const keys = ((await board.json()) as any).records.map((r: any) => r.key);
    expect(keys).toContain("plan.v1");
    expect(keys).toContain("result.code.v1");
  });

  it("refuses an agent from another workspace at compose time", async () => {
    const { app, s, job, headers } = await harness("CrossTenant");

    const other = await import("./auth").then((m) => m.createTestSession({ name: "Other" }));
    const foreign = await app.request("/api/agents", {
      method: "POST",
      headers: { cookie: other.cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Foreign",
        role: "implement",
        systemPrompt: "An agent belonging to a different workspace.",
      }),
    });
    const foreignId = ((await foreign.json()) as any).agent.id;

    const steps = await app.request(`/api/jobs/${job.id}/steps`, {
      method: "POST",
      headers,
      body: JSON.stringify({ steps: [{ role: "coder", agentId: foreignId }] }),
    });

    // Fails loudly at compose time rather than producing a participant that
    // is skipped at run time with no explanation.
    expect(steps.status).toBe(400);
    expect(((await steps.json()) as any).error.code).toBe("unknown_agent");
    void s;
  });

  it("reports progress through the status endpoint", async () => {
    const { app, s, job, headers } = await harness("Status", 50_000_000);

    await app.request(`/api/jobs/${job.id}/steps`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        steps: [
          { role: "planner", agentId: null, permissions: [] },
          { role: "coder", agentId: null, permissions: [] },
        ],
      }),
    });

    const status = await app.request(`/api/jobs/${job.id}/status`, {
      headers: { cookie: s.cookie },
    });
    expect(status.status).toBe(200);
    const body = (await status.json()) as any;

    expect(body.state).toBe("open");
    expect(body.budgetMicro).toBe(50_000_000);
    expect(body.participants).toHaveLength(2);
    expect(body.participants.map((p: any) => p.role)).toEqual(["planner", "coder"]);
  });

  it("requires auth on every orchestration route", async () => {
    const { app, job } = await harness("Auth");
    for (const path of [
      `/api/jobs/${job.id}/steps`,
      `/api/jobs/${job.id}/start`,
      `/api/jobs/${job.id}/status`,
    ]) {
      const res = await app.request(path, { method: "POST" });
      expect(res.status).toBe(401);
    }
  });

  it("the worker processor is registered for the orchestrate job", async () => {
    // If this is missing, /start enqueues into the void and the job sits
    // "running" forever. Worth asserting explicitly.
    const { processors } = await import("../jobs/processors");
    expect(processors.orchestrate).toBeTypeOf("function");
  });
});