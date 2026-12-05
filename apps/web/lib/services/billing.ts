// ─────────────────────────────────────────────────────────────
// Billing service — real Hono API calls for plans, subscription
// status, invoices, and checkout initiation.
// ─────────────────────────────────────────────────────────────

import { z } from "zod";
import type { PaidPlanId, PlanId } from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

const portalResponseSchema = z.object({ url: z.string().url() });
const changePlanResponseSchema = z.object({
  plan: z.enum(["pro", "max"]),
  effective_at: z.enum(["immediately", "next_billing_date"]),
  payment_url: z.string().url().nullable(),
});

export interface BillingPlanDisplay {
  id: PaidPlanId;
  name: string;
  priceLabel: string;
  description: string;
  features: string[];
  highlighted: boolean;
  trialPeriodDays?: number;
}

export interface SubscriptionStatus {
  plan: PlanId;
  status: string;
  currentPeriodEnd: string | null;
  provider: "dodo" | null;
  providerSubscriptionId: string | null;
  active: boolean;
  configured: boolean;
}

export interface BillingInvoice {
  id: string;
  date: string;
  /** Formatted in the payment currency, e.g. "₹999.00". */
  amount: string;
  currency?: string;
  status: "paid";
}

export interface BillingStatus {
  plans: BillingPlanDisplay[];
  subscription: SubscriptionStatus;
  invoices: BillingInvoice[];
}

export const billingService = {
  async getStatus(): Promise<BillingStatus> {
    const headers = await getServerCookieHeader();
    const [plansRes, statusRes, invoicesRes] = await Promise.all([
      apiFetch<{ plans: BillingPlanDisplay[] }>(
        "/api/billing/plans",
        { ...(headers.Cookie ? { headers } : {}) },
      ),
      apiFetch<{ status: SubscriptionStatus; configured: boolean }>(
        "/api/billing/status",
        { ...(headers.Cookie ? { headers } : {}) },
      ),
      apiFetch<{ invoices: BillingInvoice[] }>(
        "/api/billing/invoices",
        { ...(headers.Cookie ? { headers } : {}) },
      ).catch(() => ({ invoices: [] })),
    ]);

    return {
      plans: plansRes.plans,
      subscription: { ...statusRes.status, configured: statusRes.configured },
      invoices: invoicesRes.invoices,
    };
  },

  /**
   * POST /api/billing/portal — a one-time link to the payment provider's
   * customer portal (change card, cancel, invoices). Browser-side.
   */
  async portal(): Promise<{ url: string }> {
    return apiFetch("/api/billing/portal", { method: "POST" }, portalResponseSchema);
  },

  /**
   * POST /api/billing/change-plan — move a paying workspace between Pro and
   * Max. The plan switches when Dodo's webhook confirms it. Browser-side.
   */
  async changePlan(plan: PaidPlanId): Promise<z.infer<typeof changePlanResponseSchema>> {
    return apiFetch("/api/billing/change-plan", { method: "POST", body: { plan } }, changePlanResponseSchema);
  },

  async startCheckout(plan: PaidPlanId): Promise<{ checkout_url: string }> {
    const headers = await getServerCookieHeader();
    return apiFetch<{ checkout_url: string }>(
      "/api/billing/checkout",
      {
        method: "POST",
        body: { plan },
        ...(headers.Cookie ? { headers } : {}),
      },
    );
  },
};