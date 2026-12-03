import type { PlatformModel } from "@layerflow/contracts";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client";
import { providerKeys } from "../../db/schema/gateway";
import { AppError } from "../../middleware/app-error";
import { assertManagedAccess } from "./access";
import { isPriced, listPlatformModels, planAllows } from "./models";
import { resolvePlatformKey } from "./providers";

export interface AvailableModel extends PlatformModel {
  /** How the workspace reaches it: its own key, or the platform key. */
  via: "byok" | "platform";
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

  const platformKey = new Map<string, boolean>();
  const hasPlatformKey = async (provider: string) => {
    if (!platformKey.has(provider)) platformKey.set(provider, Boolean(await resolvePlatformKey(provider)));
    return platformKey.get(provider)!;
  };

  const out: AvailableModel[] = [];
  for (const m of models) {
    if (byok.has(m.provider)) {
      out.push({ ...m, via: "byok" });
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
