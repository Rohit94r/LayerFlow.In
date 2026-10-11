import { AppError } from "../../middleware/app-error";
import { getEnv } from "../../config/env";
import {
  PLAN_IDS,
  PLAN_LABELS,
  PLAN_PRICES,
  type PlanId,
} from "@layerflow/contracts";

/**
 * Plans are defined ONCE in @layerflow/contracts/src/plans.ts and re-exported
 * here. Do not re-declare prices, labels or features in this file — that is
 * how we ended up with three price sheets that disagreed.
 */
export type BillingPlanId = Extract<PlanId, "pro">;

export interface BillingPlan {
  id: BillingPlanId;
  name: string;
  priceLabel: string;
}

/** Self-serve paid plans. Team is sales-led and has no Dodo product. */
export const BILLING_PLANS: BillingPlan[] = (["pro"] as const).map((id) => ({
  id,
  name: PLAN_LABELS[id],
  priceLabel: `$${PLAN_PRICES[id]}/mo`,
}));

export function getBillingPlan(id: string): BillingPlan {
  const plan = BILLING_PLANS.find((p) => p.id === id);
  if (!plan) throw new AppError(400, "unknown_plan", `Unknown plan: ${id}`);
  return plan;
}

/** Every plan id the API accepts. Free is legitimate; it just isn't chargeable. */
export const VALID_PLAN_IDS = PLAN_IDS;

/** True when the id names a plan we actually sell. */
export function isKnownPlan(id: string): id is PlanId {
  return (PLAN_IDS as readonly string[]).includes(id);
}

/**
 * Map a paid plan to its Dodo product id. Throws 503 until the admin wires it
 * up in env — deliberately loud, so we never silently charge the wrong amount.
 */
export function getPlanProductId(plan: BillingPlanId | string): string {
  const env = getEnv();
  const ids: Record<BillingPlanId, string | undefined> = {
    pro: env.DODO_PRODUCT_PRO,
  };
  const productId = ids[plan as BillingPlanId];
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