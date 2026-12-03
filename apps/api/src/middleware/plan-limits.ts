import { getCurrentSubscription, isBillingConfigured } from "../services/billing/dodo";
import { assertManagedAccess, effectivePlan } from "../services/platform/access";
import { resolvePlatformKey } from "../services/platform/providers";
import { AppError } from "./app-error";

/**
 * Plan-based access for managed-mode AI calls (D4).
 *
 * When LayerFlow's own platform keys are used (not BYOK), a workspace needs a
 * managed allowance: a plan cap above zero or remaining trial credit (admin
 * panel → Settings). There is no "beta mode" where everyone is managed.
 * Which models a plan may use is per model (`minPlan`), checked when the key
 * is resolved for a specific model. BYOK calls are never gated — the user pays
 * the provider directly.
 */

export function getPlanForWorkspace(workspaceId: string): ReturnType<typeof getCurrentSubscription> {
  return getCurrentSubscription(workspaceId);
}

/**
 * Cost report export is a Pro feature: free users are denied when billing is
 * configured. In beta mode (billing not configured) everything is allowed,
 * matching the rest of the plan-gated features.
 */
export async function canExportCostReports(
  workspaceId: string,
): Promise<{ allowed: boolean; plan: string; reason?: string }> {
  if (!isBillingConfigured()) {
    return { allowed: true, plan: "beta" };
  }
  const sub = await getCurrentSubscription(workspaceId);
  const plan = sub.active ? sub.plan : "free";
  if (plan !== "free") {
    return { allowed: true, plan };
  }
  return {
    allowed: false,
    plan,
    reason: "CSV/JSON cost reports are a Pro feature. Upgrade to export your spend.",
  };
}

/**
 * Whether a managed-mode call to a provider is allowed. True when:
 * - the user has BYOK for this provider (BYOK is never gated), or
 * - the provider has an enabled platform key, managed AI is not paused, the
 *   workspace owner is not suspended and the workspace has a managed allowance.
 */
export async function canUseManagedProvider(
  workspaceId: string,
  provider: string,
  hasByok: boolean,
): Promise<{ allowed: boolean; reason?: string; plan: string }> {
  // BYOK is always allowed — user pays provider directly.
  if (hasByok) {
    return { allowed: true, plan: "byok" };
  }

  if (!(await resolvePlatformKey(provider))) {
    return {
      allowed: false,
      plan: await effectivePlan(workspaceId),
      reason: `No managed ${provider} key is configured. Add your own ${provider} key (BYOK).`,
    };
  }
  try {
    const allowance = await assertManagedAccess({ workspaceId, provider });
    return { allowed: true, plan: allowance.plan };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { allowed: false, reason: err.message, plan: await effectivePlan(workspaceId) };
  }
}
