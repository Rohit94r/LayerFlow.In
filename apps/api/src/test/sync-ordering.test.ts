import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { apiHarness, blankProviderKeys, type Caller, type Json } from "./helpers/api";

/**
 * Sync cursor ordering: sequences come from a per-workspace counter taken
 * under a row lock in the push transaction, so concurrent pushes get unique,
 * gap-free sequences and a client paging with its watermark sees every op.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("sync cursor ordering", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  const h = apiHarness(() => app);
  let A: Caller;
  let B: Caller;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await h.newCaller("Ordering A");
    B = await h.newCaller("Ordering B");
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  const pull = (caller: Caller, since: number) =>
    h.call("POST", "/api/v1/sync/pull", { key: caller.key, headers: { "x-lf-device": "dev_test" } }, { since });

  it("gives concurrent pushes unique, contiguous per-workspace sequences", async () => {
    // Push transactions run concurrently (driven at the transaction level: the
    // in-memory PGlite test server cannot interleave plain queries from
    // several connections, but it does run transactions against each other).
    // Two workspaces interleave so each counter is taken under contention.
    const { storeOp } = await import("../routes/sync/sync");
    const opsFor = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...h.op("project", `${prefix}_proj_${i}`, { name: `P ${i}` }, `${prefix}_${i}`),
        state: "synced" as const,
        attempts: 0,
        entity: "project" as const,
      }));
    const outcomes = await Promise.all([
      ...opsFor("op_order_a", 30).map((o) => storeOp(A.workspaceId, "dev_test", o, null)),
      ...opsFor("op_order_b", 15).map((o) => storeOp(B.workspaceId, "dev_test", o, null)),
    ]);
    expect(new Set(outcomes)).toEqual(new Set(["stored"]));

    // Page through A with a small cursor walk: every op exactly once, in order.
    const seen: Json[] = [];
    let since = 0;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await pull(A, since);
      expect(page.status).toBe(200);
      seen.push(...page.json.ops);
      since = page.json.watermark;
      if (!page.json.has_more) break;
    }
    const sequences = seen.map((o) => o.sequence as number);
    expect(sequences).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(new Set(seen.map((o) => o.op_id)).size).toBe(30);

    // B has its own counter, starting at 1.
    const bOps = (await pull(B, 0)).json.ops as Json[];
    expect(bOps.map((o) => o.sequence)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));

    // Pulling from the middle returns exactly the tail.
    const tail = (await pull(A, 17)).json.ops as Json[];
    expect(tail.map((o) => o.sequence)).toEqual(Array.from({ length: 13 }, (_, i) => i + 18));
  });

  it("does not spend a sequence on a replayed or foreign op_id", async () => {
    const before = (await pull(A, 0)).json.server_watermark as number;
    const replay = await h.call(
      "POST",
      "/api/v1/sync/push",
      { key: A.key, headers: { "x-lf-device": "dev_test" } },
      { ops: [h.op("project", "op_order_a_proj_0", { name: "again" }, "op_order_a_0")] },
    );
    expect(replay.json.accepted).toEqual(["op_order_a_0"]);
    const foreign = await h.call(
      "POST",
      "/api/v1/sync/push",
      { key: B.key, headers: { "x-lf-device": "dev_test" } },
      { ops: [h.op("project", "op_order_a_proj_0", { name: "steal" }, "op_order_a_0")] },
    );
    expect(foreign.json.rejected).toEqual([{ op_id: "op_order_a_0", reason: "op_id already in use" }]);

    const fresh = await h.call(
      "POST",
      "/api/v1/sync/push",
      { key: A.key, headers: { "x-lf-device": "dev_test" } },
      { ops: [h.op("project", "proj_new", { name: "new" }, "op_order_new")] },
    );
    expect(fresh.json.server_watermark).toBe(before + 1);
  });
});
