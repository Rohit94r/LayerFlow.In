import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { apiHarness, blankProviderKeys, type Caller, type Json } from "./helpers/api";

/**
 * V1 task API: web Plan mode → offer → `lf` accept → events. Auth (cookie vs
 * lf_live_ key), cross-tenant refusal, idempotency, the state machine,
 * optimistic concurrency and per-project ordered cursors.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("task API", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  const h = apiHarness(() => app);
  let A: Caller;
  let B: Caller;
  let project: Json;

  async function enroll(caller: Caller, deviceId: string) {
    const res = await h.call("POST", "/api/v1/sync/handshake", { key: caller.key }, { device_id: deviceId, last_watermark: 0 });
    expect(res.status).toBe(200);
  }

  async function newTask(body: Record<string, unknown> = {}) {
    const res = await h.call(
      "POST",
      `/api/projects/${project.id}/tasks`,
      { cookie: A.cookie },
      {
        title: "Add rate limiting",
        requirements: "Limit /api/login to 5/min per IP",
        proposedFiles: [{ path: "src/middleware/rate-limit.ts", reason: "new limiter" }],
        acceptanceTests: ["pnpm test rate-limit"],
        baseBranch: "main",
        ...body,
      },
    );
    expect(res.status).toBe(201);
    return res.json.task as Json;
  }

  let keySeq = 0;
  const key = () => `idem-${Date.now()}-${++keySeq}`;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await h.newCaller("Alice");
    B = await h.newCaller("Bob");
    project = await h.quickProject(A, "Gateway");
    await enroll(A, "dev_alice_mac");
    await enroll(B, "dev_bob_pc");
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  it("requires auth, creates only with a session and refuses other workspaces", async () => {
    expect((await h.call("GET", "/api/tasks/offers", {})).status).toBe(401);
    expect((await h.call("POST", `/api/projects/${project.id}/tasks`, {}, { title: "x" })).status).toBe(401);
    // A key cannot create (session only).
    expect((await h.call("POST", `/api/projects/${project.id}/tasks`, { key: A.key }, { title: "x" })).status).toBe(401);
    // Bob cannot create in Alice's project.
    expect((await h.call("POST", `/api/projects/${project.id}/tasks`, { cookie: B.cookie }, { title: "x" })).status).toBe(404);
    expect((await h.call("POST", `/api/projects/${project.id}/tasks`, { cookie: A.cookie }, { title: "" })).status).toBe(400);

    const task = await newTask();
    expect(task).toMatchObject({ status: "draft", version: 1, projectId: project.id, deviceId: null });
    expect(task.proposedFiles).toEqual([{ path: "src/middleware/rate-limit.ts", reason: "new limiter" }]);

    for (const auth of [{ key: B.key }, { cookie: B.cookie }]) {
      expect((await h.call("GET", `/api/tasks/${task.id}`, auth)).status).toBe(404);
      expect((await h.call("GET", `/api/tasks/${task.id}/events`, auth)).status).toBe(404);
      expect((await h.call("POST", `/api/tasks/${task.id}/cancel`, auth, {})).status).toBe(404);
      expect((await h.call("GET", `/api/projects/${project.id}/tasks`, auth)).status).toBe(404);
    }
    expect((await h.call("GET", `/api/tasks/${task.id}`, { key: A.key })).json.task.id).toBe(task.id);
    const listed = await h.call("GET", `/api/projects/${project.id}/tasks`, { key: A.key });
    expect(listed.json.tasks.map((t: Json) => t.id)).toContain(task.id);
    // Offering is a user action.
    expect((await h.call("POST", `/api/tasks/${task.id}/offer`, { key: A.key }, {})).status).toBe(401);
  });

  it("offers, lists offers for the key's workspace only, accepts once (409 on the second)", async () => {
    const task = await newTask({ title: "Offer me" });
    // Draft tasks are not offers; accept needs an offered task.
    expect((await h.call("GET", `/api/tasks/offers?projectId=${project.id}`, { key: A.key })).json.tasks.map((t: Json) => t.id)).not.toContain(task.id);

    const offered = await h.call("POST", `/api/tasks/${task.id}/offer`, { cookie: A.cookie }, { expectedVersion: 1 });
    expect(offered.status).toBe(200);
    expect(offered.json.task).toMatchObject({ status: "offered", version: 2 });
    // Offering twice is not a valid transition.
    expect((await h.call("POST", `/api/tasks/${task.id}/offer`, { cookie: A.cookie }, {})).status).toBe(409);

    const offers = await h.call("GET", `/api/tasks/offers?projectId=${project.id}`, { key: A.key });
    expect(offers.json.tasks.map((t: Json) => t.id)).toContain(task.id);
    expect((await h.call("GET", "/api/tasks/offers", { key: B.key })).json.tasks).toEqual([]);
    expect((await h.call("GET", `/api/tasks/offers?projectId=${project.id}`, { key: B.key })).status).toBe(404);

    // Accept rules: key only, enrolled device, current version.
    expect((await h.call("POST", `/api/tasks/${task.id}/accept`, { cookie: A.cookie }, { deviceId: "dev_alice_mac", expectedVersion: 2 })).status).toBe(403);
    expect((await h.call("POST", `/api/tasks/${task.id}/accept`, { key: B.key }, { deviceId: "dev_bob_pc", expectedVersion: 2 })).status).toBe(404);
    const unknownDevice = await h.call("POST", `/api/tasks/${task.id}/accept`, { key: A.key }, { deviceId: "dev_stranger", expectedVersion: 2 });
    expect(unknownDevice.status).toBe(403);
    expect(unknownDevice.json.error.code).toBe("device_not_enrolled");
    expect((await h.call("POST", `/api/tasks/${task.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: 1 })).status).toBe(409);

    const accepted = await h.call("POST", `/api/tasks/${task.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: 2 });
    expect(accepted.status).toBe(200);
    expect(accepted.json.task).toMatchObject({ status: "accepted", version: 3, deviceId: "dev_alice_mac" });

    const again = await h.call("POST", `/api/tasks/${task.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: 3 });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("already_accepted");
    expect((await h.call("GET", "/api/tasks/offers", { key: A.key })).json.tasks.map((t: Json) => t.id)).not.toContain(task.id);
  });

  it("accepts concurrently exactly once", async () => {
    const task = await newTask({ title: "Race", offer: true });
    expect(task.status).toBe("offered");
    // Driven at the service level: the in-memory PGlite test server runs
    // transactions against each other but cannot interleave plain queries
    // from several connections, which concurrent HTTP requests would need.
    const { acceptTask } = await import("../services/tasks/tasks");
    const { AppError } = await import("../middleware/app-error");
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        acceptTask({ workspaceId: A.workspaceId }, task.id, { deviceId: "dev_alice_mac", expectedVersion: task.version }).then(
          (t) => `ok ${t.status}`,
          (err: unknown) => (err instanceof AppError ? `${err.status} ${err.code}` : `error ${String(err)}`),
        ),
      ),
    );
    expect(results.filter((r) => r.startsWith("ok"))).toEqual(["ok accepted"]);
    expect(results.filter((r) => r.startsWith("409"))).toHaveLength(3);
  });

  it("appends events idempotently, enforces the device and the state machine, rolls results up", async () => {
    const task = await newTask({ title: "Events", offer: true });
    const acc = await h.call("POST", `/api/tasks/${task.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: task.version });
    let version = acc.json.task.version as number;

    const start = { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "status", status: "in_progress", expectedVersion: version, summary: "Starting" };
    const first = await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, start);
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ duplicate: false, task: { status: "in_progress", version: version + 1 } });
    version += 1;
    // Replay: same event back, nothing changes.
    const replay = await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, start);
    expect(replay.status).toBe(200);
    expect(replay.json.duplicate).toBe(true);
    expect(replay.json.event.id).toBe(first.json.event.id);
    expect(replay.json.task.version).toBe(version);

    // Another device, a missing device, a user status change: refused.
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), deviceId: "dev_other", type: "note" })).status).toBe(403);
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), type: "note" })).status).toBe(400);
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { cookie: A.cookie }, { idempotencyKey: key(), type: "status", status: "completed", expectedVersion: version })).status).toBe(403);
    // The x-lf-device header is accepted in place of deviceId.
    const viaHeader = await h.call(
      "POST",
      `/api/tasks/${task.id}/events`,
      { key: A.key, headers: { "x-lf-device": "dev_alice_mac" } },
      { idempotencyKey: key(), type: "progress", summary: "Using OPENAI_API_KEY=sk-abcdefghijklmnop1234 and token ghp_abcdefghijklmnopqrstuvwxyz123456" },
    );
    expect(viaHeader.status).toBe(201);
    expect(viaHeader.json.event.summary).not.toContain("sk-abcdefghijklmnop1234");
    expect(viaHeader.json.event.summary).not.toContain("ghp_");
    expect(viaHeader.json.event.summary).toContain("[redacted]");

    // State machine: in_progress → draft/offered/accepted is invalid; status needs expectedVersion.
    const bad = await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "status", status: "offered", expectedVersion: version });
    expect(bad.status).toBe(409);
    expect(bad.json.error.code).toBe("invalid_transition");
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "status", status: "completed" })).status).toBe(400);
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "status", status: "completed", expectedVersion: version - 1 })).status).toBe(409);

    // Results roll up onto the task.
    await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, {
      idempotencyKey: key(),
      deviceId: "dev_alice_mac",
      type: "file_changed",
      data: { filesChanged: [{ path: "src/a.ts", additions: 10, deletions: 2 }], costMicro: 1500, tokens: { input: 100, output: 50 } },
    });
    const done = await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, {
      idempotencyKey: key(),
      deviceId: "dev_alice_mac",
      type: "test_result",
      status: "completed",
      expectedVersion: version,
      data: { tests: { command: "pnpm test", passed: 12, failed: 0, total: 12, exitCode: 0 }, filesChanged: [{ path: "src/b.ts", status: "added" }], costMicro: 500 },
    });
    expect(done.status).toBe(201);
    expect(done.json.task).toMatchObject({ status: "completed", version: version + 1, costMicro: 2000, tests: { passed: 12, exitCode: 0 } });
    expect(done.json.task.filesChanged.map((f: Json) => f.path).sort()).toEqual(["src/a.ts", "src/b.ts"]);

    // Terminal: no more device events, no cancel.
    expect((await h.call("POST", `/api/tasks/${task.id}/events`, { key: A.key }, { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "note" })).status).toBe(409);
    expect((await h.call("POST", `/api/tasks/${task.id}/cancel`, { cookie: A.cookie }, {})).status).toBe(409);
  });

  it("assigns per-project cursors in order and pages events with ?after=", async () => {
    const t1 = await newTask({ title: "Cursor one", offer: true });
    const t2 = await newTask({ title: "Cursor two", offer: true });
    for (const t of [t1, t2]) {
      await h.call("POST", `/api/tasks/${t.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: t.version });
    }
    // Concurrent pushes to both tasks of the same project.
    // (Service level for the same reason as the concurrent accept above.)
    const { appendTaskEvent } = await import("../services/tasks/tasks");
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        appendTaskEvent(
          { workspaceId: A.workspaceId },
          (i % 2 ? t1 : t2).id,
          { kind: "key", apiKeyId: "test", deviceId: "dev_alice_mac" },
          { idempotencyKey: key(), deviceId: "dev_alice_mac", type: "progress", summary: `step ${i}` },
        ),
      ),
    );

    const { db } = await import("../db/client");
    const { taskEvents } = await import("../db/schema/tasks");
    const { eq } = await import("drizzle-orm");
    const all = await db.select().from(taskEvents).where(eq(taskEvents.projectId, project.id));
    const cursors = all.map((e) => Number(e.cursor)).sort((a, b) => a - b);
    expect(new Set(cursors).size).toBe(cursors.length);
    expect(cursors).toEqual(Array.from({ length: cursors.length }, (_, i) => i + 1));

    // Paging t1 two at a time sees every event once, in order.
    const seen: number[] = [];
    let after = 0;
    for (let guard = 0; guard < 20; guard++) {
      const page = await h.call("GET", `/api/tasks/${t1.id}/events?after=${after}&limit=2`, { key: A.key });
      expect(page.status).toBe(200);
      seen.push(...page.json.events.map((e: Json) => e.cursor));
      after = page.json.cursor;
      if (!page.json.hasMore) break;
    }
    const detail = await h.call("GET", `/api/tasks/${t1.id}`, { cookie: A.cookie });
    expect(seen).toEqual(detail.json.events.map((e: Json) => e.cursor));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(detail.json.task.lastCursor).toBe(seen.at(-1));
    expect((await h.call("GET", `/api/tasks/${t1.id}/events?after=${after}`, { key: A.key })).json.events).toEqual([]);
  });

  it("cancels: users any open task, keys only the accepting device", async () => {
    const draft = await newTask({ title: "Cancel draft" });
    const cancelled = await h.call("POST", `/api/tasks/${draft.id}/cancel`, { cookie: A.cookie }, { reason: "not needed" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.task).toMatchObject({ status: "cancelled", version: 2 });
    expect((await h.call("POST", `/api/tasks/${draft.id}/cancel`, { cookie: A.cookie }, {})).status).toBe(409);

    const t = await newTask({ title: "Cancel by device", offer: true });
    // Not accepted yet: a key cannot cancel it.
    expect((await h.call("POST", `/api/tasks/${t.id}/cancel`, { key: A.key }, { deviceId: "dev_alice_mac" })).status).toBe(403);
    await h.call("POST", `/api/tasks/${t.id}/accept`, { key: A.key }, { deviceId: "dev_alice_mac", expectedVersion: t.version });
    expect((await h.call("POST", `/api/tasks/${t.id}/cancel`, { key: A.key }, { deviceId: "dev_other" })).status).toBe(403);
    const byDevice = await h.call("POST", `/api/tasks/${t.id}/cancel`, { key: A.key }, { deviceId: "dev_alice_mac" });
    expect(byDevice.status).toBe(200);
    expect(byDevice.json.task.status).toBe("cancelled");
  });

  it("a project-bound key only sees its own project's tasks", async () => {
    const other = await h.quickProject(A, "Other project");
    const created = await h.call("POST", "/api/keys", { cookie: A.cookie }, { name: "bound", projectId: project.id });
    expect(created.status).toBe(201);
    const bound = created.json.secret as string;
    const otherTask = (await h.call("POST", `/api/projects/${other.id}/tasks`, { cookie: A.cookie }, { title: "Elsewhere", offer: true })).json.task;
    expect((await h.call("GET", `/api/tasks/${otherTask.id}`, { key: bound })).status).toBe(404);
    expect((await h.call("GET", `/api/projects/${other.id}/tasks`, { key: bound })).status).toBe(404);
    const offers = await h.call("GET", "/api/tasks/offers", { key: bound });
    expect(offers.json.tasks.every((t: Json) => t.projectId === project.id)).toBe(true);
    // The unbound key sees both.
    expect((await h.call("GET", `/api/tasks/${otherTask.id}`, { key: A.key })).status).toBe(200);
  });
});
