import { and, eq, isNull } from "drizzle-orm";
import type { Provider } from "@layerflow/model-registry";
import { db } from "../../../db/client";
import { providerKeys } from "../../../db/schema/gateway";
import { AppError } from "../../../middleware/app-error";
import { decryptSecret } from "../../../services/crypto";
import { enforceDemoLimit, type DemoLimitInfo } from "../../demo/demo-limits";
import { assertPlatformAccess } from "../../platform/access";
import { resolvePlatformKey } from "../../platform/providers";
import { workspaces } from "../../../db/schema/tenancy";

/**
 * How a provider key was resolved for a single request. This drives the
 * "two key modes" of the AI spend firewall:
 *   - direct   → the caller supplied a key for THIS request only (no-store).
 *                Never written to the DB, never logged. Caps apply on the
 *                declared cost computed from the actual tokens used.
 *   - byok     → the workspace's own key, encrypted at rest in the vault.
 *   - platform → LayerFlow's managed key (admin panel, env fallback): plan-
 *                gated, demo-capped and hard-capped per plan and globally.
 *   - free     → a free hosted model (self-hosted Ollama): no dollar charge,
 *                limited by the account's daily free-token allowance.
 */
export type KeySource = "direct" | "byok" | "platform" | "free";

export interface ResolvedProviderKey {
  apiKey: string;
  source: KeySource;
  /** Custom base URL override (BYOK vault or platform slot) for OpenAI-compatible providers. */
  baseUrl?: string;
  /** Demo counters when the request consumed free managed usage. */
  demo?: DemoLimitInfo;
}

/** The workspace owner's user id (demo caps count per account). */
export async function ownerUserId(workspaceId: string): Promise<string> {
  const [row] = await db
    .select({ id: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row?.id ?? workspaceId;
}

/**
 * Source-aware key resolution:
 *
 * 1. `requestKey` present (direct/no-store): used verbatim for this request,
 *    never stored or logged. Budget caps still apply on the declared cost.
 * 2. Workspace BYOK key: decrypted from the vault, never gated.
 * 3. Platform key: refused unless managed access is allowed — not paused, a
 *    managed allowance, and (when `model` is given) an enabled, priced model
 *    the plan includes. Then counted against the free demo daily totals.
 *    Callers that know the model must pass it: a platform key is never used
 *    for a model the catalog cannot price.
 */
export async function resolveProviderApiKey(
  workspaceId: string,
  provider: Provider,
  opts?: { requestKey?: string; model?: string },
): Promise<ResolvedProviderKey> {
  if (opts?.requestKey) {
    return { apiKey: opts.requestKey, source: "direct" };
  }

  const row = await db.query.providerKeys.findFirst({
    where: and(
      eq(providerKeys.workspaceId, workspaceId),
      eq(providerKeys.provider, provider),
      isNull(providerKeys.revokedAt),
    ),
  });

  if (row) {
    try {
      return {
        apiKey: decryptSecret(row.ciphertext),
        source: "byok",
        ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
      };
    } catch {
      throw new AppError(500, "provider_key_corrupt", `Failed to decrypt ${provider} API key`);
    }
  }

  const platform = await resolvePlatformKey(provider);
  if (platform) {
    const kind = await assertPlatformAccess({
      workspaceId,
      provider,
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
    });
    if (kind === "free") {
      // Free models are limited by tokens per day, not the demo message cap.
      return {
        apiKey: platform.apiKey,
        source: "free",
        ...(platform.baseUrl ? { baseUrl: platform.baseUrl } : {}),
      };
    }
    // Free managed usage is also capped per-day by message count (demo mode).
    const demo = await enforceDemoLimit(workspaceId, await ownerUserId(workspaceId));
    return {
      apiKey: platform.apiKey,
      source: "platform",
      ...(platform.baseUrl ? { baseUrl: platform.baseUrl } : {}),
      demo,
    };
  }

  throw new AppError(
    400,
    "provider_key_missing",
    `No ${provider} API key configured for this workspace. Add one under Settings → Provider keys.`,
  );
}

/** Key string only (see resolveProviderApiKey). */
export async function loadProviderApiKey(
  workspaceId: string,
  provider: Provider,
  model?: string,
): Promise<string> {
  const resolved = await resolveProviderApiKey(workspaceId, provider, model ? { model } : undefined);
  return resolved.apiKey;
}

/**
 * True only when the workspace holds its OWN key for this provider.
 *
 * Callers checking plan entitlement must not count the shared platform key:
 * the plan gate is skipped for BYOK and applied to managed access, so "does a
 * key exist" cannot answer "is this workspace allowed to use it".
 */
export async function hasWorkspaceByokKey(workspaceId: string, provider: string): Promise<boolean> {
  const row = await db.query.providerKeys.findFirst({
    where: and(
      eq(providerKeys.workspaceId, workspaceId),
      eq(providerKeys.provider, provider),
      isNull(providerKeys.revokedAt),
    ),
    columns: { id: true },
  });
  return Boolean(row);
}
