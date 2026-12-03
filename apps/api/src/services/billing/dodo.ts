import DodoPayments from "dodopayments";
import { desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { billingEvents, subscriptions } from "../../db/schema";
import { AppError } from "../../middleware/app-error";
import { getEnv } from "../../config/env";
import { logger } from "../../config/logger";
import {
  BILLING_PLANS,
  getBillingPlan,
  getPlanProductId,
  type BillingPlanId,
} from "./plans";
// Plan copy/features live in contracts so the pricing page renders the exact
// same list the API enforces. Re-exported here to keep this import site stable.
import {
  PLAN_DESCRIPTIONS,
  PLAN_FEATURES,
  type PlanId,
} from "@layerflow/contracts";

/** The unexported types above come straight off the SDK client instance so
 * they can never drift from the installed version. */
type DodoClient = InstanceType<typeof DodoPayments>;
type DodoWebhookEvent = ReturnType<DodoClient["webhooks"]["unwrap"]>;
type CheckoutSessionParams = NonNullable<Parameters<DodoClient["checkoutSessions"]["create"]>[0]>;

export interface CheckoutUser {
  id: string;
  email: string;
  name?: string;
}

export interface CheckoutResult {
  checkoutUrl: string;
  sessionId: string;
}

export interface SubscriptionStatusResult {
  plan: PlanId;
  status: string;
  currentPeriodEnd: string | null;
  provider: "dodo" | null;
  providerSubscriptionId: string | null;
  active: boolean;
  /** Whether Dodo Payments is wired up (product IDs set in env). */
  configured: boolean;
  /** "dodo" = paid, "admin" = granted in the admin panel, "default" = free. */
  planSource: "dodo" | "admin" | "default";
  /** Admin grant expiry (ISO); null = none or no expiry. */
  planExpiresAt: string | null;
}

/** A payment.succeeded event rendered as an invoice row. */
export interface BillingInvoice {
  id: string;
  date: string;
  amount: string;
  status: "paid";
}

export interface WebhookHandleResult {
  eventId: string;
  type: string;
  deduplicated: boolean;
}

/**
 * Lazily built Dodo Payments client (bearer token + webhook secret + mode).
 * Throws 503 "billing_not_configured" until DODO_PAYMENTS_API_KEY is set.
 */
export function getDodoClient(): DodoPayments {
  const env = getEnv();
  if (!env.DODO_PAYMENTS_API_KEY) {
    throw new AppError(503, "billing_not_configured", "Dodo Payments is not configured");
  }
  return new DodoPayments({
    bearerToken: env.DODO_PAYMENTS_API_KEY,
    environment: env.DODO_PAYMENTS_ENVIRONMENT,
    webhookKey: env.DODO_PAYMENTS_WEBHOOK_KEY,
  });
}

export function isBillingConfigured(): boolean {
  return Boolean(getEnv().DODO_PAYMENTS_API_KEY);
}

/**
 * Create a hosted Dodo checkout session for a subscription plan and hand the
 * checkout URL back to the browser. Access is only granted after the verified
 * webhook event fires — never from the browser redirect.
 */
export async function createCheckoutSession(
  workspaceId: string,
  planId: BillingPlanId,
  user: CheckoutUser,
): Promise<CheckoutResult> {
  const env = getEnv();
  if (!env.DODO_PAYMENTS_API_KEY) {
    throw new AppError(503, "billing_not_configured", "Dodo Payments is not configured");
  }

  const plan = getBillingPlan(planId);
  const productId = getPlanProductId(plan.id); // throws 503 if not wired up

  const client = getDodoClient();
  const returnUrl = (env.DODO_PAYMENTS_RETURN_URL ?? `${env.WEB_URL}/billing`).replace(/\/+$/, "");
  const body: CheckoutSessionParams = {
    product_cart: [{ product_id: productId, quantity: 1 }],
    customer: {
      email: user.email,
      name: user.name?.length ? user.name : undefined,
    },
    return_url: `${returnUrl}?status=success`,
    cancel_url: `${returnUrl}?status=cancelled`,
    billing_currency: env.DODO_BILLING_CURRENCY as CheckoutSessionParams["billing_currency"],
    metadata: { workspace_id: workspaceId, plan: plan.id },
  };
  const session = await client.checkoutSessions.create(body);

  if (!session.checkout_url) {
    throw new AppError(
      422,
      "checkout_failed",
      "Dodo returned no checkout URL. Confirm the product is a subscription product.",
    );
  }

  return { checkoutUrl: session.checkout_url, sessionId: session.session_id };
}

/**
 * A paid subscription stays usable this long past `current_period_end` while
 * still "active": covers a renewal webhook that is late or lost.
 */
export const RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

type SubscriptionRow = typeof subscriptions.$inferSelect;

/** An admin grant applies until its expiry (null = no expiry). */
export function isGrantActive(sub: SubscriptionRow, now = Date.now()): boolean {
  return (
    sub.planSource === "admin" &&
    sub.plan !== "free" &&
    (!sub.planExpiresAt || sub.planExpiresAt.getTime() > now)
  );
}

/**
 * Dodo access rules: "active" lasts to the period end plus a grace window;
 * "cancelled" keeps access until the period it was paid for ends; on_hold,
 * failed and expired have no access.
 */
function dodoAccess(sub: SubscriptionRow, now: number): boolean {
  const end = sub.currentPeriodEnd?.getTime() ?? null;
  if (sub.status === "active") return end == null || now <= end + RENEWAL_GRACE_MS;
  if (sub.status === "cancelled") return end != null && now <= end;
  return false;
}

/** A paying customer: a Dodo subscription that currently grants access. */
export function isPayingSubscription(sub: SubscriptionRow, now = Date.now()): boolean {
  return Boolean(sub.dodoSubscriptionId) && dodoAccess(sub, now);
}

/**
 * Current plan for a workspace: an active admin grant, else a Dodo
 * subscription within its period, else free.
 */
export async function getCurrentSubscription(
  workspaceId: string,
): Promise<SubscriptionStatusResult> {
  const sub = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, workspaceId),
  });

  const configured = isBillingConfigured();
  const now = Date.now();
  const base = {
    currentPeriodEnd: sub?.currentPeriodEnd?.toISOString() ?? null,
    provider: sub?.dodoSubscriptionId ? ("dodo" as const) : null,
    providerSubscriptionId: sub?.dodoSubscriptionId ?? null,
    configured,
    planExpiresAt: sub?.planExpiresAt?.toISOString() ?? null,
  };

  if (sub && isGrantActive(sub, now)) {
    return { ...base, plan: sub.plan, status: "active", active: true, planSource: "admin" };
  }

  // Dodo sells one plan (pro). An expired admin grant falls back to it when
  // the workspace also pays through Dodo.
  // A non-free row without a recorded source predates plan_source and is
  // Dodo-driven (the 0038 backfill marks those "dodo").
  const paidPlan: PlanId | null =
    sub && sub.planSource !== "admin" && sub.plan !== "free"
      ? sub.plan
      : sub?.planSource === "admin" && sub.dodoSubscriptionId
        ? "pro"
        : null;
  if (!sub || !paidPlan) {
    return {
      ...base,
      plan: "free",
      status: "active",
      active: false,
      planSource: sub?.planSource === "admin" ? "admin" : "default",
    };
  }

  return {
    ...base,
    plan: paidPlan,
    status: sub.status,
    active: dodoAccess(sub, now),
    planSource: "dodo",
  };
}

/** Paid plans with their feature bullets + descriptions, for the Billing page. */
export interface BillingPlanDisplay {
  id: BillingPlanId;
  name: string;
  priceLabel: string;
  description: string;
  /** Widened from string[] — PLAN_FEATURES is a readonly tuple in contracts. */
  features: readonly string[];
  highlighted: boolean;
  trialPeriodDays?: number;
}

export function getBillingPlansDisplay(): BillingPlanDisplay[] {
  return BILLING_PLANS.map((p, i) => ({
    id: p.id,
    name: p.name,
    priceLabel: p.priceLabel,
    description: PLAN_DESCRIPTIONS[p.id],
    features: PLAN_FEATURES[p.id],
    highlighted: i === 0, // Pro is the only paid plan — the entry point
    trialPeriodDays: undefined,
  }));
}

/** List invoices from processed payment.succeeded webhook events. */
export async function getBillingInvoices(workspaceId: string): Promise<BillingInvoice[]> {
  if (!isBillingConfigured()) return [];
  const rows = await db
    .select({
      eventId: billingEvents.eventId,
      type: billingEvents.type,
      workspaceId: billingEvents.workspaceId,
      payload: billingEvents.payload,
      processedAt: billingEvents.processedAt,
    })
    .from(billingEvents)
    .where(eq(billingEvents.type, "payment.succeeded"))
    .orderBy(desc(billingEvents.processedAt))
    .limit(50);

  const invoices: BillingInvoice[] = [];
  for (const r of rows) {
    if (r.workspaceId !== workspaceId) continue;
    const payload = r.payload as Record<string, unknown> | null;
    const amountMicro =
      typeof payload?.amount_available === "number"
        ? payload.amount_available
        : typeof payload?.amount === "number"
          ? payload.amount
          : null;
    if (amountMicro == null) continue;
    // Dodo amounts are in the minor currency unit (e.g. cents); Pro is $9.
    const dollars = amountMicro / 100;
    invoices.push({
      id: `INV-${r.processedAt.toISOString().slice(0, 10).replace(/-/g, "")}-${r.eventId.slice(0, 8)}`,
      date: r.processedAt.toISOString().slice(0, 10),
      amount: `$${dollars.toFixed(2)}`,
      status: "paid",
    });
  }
  return invoices;
}

/**
 * Verify and process an incoming Dodo webhook. Returns after ACKing; real
 * failures bubble up so Dodo retries the delivery.
 */
export async function handleWebhook(
  rawBody: string,
  headers: Record<string, string>,
): Promise<WebhookHandleResult> {
  const env = getEnv();
  const eventId = headers["webhook-id"] ?? "";
  if (!eventId) throw new AppError(400, "missing_webhook_id", "Missing webhook-id header");

  const client = getDodoClient();

  let event: DodoWebhookEvent;
  if (env.DODO_PAYMENTS_WEBHOOK_KEY) {
    try {
      event = client.webhooks.unwrap(rawBody, {
        headers: {
          "webhook-id": headers["webhook-id"] ?? "",
          "webhook-signature": headers["webhook-signature"] ?? "",
          "webhook-timestamp": headers["webhook-timestamp"] ?? "",
        },
      });
    } catch {
      throw new AppError(401, "invalid_signature", "Invalid Dodo webhook signature");
    }
  } else {
    // Webhooks are strictly verified everywhere except the local dev loop.
    // Test environments (vitest) skip verification explicitly via NODE_ENV=test.
    if (env.NODE_ENV !== "development") {
      throw new AppError(503, "billing_not_configured", "DODO_PAYMENTS_WEBHOOK_KEY is not set");
    }
    logger.warn({ eventId }, "webhook secret not configured — accepting unsigned event in dev");
    event = client.webhooks.unsafeUnwrap(rawBody);
  }

  const type = (event as { type?: string }).type ?? "unknown";

  // Idempotency: claim the event id first so concurrent Dodo retries can't
  // both pass the check-then-apply window (atomic via the primary key).
  const claimed = await db
    .insert(billingEvents)
    .values({
      eventId,
      type,
      workspaceId: resolveWorkspaceId(event),
      payload: JSON.parse(rawBody),
    })
    .onConflictDoNothing({ target: billingEvents.eventId })
    .returning({ eventId: billingEvents.eventId });
  if (claimed.length === 0) return { eventId, type, deduplicated: true };

  try {
    await applyWebhookEvent(event, eventTime(event, headers["webhook-timestamp"])); // throws → 500 → Dodo retries
  } catch (err) {
    // Release the claim so a retry can re-apply the event.
    await db.delete(billingEvents).where(eq(billingEvents.eventId, eventId)).catch(() => {});
    throw err;
  }

  return { eventId, type, deduplicated: false };
}

/**
 * When the event happened: Dodo's payload `timestamp`, else the signed
 * webhook-timestamp header (seconds), else now. Used to drop stale events.
 */
function eventTime(event: DodoWebhookEvent, headerSeconds: string | undefined): Date {
  const ts = (event as { timestamp?: unknown }).timestamp;
  if (typeof ts === "string" || ts instanceof Date) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const secs = Number(headerSeconds);
  if (Number.isFinite(secs) && secs > 0) return new Date(secs * 1000);
  return new Date();
}

/** Pull our workspace id out of the checkout metadata (best-effort). */
function resolveWorkspaceId(event: DodoWebhookEvent): string | null {
  const data = (event as unknown as { data?: { metadata?: Record<string, unknown> } }).data;
  const meta = data?.metadata;
  if (meta && typeof meta.workspace_id === "string") return meta.workspace_id;
  return null;
}

/**
 * Apply a verified event to our data. Subscription life-cycle events drive the
 * `subscriptions` row; payment events fulfill/refresh an account once paid.
 */
async function applyWebhookEvent(event: DodoWebhookEvent, eventAt: Date): Promise<void> {
  const type = (event as { type?: string }).type ?? "";
  const data = (event as unknown as { data?: Record<string, unknown> }).data ?? {};
  const metadata = (data.metadata as Record<string, unknown> | undefined) ?? {};
  const nextBillingDate = (data.next_billing_date as string | undefined) ?? null;
  const plan = (
    metadata.plan === "pro"
      ? metadata.plan
      : undefined
  ) as BillingPlanId | undefined;

  const productId = (data.product_id as string | undefined) ?? null;

  const customerId = ((data.customer as { customer_id?: unknown } | undefined)?.customer_id ??
    null) as string | null;
  const subscriptionId = (data.subscription_id as string | undefined) ?? null;

  // One-time payments for subscription products also drive activation.
  if (type === "payment.succeeded") {
    const workspaceId = resolveWorkspaceId(event) ?? (await findWorkspaceByDodoId(customerId, subscriptionId));
    if (workspaceId) {
      await upsertSubscription({
        workspaceId,
        plan,
        productId,
        status: "active",
        dodoCustomerId: customerId,
        dodoSubscriptionId: subscriptionId,
        currentPeriodEnd: nextBillingDate ? new Date(nextBillingDate) : undefined,
        eventAt,
      });
    }
    return;
  }

  // Subscription life-cycle events.
  const statusMap: Record<string, string> = {
    "subscription.active": "active",
    "subscription.renewed": "active",
    "subscription.plan_changed": "active",
    "subscription.on_hold": "on_hold",
    "subscription.cancelled": "cancelled",
    "subscription.expired": "expired",
    "subscription.failed": "failed",
  };
  const newStatus = statusMap[type];
  if (!newStatus) {
    logger.info({ type }, "ignored Dodo webhook event");
    return;
  }

  const workspaceId =
    resolveWorkspaceId(event) ?? (await findWorkspaceByDodoId(customerId, subscriptionId));
  if (!workspaceId) {
    logger.warn({ type, subscriptionId, customerId }, "Dodo webhook for unknown workspace — skipped");
    return;
  }

  await upsertSubscription({
    workspaceId,
    plan,
    productId,
    status: newStatus,
    dodoCustomerId: customerId,
    dodoSubscriptionId: subscriptionId,
    currentPeriodEnd: nextBillingDate ? new Date(nextBillingDate) : undefined,
    eventAt,
  });
}

interface UpsertParams {
  workspaceId: string;
  plan?: BillingPlanId;
  productId?: string | null;
  status: string;
  dodoCustomerId: string | null;
  dodoSubscriptionId?: string | null;
  currentPeriodEnd?: Date;
  /** When the event happened; older than the last applied event → ignored. */
  eventAt: Date;
}

/**
 * Idempotent upsert of the single subscription row per workspace.
 *
 * Out-of-order delivery: an event older than the newest one already applied
 * is ignored, so a late `payment.succeeded` cannot re-activate a cancelled
 * plan. An active admin grant keeps its plan; Dodo events then only update
 * the Dodo bookkeeping (status, ids, period end).
 */
async function upsertSubscription(p: UpsertParams): Promise<void> {
  const existing = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, p.workspaceId),
  });
  if (existing?.lastEventAt && p.eventAt.getTime() < existing.lastEventAt.getTime()) {
    logger.info(
      { workspaceId: p.workspaceId, status: p.status, eventAt: p.eventAt, lastEventAt: existing.lastEventAt },
      "ignored out-of-order Dodo event",
    );
    return;
  }
  const keepGrant = existing ? isGrantActive(existing) : false;
  // Never downgrade an existing plan because an event lacked plan metadata —
  // preserve the current plan (or derive from the purchased product).
  const dodoPlan =
    p.plan ??
    derivePlanFromProduct(p.productId ?? null) ??
    (existing?.planSource === "dodo" && existing.plan !== "free" ? existing.plan : "pro");
  const planFields = keepGrant
    ? {}
    : { plan: dodoPlan, planSource: "dodo" as const, planExpiresAt: null };
  const dodoFields = {
    status: p.status,
    dodoCustomerId: p.dodoCustomerId ?? existing?.dodoCustomerId ?? null,
    dodoSubscriptionId: p.dodoSubscriptionId ?? existing?.dodoSubscriptionId ?? null,
    // A cancel event may omit the billing date: keep the paid-through date.
    currentPeriodEnd: p.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
    lastEventAt: p.eventAt,
  };
  await db
    .insert(subscriptions)
    .values({ workspaceId: p.workspaceId, plan: dodoPlan, planSource: "dodo", ...dodoFields })
    .onConflictDoUpdate({
      target: subscriptions.workspaceId,
      set: { ...planFields, ...dodoFields, updatedAt: new Date() },
    });
}

/**
 * Admin plan grant (admin panel → Users). `plan: "free"` removes a grant; the
 * workspace then falls back to its Dodo subscription, if any.
 */
export async function grantPlan(
  workspaceId: string,
  plan: PlanId,
  expiresAt: Date | null,
): Promise<void> {
  const existing = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, workspaceId),
  });
  const fields =
    plan === "free"
      ? existing?.dodoSubscriptionId
        ? { plan: "pro" as const, planSource: "dodo" as const, planExpiresAt: null }
        : { plan: "free" as const, planSource: "default" as const, planExpiresAt: null }
      : { plan, planSource: "admin" as const, planExpiresAt: expiresAt };
  await db
    .insert(subscriptions)
    .values({ workspaceId, ...fields })
    .onConflictDoUpdate({
      target: subscriptions.workspaceId,
      set: { ...fields, updatedAt: new Date() },
    });
}

/** Map a purchased product id back to a plan when event metadata is absent. */
function derivePlanFromProduct(productId: string | null): BillingPlanId | undefined {
  if (!productId || !getEnv().DODO_PRODUCT_PRO) return undefined;
  if (productId === getEnv().DODO_PRODUCT_PRO) return "pro";
  return undefined;
}

/** Back-fill a workspace id by matching on provider customer / subscription ids. */
async function findWorkspaceByDodoId(
  customerId: string | null,
  subscriptionId: string | null,
): Promise<string | null> {
  if (!customerId && !subscriptionId) return null;
  const row = await db.query.subscriptions.findFirst({
    where: (s, { or }) =>
      or(
        customerId ? eq(s.dodoCustomerId, customerId) : undefined,
        subscriptionId ? eq(s.dodoSubscriptionId, subscriptionId) : undefined,
      ),
  });
  return row?.workspaceId ?? null;
}