import { and, eq, isNull } from "drizzle-orm";
import type { Provider } from "@layerflow/model-registry";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { providerKeys } from "../../db/schema/gateway";
import { decryptSecret } from "../crypto";
import { isKeyUsable, listKeyHealth, platformKeyIdentity } from "../chat/health";
import { estimateTokens } from "../intelligence/analyze";
import { assertPlatformAccess } from "../platform/access";
import { computeModelCostMicro } from "../platform/models";
import { resolvePlatformKey } from "../platform/providers";
import { budgetRelease, budgetReserve, budgetSettle } from "../runs/budget-hook";
import { resolveAdapter, type ChatCompletionResult, type ChatMessage } from "./providers";

/**
 * A key for background work: the workspace's first healthy BYOK key, else the
 * platform key when managed access allows it (not paused, a plan allowance,
 * and — when `model` is given — an enabled priced model). Null when neither
 * is usable.
 */
export async function resolveBackgroundKey(
  workspaceId: string,
  provider: Provider,
  model?: string,
): Promise<{ apiKey: string; baseUrl?: string; source: "byok" | "platform" | "free" } | null> {
  const [rows, health] = await Promise.all([
    db.query.providerKeys.findMany({
      where: and(
        eq(providerKeys.workspaceId, workspaceId),
        eq(providerKeys.provider, provider),
        isNull(providerKeys.revokedAt),
      ),
    }),
    listKeyHealth(workspaceId),
  ]);
  const healthByHint = new Map(health.map((h) => [h.keyHint, h]));
  for (const row of rows) {
    if (!isKeyUsable(healthByHint.get(row.keyHint))) continue;
    try {
      return {
        apiKey: decryptSecret(row.ciphertext),
        source: "byok",
        ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
      };
    } catch {
      continue;
    }
  }
  const platform = await resolvePlatformKey(provider);
  if (!platform) return null;
  if (!isKeyUsable(healthByHint.get(platformKeyIdentity(workspaceId, provider).keyHint))) return null;
  const kind = await assertPlatformAccess({
    workspaceId,
    provider,
    ...(model !== undefined ? { model } : {}),
  }).catch(() => null);
  if (!kind) return null;
  return {
    apiKey: platform.apiKey,
    source: kind,
    ...(platform.baseUrl ? { baseUrl: platform.baseUrl } : {}),
  };
}

/**
 * One metered, non-streaming completion for background work (chat history
 * summary, memory extraction). It reserves and settles like a foreground
 * call, so platform-key spend counts against the plan and global caps and
 * BYOK spend against the workspace budget. Returns null when no key is usable,
 * the budget refuses, or the call fails — background work is best-effort.
 */
export async function meteredCompletion(input: {
  workspaceId: string;
  provider: Provider;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
  /** Ledger source, e.g. "chat_summary", "memory_extract". */
  source: string;
  timeoutMs?: number;
}): Promise<ChatCompletionResult | null> {
  const key = await resolveBackgroundKey(input.workspaceId, input.provider, input.model);
  if (!key) return null;

  const estIn = estimateTokens(input.messages.map((m) => m.content).join("\n"));
  const costOf = async (i: number, o: number) => (await computeModelCostMicro(input.model, i, o)) ?? 0;
  const estimate = await costOf(estIn, input.maxTokens);
  const reservation = await budgetReserve({
    workspaceId: input.workspaceId,
    estimatedCostMicro: estimate,
    source: input.source,
    keySource: key.source,
  });
  if (reservation.blocked) return null;

  const timeout = input.timeoutMs ? AbortSignal.timeout(input.timeoutMs) : undefined;
  let result: ChatCompletionResult;
  try {
    result = await resolveAdapter(input.provider).chatCompletion({
      tenantId: input.workspaceId,
      model: input.model,
      messages: input.messages,
      apiKey: key.apiKey,
      ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}),
      maxTokens: input.maxTokens,
      ...(input.temperature != null ? { temperature: input.temperature } : {}),
      ...(timeout ? { signal: timeout } : {}),
    });
  } catch (err) {
    // We gave up on a request the provider already accepted and may bill:
    // settle at the estimate. A provider error before that is released.
    const settle = {
      workspaceId: input.workspaceId,
      reservationId: reservation.reservationId,
      runId: `${input.source}:${Date.now()}`,
      provider: input.provider,
      model: input.model,
      source: input.source,
    };
    if (timeout?.aborted) {
      await budgetSettle({ ...settle, actualCostMicro: estimate, inputTokens: estIn }).catch(() => undefined);
    } else {
      await budgetRelease(settle).catch(() => undefined);
    }
    logger.warn({ err, provider: input.provider, source: input.source }, "background completion failed");
    return null;
  }

  await budgetSettle({
    workspaceId: input.workspaceId,
    reservationId: reservation.reservationId,
    actualCostMicro:
      result.inputTokens > 0 || result.outputTokens > 0
        ? await costOf(result.inputTokens, result.outputTokens)
        : estimate,
    runId: `${input.source}:${Date.now()}`,
    provider: input.provider,
    model: input.model,
    source: input.source,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  }).catch((err) => logger.warn({ err, source: input.source }, "background settle failed"));
  return result;
}
