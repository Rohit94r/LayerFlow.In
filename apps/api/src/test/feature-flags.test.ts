import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Deferred features (PRODUCT-V1 §2) are off by default: FEATURE_TEAM and
 * FEATURE_PROMPT_LIBRARY unset → /api/team* and /api/prompts* answer 404.
 * Saved data is untouched, and an invitation already sent can still be
 * accepted.
 */

delete process.env.FEATURE_TEAM;
delete process.env.FEATURE_PROMPT_LIBRARY;
process.env.REDIS_URL = "redis://127.0.0.1:6399";
process.env.RESEND_API_KEY = "";

const stopDb = await startTestDb();

describe("feature flags — team and prompt library off by default", () => {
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

  it("the flags default to off", async () => {
    const { featureEnabled } = await import("../middleware/feature-flag");
    expect(featureEnabled("FEATURE_TEAM")).toBe(false);
    expect(featureEnabled("FEATURE_PROMPT_LIBRARY")).toBe(false);
  });

  it("/api/team* and /api/prompts* answer 404; saved prompts are kept", async () => {
    const { createApp } = await import("../app");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { prompts } = await import("../db/schema");
    const app = createApp();
    const owner = await createTestSession();
    const headers = { cookie: owner.cookie, "content-type": "application/json" };

    const [saved] = await db
      .insert(prompts)
      .values({ workspaceId: owner.workspaceId, title: "Kept", createdByUserId: owner.userId } as typeof prompts.$inferInsert)
      .returning();

    const requests: Array<[string, string, unknown?]> = [
      ["GET", "/api/team"],
      ["POST", "/api/team/invitations", { email: "x@test.dev", role: "member" }],
      ["PATCH", "/api/team/members/m_1", { role: "admin" }],
      ["GET", "/api/prompts"],
      ["POST", "/api/prompts", { title: "New", body: "Hi" }],
      ["GET", `/api/prompts/${saved.id}`],
      ["POST", `/api/prompts/${saved.id}/clone`],
    ];
    for (const [method, path, body] of requests) {
      const res = await app.request(path, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    const still = await db.query.prompts.findFirst({ where: (p, { eq }) => eq(p.id, saved.id) });
    expect(still?.title).toBe("Kept");
  });

  it("an invitation sent before the feature was turned off can still be accepted", async () => {
    const { createApp } = await import("../app");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { invitations } = await import("../db/schema/tenancy");
    const owner = await createTestSession();
    const invitee = await createTestSession({ email: `invitee_${Date.now()}@test.dev` });

    await db.insert(invitations).values({
      workspaceId: owner.workspaceId,
      email: (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, invitee.userId) }))!.email,
      role: "member",
      token: `tok_${Date.now()}`,
      invitedByUserId: owner.userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const token = (await db.query.invitations.findFirst({
      where: (i, { eq }) => eq(i.workspaceId, owner.workspaceId),
    }))!.token;

    const res = await createApp().request("/api/team/invitations/accept", {
      method: "POST",
      headers: { cookie: invitee.cookie, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ workspaceId: owner.workspaceId, role: "member" });
  });
});
