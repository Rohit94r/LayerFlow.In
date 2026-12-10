import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/** Installer pings, the bug log and the admin analytics that read them. */

const ADMIN_EMAIL = "telemetry-admin@test.layerflow.dev";
process.env.ADMIN_EMAILS = ADMIN_EMAIL;

const stopDb = await startTestDb();

type Session = { cookie: string };

describe("telemetry + admin analytics", () => {
  let admin: Session;
  let member: Session;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createTestSession } = await import("./auth");
    admin = await createTestSession({ email: ADMIN_EMAIL, name: "Ops Admin" });
    member = await createTestSession({ name: "Plain Member" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function call(session: Session | null, path: string, init: RequestInit = {}) {
    const { createApp } = await import("../app");
    return createApp().request(path, {
      ...init,
      headers: {
        ...(session ? { cookie: session.cookie } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    });
  }

  const post = (path: string, body: unknown, s: Session | null = null) =>
    call(s, path, { method: "POST", body: JSON.stringify(body) });

  it("counts anonymous installer pings and rejects junk", async () => {
    expect((await post("/api/telemetry/install", { os: "darwin", arch: "arm64", version: "0.3.1", source: "sh" })).status).toBe(201);
    expect((await post("/api/telemetry/install", { os: "windows", arch: "amd64", version: "0.3.1", source: "ps1" })).status).toBe(201);
    expect((await post("/api/telemetry/install", { os: "x; drop table", arch: "a", version: "1" })).status).toBe(400);

    const res = await call(admin, "/api/admin/telemetry");
    expect(res.status).toBe(200);
    const t = (await res.json()) as {
      installs: { total: number; byOs: { key: string }[]; perDay: unknown[] };
      logins: { perDay: unknown[] };
    };
    expect(t.installs.total).toBe(2);
    expect(t.installs.byOs.map((r) => r.key).sort()).toEqual(["darwin", "windows"]);
    expect(t.installs.perDay).toHaveLength(30);
    expect(t.logins.perDay).toHaveLength(30);
  });

  it("dedupes bugs by fingerprint and lets the admin resolve them", async () => {
    const bug = { source: "web", message: "Cannot read x of undefined", stack: "Error\n    at foo (a.js:1:2)" };
    expect((await post("/api/telemetry/bug", bug)).status).toBe(201);
    expect((await post("/api/telemetry/bug", bug)).status).toBe(201);

    const open = (await (await call(admin, "/api/admin/bugs?status=open")).json()) as {
      bugs: { id: string; occurrences: number; status: string }[];
    };
    expect(open.bugs).toHaveLength(1);
    expect(open.bugs[0]!.occurrences).toBe(2);

    const id = open.bugs[0]!.id;
    const patch = await call(admin, `/api/admin/bugs/${id}`, { method: "PATCH", body: JSON.stringify({ status: "resolved" }) });
    expect(patch.status).toBe(200);
    const after = (await (await call(admin, "/api/admin/bugs?status=open")).json()) as { bugs: unknown[] };
    expect(after.bugs).toHaveLength(0);

    // A resolved bug that happens again reopens.
    await post("/api/telemetry/bug", bug);
    const reopened = (await (await call(admin, "/api/admin/bugs?status=open")).json()) as { bugs: unknown[] };
    expect(reopened.bugs).toHaveLength(1);
  });

  it("keeps analytics and the bug log admin-only", async () => {
    for (const path of ["/api/admin/telemetry", "/api/admin/bugs"]) {
      expect((await call(null, path)).status).toBe(401);
      expect((await call(member, path)).status).toBe(403);
    }
  });
});
