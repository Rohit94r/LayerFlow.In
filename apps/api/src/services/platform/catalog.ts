import type { PlatformModel } from "@layerflow/contracts";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client";
import { providerKeys } from "../../db/schema/gateway";
import { AppError } from "../../middleware/app-error";
import { assertManagedAccess } from "./access";
import { isFreeModel } from "./free-tier";
import { isPriced, listPlatformModels, planAllows } from "./models";
import { getPlatformSettings } from "./settings";
import { isWorkspaceOwnerSuspended } from "./suspension";
import { resolvePlatformKey } from "./providers";

export interface AvailableModel extends PlatformModel {
  /** How the workspace reaches it: its own key, the platform key, or free (token allowance). */
  via: "byok" | "platform" | "free";
}

/**
 * Models a workspace can call right now: every model of a provider it holds a
 * BYOK key for, plus the enabled, priced models its plan includes on a
 * configured platform provider (when managed AI is open to it at all).
 */
export async function listAvailableModels(workspaceId: string): Promise<AvailableModel[]> {
  const [models, byokRows] = await Promise.all([
    listPlatformModels(),
    db
      .select({ provider: providerKeys.provider })
      .from(providerKeys)
      .where(and(eq(providerKeys.workspaceId, workspaceId), isNull(providerKeys.revokedAt))),
  ]);
  const byok = new Set(byokRows.map((r) => r.provider));

  let managedPlan: Awaited<ReturnType<typeof assertManagedAccess>>["plan"] | null = null;
  try {
    managedPlan = (await assertManagedAccess({ workspaceId, provider: "platform" })).plan;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
  }

  // Free hosted models need no plan: only that AI is on, the account is in
  // good standing and free models are switched on. Today's remaining tokens
  // are not checked here, so a model stays listed (and explains itself) when
  // the allowance runs out.
  const settings = await getPlatformSettings();
  const freeOpen =
    !settings.aiPaused && settings.freeTokensPerDay > 0 && !(await isWorkspaceOwnerSuspended(workspaceId));

  const platformKey = new Map<string, boolean>();
  const hasPlatformKey = async (provider: string) => {
    if (!platformKey.has(provider)) platformKey.set(provider, Boolean(await resolvePlatformKey(provider)));
    return platformKey.get(provider)!;
  };

  const out: AvailableModel[] = [];
  for (const m of models) {
    if (byok.has(m.provider)) {
      out.push({ ...m, via: "byok" });
    } else if (isFreeModel(m)) {
      if (freeOpen && m.enabled && (await hasPlatformKey(m.provider))) out.push({ ...m, via: "free" });
    } else if (
      managedPlan &&
      m.enabled &&
      isPriced(m) &&
      planAllows(managedPlan, m.minPlan) &&
      (await hasPlatformKey(m.provider))
    ) {
      out.push({ ...m, via: "platform" });
    }
  }
  return out;
}
