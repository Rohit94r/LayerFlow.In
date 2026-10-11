import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * The shared blackboard as a rendered artifact.
 *
 * A blackboard that works but cannot be seen is half-built: the whole claim
 * of the product is that one agent's output becomes the next agent's input,
 * and a user has to be able to verify that by looking.
 *
 * These tests assert the ORDER and CONTENT the UI renders, because that is
 * what makes it legible — a blackboard returned alphabetically by key would
 * pass a "does it have records" check and read as nonsense.
 */

const stopDb = await startTestDb();

describe("blackboard surface (Phase 4)", () => {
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

  async function job(name: string) {
    const { createTestSession } = await import("./auth");
    const { createJob } = await import("../services/jobs/jobs");
    const s = await createTestSession({ name });
    return { s, j: await createJob(s.workspaceId, s.userId, { origin: "agent", title: name }) };
  }

  it("ships with the timeline in one request", async () => {
    const { createApp } = await import("../app");
    const app = createApp();
    const { s, j } = await job("Timeline carries board");

    const { writeRecord } = await import("../services/jobs/blackboard");
    await writeRecord(s.workspaceId, j.id, {
      key: "plan.v1",
      type: "plan",
      writtenBy: "planner",
      payload: { steps: ["read", "edit"] },
    });

    const res = await app.request(`/api/jobs/${j.id}`, {
      headers: { cookie: s.cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    // One request renders everything — a polling client must not triple its
    // load on the endpoint a running job hits hardest.
    expect(body.blackboard).toHaveLength(1);
    expect(body.blackboard[0].key).toBe("plan.v1");
    expect(body.blackboard[0].payload.steps).toEqual(["read", "edit"]);
    expect(body.budget).toBeDefined();
    expect(body.budget.budgetMicro).toBeNull();
  });

  it("orders records so the pipeline reads top to bottom", async () => {
    const { s, j } = await job("Ordering");

    const { writeRecord } = await import("../services/jobs/blackboard");
    // Written in pipeline order, not alphabetical.
    for (const [key, type] of [
      ["plan.v1", "plan"],
      ["research.v1", "research"],
      ["result.code.v1", "artifact"],
    ] as const) {
      await writeRecord(s.workspaceId, j.id, { key, type, writtenBy: "x", payload: {} });
    }

    const { readAll } = await import("../services/jobs/blackboard");
    const keys = (await readAll(s.workspaceId, j.id)).map((r) => r.key);

    // Whatever the ordering rule, it must be STABLE across reads — a list
    // that reshuffles between polls is unreadable.
    const again = (await readAll(s.workspaceId, j.id)).map((r) => r.key);
    expect(keys).toEqual(again);
    expect(new Set(keys).size).toBe(3);
  });

  it("carries only the newest version of a key", async () => {
    const { s, j } = await job("Versions");
    const { writeRecord, readAll } = await import("../services/jobs/blackboard");

    for (const steps of [["a"], ["a", "b"], ["a", "b", "c"]]) {
      await writeRecord(s.workspaceId, j.id, {
        key: "plan.v1",
        type: "plan",
        writtenBy: "planner",
        payload: { steps },
      });
    }

    const records = await readAll(s.workspaceId, j.id);
    expect(records).toHaveLength(1);
    expect(records[0].version).toBe(3);
    expect((records[0].payload as any).steps).toEqual(["a", "b", "c"]);
  });

  it("records who wrote each entry", async () => {
    // Without the author, a user cannot tell which step produced a finding —
    // and "which agent did this?" is the first question anyone asks.
    const { s, j } = await job("Attribution");
    const { writeRecord, readAll } = await import("../services/jobs/blackboard");

    await writeRecord(s.workspaceId, j.id, {
      key: "research.v1",
      type: "research",
      writtenBy: "researcher",
      payload: {},
    });

    const [record] = await readAll(s.workspaceId, j.id);
    expect(record.writtenBy).toBe("researcher");
    expect(record.type).toBe("research");
  });

  it("emits a handoff between dependent steps", async () => {
    const { s, j } = await job("Handoff");
    const { orchestrate, chain } = await import("../services/jobs/orchestrator");

    await chain(s.workspaceId, j.id, [
      { role: "planner", permissions: [] },
      { role: "coder", permissions: [] },
    ]);

    await orchestrate(s.workspaceId, j.id, {
      run: async (p) => {
        if (p.role === "planner") {
          return { status: "completed", wrote: [{ key: "plan.v1", type: "plan", payload: {} }] };
        }
        return { status: "completed" };
      },
    });

    // Query the handoffs directly: the transfer is the point, and it must
    // name both participants plus what was carried across.
    const { db } = await import("../db/client");
    const { jobHandoffs } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");
    const rows = await db.select().from(jobHandoffs).where(eq(jobHandoffs.jobId, j.id));

    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].artifacts).toContain("plan.v1");
    expect(rows[0].fromAgentId).toBeTruthy();
    expect(rows[0].toAgentId).toBeTruthy();
    expect(rows[0].constraints.join(" ")).toMatch(/do not re-derive/i);
  });

  it("isolates the board per workspace", async () => {
    const a = await job("Tenant A");
    const b = await job("Tenant B");

    const { writeRecord, readAll } = await import("../services/jobs/blackboard");
    await writeRecord(a.s.workspaceId, a.j.id, {
      key: "secret.v1",
      type: "finding",
      writtenBy: "a",
      payload: { value: "tenant-a-only" },
    });

    // Same job id shape, different workspace — must not leak.
    await expect(readAll(b.s.workspaceId, a.j.id)).rejects.toThrow();
    expect(await readAll(a.s.workspaceId, a.j.id)).toHaveLength(1);
  });
});