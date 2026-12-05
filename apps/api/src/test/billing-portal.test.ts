import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setBillingEnv, signWebhook } from "./helpers/dodo-mock";
import { startTestDb } from "./helpers/integration-db";

/**
 * POST /api/billing/portal: a one-time Dodo customer-portal link for the
 * workspace's own Dodo customer, owner/admin only. Dodo is faked.
 */

const dodo = vi.hoisted(() => ({
  checkoutCreate: vi.fn(),
  changePlan: vi.fn(),
  portalCreate: vi.fn(),
}));
vi.mock("dodopayments", async (importOriginal) => {
  const { fakeDodoModule } = await import("./helpers/dodo-mock");
  return fakeDodoModule(importOriginal as () => Promise<typeof import("dodopayments")>, dodo);
});

setBillingEnv();
process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

const stopDb = await startTestDb();

describe("billing — customer portal", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  beforeEach(() => {
    dodo.portalCreate.mockReset();
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function portal(cookie: string, workspace?: string) {
    const { createApp } = await import("../app");
    return createApp().request("/api/billing/portal", {
      method: "POST",
      headers: { cookie, ...(workspace ? { "x-lf-workspace": workspace } : {}) },
    });
  }

  async function subscribe(workspaceId: string) {
    const { handleWebhook } = await import("../services/billing/dodo");
    const e = signWebhook({
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: `sub_${workspaceId}`,
        customer: { customer_id: `cus_${workspaceId}`, email: "p@test.dev", name: "P" },
        product_id: "pdt_test_pro",
        status: "active",
        metadata: { workspace_id: workspaceId, plan: "pro" },
        next_billing_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      },
    });
    await handleWebhook(e.body, e.headers);
  }

  it("returns the portal link for the workspace's own Dodo customer", async () => {
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    await subscribe(owner.workspaceId);
    dodo.portalCreate.mockResolvedValue({ link: "https://test.customer.dodopayments.com/session/abc" });

    const res = await portal(owner.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://test.customer.dodopayments.com/session/abc" });
    expect(dodo.portalCreate).toHaveBeenCalledWith(`cus_${owner.workspaceId}`, {
      return_url: "http://localhost:3000/billing",
    });
  });

  it("answers 502 with a plain message when the provider fails (not an anonymous 500)", async () => {
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    await subscribe(owner.workspaceId);
    dodo.portalCreate.mockRejectedValue(new Error("401 Unauthorized"));

    const res = await portal(owner.cookie);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("billing_provider_error");
    expect(JSON.stringify(body)).not.toContain("401 Unauthorized");
  });

  it("is 404 when the workspace has never paid", async () => {
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    const res = await portal(owner.cookie);
    expect(res.status).toBe(404);
    expect(dodo.portalCreate).not.toHaveBeenCalled();
  });

  it("is owner/admin only, and never opens another tenant's portal", async () => {
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { workspaceMembers } = await import("../db/schema/tenancy");
    const owner = await createTestSession();
    await subscribe(owner.workspaceId);

    const member = await createTestSession();
    await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: member.userId, role: "member" });
    expect((await portal(member.cookie, owner.workspaceId)).status).toBe(403);

    // A stranger naming the workspace is ignored: their own workspace has no customer.
    const stranger = await createTestSession();
    expect((await portal(stranger.cookie, owner.workspaceId)).status).toBe(404);
    expect(dodo.portalCreate).not.toHaveBeenCalled();
  });

  it("needs a session", async () => {
    const { createApp } = await import("../app");
    const res = await createApp().request("/api/billing/portal", { method: "POST" });
    expect(res.status).toBe(401);
  });
});
