import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setBillingEnv, signWebhook } from "./helpers/dodo-mock";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 plans (PRODUCT-V1 §5.5): Pro and Max checkout, plan changes between
 * them, and the plan_changed / failed webhooks. Dodo is faked; webhook
 * signatures are verified by the real SDK.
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
const DAY = 86_400_000;

function subscriptionEvent(
  workspaceId: string,
  type: string,
  opts: { productId?: string; metadataPlan?: string; status?: string; subscriptionId?: string } = {},
) {
  return signWebhook({
    type,
    timestamp: new Date().toISOString(),
    data: {
      subscription_id: opts.subscriptionId ?? `sub_${workspaceId}`,
      customer: { customer_id: `cus_${workspaceId}`, email: "p@test.dev", name: "P" },
      ...(opts.productId ? { product_id: opts.productId } : {}),
      status: opts.status ?? "active",
      metadata: { workspace_id: workspaceId, ...(opts.metadataPlan ? { plan: opts.metadataPlan } : {}) },
      next_billing_date: new Date(Date.now() + 30 * DAY).toISOString(),
    },
  });
}

describe("billing — Pro / Max plans", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  beforeEach(() => {
    dodo.checkoutCreate.mockReset();
    dodo.changePlan.mockReset();
    dodo.portalCreate.mockReset();
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function post(cookie: string, path: string, body: unknown) {
    const { createApp } = await import("../app");
    return createApp().request(path, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("the plan contract: INR prices, scheduled-agent limits, legacy team not on sale", async () => {
    const c = await import("@layerflow/contracts");
    expect(c.PLAN_CURRENCY).toBe("INR");
    expect(c.formatPlanPrice("pro")).toBe("₹999");
    expect(c.formatPlanPrice("max")).toBe("₹1,999");
    expect(c.formatInr(199_999)).toBe("₹1,99,999");
    expect(c.PUBLIC_PLAN_IDS).toEqual(["free", "pro", "max"]);
    expect(c.PAID_PLAN_IDS).toEqual(["pro", "max"]);
    expect(c.planIdSchema.parse("team")).toBe("team"); // stored values stay readable
    expect(c.scheduledAgentLimit("free")).toBe(1);
    expect(c.scheduledAgentLimit("pro")).toBe(2);
    expect(c.scheduledAgentLimit("max")).toBe(5);
    const copy = Object.values(c.PLAN_FEATURES).flat().join("\n");
    expect(copy).not.toMatch(/gateway messages|no markup|CSV/i);
    expect(c.planIncludes("max", "pro")).toBe(true);
    expect(c.planIncludes("pro", "max")).toBe(false);
  });

  it("default managed-AI caps stay below the plan prices", async () => {
    const { DEFAULT_PLATFORM_SETTINGS } = await import("../services/platform/settings");
    const caps = DEFAULT_PLATFORM_SETTINGS.planMonthlyCapMicro;
    expect(caps).toMatchObject({ free: 0, pro: 4_500_000, max: 10_000_000 });
    expect(DEFAULT_PLATFORM_SETTINGS.trialCreditMicro).toBe(500_000);
    // ₹999 ≈ $11.9 and ₹1,999 ≈ $23.8 at ₹84/$: the allowance is well under both.
    expect(caps.pro / 1_000_000).toBeLessThan(999 / 84);
    expect(caps.max / 1_000_000).toBeLessThan(1_999 / 84);
  });

  it.each([
    ["pro", "pdt_test_pro"],
    ["max", "pdt_test_max"],
  ] as const)("POST /api/billing/checkout creates a %s checkout in INR", async (plan, productId) => {
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    dodo.checkoutCreate.mockResolvedValue({
      checkout_url: `https://test.checkout.dodopayments.com/${plan}`,
      session_id: `cks_${plan}`,
    });

    const res = await post(owner.cookie, "/api/billing/checkout", { plan });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      checkout_url: `https://test.checkout.dodopayments.com/${plan}`,
      session_id: `cks_${plan}`,
    });
    expect(dodo.checkoutCreate).toHaveBeenCalledTimes(1);
    const body = dodo.checkoutCreate.mock.calls[0][0];
    expect(body.product_cart).toEqual([{ product_id: productId, quantity: 1 }]);
    expect(body.billing_currency).toBe("INR");
    expect(body.metadata).toEqual({ workspace_id: owner.workspaceId, plan });
  });

  it("checkout refuses an unknown or legacy plan and members", async () => {
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { workspaceMembers } = await import("../db/schema/tenancy");
    const owner = await createTestSession();
    expect((await post(owner.cookie, "/api/billing/checkout", { plan: "team" })).status).toBe(400);
    expect((await post(owner.cookie, "/api/billing/checkout", { plan: "free" })).status).toBe(400);

    const member = await createTestSession();
    await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: member.userId, role: "member" });
    const { createApp } = await import("../app");
    const res = await createApp().request("/api/billing/checkout", {
      method: "POST",
      headers: { cookie: member.cookie, "content-type": "application/json", "x-lf-workspace": owner.workspaceId },
      body: JSON.stringify({ plan: "pro" }),
    });
    expect(res.status).toBe(403);
    expect(dodo.checkoutCreate).not.toHaveBeenCalled();
  });

  it("subscription.active for the Max product activates Max", async () => {
    const { handleWebhook, getCurrentSubscription } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();

    const e = subscriptionEvent(workspaceId, "subscription.active", { productId: "pdt_test_max", metadataPlan: "max" });
    await handleWebhook(e.body, e.headers);
    expect(await getCurrentSubscription(workspaceId)).toMatchObject({ plan: "max", active: true, planSource: "dodo" });
  });

  it("a paying workspace cannot start a second checkout; it changes plan instead", async () => {
    const { handleWebhook, getCurrentSubscription } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    const ws = owner.workspaceId;

    const active = subscriptionEvent(ws, "subscription.active", { productId: "pdt_test_pro", metadataPlan: "pro" });
    await handleWebhook(active.body, active.headers);

    const second = await post(owner.cookie, "/api/billing/checkout", { plan: "max" });
    expect(second.status).toBe(409);
    expect(dodo.checkoutCreate).not.toHaveBeenCalled();

    // Same plan → 409, nothing sent to Dodo.
    expect((await post(owner.cookie, "/api/billing/change-plan", { plan: "pro" })).status).toBe(409);
    expect(dodo.changePlan).not.toHaveBeenCalled();

    // Upgrade: applied now, prorated.
    dodo.changePlan.mockResolvedValue({});
    const up = await post(owner.cookie, "/api/billing/change-plan", { plan: "max" });
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({ plan: "max", effective_at: "immediately", payment_url: null });
    expect(dodo.changePlan).toHaveBeenCalledWith(`sub_${ws}`, {
      product_id: "pdt_test_max",
      quantity: 1,
      proration_billing_mode: "prorated_immediately",
      effective_at: "immediately",
      metadata: { workspace_id: ws, plan: "max" },
    });
    // Nothing changes until the webhook confirms it.
    expect((await getCurrentSubscription(ws)).plan).toBe("pro");

    // plan_changed carries the new product; the subscription metadata still
    // says "pro" from the first checkout. The product wins.
    const changed = subscriptionEvent(ws, "subscription.plan_changed", { productId: "pdt_test_max", metadataPlan: "pro" });
    await handleWebhook(changed.body, changed.headers);
    expect(await getCurrentSubscription(ws)).toMatchObject({ plan: "max", active: true });

    // A renewal payment with the stale metadata does not downgrade.
    const payment = signWebhook({
      type: "payment.succeeded",
      timestamp: new Date().toISOString(),
      data: {
        payment_id: "pay_1",
        subscription_id: `sub_${ws}`,
        customer: { customer_id: `cus_${ws}` },
        total_amount: 199_900,
        currency: "INR",
        metadata: { workspace_id: ws, plan: "pro" },
      },
    });
    await handleWebhook(payment.body, payment.headers);
    expect((await getCurrentSubscription(ws)).plan).toBe("max");

    // Downgrade: scheduled for the renewal date, nothing billed now.
    dodo.changePlan.mockResolvedValue({});
    const down = await post(owner.cookie, "/api/billing/change-plan", { plan: "pro" });
    expect(down.status).toBe(200);
    expect(await down.json()).toMatchObject({ plan: "pro", effective_at: "next_billing_date" });
    expect(dodo.changePlan.mock.calls.at(-1)?.[1]).toMatchObject({
      product_id: "pdt_test_pro",
      proration_billing_mode: "do_not_bill",
      effective_at: "next_billing_date",
    });
    const downgraded = subscriptionEvent(ws, "subscription.plan_changed", { productId: "pdt_test_pro", metadataPlan: "max" });
    await handleWebhook(downgraded.body, downgraded.headers);
    expect((await getCurrentSubscription(ws)).plan).toBe("pro");
  });

  it("change-plan without a subscription is refused", async () => {
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    const res = await post(owner.cookie, "/api/billing/change-plan", { plan: "max" });
    expect(res.status).toBe(409);
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  it("subscription.failed removes paid access; managed access falls back to free", async () => {
    const { handleWebhook, getCurrentSubscription } = await import("../services/billing/dodo");
    const { effectivePlan } = await import("../services/platform/access");
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();

    const active = subscriptionEvent(workspaceId, "subscription.active", { productId: "pdt_test_max" });
    await handleWebhook(active.body, active.headers);
    expect(await effectivePlan(workspaceId)).toBe("max");

    // Strictly later than the activation (events at or before the last applied one are dropped as stale).
    await new Promise((r) => setTimeout(r, 5));
    const failed = subscriptionEvent(workspaceId, "subscription.failed", { status: "failed" });
    await handleWebhook(failed.body, failed.headers);
    expect(await getCurrentSubscription(workspaceId)).toMatchObject({ status: "failed", active: false });
    expect(await effectivePlan(workspaceId)).toBe("free");
  });

  it("an expired admin grant falls back to the plan paid through Dodo (Max)", async () => {
    const { handleWebhook, getCurrentSubscription, grantPlan } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();

    const active = subscriptionEvent(workspaceId, "subscription.active", { productId: "pdt_test_max" });
    await handleWebhook(active.body, active.headers);
    await grantPlan(workspaceId, "pro", new Date(Date.now() - DAY)); // already expired
    expect(await getCurrentSubscription(workspaceId)).toMatchObject({ plan: "max", planSource: "dodo" });
    await grantPlan(workspaceId, "free", null);
    expect((await getCurrentSubscription(workspaceId)).plan).toBe("max");
  });

  it("GET /api/billing/plans lists Pro and Max in rupees", async () => {
    const { createApp } = await import("../app");
    const { createTestSession } = await import("./auth");
    const owner = await createTestSession();
    const res = await createApp().request("/api/billing/plans", { headers: { cookie: owner.cookie } });
    const { plans } = (await res.json()) as { plans: Array<{ id: string; priceLabel: string }> };
    expect(plans.map((p) => [p.id, p.priceLabel])).toEqual([
      ["pro", "₹999/mo"],
      ["max", "₹1,999/mo"],
    ]);
  });
});
