import { randomUUID } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 billing rules (D4/D5): Dodo period end and grace, out-of-order webhook
 * events, and admin plan grants with expiry.
 */

const WEBHOOK_SECRET =
  "whsec_" + Buffer.from("layerflow-test-webhook-secret-key").toString("base64");
(process.env as Record<string, string>).DODO_PAYMENTS_WEBHOOK_KEY = WEBHOOK_SECRET;
(process.env as Record<string, string>).DODO_PAYMENTS_ENVIRONMENT = "test_mode";
(process.env as Record<string, string>).DODO_PAYMENTS_API_KEY = "dodo_test_sk_ci";

const stopDb = await startTestDb();

const DAY = 86_400_000;

function sign(payload: unknown): { body: string; headers: Record<string, string> } {
  const webhook = new Webhook(WEBHOOK_SECRET);
  const id = randomUUID();
  const timestamp = new Date();
  const body = JSON.stringify(payload);
  return {
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "webhook-signature": webhook.sign(id, timestamp, body),
    },
  };
}

function subscriptionEvent(
  workspaceId: string,
  type: string,
  opts: { at: Date; status: string; nextBillingDate?: Date; subscriptionId?: string },
) {
  return sign({
    type,
    timestamp: opts.at.toISOString(),
    data: {
      subscription_id: opts.subscriptionId ?? `sub_${workspaceId}`,
      customer: { customer_id: `cus_${workspaceId}`, email: "p@test.dev", name: "P" },
      status: opts.status,
      metadata: { workspace_id: workspaceId, plan: "pro" },
      ...(opts.nextBillingDate ? { next_billing_date: opts.nextBillingDate.toISOString() } : {}),
    },
  });
}

describe("billing — period end, event order, admin grants", () => {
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

  async function setPeriodEnd(workspaceId: string, end: Date) {
    const { db } = await import("../db/client");
    const { subscriptions } = await import("../db/schema/tenancy");
    const { eq } = await import("drizzle-orm");
    await db.update(subscriptions).set({ currentPeriodEnd: end }).where(eq(subscriptions.workspaceId, workspaceId));
  }

  it("a cancelled subscription keeps access until the paid period ends, then lapses", async () => {
    const { handleWebhook, getCurrentSubscription } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();
    const now = Date.now();

    const active = subscriptionEvent(workspaceId, "subscription.active", {
      at: new Date(now - 2_000),
      status: "active",
      nextBillingDate: new Date(now + 10 * DAY),
    });
    await handleWebhook(active.body, active.headers);
    // Cancel events often omit the billing date: the paid-through date is kept.
    const cancelled = subscriptionEvent(workspaceId, "subscription.cancelled", {
      at: new Date(now - 1_000),
      status: "cancelled",
    });
    await handleWebhook(cancelled.body, cancelled.headers);

    let sub = await getCurrentSubscription(workspaceId);
    expect(sub).toMatchObject({ plan: "pro", status: "cancelled", active: true, planSource: "dodo" });

    await setPeriodEnd(workspaceId, new Date(now - 1_000));
    sub = await getCurrentSubscription(workspaceId);
    expect(sub.active).toBe(false);
  });

  it("an active subscription lapses once the period end plus the grace window has passed", async () => {
    const { handleWebhook, getCurrentSubscription, RENEWAL_GRACE_MS } = await import(
      "../services/billing/dodo"
    );
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();
    const now = Date.now();

    const active = subscriptionEvent(workspaceId, "subscription.active", {
      at: new Date(now),
      status: "active",
      nextBillingDate: new Date(now + 30 * DAY),
    });
    await handleWebhook(active.body, active.headers);

    // Renewal webhook late, but inside the grace window: still active.
    await setPeriodEnd(workspaceId, new Date(now - RENEWAL_GRACE_MS + DAY));
    expect((await getCurrentSubscription(workspaceId)).active).toBe(true);

    // No renewal at all: access ends.
    await setPeriodEnd(workspaceId, new Date(now - RENEWAL_GRACE_MS - DAY));
    expect((await getCurrentSubscription(workspaceId)).active).toBe(false);
  });

  it("ignores an event older than the last one applied (out-of-order delivery)", async () => {
    const { handleWebhook } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { workspaceId } = await createTestSession();
    const now = Date.now();

    const renewed = subscriptionEvent(workspaceId, "subscription.renewed", {
      at: new Date(now),
      status: "active",
      nextBillingDate: new Date(now + 30 * DAY),
    });
    await handleWebhook(renewed.body, renewed.headers);

    // An on_hold from BEFORE the renewal arrives late: it must not win.
    const stale = subscriptionEvent(workspaceId, "subscription.on_hold", {
      at: new Date(now - 60_000),
      status: "on_hold",
    });
    const result = await handleWebhook(stale.body, stale.headers);
    expect(result.deduplicated).toBe(false);

    const row = await db.query.subscriptions.findFirst({
      where: (s, { eq }) => eq(s.workspaceId, workspaceId),
    });
    expect(row?.status).toBe("active");

    // A newer event still applies.
    const expired = subscriptionEvent(workspaceId, "subscription.expired", {
      at: new Date(now + 1_000),
      status: "expired",
    });
    await handleWebhook(expired.body, expired.headers);
    const after = await db.query.subscriptions.findFirst({
      where: (s, { eq }) => eq(s.workspaceId, workspaceId),
    });
    expect(after?.status).toBe("expired");
  });

  it("an admin grant applies until it expires and survives Dodo events", async () => {
    const { grantPlan, handleWebhook, getCurrentSubscription } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { subscriptions } = await import("../db/schema/tenancy");
    const { eq } = await import("drizzle-orm");
    const { workspaceId } = await createTestSession();
    const now = Date.now();

    await grantPlan(workspaceId, "team", new Date(now + 7 * DAY));
    let sub = await getCurrentSubscription(workspaceId);
    expect(sub).toMatchObject({ plan: "team", planSource: "admin", active: true });

    // The workspace also starts paying through Dodo: the grant stays in force.
    const active = subscriptionEvent(workspaceId, "subscription.active", {
      at: new Date(now),
      status: "active",
      nextBillingDate: new Date(now + 30 * DAY),
    });
    await handleWebhook(active.body, active.headers);
    sub = await getCurrentSubscription(workspaceId);
    expect(sub).toMatchObject({ plan: "team", planSource: "admin", active: true });

    // Grant expires: the paid Dodo plan (pro) takes over.
    await db
      .update(subscriptions)
      .set({ planExpiresAt: new Date(now - 1_000) })
      .where(eq(subscriptions.workspaceId, workspaceId));
    sub = await getCurrentSubscription(workspaceId);
    expect(sub).toMatchObject({ plan: "pro", planSource: "dodo", active: true });
  });

  it("an expired grant without a subscription falls back to free; granting free removes a grant", async () => {
    const { grantPlan, getCurrentSubscription } = await import("../services/billing/dodo");
    const { effectivePlan } = await import("../services/platform/access");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { subscriptions } = await import("../db/schema/tenancy");
    const { eq } = await import("drizzle-orm");
    const { workspaceId } = await createTestSession();

    await grantPlan(workspaceId, "pro", null);
    expect(await effectivePlan(workspaceId)).toBe("pro");

    await db
      .update(subscriptions)
      .set({ planExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(subscriptions.workspaceId, workspaceId));
    expect(await effectivePlan(workspaceId)).toBe("free");

    await grantPlan(workspaceId, "pro", null);
    await grantPlan(workspaceId, "free", null);
    const sub = await getCurrentSubscription(workspaceId);
    expect(sub).toMatchObject({ plan: "free", planSource: "default", active: false });
  });
});
