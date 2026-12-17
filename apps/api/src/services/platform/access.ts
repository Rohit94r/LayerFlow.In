import type { PlanId } from "@layerflow/contracts";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { users } from "../../db/schema/auth";
import { usageLedger } from "../../db/schema/cost";
import { workspaces } from "../../db/schema/tenancy";
import { AppError } from "../../middleware/app-error";
import { getCurrentSubscription } from "../billing/dodo";
import { assertFreeTokens, isFreeModel } from "./free-tier";
import { getPlatformModel, isPriced, planAllows } from "./models";
import { getPlatformSettings, planCapMicro } from "./settings";
import { isWorkspaceOwnerSuspended } from "./suspension";

/**
 * Who may spend on LayerFlow's platform keys (D4).
 *
 * Managed access needs a plan cap above zero or remaining trial credit; there
 * is no "beta mode" where everyone is managed. The dollar ceilings themselves
 * (per-workspace monthly, global daily and monthly) are enforced atomically by
 * the budget reservation, not here: this is the cheap up-front gate that turns
 * a call away before a provider is touched and explains why.
 */

export interface ManagedAllowance {
  plan: PlanId;
  /** Plan cap for this month, micro-dollars. */
  planCapMicro: number;
  /** One-time trial credit left at the start of this month (free plan only). */
  trialRemainingMicro: number;
  /** What this workspace may spend on platform keys this month. */
  allowanceMicro: number;
}

function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * Trial credit still unused when this month began. Measured from the ledger
 * (durable) up to the start of the month, because this month's spend is
 * already counted by the monthly managed counter the allowance limits.
 */
async function trialRemainingAtMonthStart(workspaceId: string, trialMicro: number): Promise<number> {
  if (trialMicro <= 0) return 0;
  const [owner] = await db
    .select({ verified: users.emailVerified })
    .from(workspaces)
    .innerJoin(users, eq(users.id, workspaces.ownerUserId))
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  // The trial is for verified accounts only.
  if (!owner?.verified) return 0;
  const [row] = await db
    .select({ spent: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)` })
    .from(usageLedger)
    .where(
      and(
        eq(usageLedger.workspaceId, workspaceId),
        eq(usageLedger.keySource, "platform"),
        lt(usageLedger.createdAt, monthStart()),
      ),
    );
  return Math.max(0, trialMicro - Number(row?.spent ?? 0));
}

/** The effective plan for managed access: a lapsed subscription counts as free. */
export async function effectivePlan(workspaceId: string): Promise<PlanId> {
  const sub = await getCurrentSubscription(workspaceId);
  return sub.active ? sub.plan : "free";
}

export async function getManagedAllowance(workspaceId: string): Promise<ManagedAllowance> {
  const [settings, plan] = await Promise.all([getPlatformSettings(), effectivePlan(workspaceId)]);
  const cap = planCapMicro(settings, plan);
  const trial = plan === "free" ? await trialRemainingAtMonthStart(workspaceId, settings.trialCreditMicro) : 0;
  return { plan, planCapMicro: cap, trialRemainingMicro: trial, allowanceMicro: cap + trial };
}

export function aiPausedError(): AppError {
  return new AppError(
    503,
    "ai_paused",
    "Managed AI is paused by the operator. Calls with your own provider keys (BYOK) still work.",
  );
}

/**
 * Throws unless this workspace may call `model` on `provider` with a platform
 * key right now. Omit `model` for a provider-level check (picking candidates).
 */
export async function assertManagedAccess(input: {
  workspaceId: string;
  provider: string;
  model?: string;
}): Promise<ManagedAllowance> {
  const settings = await getPlatformSettings();
  if (settings.aiPaused) throw aiPausedError();
  if (await isWorkspaceOwnerSuspended(input.workspaceId)) {
    throw new AppError(403, "account_suspended", "This account is suspended.");
  }

  const allowance = await getManagedAllowance(input.workspaceId);

  if (input.model !== undefined) {
    const model = await getPlatformModel(input.model);
    if (!model || model.provider !== input.provider) {
      throw new AppError(
        400,
        "unknown_model",
        `"${input.model}" is not a managed model on ${input.provider}. Use a model from /api/models or your own provider key.`,
      );
    }
    if (!model.enabled || !isPriced(model)) {
      throw new AppError(403, "model_not_enabled", `"${input.model}" is not available on managed keys.`);
    }
    if (!planAllows(allowance.plan, model.minPlan)) {
      throw new AppError(
        402,
        "plan_model_not_included",
        `"${input.model}" needs the ${model.minPlan} plan. Upgrade, or use your own ${input.provider} key.`,
      );
    }
  }

  if (allowance.allowanceMicro <= 0) {
    throw new AppError(
      402,
      "managed_access_not_included",
      `Your ${allowance.plan} plan does not include managed AI. Upgrade, or add your own ${input.provider} key (BYOK).`,
    );
  }
  return allowance;
}

/**
 * Throws unless this workspace may call a free (self-hosted Ollama) model now:
 * not paused, not suspended, the model enabled, and free tokens left today.
 * No plan, trial or dollar allowance is needed (services/platform/free-tier).
 */
export async function assertFreeAccess(input: { workspaceId: string; model: string }): Promise<void> {
  const settings = await getPlatformSettings();
  if (settings.aiPaused) throw aiPausedError();
  if (await isWorkspaceOwnerSuspended(input.workspaceId)) {
    throw new AppError(403, "account_suspended", "This account is suspended.");
  }
  const model = await getPlatformModel(input.model);
  if (!model || !isFreeModel(model) || !model.enabled) {
    throw new AppError(403, "model_not_enabled", `"${input.model}" is not available as a free model.`);
  }
  await assertFreeTokens(input.workspaceId);
}

/**
 * Gate for any call on a LayerFlow platform key: free models check the daily
 * free-token allowance, every other model the managed (dollar) access rules.
 * Returns which kind of call it is, so the caller reserves and settles with
 * the right key source ("free" calls are never charged in dollars).
 */
export async function assertPlatformAccess(input: {
  workspaceId: string;
  provider: string;
  model?: string;
}): Promise<"free" | "platform"> {
  if (input.model !== undefined) {
    const model = await getPlatformModel(input.model);
    if (model && isFreeModel(model) && model.provider === input.provider) {
      await assertFreeAccess({ workspaceId: input.workspaceId, model: input.model });
      return "free";
    }
  }
  await assertManagedAccess(input);
  return "platform";
}
