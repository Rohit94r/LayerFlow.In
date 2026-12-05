import DodoPayments from "dodopayments";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { billingEvents, subscriptions } from "../../db/schema";
import { AppError } from "../../middleware/app-error";
import { getEnv } from "../../config/env";
import { logger } from "../../config/logger";
import {
  BILLING_PLANS,
  derivePlanFromProduct,
  getBillingPlan,
  getPlanProductId,
  isBillingPlanId,
  type BillingPlanId,
} from "./plans";
// Plan copy/features live in contracts so the pricing page renders the exact
// same list the API enforces. Re-exported here to keep this import site stable.
import {
  PLAN_DESCRIPTIONS,
  PLAN_FEATURES,
  PLAN_RANK,
  type PlanId,
} from "@layerflow/contracts";

/** The unexported types above come straight off the SDK client instance so
 * they can never drift from the installed version. */
type DodoClient = InstanceType<typeof DodoPayments>;
type DodoWebhookEvent = ReturnType<DodoClient["webhooks"]["unwrap"]>;
type CheckoutSessionParams = NonNullable<Parameters<DodoClient["checkoutSessions"]["create"]>[0]>;
type ChangePlanParams = Parameters<DodoClient["subscriptions"]["changePlan"]>[1];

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
  /** Formatted in the payment's currency, e.g. "₹999.00". */
  amount: string;
  /** ISO 4217 code of the payment. */
  currency: string;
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
/**
 * Run a Dodo SDK call. A provider that is unreachable or refuses the request
 * is a 502 with a plain message, not an anonymous 500 (found by the browser
 * sweep: the Upgrade button answered 500 when the provider said 401).
 */
export async function callDodo<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    const detail = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
    logger.error({ err: detail }, "dodo call failed");
    throw new AppError(
      502,
      "billing_provider_error",
      "The payment provider could not complete this request. Nothing was charged. Try again shortly.",
    );
  }
}

export function getDodoClient(): DodoPayments {
  const env = getEnv();
  if (!env.DODO_PAYMENTS_API_KEY) {
    throw new AppError(503, "billing_not_configured", "Dodo Payments is not configured");
  }
  return new DodoPayments({
    bearerToken: env.DODO_PAYMENTS_API_KEY,
    // The SDK refuses `environment` together with a base URL; the base URL is a test-only knob.
    ...(env.DODO_PAYMENTS_BASE_URL
      ? { baseURL: env.DODO_PAYMENTS_BASE_URL }
      : { environment: env.DODO_PAYMENTS_ENVIRONMENT }),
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

  // One subscription per workspace: a paying customer switches plans through
  // changeSubscriptionPlan, never a second checkout (that would bill twice).
  const existing = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, workspaceId),
  });
  if (existing && isPayingSubscription(existing)) {
    throw new AppError(
      409,
      "subscription_exists",
      "This workspace already has a subscription. Change plans from the billing page instead.",
    );
  }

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
  const session = await callDodo(() => client.checkoutSessions.create(body));

  if (!session.checkout_url) {
    throw new AppError(
      422,
      "checkout_failed",
      "Dodo returned no checkout URL. Confirm the product is a subscription product.",
    );
  }

  return { checkoutUrl: session.checkout_url, sessionId: session.session_id };
}

export interface ChangePlanResult {
  plan: BillingPlanId;
  /** "immediately" for an upgrade, "next_billing_date" for a downgrade. */
  effectiveAt: "immediately" | "next_billing_date";
  /** Set when Dodo needs the customer to pay the difference on a hosted page. */
  paymentUrl: string | null;
}

/**
 * Move a paying workspace between Pro and Max with Dodo's change-plan API
 * (POST /subscriptions/{id}/change-plan). Nothing changes here: the plan
 * switches when the verified `subscription.plan_changed` webhook arrives,
 * exactly like a first purchase waits for `subscription.active`.
 *
 * Upgrades apply now and bill the prorated difference; downgrades are
 * scheduled for the next billing date and bill nothing now, so the customer
 * keeps the Max allowance they already paid for.
 */
export async function changeSubscriptionPlan(
  workspaceId: string,
  planId: BillingPlanId,
): Promise<ChangePlanResult> {
  const plan = getBillingPlan(planId);
  const productId = getPlanProductId(plan.id);
  const sub = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, workspaceId),
  });
  if (!sub || !sub.dodoSubscriptionId || !isPayingSubscription(sub)) {
    throw new AppError(409, "no_subscription", "No active subscription to change. Start a checkout instead.");
  }
  const current: BillingPlanId = sub.dodoPlan ?? (isBillingPlanId(sub.plan) ? sub.plan : "pro");
  if (current === plan.id) {
    throw new AppError(409, "same_plan", `This workspace is already on ${plan.name}.`);
  }
  const upgrade = PLAN_RANK[plan.id] > PLAN_RANK[current];
  const body: ChangePlanParams = {
    product_id: productId,
    quantity: 1,
    proration_billing_mode: upgrade ? "prorated_immediately" : "do_not_bill",
    effective_at: upgrade ? "immediately" : "next_billing_date",
    metadata: { workspace_id: workspaceId, plan: plan.id },
  };
  const res = await callDodo(() => getDodoClient().subscriptions.changePlan(sub.dodoSubscriptionId as string, body));
  return {
    plan: plan.id,
    effectiveAt: body.effective_at ?? "immediately",
    paymentUrl: res?.payment_link ?? null,
  };
}

/**
 * A one-time link to Dodo's hosted customer portal (change card, cancel,
 * invoices) for the workspace's Dodo customer.
 */
export async function createPortalSession(workspaceId: string): Promise<{ url: string }> {
  const env = getEnv();
  const sub = await db.query.subscriptions.findFirst({
    where: (s, { eq }) => eq(s.workspaceId, workspaceId),
  });
  if (!sub?.dodoCustomerId) {
    throw new AppError(404, "no_billing_customer", "This workspace has no billing account yet.");
  }
  const returnUrl = (env.DODO_PAYMENTS_RETURN_URL ?? `${env.WEB_URL}/billing`).replace(/\/+$/, "");
  const session = await callDodo(() =>
    getDodoClient().customers.customerPortal.create(sub.dodoCustomerId as string, {
      return_url: returnUrl,
    }),
  );
  if (!session?.link) {
    throw new AppError(502, "portal_failed", "The billing portal did not return a link.");
  }
  return { url: session.link };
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

  // An expired admin grant falls back to the plan the workspace pays for
  // through Dodo (dodo_plan, 0041; before Max existed only Pro was sold).
  // A non-free row without a recorded source predates plan_source and is
  // Dodo-driven (the 0038 backfill marks those "dodo").
  const paidPlan: PlanId | null =
    sub && sub.planSource !== "admin" && sub.plan !== "free"
      ? sub.plan
      : sub?.planSource === "admin" && sub.dodoSubscriptionId
        ? (sub.dodoPlan ?? "pro")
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
    highlighted: i === 0, // Pro is the entry paid plan
    trialPeriodDays: undefined,
  }));
}

/**
 * Format an amount in the currency's minor unit (paise, cents) for display:
 * formatMinorUnits(99900, "INR") → "₹999.00" (Indian digit grouping).
 * Unknown currency codes fall back to "<amount> <CODE>".
 */
export function formatMinorUnits(amountMinor: number, currency: string): string {
  const code = currency.toUpperCase();
  try {
    const locale = code === "INR" ? "en-IN" : "en-US";
    const fmt = new Intl.NumberFormat(locale, { style: "currency", currency: code });
    const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
    return fmt.format(amountMinor / 10 ** digits);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${code}`;
  }
}

/** Amount (minor units) and currency of a stored payment.succeeded event. */
function invoiceAmount(payload: unknown): { amount: number; currency: string } | null {
  const event = (payload ?? {}) as Record<string, unknown>;
  // The stored payload is the whole webhook body; the payment is under `data`.
  const data = (event.data ?? event) as Record<string, unknown>;
  const amount =
    typeof data.total_amount === "number"
      ? data.total_amount
      : typeof data.amount === "number"
        ? data.amount
        : null;
  if (amount == null) return null;
  const currency =
    typeof data.currency === "string" && /^[A-Za-z]{3}$/.test(data.currency)
      ? data.currency
      : getEnv().DODO_BILLING_CURRENCY;
  return { amount, currency };
}

/**
 * Paid invoices for one workspace, newest first, from processed
 * payment.succeeded webhook events. Filtered by workspace in SQL, before the
 * limit, so other workspaces' payments can never crowd this one out.
 */
export async function getBillingInvoices(workspaceId: string, limit = 50): Promise<BillingInvoice[]> {
  if (!isBillingConfigured()) return [];
  const rows = await db
    .select({
      eventId: billingEvents.eventId,
      payload: billingEvents.payload,
      processedAt: billingEvents.processedAt,
    })
    .from(billingEvents)
    .where(and(eq(billingEvents.type, "payment.succeeded"), eq(billingEvents.workspaceId, workspaceId)))
    .orderBy(desc(billingEvents.processedAt))
    .limit(limit);

  const invoices: BillingInvoice[] = [];
  for (const r of rows) {
    const money = invoiceAmount(r.payload);
    if (!money) continue;
    invoices.push({
      id: `INV-${r.processedAt.toISOString().slice(0, 10).replace(/-/g, "")}-${r.eventId.slice(0, 8)}`,
      date: r.processedAt.toISOString().slice(0, 10),
      amount: formatMinorUnits(money.amount, money.currency),
      currency: money.currency.toUpperCase(),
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
      workspaceId: resolveWorkspaceId(event) ?? (await workspaceForEvent(event)),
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

/** Workspace for an event without metadata: match the Dodo customer / subscription. */
async function workspaceForEvent(event: DodoWebhookEvent): Promise<string | null> {
  const data = (event as unknown as { data?: Record<string, unknown> }).data ?? {};
  const customerId = (data.customer as { customer_id?: unknown } | undefined)?.customer_id;
  const subscriptionId = data.subscription_id;
  return findWorkspaceByDodoId(
    typeof customerId === "string" ? customerId : null,
    typeof subscriptionId === "string" ? subscriptionId : null,
  );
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
  const productId = (data.product_id as string | undefined) ?? null;
  // The purchased product is authoritative: after a plan change the
  // subscription's metadata still names the plan of the original checkout.
  const metadataPlan = isBillingPlanId(metadata.plan) ? metadata.plan : undefined;
  const productPlan = derivePlanFromProduct(productId);

  const customerId = ((data.customer as { customer_id?: unknown } | undefined)?.customer_id ??
    null) as string | null;
  const subscriptionId = (data.subscription_id as string | undefined) ?? null;

  // One-time payments for subscription products also drive activation.
  if (type === "payment.succeeded") {
    const workspaceId = resolveWorkspaceId(event) ?? (await findWorkspaceByDodoId(customerId, subscriptionId));
    if (workspaceId) {
      await upsertSubscription({
        workspaceId,
        // A payment carries no product id and its metadata may be stale after
        // a plan change, so the metadata only names the plan on first activation.
        plan: productPlan,
        planHint: metadataPlan,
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
    plan: productPlan ?? metadataPlan,
    status: newStatus,
    dodoCustomerId: customerId,
    dodoSubscriptionId: subscriptionId,
    currentPeriodEnd: nextBillingDate ? new Date(nextBillingDate) : undefined,
    eventAt,
  });
}

interface UpsertParams {
  workspaceId: string;
  /** The plan the event proves (product id, or subscription-event metadata). */
  plan?: BillingPlanId;
  /** Used only when the workspace has no Dodo plan yet (first payment). */
  planHint?: BillingPlanId;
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
  // Never change a plan because an event lacked plan information: keep the
  // current Dodo plan; the first activation may use the checkout metadata.
  const previousDodoPlan: BillingPlanId | undefined =
    existing?.dodoPlan ??
    (existing?.planSource === "dodo" && isBillingPlanId(existing.plan) ? existing.plan : undefined);
  const dodoPlan: BillingPlanId = p.plan ?? previousDodoPlan ?? p.planHint ?? "pro";
  const planFields = keepGrant
    ? {}
    : { plan: dodoPlan, planSource: "dodo" as const, planExpiresAt: null };
  const dodoFields = {
    dodoPlan,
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
        ? { plan: existing.dodoPlan ?? ("pro" as const), planSource: "dodo" as const, planExpiresAt: null }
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