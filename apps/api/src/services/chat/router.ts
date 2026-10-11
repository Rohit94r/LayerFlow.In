import { and, desc, eq, isNull } from "drizzle-orm";
import { computeCostMicro, getModel, type Provider } from "@layerflow/model-registry";
import type { ChatMessageRecord } from "@layerflow/contracts";
import { db } from "../../db/client";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import type { ChatMessage } from "../ai/providers";
import { providerKeys } from "../../db/schema/gateway";
import { AppError } from "../../middleware/app-error";
import { canUseManagedProvider } from "../../middleware/plan-limits";
import { logger } from "../../config/logger";
import { decryptSecret } from "../crypto";
import {
  platformApiKey,
  resolveAdapter,
  createProviderWatchdog,
  createNonStreamingWatchdog,
  providerTimeoutError,
  type ChatCompletionResult,
  type ProviderAdapter,
} from "../ai/providers";
import { generateTraceId } from "../ai/trace";
import { estimateTokens } from "../intelligence/analyze";
import { buildMessages } from "./context";
import { normalizeMarkdown } from "./markdown";
import { defaultTemperature } from "./prompts";
import { budgetRelease, budgetReserve, budgetSettle } from "../runs/budget-hook";
import {
  isKeyUsable,
  listKeyHealth,
  markKeyFailed,
  markKeyHealthy,
  platformKeyHealth,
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
  source: "byok" | "platform";
  apiKey: () => Promise<string>;
}

/**
 * Choose the model for a chat turn:
 * explicit user pick > session default > first provider with a usable key.
 * Skips providers whose keys are already known-bad (dead/expired) so "auto"
 * never wastes a turn on an account that is out of credits.
 * Returns undefined when no provider is configured at all.
 */
export async function pickChatModel(
  workspaceId: string,
  opts: { userModel?: string; defaultModel?: string | null } = {},
): Promise<string | undefined> {
  const usableProvider = async (model: string): Promise<boolean> => {
    const info = getModel(model);
    if (!info) return false;
    const candidates = await buildCandidates(workspaceId, info.provider);
    return candidates.length > 0;
  };
  if (opts.userModel && (await usableProvider(opts.userModel))) return opts.userModel;
  if (opts.defaultModel && (await usableProvider(opts.defaultModel))) return opts.defaultModel;
  for (const cand of CHAT_MODEL_PRIORITY) {
    if (!getModel(cand.model)) continue;
    if (await usableProvider(cand.model)) return cand.model;
  }
  return undefined;
}

/** Usable keys for one provider: healthy BYOK keys first, then platform env key. */
async function buildCandidates(workspaceId: string, provider: Provider): Promise<KeyPayload[]> {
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

  const platform = platformApiKey(provider);
  if (platform && isKeyUsable(await platformKeyHealth(provider))) {
    // Managed (platform-key) use is gated by the workspace plan. If the plan
    // disallows this provider and there is no usable BYOK key for it, the
    // platform candidate is simply not offered — chat auto-fails-over to the
    // next allowed provider instead of erroring. BYOK candidates above are
    // never gated. Beta mode (billing unconfigured) always allows.
    const access = await canUseManagedProvider(workspaceId, provider, false);
    if (access.allowed) {
      candidates.push({
        keyId: null,
        keyHint: `platform:${provider}`,
        source: "platform",
        apiKey: async () => platform,
      });
    }
  }
  return candidates;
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
    const failed = await insertChatMessage({
      sessionId,
      role: "assistant",
      content: "",
      errorCode: "no_provider",
      errorMessage:
        "No AI provider key is configured. Add your own under API Keys → Private own keys, then send again.",
    });
    await input.onEvent({
      type: "error",
      code: "no_provider",
      message: "No AI provider key is configured. Add one under API Keys → Private own keys.",
    });
    void failed;
    return;
  }

  // Provider isolation: rebuild a clean message array from stored rows for the
  // selected model — provider system prompt + last 8 messages + summarized
  // older history, token-budgeted, with provider metadata stripped.
  const estimateMessages = await buildMessages({
    workspaceId,
    sessionId,
    model: chosenModel,
  });
  const estInput = estimateTokens(
    estimateMessages.map((m) => m.content).join("\n"),
  );
  const estimateCost = computeCostMicro(chosenModel, estInput, MAX_CHAT_OUTPUT_TOKENS) ?? 50_000;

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

  const reservation = await budgetReserve({
    workspaceId,
    estimatedCostMicro: estimateCost,
    source: "chat",
  });
  if (reservation.blocked) {
    await updateChatMessage(assistantMessage.id, {
      errorCode: "budget_exceeded",
      errorMessage: reservation.reason ?? "Budget exceeded",
    });
    throw new AppError(402, "budget_exceeded", reservation.reason ?? "Budget exceeded");
  }

  // Failover chain: the chosen provider first, then the priority order.
  const chain = autoSwitch
    ? [
        ...CHAT_MODEL_PRIORITY.filter((c) => c.model === chosenModel),
        ...CHAT_MODEL_PRIORITY.filter((c) => c.model !== chosenModel),
      ]
    : CHAT_MODEL_PRIORITY.filter((c) => c.model === chosenModel);

  let lastError: { status: number; code: string; message: string } | null = null;

  // Rebuilt once per provider in the chain so the system prompt always belongs
  // to the model actually answering (never the previously requested one).
  let builtForModel: string | null = null;
  let builtMessages: ChatMessage[] | null = null;

  for (const choice of chain) {
    if (!getModel(choice.model)) continue;
    const candidates = await buildCandidates(workspaceId, choice.provider);
    if (candidates.length === 0) continue;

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
      try {
        if (choice.model !== builtForModel) {
          builtMessages = await buildMessages({ workspaceId, sessionId, model: choice.model });
          builtForModel = choice.model;
        }
        const result = await runSingleCall({
          workspaceId,
          provider: choice.provider,
          model: choice.model,
          messages: builtMessages!,
          adapter: resolveAdapter(choice.provider),
          payload,
          signal: input.signal,
          onDelta: (text) => input.onEvent({ type: "delta", text }),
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
        const costMicro =
          computeCostMicro(choice.model, result.inputTokens, result.outputTokens) ?? 0;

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
              content: `Heads-up: ${getModel(chosenModel)?.displayName ?? chosenModel} was unavailable (${switchedFrom.reason}). I switched this conversation to ${getModel(choice.model)?.displayName ?? choice.model} — nothing is lost. You can change it anytime.`,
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

        // The client aborted mid-call (stop button / closed tab). Stop the
        // failover chain immediately: do not try other providers and do not
        // settle the reservation — the user left; charging them for a reply
        // they never saw would be wrong.
        if (lastError.code === "client_closed" || input.signal?.aborted) {
          await updateChatMessage(assistantMessage.id, {
            errorCode: "cancelled",
            errorMessage: "Cancelled by user",
          });
          try {
            await budgetRelease({
              workspaceId,
              reservationId: reservation.reservationId,
              runId: assistantMessage.id,
            });
          } catch {
            // reservation TTL will expire it
          }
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
  await budgetRelease({
    workspaceId,
    reservationId: reservation.reservationId,
    runId: assistantMessage.id,
  });
  await input.onEvent({ type: "error", code: finalCode, message: finalMessage });
}