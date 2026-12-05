import { afterAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Found by the live-stack journey (tools/e2e/acceptance.mjs, step J1): Better
 * Auth's signed session cookie cache let a signed-out or expired session keep
 * working for up to 5 minutes, because getSession answered from the cookie
 * without asking Postgres. A revoked session (sign-out, password reset, account
 * deletion, expiry) must stop working at once.
 */

const stopDb = await startTestDb();
afterAll(async () => {
  const { pool } = await import("../db/client");
  const { redis } = await import("../redis/client");
  await pool.end();
  redis.disconnect();
  await stopDb.stop();
});

const headers = { "content-type": "application/json", "x-forwarded-for": "203.0.113.77" };

async function signedInCookies(email: string) {
  const { createApp } = await import("../app");
  const app = createApp();
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");
  const { db } = await import("../db/client");
  await migrate(db, { migrationsFolder: "./drizzle" });
  const { users } = await import("../db/schema/auth");
  const { eq } = await import("drizzle-orm");

  await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password: "correct-horse-1", name: "Revoke" }),
  });
  await db.update(users).set({ emailVerified: true }).where(eq(users.email, email));
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password: "correct-horse-1" }),
  });
  expect(res.status).toBe(200);
  // Every cookie the browser would keep, session_data (the cache) included.
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { app, db, cookie };
}

describe("a revoked session stops working immediately", () => {
  it("signing in works, and the same cookies are rejected after sign-out", async () => {
    const { app, cookie } = await signedInCookies(`revoke-out-${Date.now()}@example.com`);
    expect(cookie).toContain("session_token");
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(200);

    const out = await app.request("/api/auth/sign-out", { method: "POST", headers: { ...headers, cookie }, body: "{}" });
    expect(out.status).toBe(200);
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(401);
  });

  it("an expired session row is rejected even though the cookie cache is still fresh", async () => {
    const { app, db, cookie } = await signedInCookies(`revoke-exp-${Date.now()}@example.com`);
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(200);

    const { sessions } = await import("../db/schema/auth");
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 86_400_000) });
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(401);
  });

  it("a deleted session row (password reset, account deletion) is rejected", async () => {
    const { app, db, cookie } = await signedInCookies(`revoke-del-${Date.now()}@example.com`);
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(200);

    const { sessions } = await import("../db/schema/auth");
    await db.delete(sessions);
    expect((await app.request("/api/budgets/current", { headers: { cookie } })).status).toBe(401);
  });
});
