import { z } from "zod";

/**
 * SINGLE SOURCE OF TRUTH FOR PRICING.
 *
 * This file previously existed in three places that disagreed:
 *   - apps/api/src/services/billing/plans.ts   → Free / Pro $9
 *   - apps/web/lib/data/marketing.ts          → Free $0 / Pro $19 / Team $49
 *   - README.md / context.md                  → Free $0 / Starter $5 / Pro $14
 *
 * Three price sheets for one product is how a customer gets told two
 * different numbers. Both the API (for checkout + plan gating) and the
 * web (for the pricing page) now import from here.
 */

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** Price in whole USD. Pro is the only self-serve paid plan today. */
export const PLAN_PRICES: Record<PlanId, number> = {
  free: 0,
  pro: 9,
  // Team is sales-led. Quoted per contract, not listed.
  team: 0,
};

export const PLAN_LABELS: Record<PlanId, string> = {
  free: "Developer",
  pro: "Pro",
  team: "Team",
};

/** Marketing blurb per plan. Used on the pricing page and in checkout copy. */
export const PLAN_DESCRIPTIONS: Record<PlanId, string> = {
  free: "Cap your spend and route through the gateway. No card required.",
  pro: "For solo devs and freelancers who want real AI spend control without markup.",
  team: "For engineering squads that need shared budgets and per-tenant attribution.",
};

/**
 * Server-enforced plan features. The API gates on these; the pricing page
 * renders the same list. Keeping them together is what stops us selling a
 * feature that does not exist (PDF exports were exactly that).
 */
export const PLAN_FEATURES: Record<PlanId, readonly string[]> = {
  free: [
    "OpenAI-compatible gateway",
    "BYOK — your provider keys",
    "20 gateway messages/day (hard-capped)",
    "Hard budget caps + 50/80/100% alerts",
    "Usage history",
    "Community support",
  ],
  pro: [
    "Unlimited gateway requests (no demo cap)",
    "BYOK vault — provider keys + custom base URLs",
    "Per-project spend with a single header",
    "Hard budget caps + email alerts at 50/80/100%",
    "Usage history — model, tokens, project, cost",
    "Usage history exports (CSV / JSON)",
    "lf CLI direct mode + lf config",
    "Loose-key mode — keys never stored or logged",
  ],
  team: [
    "Everything in Pro",
    "Unlimited seats",
    "Team-wide budget caps",
    "Shared key vault + audit log",
    "Per-tenant cost attribution",
    "Priority support",
  ],
};

/** Features that require a paid plan. Used by plan-gate middleware. */
export const PAID_PLAN_IDS: readonly PlanId[] = ["pro", "team"];

/** Schema for validating a plan id coming off the wire. */
export const planIdSchema = z.enum(PLAN_IDS);
export type PlanIdParsed = z.infer<typeof planIdSchema>;

/** True when `plan` is allowed to use `feature`. */
export function planIncludes(plan: PlanId, feature: PlanId): boolean {
  if (plan === "team") return true;
  if (plan === "pro") return feature === "free" || feature === "pro";
  return feature === "free";
}