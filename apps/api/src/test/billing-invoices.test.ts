import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setBillingEnv, signWebhook } from "./helpers/dodo-mock";
import { startTestDb } from "./helpers/integration-db";

/**
 * GET /api/billing/invoices: rows come from verified payment.succeeded
 * events, filtered by workspace before the limit, formatted in the payment's
 * own currency from minor units.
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

function payment(workspaceId: string | null, opts: { amount: number; currency?: string; customerId?: string }) {
  return signWebhook({
    type: "payment.succeeded",
    timestamp: new Date().toISOString(),
    data: {
      payment_id: `pay_${Math.random().toString(36).slice(2)}`,
      subscription_id: workspaceId ? `sub_${workspaceId}` : null,
      customer: { customer_id: opts.customerId ?? `cus_${workspaceId}`, email: "p@test.dev", name: "P" },
      total_amount: opts.amount,
      ...(opts.currency ? { currency: opts.currency } : {}),
      metadata: workspaceId ? { workspace_id: workspaceId, plan: "pro" } : {},
    },
  });
}

describe("billing — invoices", () => {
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

  it("formats minor units in the payment's currency (₹ with Indian grouping)", async () => {
    const { formatMinorUnits } = await import("../services/billing/dodo");
    expect(formatMinorUnits(99_900, "INR")).toBe("₹999.00");
    expect(formatMinorUnits(199_900, "INR")).toBe("₹1,999.00");
    expect(formatMinorUnits(19_999_900, "inr")).toBe("₹1,99,999.00");
    expect(formatMinorUnits(900, "USD")).toBe("$9.00");
    expect(formatMinorUnits(500, "JPY")).toBe("¥500"); // zero-decimal currency
  });

  it("lists only this workspace's payments, filtered before the limit", async () => {
    const { handleWebhook, getBillingInvoices } = await import("../services/billing/dodo");
    const { createApp } = await import("../app");
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { billingEvents } = await import("../db/schema/tenancy");

    const a = await createTestSession();
    const b = await createTestSession();

    const paidA = payment(a.workspaceId, { amount: 99_900, currency: "INR" });
    await handleWebhook(paidA.body, paidA.headers);

    // 60 newer payments for B: with the old filter-after-limit, A's row vanished.
    const later = Date.now() + 60_000;
    await db.insert(billingEvents).values(
      Array.from({ length: 60 }, (_, i) => ({
        eventId: `evt_b_${i}_${b.workspaceId}`,
        type: "payment.succeeded",
        workspaceId: b.workspaceId,
        payload: { type: "payment.succeeded", data: { total_amount: 199_900, currency: "INR" } },
        processedAt: new Date(later + i * 1000),
      })),
    );

    const invoicesA = await getBillingInvoices(a.workspaceId);
    expect(invoicesA).toHaveLength(1);
    expect(invoicesA[0]).toMatchObject({ amount: "₹999.00", currency: "INR", status: "paid" });
    expect(invoicesA[0].id).toMatch(/^INV-\d{8}-/);

    const invoicesB = await getBillingInvoices(b.workspaceId);
    expect(invoicesB).toHaveLength(50);
    expect(invoicesB.every((i) => i.amount === "₹1,999.00")).toBe(true);

    // Over HTTP, B never sees A's invoice, even naming A's workspace.
    const res = await createApp().request("/api/billing/invoices", {
      headers: { cookie: b.cookie, "x-lf-workspace": a.workspaceId },
    });
    const body = (await res.json()) as { invoices: Array<{ amount: string }> };
    expect(body.invoices.some((i) => i.amount === "₹999.00")).toBe(false);
  });

  it("a payment without metadata is attributed by its Dodo customer; currency falls back to the billing currency", async () => {
    const { handleWebhook, getBillingInvoices } = await import("../services/billing/dodo");
    const { createTestSession } = await import("./auth");
    const { workspaceId } = await createTestSession();

    const first = payment(workspaceId, { amount: 99_900, currency: "INR" });
    await handleWebhook(first.body, first.headers);
    const renewal = payment(null, { amount: 99_900, customerId: `cus_${workspaceId}` });
    await handleWebhook(renewal.body, renewal.headers);

    const invoices = await getBillingInvoices(workspaceId);
    expect(invoices).toHaveLength(2);
    expect(invoices.map((i) => i.amount)).toEqual(["₹999.00", "₹999.00"]);
  });
});
