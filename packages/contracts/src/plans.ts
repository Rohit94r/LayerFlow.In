import { z } from "zod";

/**
 * SINGLE SOURCE OF TRUTH FOR PRICING (docs/PRODUCT-V1.md §5.5, Appendix A §11).
 *
 * The API imports this for checkout and plan gating, the web for the pricing
 * page, the landing plan cards and the billing page. Never write a price,
 * label or plan feature anywhere else.
 *
 * Plans: Free ₹0 (trial), Pro ₹999/month, Max ₹1,999/month. Prices are a
 * pricing experiment (spec §5.5); the managed-AI allowance behind each plan is
 * an admin setting (apps/api/src/services/platform/settings.ts) and must stay
 * below the price.
 *
 * `team` is a LEGACY value: it was granted by hand before V1 and may still be
 * stored in `subscriptions.plan` or `platform_models.min_plan`. It stays
 * readable (and ranks like Max) but is never sold or offered in a picker.
 */

export const PLAN_IDS = ["free", "pro", "max", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** Plans a customer can see and choose, in display order. */
export const PUBLIC_PLAN_IDS = ["free", "pro", "max"] as const;
export type PublicPlanId = (typeof PUBLIC_PLAN_IDS)[number];

/** Self-serve paid plans, each with its own Dodo product. */
export const PAID_PLAN_IDS = ["pro", "max"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

/** Legacy plan values kept readable for stored data. */
export const LEGACY_PLAN_IDS = ["team"] as const;

/** ISO 4217 currency every listed price is in. */
export const PLAN_CURRENCY = "INR" as const;

/** Monthly price in whole rupees. Legacy Team has no list price. */
export const PLAN_PRICES: Record<PlanId, number> = {
  free: 0,
  pro: 999,
  max: 1_999,
  team: 0,
};

export const PLAN_LABELS: Record<PlanId, string> = {
  free: "Free",
  pro: "Pro",
  max: "Max",
  team: "Team (legacy)",
};

/** Marketing blurb per plan. Used on the pricing page and in checkout copy. */
export const PLAN_DESCRIPTIONS: Record<PlanId, string> = {
  free: "A trial of LayerFlow with limited managed AI credits. No card required.",
  pro: "Managed AI for one developer: chat, the coding CLI and shared project context.",
  max: "A larger AI allowance, premium models and more scheduled agents.",
  team: "Legacy plan kept for existing workspaces. Not available for new purchases.",
};

/**
 * Scheduled (persistent) agents a workspace may have enabled at once. The
 * agents API enforces this; the pricing page renders the same number.
 */
export const PLAN_SCHEDULED_AGENT_LIMITS: Record<PlanId, number> = {
  free: 1,
  pro: 2,
  max: 5,
  team: 5,
};

/** Scheduled-agent limit for a plan (unknown values get the Free limit). */
export function scheduledAgentLimit(plan: PlanId): number {
  return PLAN_SCHEDULED_AGENT_LIMITS[plan] ?? PLAN_SCHEDULED_AGENT_LIMITS.free;
}

function agentsLine(plan: PlanId): string {
  const n = PLAN_SCHEDULED_AGENT_LIMITS[plan];
  return plan === "max" ? `Up to ${n} scheduled agents` : `${n} scheduled agent${n === 1 ? "" : "s"}`;
}

/**
 * Plan feature bullets for the pricing page, landing cards and billing page.
 * Only list what the product does; a bullet here is a promise.
 */
export const PLAN_FEATURES: Record<PlanId, readonly string[]> = {
  free: [
    "Trial: limited managed AI credits",
    "lf coding CLI",
    "Chat workspace",
    agentsLine("free"),
    "Optional BYOK: use your own provider keys",
  ],
  pro: [
    "Managed AI models, no provider keys needed",
    "Monthly AI allowance with a hard stop",
    "Shared project context across chat, CLI and agents",
    "lf coding CLI with plan and build modes",
    agentsLine("pro"),
    "Optional BYOK",
  ],
  max: [
    "Everything in Pro",
    "Larger monthly AI allowance",
    "Premium models",
    "Priority support",
    agentsLine("max"),
  ],
  team: ["Legacy plan: the same limits as Max", "Not available for new purchases"],
};

/** One row of the "Compare plans" table. */
export interface PlanComparisonRow {
  label: string;
  values: Record<PublicPlanId, string | boolean>;
}

/** The "Compare plans" table, built from the same numbers as the cards. */
export const PLAN_COMPARISON: readonly PlanComparisonRow[] = [
  {
    label: "Price",
    values: {
      free: formatPlanPrice("free"),
      pro: `${formatPlanPrice("pro")}/month`,
      max: `${formatPlanPrice("max")}/month`,
    },
  },
  {
    label: "Managed AI credits",
    values: { free: "Trial credits", pro: "Monthly allowance", max: "About 2× Pro" },
  },
  { label: "Premium models", values: { free: false, pro: false, max: true } },
  {
    label: "Scheduled agents",
    values: {
      free: String(PLAN_SCHEDULED_AGENT_LIMITS.free),
      pro: String(PLAN_SCHEDULED_AGENT_LIMITS.pro),
      max: `Up to ${PLAN_SCHEDULED_AGENT_LIMITS.max}`,
    },
  },
  { label: "lf coding CLI", values: { free: true, pro: true, max: true } },
  { label: "Chat workspace", values: { free: true, pro: true, max: true } },
  { label: "Shared project context", values: { free: false, pro: true, max: true } },
  { label: "Optional BYOK", values: { free: true, pro: true, max: true } },
  { label: "Hard stop at the allowance", values: { free: true, pro: true, max: true } },
  { label: "Priority support", values: { free: false, pro: false, max: true } },
];

/** Rank for plan comparisons. Legacy Team ranks with Max. */
export const PLAN_RANK: Record<PlanId, number> = { free: 0, pro: 1, max: 2, team: 2 };

/** Schema for validating a plan id coming off the wire (legacy values included). */
export const planIdSchema = z.enum(PLAN_IDS);
export type PlanIdParsed = z.infer<typeof planIdSchema>;

/** Schema for a plan that can be bought at checkout. */
export const paidPlanIdSchema = z.enum(PAID_PLAN_IDS);

/** True when `plan` is allowed to use a feature whose lowest plan is `feature`. */
export function planIncludes(plan: PlanId, feature: PlanId): boolean {
  return PLAN_RANK[plan] >= PLAN_RANK[feature];
}

/**
 * Format a rupee amount with Indian digit grouping: 999 → "₹999",
 * 199999 → "₹1,99,999". Whole rupees unless `fractionDigits` is given.
 */
export function formatInr(rupees: number, fractionDigits = 0): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(rupees);
}

/** "₹0", "₹999", "₹1,999". */
export function formatPlanPrice(plan: PlanId): string {
  return formatInr(PLAN_PRICES[plan]);
}
