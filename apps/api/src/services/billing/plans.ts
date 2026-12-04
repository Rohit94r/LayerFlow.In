import { AppError } from "../../middleware/app-error";
import { getEnv } from "../../config/env";
import {
  PAID_PLAN_IDS,
  PLAN_IDS,
  PLAN_LABELS,
  formatPlanPrice,
  type PaidPlanId,
  type PlanId,
} from "@layerflow/contracts";

/**
 * Plans are defined ONCE in @layerflow/contracts/src/plans.ts and re-exported
 * here. Do not re-declare prices, labels or features in this file — that is
 * how we ended up with three price sheets that disagreed.
 */
export type BillingPlanId = PaidPlanId;

export interface BillingPlan {
  id: BillingPlanId;
  name: string;
  priceLabel: string;
}

/** Self-serve paid plans (Pro, Max), each sold as its own Dodo product. */
export const BILLING_PLANS: BillingPlan[] = PAID_PLAN_IDS.map((id) => ({
  id,
  name: PLAN_LABELS[id],
  priceLabel: `${formatPlanPrice(id)}/mo`,
}));

export function isBillingPlanId(id: unknown): id is BillingPlanId {
  return typeof id === "string" && (PAID_PLAN_IDS as readonly string[]).includes(id);
}

export function getBillingPlan(id: string): BillingPlan {
  const plan = BILLING_PLANS.find((p) => p.id === id);
  if (!plan) throw new AppError(400, "unknown_plan", `Unknown plan: ${id}`);
  return plan;
}

/** Every plan id the API accepts. Free is legitimate; it just isn't chargeable. */
export const VALID_PLAN_IDS = PLAN_IDS;

/** True when the id names a plan we know (including legacy values). */
export function isKnownPlan(id: string): id is PlanId {
  return (PLAN_IDS as readonly string[]).includes(id);
}

function productIds(): Record<BillingPlanId, string | undefined> {
  const env = getEnv();
  return { pro: env.DODO_PRODUCT_PRO, max: env.DODO_PRODUCT_MAX };
}

/**
 * Map a paid plan to its Dodo product id. Throws 503 until the admin wires it
 * up in env — deliberately loud, so we never silently charge the wrong amount.
 */
export function getPlanProductId(plan: BillingPlanId | string): string {
  const productId = productIds()[plan as BillingPlanId];
  if (!productId) {
    throw new AppError(
      503,
      "billing_not_configured",
      `Dodo product not configured for plan "${plan}" (set DODO_PRODUCT_${(
        plan as string
      ).toUpperCase()} in your API env)`,
    );
  }
  return productId;
}

/** Map a purchased Dodo product id back to its plan; undefined when unknown. */
export function derivePlanFromProduct(productId: string | null | undefined): BillingPlanId | undefined {
  if (!productId) return undefined;
  const ids = productIds();
  return PAID_PLAN_IDS.find((plan) => ids[plan] === productId);
}
