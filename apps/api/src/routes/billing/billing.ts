import { Hono } from "hono";
import { paidPlanIdSchema } from "@layerflow/contracts";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import { AppError } from "../../middleware/app-error";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import {
  changeSubscriptionPlan,
  createCheckoutSession,
  createPortalSession,
  getCurrentSubscription,
  getBillingInvoices,
  getBillingPlansDisplay,
  handleWebhook,
} from "../../services/billing/dodo";
import type { AppEnv } from "../../types";

const planSchema = z.object({ plan: paidPlanIdSchema });

/**
 * Billing routes (Dodo Payments).
 *
 *   POST /api/billing/checkout    — hosted checkout for Pro or Max (owner/admin)
 *   POST /api/billing/change-plan — switch a paying workspace between Pro and Max (owner/admin)
 *   POST /api/billing/portal      — one-time link to Dodo's customer portal (owner/admin)
 *   GET  /api/billing/status      — current plan + subscription state (auth)
 *   GET  /api/billing/plans       — paid-plan catalog with features (auth)
 *   GET  /api/billing/invoices    — payment history (auth)
 *   POST /api/billing/webhook     — Dodo webhook receiver (signed, no auth)
 *
 * Plan access never changes from these calls: only a verified webhook does.
 */
export const billingRouter = new Hono<AppEnv>();

// GET /api/billing/plans — paid-plan catalog with feature bullets.
billingRouter.get("/plans", requireAuth, async (c) => {
  return c.json({ plans: getBillingPlansDisplay() });
});

billingRouter.get("/status", requireAuth, async (c) => {
  const status = await getCurrentSubscription(c.get("workspaceId"));
  return c.json({ status, configured: status.configured });
});

// GET /api/billing/invoices — payment.succeeded events as invoice rows.
billingRouter.get("/invoices", requireAuth, async (c) => {
  const invoices = await getBillingInvoices(c.get("workspaceId"));
  return c.json({ invoices });
});

billingRouter.post("/checkout", requireAuth, requireRole("admin"), async (c) => {
  const { plan } = planSchema.parse(await c.req.json());

  const user = await db.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, c.get("userId")),
  });
  if (!user) throw new AppError(401, "unauthorized", "Sign in required");

  const session = await createCheckoutSession(c.get("workspaceId"), plan, {
    id: user.id,
    email: user.email,
    name: user.name,
  });
  return c.json({ checkout_url: session.checkoutUrl, session_id: session.sessionId });
});

// POST /api/billing/change-plan — upgrade/downgrade an existing subscription.
billingRouter.post("/change-plan", requireAuth, requireRole("admin"), async (c) => {
  const { plan } = planSchema.parse(await c.req.json());
  const result = await changeSubscriptionPlan(c.get("workspaceId"), plan);
  return c.json({
    plan: result.plan,
    effective_at: result.effectiveAt,
    payment_url: result.paymentUrl,
  });
});

// POST /api/billing/portal — Dodo customer portal (card, cancel, invoices).
billingRouter.post("/portal", requireAuth, requireRole("admin"), async (c) => {
  const { url } = await createPortalSession(c.get("workspaceId"));
  return c.json({ url });
});

billingRouter.post("/webhook", async (c) => {
  const rawBody = await c.req.text();
  const headers = {
    "webhook-id": c.req.header("webhook-id") ?? "",
    "webhook-signature": c.req.header("webhook-signature") ?? "",
    "webhook-timestamp": c.req.header("webhook-timestamp") ?? "",
  };
  try {
    await handleWebhook(rawBody, headers);
    return c.json({ received: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Webhook processing failed";
    logger.error({ err, headers: { ...headers, "webhook-signature": "[REDACTED]" } }, "webhook processing error");
    throw new AppError(400, "webhook_error", message);
  }
});
