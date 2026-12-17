import { and, desc, eq, isNull } from "drizzle-orm";
import { type Provider } from "@layerflow/model-registry";
import type { ChatMessageRecord } from "@layerflow/contracts";
import { db } from "../../db/client";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import type { ChatMessage } from "../ai/providers";
import { providerKeys } from "../../db/schema/gateway";
import { AppError } from "../../middleware/app-error";
import { logger } from "../../config/logger";
import { decryptSecret } from "../crypto";
import {
  resolveAdapter,
  resolvePlatformKey,
  createProviderWatchdog,
  createNonStreamingWatchdog,
  providerTimeoutError,
  type ChatCompletionResult,
  type ProviderAdapter,
} from "../ai/providers";
import { ownerUserId } from "../ai/providers/keys";
import { generateTraceId } from "../ai/trace";
import { enforceDemoLimit } from "../demo/demo-limits";
import { estimateTokens } from "../intelligence/analyze";
import { aiPausedError, assertPlatformAccess } from "../platform/access";
import { getPlatformSettings } from "../platform/settings";
import {
  computeModelCostMicro,
  getDefaultModelId,
  getPlatformModel,
  resolveModelProvider,
} from "../platform/models";
import { buildMessages } from "./context";
import { normalizeMarkdown } from "./markdown";
import { systemAdditionForMode, type ChatMode } from "./plan";
import { defaultTemperature } from "./prompts";
import { budgetRelease, budgetReserve, budgetSettle } from "../runs/budget-hook";
import {
  isKeyUsable,
  listKeyHealth,
  markKeyFailed,
  markKeyHealthy,
  platformKeyIdentity,
  recordProviderLatency,
} from "./health";
import {
  countSessionMessages,
  insertChatMessage,
  toMessageDto,
  touchChatSession,
  updateChatMessage,
} from "./store";

/**
 * Chat model failover chain. The first model whose provider has a usable key
 * (workspace BYOK or platform env fallback) wins; when a key dies mid-thread
 * the router moves down the chain — "your key expired, your conversation
 * didn't". Cheapest/fastest capable models are preferred so auto-switching
 * never surprises the user with a flagship bill.
 */
export const CHAT_MODEL_PRIORITY: { model: string; provider: Provider }[] = [
  // Cheap / fast tier first so "auto" never surprises the user with a flagship bill.
  { model: "gpt-4o-mini", provider: "openai" },
  { model: "gemini-flash-latest", provider: "google" },
  { model: "openai/gpt-oss-120b", provider: "groq" },
  { model: "openrouter/auto", provider: "openrouter" },
  { model: "grok-3-mini", provider: "xai" },
  { model: "deepseek-chat", provider: "deepseek" },
  { model: "kimi-k2", provider: "kimi" },
  // Flagship / balanced tier — every model offered by the picker must be
  // reachable in the chain or picking it fails with a misleading error.
  { model: "claude-3-5-haiku", provider: "anthropic" },
  { model: "gpt-4o", provider: "openai" },
  { model: "gemini-3.1-pro-preview", provider: "google" },
  { model: "claude-sonnet-4", provider: "anthropic" },
  { model: "grok-3", provider: "xai" },
];

const MAX_CHAT_OUTPUT_TOKENS = 2048;

/** Short human reason for a failed provider attempt. */
function reasonForStatus(status: number): string {
  if (status === 401 || status === 403) return "the key was invalid";
  if (status === 429) return "the provider rate-limited the key";
  if (status === 402) return "the key hit its quota";
  if (status === 504) return "the provider timed out";
  return "the provider had an error";
}

export interface ChatRunEvent {
  type: "start" | "delta" | "switched" | "done" | "error";
  messageId?: string;
  model?: string;
  provider?: string;
  keyHint?: string | null;
  text?: string;
  fromModel?: string;
  toModel?: string;
  reason?: string;
  code?: string;
  /** For error events: the message text. */
  message?: string;
  /** For done events: the persisted assistant message. */
  reply?: ChatMessageRecord;
}

interface KeyPayload {
  keyId: string | null;
  keyHint: string;
  /** "free" = a free hosted model on the platform key (token allowance, no charge). */
  source: "byok" | "platform" | "free";
  apiKey: () => Promise<string>;
  baseUrl?: string;
}

/** Display name for notices: admin/catalog row, else the raw id. */
async function displayName(model: string): Promise<string> {
  return (await getPlatformModel(model))?.displayName ?? model;
}

/** Cost at the effective price; unpriced only happens on BYOK keys (see gateway). */
async function costOf(model: string, inputTokens: number, outputTokens: number): Promise<number> {
  return (await computeModelCostMicro(model, inputTokens, outputTokens)) ?? 0;
}

/**
 * Choose the model for a chat turn: explicit user pick > session default >
 * the platform default model (admin settings, else DeepSeek V4.1 Flash) >
 * first provider with a usable key. Skips providers whose keys are already
 * known-bad (dead/expired) so "auto" never wastes a turn on an account that
 * is out of credits. Returns undefined when no provider is configured at all.
 */
export async function pickChatModel(
  workspaceId: string,
  opts: { userModel?: string; defaultModel?: string | null } = {},
): Promise<string | undefined> {
  const usable = async (model: string): Promise<boolean> => {
    const provider = await resolveModelProvider(model);
    if (!provider) return false;
    return (await buildCandidates(workspaceId, provider, model)).length > 0;
  };
  const preferred = [opts.userModel, opts.defaultModel, await getDefaultModelId()];
  for (const model of preferred) if (model && (await usable(model))) return model;
  for (const cand of CHAT_MODEL_PRIORITY) {
    if (await usable(cand.model)) return cand.model;
  }
  return undefined;
}

/**
 * Usable keys for one provider and model: healthy BYOK keys first, then the
 * platform key when managed access allows this model for this workspace.
 */
async function buildCandidates(
  workspaceId: string,
  provider: Provider,
  model: string,
): Promise<KeyPayload[]> {
  const rows = await db.query.providerKeys.findMany({
    where: and(
      eq(providerKeys.workspaceId, workspaceId),
      eq(providerKeys.provider, provider),
      isNull(providerKeys.revokedAt),
    ),
  });
  const healthRows = await listKeyHealth(workspaceId);
  const healthByHint = new Map(healthRows.map((h) => [h.keyHint, h]));

  const candidates: KeyPayload[] = [];
  for (const row of rows) {
    if (!isKeyUsable(healthByHint.get(row.keyHint))) continue;
    candidates.push({
      keyId: row.id,
      keyHint: row.keyHint,
      source: "byok",
      apiKey: async () => decryptSecret(row.ciphertext),
    });
  }

  const platform = await resolvePlatformKey(provider);
  // Per-tenant breaker: this workspace's own record of the platform key, so
  // one tenant's 429s never take the provider away from everyone else.
  const identity = platformKeyIdentity(workspaceId, provider);
  if (platform && isKeyUsable(healthByHint.get(identity.keyHint))) {
    // Managed (platform-key) use needs managed access for this model: not
    // paused, a plan allowance, an enabled priced model the plan includes.
    // Otherwise the platform candidate is simply not offered — chat fails
    // over to the next allowed provider instead of erroring. BYOK candidates
    // above are never gated.
    const kind = await assertPlatformAccess({ workspaceId, provider, model }).catch(() => null);
    if (kind) {
      candidates.push({
        keyId: null,
        keyHint: identity.keyHint,
        source: kind,
        apiKey: async () => platform.apiKey,
        ...(platform.baseUrl ? { baseUrl: platform.baseUrl } : {}),
      });
    }
  }
  return candidates;
}

/** Why a free model was not offered (allowance used up, free models off), if it is one. */
async function freeModelRefusal(
  workspaceId: string,
  model: string,
): Promise<{ status: number; code: string; message: string } | null> {
  const { isFreeModel } = await import("../platform/free-tier");
  if (!isFreeModel(await getPlatformModel(model))) return null;
  const { assertFreeAccess } = await import("../platform/access");
  try {
    await assertFreeAccess({ workspaceId, model });
    return null;
  } catch (err) {
    return err instanceof AppError ? { status: err.status, code: err.code, message: err.message } : null;
  }
}

/**
 * One provider call with key-health bookkeeping. Throws the original error
 * (after recording it) so the caller can try the next key / provider.
 */
async function runSingleCall(input: {
  workspaceId: string;
  provider: Provider;
  model: string;
  messages: ChatMessage[];
  adapter: ProviderAdapter;
  payload: KeyPayload;
  signal?: AbortSignal;
  onDelta: (text: string) => void | Promise<void>;
}): Promise<ChatCompletionResult> {
  const { workspaceId, provider, model, messages, adapter, payload, signal, onDelta } = input;
  const identity = {
    workspaceId,
    provider,
    keyId: payload.keyId,
    keyHint: payload.keyHint,
  };

  let apiKey: string;
  try {
    apiKey = await payload.apiKey();
  } catch {
    await markKeyFailed(identity, { statusCode: 500, code: "key_decrypt_failed" });
    throw new AppError(500, "key_decrypt_failed", "Could not decrypt the API key for this provider");
  }

  // Per-provider temperature so a model switch never inherits the last model's.
  const baseReq = {
    model,
    messages,
    apiKey,
    tenantId: input.workspaceId,
    ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}),
    maxTokens: MAX_CHAT_OUTPUT_TOKENS,
    temperature: defaultTemperature(provider),
  };

  // Watchdog: a provider that opens a connection but never answers (blocked
  // network path, silently throttled endpoint) must fail over instead of
  // hanging the chat on keepalives forever. First-delta budget for streaming
  // adapters; total-call budget for non-streaming ones.
  const isStreaming = Boolean(adapter.chatCompletionStream);
  const watchdog = isStreaming
    ? createProviderWatchdog(signal)
    : createNonStreamingWatchdog(signal);

  try {
    let result: ChatCompletionResult;
    if (isStreaming) {
      result = await adapter.chatCompletionStream!(
        { ...baseReq, signal: watchdog.signal },
        {
          onDelta: watchdog.wrapOnDelta((text) => void onDelta(text)),
        },
      );
    } else {
      result = await adapter.chatCompletion({ ...baseReq, signal: watchdog.signal });
      if (result.content) await onDelta(result.content);
    }
    watchdog.dispose();
    await markKeyHealthy(identity);
    return result;
  } catch (err) {
    watchdog.dispose();

    // The caller (browser/CLI) went away mid-call — not a provider failure.
    // Cancel quietly without poisoning key health.
    if (watchdog.callerAborted()) {
      throw err instanceof AppError
        ? err
        : new AppError(400, "client_closed", "The request was cancelled");
    }

    // Watchdog timeout — mark the key degraded with a cooldown so the next
    // turn skips the hanging endpoint, then throw a typed error so the
    // failover chain tries the next provider.
    if (watchdog.timedOut()) {
      await markKeyFailed(identity, {
        statusCode: 504,
        code: "provider_timeout",
        errorMessage: "provider call exceeded the watchdog timeout",
        cooldownSeconds: 120,
      });
      throw providerTimeoutError();
    }

    const status = err instanceof AppError ? err.status : 502;
    const code = err instanceof AppError ? err.code : "provider_error";
    await markKeyFailed(identity, {
      statusCode: status,
      code,
      errorMessage: err instanceof Error ? err.message : undefined,
      cooldownSeconds: status === 429 ? 60 : undefined,
    });
    throw err;
  }
}

/**
 * Run one chat turn: persist the user message, pick a model, try each usable
 * key (and each provider in the failover chain) with budget + key-health
 * bookkeeping, then persist the assistant reply. Events stream via onEvent.
 */
export async function runChatMessage(input: {
  workspaceId: string;
  sessionId: string;
  content: string;
  userModel?: string;
  autoSwitch?: boolean;
  /** "plan": ask for a structured plan (services/chat/plan.ts). */
  mode?: ChatMode;
  signal?: AbortSignal;
  userId?: string | null;
  onEvent: (event: ChatRunEvent) => void | Promise<void>;
}): Promise<void> {
  const { workspaceId, sessionId, content } = input;
  const traceId = generateTraceId();

  const session = await db.query.aiChatSessions.findFirst({
    where: and(eq(aiChatSessions.id, sessionId), eq(aiChatSessions.workspaceId, workspaceId)),
  });
  if (!session) throw new AppError(404, "not_found", "Chat session not found");

  // Retry dedupe: if this is an exact re-send of the last user message whose
  // assistant turn failed (error row) or never produced output (empty draft),
  // reuse that assistant row instead of stacking a duplicate user + assistant
  // pair. Prevents the UI "retry" path from duplicating rows in the thread.
  const tail = await db.query.aiChatMessages.findMany({
    where: eq(aiChatMessages.sessionId, sessionId),
    orderBy: [desc(aiChatMessages.createdAt)],
    limit: 2,
  });
  const [last, prev] = tail;
  const isExactRetry =
    last?.role === "user" &&
    last.content.trim() === content.trim() &&
    prev?.role === "assistant" &&
    (prev.errorCode !== null || prev.content === "");

  let reusedAssistantId: string | null = null;
  if (isExactRetry && prev) reusedAssistantId = prev.id;

  // The user turn lands immediately so the UI can render it while the model works.
  const count = await countSessionMessages(sessionId);
  if (!isExactRetry) {
    await insertChatMessage({ sessionId, role: "user", content });
  }
  await touchChatSession(sessionId, {
    title: count === 0 ? content.slice(0, 48) : undefined,
  });

  // Phase 2: the first user message is the job's objective. Every later turn
  // in the same thread shares that job, so the timeline reads as one piece of
  // work rather than a sequence of unrelated prompts.
  if (session.jobId && count === 0 && !isExactRetry) {
    try {
      const { setJobObjective } = await import("../jobs/jobs");
      await setJobObjective(workspaceId, session.jobId, content);
    } catch (err) {
      logger.warn({ err, sessionId }, "could not set job objective");
    }
  }

  const autoSwitch = input.autoSwitch ?? session.autoSwitch;
  const chosenModel = await pickChatModel(workspaceId, {
    userModel: input.userModel,
    defaultModel: session.defaultModel,
  });
  if (!chosenModel) {
    // No usable model. When the operator paused managed AI, say so: "add a
    // key" would send people hunting for a setting that isn't the problem.
    const paused = (await getPlatformSettings()).aiPaused;
    const code = paused ? "ai_paused" : "no_provider";
    const message = paused
      ? aiPausedError().message
      : "No AI provider key is configured. Add one under API Keys → Private own keys.";
    await insertChatMessage({ sessionId, role: "assistant", content: "", errorCode: code, errorMessage: message });
    await input.onEvent({ type: "error", code, message });
    return;
  }

  // Stable row for the streaming reply; updated in place when a call succeeds.
  // On an exact retry, the previously-failed assistant row is reused and its
  // error state cleared so no duplicate rows accumulate in the thread.
  const assistantMessage = reusedAssistantId
    ? await updateChatMessage(reusedAssistantId, {
        content: "",
        errorCode: undefined,
        errorMessage: undefined,
      })
    : await insertChatMessage({ sessionId, role: "assistant", content: "" });

  // Failover chain: the chosen model first, then the platform default, then
  // the priority order. Admin-added models route through their row's provider.
  const head: { model: string; provider: Provider }[] = [];
  for (const model of autoSwitch ? [chosenModel, await getDefaultModelId()] : [chosenModel]) {
    const provider = await resolveModelProvider(model);
    if (provider && !head.some((h) => h.model === model)) head.push({ model, provider });
  }
  const chain = autoSwitch
    ? [...head, ...CHAT_MODEL_PRIORITY.filter((c) => !head.some((h) => h.model === c.model))]
    : head;

  let lastError: { status: number; code: string; message: string } | null = null;

  // Rebuilt once per provider in the chain so the system prompt always belongs
  // to the model actually answering (never the previously requested one).
  let builtForModel: string | null = null;
  let builtMessages: ChatMessage[] | null = null;

  for (const choice of chain) {
    const candidates = await buildCandidates(workspaceId, choice.provider, choice.model);
    if (candidates.length === 0) {
      // A free model refused for its daily allowance: say so, rather than a
      // generic "no usable key", if no later model answers either.
      const denied = await freeModelRefusal(workspaceId, choice.model);
      if (denied && !lastError) lastError = denied;
      continue;
    }

    await input.onEvent({
      type: "start",
      messageId: assistantMessage.id,
      model: choice.model,
      provider: choice.provider,
      keyHint: candidates[0].keyHint,
    });

    logger.info(
      { traceId, workspaceId, sessionId, model: choice.model, provider: choice.provider },
      "chat provider call starting",
    );

    for (const payload of candidates) {
      if (choice.model !== builtForModel) {
        // Provider isolation: a clean message array from stored rows for this
        // model — its system prompt + last 8 messages + summarized history.
        builtMessages = await buildMessages({
          workspaceId,
          sessionId,
          model: choice.model,
          systemAddition: systemAdditionForMode(input.mode),
        });
        builtForModel = choice.model;
      }
      const estInput = estimateTokens(builtMessages!.map((m) => m.content).join("\n"));
      const estimateCost = await costOf(choice.model, estInput, MAX_CHAT_OUTPUT_TOKENS);

      // Reserve per attempt: the key decides who pays, and a platform key adds
      // the plan and global caps (and the free daily message cap) to it.
      let reservation: Awaited<ReturnType<typeof budgetReserve>>;
      try {
        if (payload.source === "platform") {
          await enforceDemoLimit(workspaceId, await ownerUserId(workspaceId));
        }
        reservation = await budgetReserve({
          workspaceId,
          estimatedCostMicro: estimateCost,
          source: "chat",
          keySource: payload.source,
        });
      } catch (err) {
        lastError = {
          status: err instanceof AppError ? err.status : 500,
          code: err instanceof AppError ? err.code : "internal_error",
          message: err instanceof Error ? err.message : "Could not reserve budget",
        };
        continue;
      }
      if (reservation.blocked) {
        const block = {
          status: reservation.status ?? 402,
          code: reservation.code ?? "budget_exceeded",
          message: reservation.reason ?? "Budget exceeded",
        };
        // The workspace's own budget applies to every key: stop here.
        if (block.code === "budget_exceeded" || block.code === "budget_unavailable") {
          await updateChatMessage(assistantMessage.id, {
            errorCode: block.code,
            errorMessage: block.message,
          });
          throw new AppError(block.status as 402, block.code, block.message);
        }
        // A managed-only limit (plan cap, platform cap, paused): another
        // candidate (the user's own key) may still answer.
        lastError = block;
        continue;
      }

      let seenChars = 0;
      // What the user has already read: kept if the stream is cancelled.
      let streamed = "";
      try {
        const result = await runSingleCall({
          workspaceId,
          provider: choice.provider,
          model: choice.model,
          messages: builtMessages!,
          adapter: resolveAdapter(choice.provider),
          payload,
          signal: input.signal,
          onDelta: (text) => {
            seenChars += text.length;
            streamed += text;
            return input.onEvent({ type: "delta", text });
          },
        });

        // A provider that answers 200 with an empty body (or a stream that
        // fires no deltas) is a silent failure, not a success: without this
        // the user sees a blank reply and the chain stops. Treat it like a
        // provider error so failover moves to the next candidate/provider.
        if (!result.content?.trim() && !result.tool_calls?.length) {
          logger.warn(
            { traceId, workspaceId, model: choice.model, provider: choice.provider },
            "provider returned empty completion — failing over",
          );
          throw new AppError(
            502,
            "provider_empty_output",
            `${choice.model} returned an empty response`,
          );
        }

        // ── Provider call succeeded. Bookkeeping below is intentionally
        // best-effort and OUTSIDE the failover catch: if settle/persist
        // hiccups we must not re-run the model (double spend + duplicate
        // ledger rows). Failures are logged and the reservation released. ──
        const costMicro = await costOf(choice.model, result.inputTokens, result.outputTokens);

        const switchedFrom =
          choice.model !== chosenModel
            ? {
                fromModel: chosenModel,
                toModel: choice.model,
                reason: lastError ? reasonForStatus(lastError.status) : "key unavailable",
              }
            : undefined;

        let row;
        try {
          row = await updateChatMessage(assistantMessage.id, {
            content: normalizeMarkdown(result.content),
            model: choice.model,
            provider: choice.provider,
            keyHint: payload.keyHint,
            keyId: payload.keyId,
            tokensIn: result.inputTokens,
            tokensOut: result.outputTokens,
            costMicro,
            latencyMs: result.latencyMs,
            switchedFrom: switchedFrom ?? null,
          });
        } catch (err) {
          logger.error({ err, messageId: assistantMessage.id }, "failed to persist chat reply");
        }
        if (!row) {
          row = await db.query.aiChatMessages.findFirst({
            where: eq(aiChatMessages.id, assistantMessage.id),
          });
          if (!row) {
            logger.error({ messageId: assistantMessage.id }, "chat reply row missing after persist");
          }
        }

        try {
          await recordProviderLatency(workspaceId, choice.provider, result.latencyMs);
        } catch {
          // best-effort
        }

        try {
          await budgetSettle({
            workspaceId,
            reservationId: reservation.reservationId,
            actualCostMicro: costMicro,
            runId: assistantMessage.id,
            provider: choice.provider,
            model: choice.model,
            source: "chat",
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            // Phase 2: the session's job, so this message's cost lands on the
            // unified timeline rather than only the workspace total.
            jobId: session.jobId ?? null,
          });
        } catch (err) {
          logger.error(
            { err, messageId: assistantMessage.id },
            "budget settle failed after successful reply — releasing reservation",
          );
          try {
            await budgetRelease({
              workspaceId,
              reservationId: reservation.reservationId,
              runId: assistantMessage.id,
            });
          } catch {
            // reservation TTL will expire it
          }
        }

        if (switchedFrom) {
          try {
            await insertChatMessage({
              sessionId,
              role: "system",
              content: `Heads-up: ${await displayName(chosenModel)} was unavailable (${switchedFrom.reason}). I switched this conversation to ${await displayName(choice.model)} — nothing is lost. You can change it anytime.`,
            });
          } catch {
            // non-critical notice
          }
          await input.onEvent({
            type: "switched",
            fromModel: chosenModel,
            toModel: choice.model,
            reason: switchedFrom.reason,
          });
        }

        try {
          await touchChatSession(sessionId, {});
        } catch {
          // non-critical
        }
        // Fire-and-forget background memory extraction (never blocks the reply).
        // Deliberately not awaited: BullMQ's queue.add() waits for a ready
        // connection, which can hang the reply indefinitely when Redis is down.
        try {
          const { enqueue } = await import("../../jobs/queues");
          // Coerce blank userId to null: an empty string would violate the
          // memories.user_id FK instead of using the allowed NULL.
          const memoryUserId = input.userId?.trim() ? input.userId : null;
          void enqueue<{ workspaceId: string; sessionId: string; userId: string | null; exchange: { user: string; assistant: string } }>(
            "memory-extract",
            {
              workspaceId,
              sessionId,
              userId: memoryUserId,
              exchange: { user: content.slice(0, 4000), assistant: result.content.slice(0, 4000) },
            },
          ).catch(() => undefined);
        } catch {
          // extraction is best-effort
        }
        if (row) await input.onEvent({ type: "done", reply: toMessageDto(row) });
        return;
      } catch (err) {
        lastError = {
          status: err instanceof AppError ? err.status : 502,
          code: err instanceof AppError ? err.code : "provider_error",
          message: err instanceof Error ? err.message : "Provider call failed",
        };
        const aborted = lastError.code === "client_closed" || Boolean(input.signal?.aborted);

        // Once the provider started answering it bills us: a stream the user
        // stopped (or that broke mid-way) settles at the larger of the tokens
        // seen and the reservation estimate — never at $0. A call that failed
        // before producing anything is released.
        const outSeen = Math.ceil(seenChars / 4);
        let settledCost = 0;
        if (aborted || seenChars > 0) {
          const seenCost = await costOf(choice.model, estInput, outSeen);
          settledCost = Math.max(seenCost, estimateCost);
          await budgetSettle({
            workspaceId,
            reservationId: reservation.reservationId,
            actualCostMicro: settledCost,
            runId: assistantMessage.id,
            provider: choice.provider,
            model: choice.model,
            source: "chat",
            inputTokens: estInput,
            outputTokens: outSeen,
            jobId: session.jobId ?? null,
          }).catch(() => undefined);
        } else {
          await budgetRelease({
            workspaceId,
            reservationId: reservation.reservationId,
            runId: assistantMessage.id,
          }).catch(() => undefined);
        }

        // The client aborted mid-call (stop button / closed tab). Stop the
        // failover chain immediately: do not try other providers.
        //
        // The text streamed so far is saved as the assistant reply, marked
        // cancelled, so a reload shows what the user already read (and what
        // was billed), not an empty bubble.
        if (aborted) {
          await updateChatMessage(assistantMessage.id, {
            content: streamed ? normalizeMarkdown(streamed) : "",
            ...(streamed
              ? {
                  model: choice.model,
                  provider: choice.provider,
                  keyHint: payload.keyHint,
                  keyId: payload.keyId,
                  tokensIn: estInput,
                  tokensOut: outSeen,
                  costMicro: settledCost,
                }
              : {}),
            errorCode: "cancelled",
            errorMessage: "Cancelled by user",
          }).catch((persistErr) =>
            logger.error({ err: persistErr, messageId: assistantMessage.id }, "failed to persist cancelled reply"),
          );
          await input.onEvent({ type: "error", code: "cancelled", message: "Cancelled by user" });
          return;
        }

        // Only surface network-level failures as error events; key-health
        // failures are expected during failover and will be explained by the
        // switch notice if a fallback succeeds.
        if (!autoSwitch) {
          await input.onEvent({ type: "error", code: lastError.code, message: lastError.message });
        }
      }
    }
  }

  // Every provider/key failed.
  const finalCode = lastError?.code ?? "no_key_usable";
  const finalMessage =
    finalCode === "provider_empty_output"
      ? "The configured providers returned empty replies — check provider keys and usage limits under /keys, then try again."
      : (lastError?.message ??
        "All providers failed — no usable key could answer this message.");
  await updateChatMessage(assistantMessage.id, {
    errorCode: finalCode,
    errorMessage: finalMessage,
  });
  await input.onEvent({ type: "error", code: finalCode, message: finalMessage });
}