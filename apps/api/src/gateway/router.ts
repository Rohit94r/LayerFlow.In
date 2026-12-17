import {
  chatCompletionsRequestSchema,
  type ListModelsResponse,
  type RunMessage,
} from "@layerflow/contracts";
import { PROVIDERS, type Provider } from "@layerflow/model-registry";
import { Hono } from "hono";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { getExactCache, hashExactCacheKey, setExactCache } from "../cache/exact";
import { getEnv } from "../config/env";
import {
  currentPeriod,
  releaseBudget,
  reserveBudget,
  settleBudget,
} from "../services/budgets/enforce";
import { trackEvent } from "../services/analytics/posthog";
import { db } from "../db/client";
import { redis } from "../redis/client";
import { gatewayLogs } from "../db/schema/gateway";
import { requireApiKey } from "../middleware/api-key-auth";
import { AppError } from "../middleware/app-error";
import { rateLimit } from "../middleware/rate-limit";
import { resolveGatewayProject } from "./projects";
import {
  countGatewayCall,
  isKeyKillSwitched,
  killSwitchBlockedError,
} from "./kill-switch";
import {
  resolveProviderApiKey,
  resolveProviderFromModel,
  resolveAdapter,
} from "../services/ai/providers";
import { listAvailableModels } from "../services/platform/catalog";
import { getManagedAllowance } from "../services/platform/access";
import { getFreeTierStatus } from "../services/platform/free-tier";
import { ensureGatewaySession, gatewaySessionRef, recordGatewayTurn } from "../services/terminal/gateway-sessions";
import { computeModelCostMicro, getDefaultModelId, getPlatformModel, listPlatformModels } from "../services/platform/models";
import { buildRunSavings, prepareRunCall } from "../services/savings/prepare";
import { improvePrompt } from "../services/improve/improve";
import { buildCurrentBudgetResponse } from "../services/budgets/current";
import { getCurrentSubscription } from "../services/billing/dodo";
import type { AppEnv } from "../types";
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  ChatTool,
  ChatToolCall,
  ChatMessage,
  ProviderAdapter,
} from "../services/ai/providers/types";

export const gatewayRouter = new Hono<AppEnv>();

gatewayRouter.use(requireApiKey);
gatewayRouter.use(rateLimit({ requestsPerMinute: 60, scope: "gateway" }));
// Per account, across all its keys: minting more keys does not multiply the
// request budget.
gatewayRouter.use(
  rateLimit({ requestsPerMinute: 120, scope: "gateway-ws", keyFn: (c) => String(c.get("workspaceId") ?? "") }),
);

// A key's own daily request cap (set when the key is created), so a key handed
// to a script or a teammate can be bounded.
gatewayRouter.use("/chat/completions", async (c, next) => {
  const cap = c.get("apiKeyDailyCap");
  const keyId = c.get("apiKeyId");
  if (cap != null && cap > 0 && keyId) {
    const day = new Date().toISOString().slice(0, 10);
    const key = `lf:key:daily:${keyId}:${day}`;
    let count = 0;
    try {
      count = await redis.incr(key);
      if (count === 1) await redis.expire(key, 2 * 24 * 60 * 60);
    } catch {
      count = 0; // the per-minute limiters still apply (and fail closed in production)
    }
    if (count > cap) {
      const now = new Date();
      const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      throw new AppError(
        429,
        "key_daily_cap_reached",
        `This API key has used its ${cap} requests for today.`,
        Math.ceil((reset - now.getTime()) / 1000),
      );
    }
  }
  await next();
});

// Paused keys are rejected up-front so even cache-hit requests don't slip
// through while a key is kill-switched.
gatewayRouter.use("/chat/completions", async (c, next) => {
  if (await isKeyKillSwitched(c.get("apiKeyId") ?? "")) {
    throw killSwitchBlockedError();
  }
  await next();
});

/** Env-gated analytics: one event per completed provider call. */
function trackGatewayRequest(args: {
  workspaceId: string;
  model: string;
  provider: string;
  keyMode: string;
  actualCostMicro: number;
  inputTokens: number;
  outputTokens: number;
  cacheHit?: boolean;
}) {
  trackEvent({
    distinctId: args.workspaceId,
    workspaceId: args.workspaceId,
    event: "gateway.request",
    properties: {
      model: args.model,
      provider: args.provider,
      keyMode: args.keyMode,
      costUsd: Number((args.actualCostMicro / 1_000_000).toFixed(6)),
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      cacheHit: args.cacheHit ?? false,
    },
  });
}

/** `x-lf-provider` header → a known provider (used with direct/no-store keys). */
function providerFromHeader(header: string | undefined): Provider | null {
  if (!header) return null;
  const value = header.trim().toLowerCase();
  if ((PROVIDERS as readonly string[]).includes(value)) return value as Provider;
  throw new AppError(
    400,
    "unsupported_provider",
    `Unknown provider "${header}". Known providers: ${(PROVIDERS as readonly string[]).join(", ")}`,
  );
}

function setKeyModeHeaders(
  c: { header: (k: string, v: string) => void },
  source: "direct" | "byok" | "platform" | "free",
  demo?: { remainingUser: number; remainingGlobal: number } | null,
): void {
  c.header("x-lf-key-mode", source);
  if (demo) {
    c.header("x-lf-demo-remaining-user", String(demo.remainingUser));
    c.header("x-lf-demo-remaining-global", String(demo.remainingGlobal));
  }
};

function toChatMessages(
  messages: Array<{ role: string; content?: string | null | unknown; tool_calls?: unknown; tool_call_id?: string }>,
): ChatMessage[] {
  return messages.map((m) => ({
    role: (m.role === "system" || m.role === "assistant" || m.role === "tool"
      ? m.role
      : "user") as ChatMessage["role"],
    content: typeof m.content === "string" ? m.content : m.content == null ? "" : JSON.stringify(m.content),
    ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls as ChatMessage["tool_calls"] } : {}),
    ...(m.tool_call_id != null ? { tool_call_id: m.tool_call_id } : {}),
  }));
}

function toRunMessages(messages: ChatMessage[]): RunMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls } : {}),
    ...(m.tool_call_id != null ? { tool_call_id: m.tool_call_id } : {}),
  }));
}

function estimateInputTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) chars += m.content.length;
  return Math.max(16, Math.ceil(chars / 4));
}

/**
 * Cost at the effective (admin or catalog) price. Platform keys never reach a
 * provider with an unpriced model (refused at key resolution), so undefined
 * only happens on BYOK/direct keys, where the provider bills the user and
 * there is nothing for LayerFlow to meter.
 */
/**
 * Catalog price of a call. Platform keys never get here with an unpriced
 * model (resolveProviderApiKey refuses it), so the 0 only applies to a
 * caller's own (BYOK/direct) key on a model the catalog cannot price.
 */
async function costMicro(model: string, inputTokens: number, outputTokens: number): Promise<number> {
  return (await computeModelCostMicro(model, inputTokens, outputTokens)) ?? 0;
}

function setSavingsHeaders(
  c: { header: (k: string, v: string) => void },
  savings: { tokensSaved: number; costSavedMicro: number; cacheHit?: boolean },
): void {
  c.header("x-layerflow-tokens-saved", String(savings.tokensSaved));
  c.header("x-layerflow-cost-saved-micro", String(savings.costSavedMicro));
  if (savings.cacheHit) c.header("x-layerflow-cache", "hit");
}

async function writeGatewayLog(args: {
  workspaceId: string;
  apiKeyId?: string;
  method: string;
  path: string;
  model?: string;
  statusCode: number;
  latencyMs: number;
  errorCode?: string;
  requestId?: string;
}): Promise<void> {
  await db
    .insert(gatewayLogs)
    .values({
      workspaceId: args.workspaceId,
      apiKeyId: args.apiKeyId ?? null,
      method: args.method,
      path: args.path,
      model: args.model ?? null,
      statusCode: args.statusCode,
      latencyMs: args.latencyMs,
      errorCode: args.errorCode ?? null,
      requestId: args.requestId ?? null,
    })
    .catch(() => undefined);
}

// GET /v1/models
gatewayRouter.get("/models", async (c) => {
  const workspaceId = c.get("workspaceId");
  const [all, available, defaultId] = await Promise.all([
    listPlatformModels(),
    listAvailableModels(workspaceId),
    getDefaultModelId(),
  ]);
  const availableIds = new Set(available.map((m) => m.id));

  // Direct/no-store mode: a key + `x-lf-provider` on the request marks that
  // provider's catalog as available without any vault/config setup.
  const directActive = Boolean(c.req.header("x-lf-provider-key"));
  const directProvider = providerFromHeader(c.req.header("x-lf-provider"));

  const response: ListModelsResponse = {
    object: "list",
    data: all.map((m) => ({
      id: m.id,
      object: "model" as const,
      owned_by: m.provider,
      available: (directActive && directProvider === m.provider) || availableIds.has(m.id),
      ...(m.id === defaultId ? { default: true } : {}),
    })),
  };
  return c.json(response);
});

// POST /v1/chat/completions
gatewayRouter.post("/chat/completions", async (c) => {
  const started = Date.now();
  const workspaceId = c.get("workspaceId");
  const apiKeyId = c.get("apiKeyId");
  const requestId = c.get("requestId");
  const body = chatCompletionsRequestSchema.parse(await c.req.json());
  // "default" (or "auto") asks for the operator's default model (D10).
  if (body.model === "default" || body.model === "auto") body.model = await getDefaultModelId();

  // Direct/no-store mode: `x-lf-provider-key` supplies the provider key for
  // THIS request only. It is never stored, never logged, and (with
  // `x-lf-provider`) lets a client use a model id that maps to any known
  // adapter. Budget caps still apply on the cost declared from real usage.
  const direct = Boolean(c.req.header("x-lf-provider-key"));

  /**
 * Unified job attribution (Phase 2).
 *
 * A client sends `x-lf-job` to say which job this call belongs to — that is
 * how `lf` continues a thread started in the browser and still gets one cost
 * total rather than two. Deliberately a header rather than a body field: the
 * gateway body is OpenAI-shaped and we do not want to fork it.
 *
 * Verified against the workspace so a client cannot attribute cost to someone
 * else's job. An unknown or foreign id is ignored rather than rejected — a
 * stale id from a long-lived `lf` session must not break a working call.
 */
  const jobRef = c.req.header("x-lf-job");
  let jobId: string | null = null;
  if (jobRef) {
    const { jobs } = await import("../db/schema/jobs");
    const found = await db.query.jobs.findFirst({
      where: and(eq(jobs.id, jobRef), eq(jobs.workspaceId, workspaceId)),
      columns: { id: true },
    });
    jobId = found?.id ?? null;
  }

  const projectRef = c.req.header("x-lf-project");
  const projectId =
    body.project_id ??
    (projectRef ? await resolveGatewayProject(workspaceId, projectRef) : null) ??
    c.get("apiKeyProjectId") ??
    null;
  // Terminal history: a client that names its session (lf sends
  // x-opencode-session-id) gets the session kept as a thread beside web chat,
  // with its own job so the whole session is one cost total.
  const sessionRef = gatewaySessionRef((name) => c.req.header(name));
  const gatewaySession = sessionRef
    ? await ensureGatewaySession({
        workspaceId,
        ...(apiKeyId ? { apiKeyId } : {}),
        projectId,
        sessionRef: sessionRef.sessionRef,
        parentRef: sessionRef.parentRef,
        client: sessionRef.client,
        model: body.model,
      })
    : null;
  if (!jobId && gatewaySession?.jobId) jobId = gatewaySession.jobId;
  // Awaited before the response finishes, so the next call in the same session
  // sees this turn (no duplicate prompts). Never throws.
  const recordTurn = async (result: ChatCompletionResult, costMicroCharged: number) => {
    if (!gatewaySession) return;
    await recordGatewayTurn({
      session: gatewaySession,
      requestMessages: body.messages as Array<{ role?: unknown; content?: unknown }>,
      reply: {
        content: result.content ?? null,
        toolNames: (result.tool_calls ?? []).map((tc) => tc.function?.name).filter(Boolean),
      },
      model,
      provider,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costMicro: costMicroCharged,
      latencyMs: Date.now() - started,
    });
  };

  const rawMessages = toChatMessages(body.messages);
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

  // Tool-calling requests must pass messages through unmodified (compression /
  // routing would corrupt the tool_calls ↔ tool result chain), and short-answer
  // caps would truncate function arguments. Bypass the savings pipeline in that
  // case and honor the client-requested model directly.
  const prepared = hasTools
    ? {
        messages: toRunMessages(rawMessages),
        model: body.model,
        requestedModel: body.model,
        routingReason: null,
        maxTokens: undefined,
        compress: {
          messages: toRunMessages(rawMessages),
          originalTokens: 0,
          compressedTokens: 0,
          tokensSaved: 0,
          applied: false,
          method: "none" as const,
        },
        settings: {
          executionMode: "suggest" as const,
          preferCheap: false,
          tokenSaver: false,
          defaultModel: body.model,
        },
        shortAnswers: false,
      }
    : await prepareRunCall({
        workspaceId,
        messages: toRunMessages(rawMessages),
        requestedModel: body.model,
        allowRouting: false,
      });

  const model = prepared.model;
  const messages = hasTools ? rawMessages : toChatMessages(prepared.messages);
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? prepared.maxTokens;

  // `x-lf-provider` overrides model-based resolution so a direct/no-store key
  // (or a BYOK vault key) can drive any known adapter without a catalog model.
  const overrideProvider = providerFromHeader(c.req.header("x-lf-provider"));
  let provider: Provider;
  let adapter: ProviderAdapter;
  if (overrideProvider) {
    provider = overrideProvider;
    adapter = resolveAdapter(provider);
  } else {
    ({ provider, adapter } = await resolveProviderFromModel(model));
  }

  // Tools sent to a model whose adapter cannot map them would be silently
  // dropped, and an agent loop would then run without tools. Refuse instead.
  if (hasTools && (await getPlatformModel(model))?.toolCalling === false) {
    throw new AppError(
      400,
      "tools_not_supported",
      `"${model}" does not support tool calling through the gateway. Pick a model with tool calling for agent use.`,
    );
  }

  const cacheKey = hashExactCacheKey({
    model,
    messages: prepared.messages,
    temperature: body.temperature,
    top_p: body.top_p,
    max_tokens: maxTokens,
    max_completion_tokens: body.max_completion_tokens,
    stop: body.stop,
    ...(body.tools ? { tools: body.tools } : {}),
    ...(body.tool_choice != null ? { tool_choice: body.tool_choice } : {}),
  });

  // Direct keys are per-request and opaque (no two requests share a vault
  // key), so the exact-cache can't be trusted across a workspace in that mode.
  // Platform/BYOK keys are workspace-scoped, so the cache is safe there — and
  // a cache hit must not burn demo quota, so the platform resolution happens
  // only AFTER the cache short-circuit below.
  let cached: string | null = null;
  if (!direct) {
    cached = await getExactCache(workspaceId, cacheKey);
  }
  if (cached && !body.stream) {
    const savings = buildRunSavings({
      prepared,
      outputTokens: 0,
      cacheHit: true,
      actualCostMicro: 0,
    });
    trackGatewayRequest({
      workspaceId,
      model,
      provider,
      keyMode: "cache",
      actualCostMicro: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheHit: true,
    });
    await writeGatewayLog({
      workspaceId,
      apiKeyId,
      method: "POST",
      path: "/v1/chat/completions",
      model,
      statusCode: 200,
      latencyMs: Date.now() - started,
      errorCode: "cache_hit",
      requestId,
    });
    setSavingsHeaders(c, { ...savings, cacheHit: true });
    return c.json(JSON.parse(cached));
  }

  // Platform keys are refused here for unknown, unpriced, disabled or
  // non-entitled models, a mismatched x-lf-provider, or a paused platform.
  const keyInfo = await resolveProviderApiKey(workspaceId, provider, {
    model,
    ...(direct ? { requestKey: c.req.header("x-lf-provider-key") } : {}),
  });
  const apiKey = keyInfo.apiKey;
  const managed = keyInfo.source === "platform";
  // Free hosted model: tell the client how much of today's allowance is left
  // (before this call; the response's usage says what this call took).
  const freeTier = keyInfo.source === "free" ? await getFreeTierStatus(workspaceId) : null;
  const freeHeaders: Record<string, string> = freeTier
    ? {
        "x-lf-free-tokens-limit": String(freeTier.limitTokens),
        "x-lf-free-tokens-remaining": String(freeTier.remainingTokens),
        "x-lf-free-tokens-reset": freeTier.resetsAt,
      }
    : {};
  const estInputTokens = estimateInputTokens(messages);
  const estimateMicro = await costMicro(model, estInputTokens, maxTokens ?? 512);

  // Provider-bound (cache-miss) call → count it against the runaway-loop
  // detector. Fingerprint the RAW client payload (model + messages) — that is
  // what a buggy loop actually repeats. A burst of identical calls pauses this
  // key + alerts the owner.
  const runaway = await countGatewayCall({
    workspaceId,
    apiKeyId: apiKeyId ?? "",
    model: model,
    messages: body.messages as unknown[],
  });
  if (runaway.count >= 2 || runaway.paused) {
    c.header("x-lf-loop-state", runaway.paused ? "paused" : `count:${runaway.count}`);
  }

  let reservation: Awaited<ReturnType<typeof reserveBudget>> | null;
  try {
    // Rule 2: passing jobId makes this also claim from the job's shared pool,
    // inside the same reserve. A terminal call attributed to a job counts
    // against that job's budget, not only the workspace cap.
    reservation = await reserveBudget({
      workspaceId,
      projectId,
      apiKeyId,
      estimateMicro,
      jobId,
      keySource: keyInfo.source,
    });
  } catch (err) {
    // Hard blocks, all worth recording: the workspace cap, the job's own
    // pool, the plan's managed cap and the platform-wide caps are different
    // budgets with different owners.
    const hardBlock =
      err instanceof AppError &&
      (err.code === "budget_exceeded" ||
        err.code === "job_budget_exceeded" ||
        err.code === "plan_cap_exceeded" ||
        err.code === "platform_cap_reached");
    if (hardBlock) {
      trackEvent({
        distinctId: workspaceId,
        workspaceId,
        event: "budget.blocked",
        properties: {
          model,
          provider,
          projectId: projectId ?? null,
          period: currentPeriod(),
        },
      });
      throw err;
    }
    // Fail-open is OPT-IN and only covers LayerFlow's own availability
    // (Redis down / 503 budget_unavailable) on the caller's own keys. A real
    // 402 budget_exceeded always blocks, and platform-key spend never passes
    // through unmeasured.
    if (
      !managed &&
      err instanceof AppError &&
      err.code === "budget_unavailable" &&
      getEnv().GATEWAY_FAIL_OPEN === "allow"
    ) {
      reservation = null;
      c.header("x-lf-fail-open", "1");
    } else {
      throw err;
    }
  }

  const providerReq: ChatCompletionRequest = {
    model,
    messages,
    apiKey,
    tenantId: workspaceId,
    ...(keyInfo.baseUrl ? { baseUrl: keyInfo.baseUrl } : {}),
    ...(maxTokens != null ? { maxTokens } : {}),
    // Sampling and tool controls the client sent (OpenAI-compatible clients such as lf rely on them).
    ...(body.temperature != null ? { temperature: body.temperature } : {}),
    ...(body.top_p != null ? { topP: body.top_p } : {}),
    ...(body.stop != null ? { stop: typeof body.stop === "string" ? [body.stop] : body.stop } : {}),
    ...(body.tool_choice != null ? { toolChoice: body.tool_choice } : {}),
    ...(Array.isArray(body.tools) && body.tools.length > 0
      ? { tools: body.tools as unknown as ChatTool[] }
      : {}),
  };

  try {
    if (body.stream) {
      const completionId = `chatcmpl_${requestId}`;
      const createdAt = Math.floor(Date.now() / 1000);
      const encoder = new TextEncoder();

      const makeChunk = (
        delta: Record<string, unknown>,
        finishReason: string | null = null,
        extra?: Record<string, unknown>,
      ) => ({
        id: completionId,
        object: "chat.completion.chunk" as const,
        created: createdAt,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(extra ?? {}),
      });

      // Cancels the upstream provider call when the client goes away.
      const upstream = new AbortController();
      let clientGone = false;
      let seenChars = 0;
      // The 200 + SSE headers are only committed once the provider has produced
      // something. A failure before that is returned as a real HTTP error
      // (502/429/...), not as a 200 stream carrying an error chunk: OpenAI
      // clients (opencode/ai-sdk) retry a 200-with-error forever.
      let earlyError: AppError | null = null;
      let headersCommitted = false;
      let commitHeaders!: () => void;
      const committed = new Promise<void>((resolve) => {
        commitHeaders = resolve;
      });

      const sse = new ReadableStream({
        async start(controller) {
          const emit = (obj: unknown) => {
            if (clientGone) return;
            if (!headersCommitted) {
              headersCommitted = true;
              commitHeaders();
            }
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
            } catch {
              // The reader is gone (client disconnected): stop the provider.
              clientGone = true;
              upstream.abort();
            }
          };
          let settled = false;
          try {
            let result: ChatCompletionResult;
            let roleSent = false;
            const emitRole = () => {
              if (roleSent) return;
              roleSent = true;
              emit(makeChunk({ role: "assistant", content: "" }));
            };
            // OpenAI streaming shape: every tool-call delta carries its
            // position, so clients can tell parallel calls apart.
            const toolCalls: ChatToolCall[] = [];
            const emitToolCall = (tc: ChatToolCall) => {
              emitRole();
              emit(makeChunk({ tool_calls: [{ index: toolCalls.length, ...tc }] }));
              toolCalls.push(tc);
            };
            const req = { ...providerReq, signal: upstream.signal };
            if (adapter.chatCompletionStream) {
              result = await adapter.chatCompletionStream(req, {
                onDelta: (text) => {
                  seenChars += text.length;
                  emitRole();
                  emit(makeChunk({ content: text }));
                },
                onToolCall: async (tc) => emitToolCall(tc),
              });
            } else {
              result = await adapter.chatCompletion(req);
              emitRole();
              if (result.content) emit(makeChunk({ content: result.content }));
              for (const tc of result.tool_calls ?? []) emitToolCall(tc);
            }
            if (clientGone) throw new AppError(400, "client_closed", "The client disconnected");

            const actualMicro =
              result.inputTokens > 0 || result.outputTokens > 0
                ? await costMicro(model, result.inputTokens, result.outputTokens)
                : estimateMicro;
            if (reservation) {
              await settleBudget({
                reservationId: reservation.reservationId,
                actualMicro,
                provider,
                model,
                source: "gateway",
                inputTokens: result.inputTokens,
                outputTokens: result.outputTokens,
                jobId,
              });
            }
            settled = true;
            await recordTurn(result, keyInfo.source === "free" ? 0 : actualMicro);

            trackGatewayRequest({
              workspaceId,
              model,
              provider,
              keyMode: keyInfo.source,
              actualCostMicro: actualMicro,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
            });

            emitRole();
            emit(
              makeChunk({}, toolCalls.length > 0 ? "tool_calls" : "stop", {
                usage: {
                  prompt_tokens: result.inputTokens,
                  completion_tokens: result.outputTokens,
                  total_tokens: result.inputTokens + result.outputTokens,
                  /** LayerFlow extension: what this call was charged, in micro-dollars. */
                  cost_micro: actualMicro,
                },
                layerflow_savings: buildRunSavings({
                  prepared,
                  outputTokens: result.outputTokens,
                  actualCostMicro: actualMicro,
                }),
              }),
            );
            if (!clientGone) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            await writeGatewayLog({
              workspaceId,
              apiKeyId,
              method: "POST",
              path: "/v1/chat/completions",
              model,
              statusCode: 200,
              latencyMs: Date.now() - started,
              requestId,
            });
          } catch (err) {
            if (!settled && reservation) {
              if (clientGone || seenChars > 0) {
                // The provider was already working (and billing): an aborted
                // or broken stream settles at the larger of what was seen and
                // the reservation estimate, never at $0.
                const outSeen = Math.ceil(seenChars / 4);
                const seenMicro = await costMicro(model, estInputTokens, outSeen);
                await settleBudget({
                  reservationId: reservation.reservationId,
                  actualMicro: Math.max(seenMicro, estimateMicro),
                  provider,
                  model,
                  source: "gateway",
                  inputTokens: estInputTokens,
                  outputTokens: outSeen,
                  jobId,
                }).catch(() => undefined);
              } else {
                await releaseBudget({
                  reservationId: reservation.reservationId,
                  // Return the job's claim too — a failed call must not shrink it.
                  jobId: reservation.jobId ?? null,
                  jobReservedMicro: reservation.jobReservedMicro ?? 0,
                }).catch(() => undefined);
              }
            }
            const code = clientGone ? "client_closed" : err instanceof AppError ? err.code : "provider_error";
            const message = err instanceof Error ? err.message : "stream failed";
            if (!headersCommitted && !clientGone) {
              // Nothing was sent yet: surface as a plain HTTP error. The budget
              // is already released above, so the outer handler must not do it
              // again (reservation = null) and writes the log line itself.
              earlyError =
                err instanceof AppError ? err : new AppError(502, code, message);
              reservation = null;
              headersCommitted = true;
              commitHeaders();
              return;
            }
            emit({ error: { code, message } });
            await writeGatewayLog({
              workspaceId,
              apiKeyId,
              method: "POST",
              path: "/v1/chat/completions",
              model,
              statusCode: clientGone ? 499 : 502,
              latencyMs: Date.now() - started,
              errorCode: code,
              requestId,
            });
          } finally {
            try {
              controller.close();
            } catch {
              // already closed by a cancelled reader
            }
          }
        },
        cancel() {
          clientGone = true;
          upstream.abort();
        },
      });

      await committed;
      const failedEarly = earlyError as AppError | null;
      if (failedEarly) throw failedEarly;

      const streamSavings = buildRunSavings({
        prepared,
        outputTokens: maxTokens ?? 512,
        actualCostMicro: estimateMicro,
      });

      return new Response(sse, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "x-layerflow-cache": "miss",
          "x-lf-key-mode": keyInfo.source,
          ...freeHeaders,
          ...(keyInfo.demo
            ? {
                "x-lf-demo-remaining-user": String(keyInfo.demo.remainingUser),
                "x-lf-demo-remaining-global": String(keyInfo.demo.remainingGlobal),
              }
            : {}),
          "x-layerflow-tokens-saved": String(streamSavings.tokensSaved),
          "x-layerflow-cost-saved-micro": String(streamSavings.costSavedMicro),
          "x-request-id": requestId,
        },
      });
    }

    const result = await adapter.chatCompletion(providerReq);

    const actualMicro =
      result.inputTokens > 0 || result.outputTokens > 0
        ? await costMicro(model, result.inputTokens, result.outputTokens)
        : estimateMicro;

    if (reservation) {
      await settleBudget({
        reservationId: reservation.reservationId,
        actualMicro,
        provider,
        model,
        source: "gateway",
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        jobId,
      });

      // Return the unused part of the job claim so `reserved` reflects
      // in-flight work only.
      if (jobId && reservation.jobReservedMicro) {
        const { releaseJobBudget } = await import("../services/jobs/jobs");
        const unused = Math.max(0, reservation.jobReservedMicro - actualMicro);
        if (unused > 0) await releaseJobBudget(jobId, unused);
      }
    }
    await recordTurn(result, keyInfo.source === "free" ? 0 : actualMicro);

    trackGatewayRequest({
      workspaceId,
      model,
      provider,
      keyMode: keyInfo.source,
      actualCostMicro: actualMicro,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    });

    const savings = buildRunSavings({
      prepared,
      outputTokens: result.outputTokens,
      actualCostMicro: actualMicro,
    });

    const completion = {
      id: `chatcmpl_${requestId}`,
      object: "chat.completion" as const,
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: result.content,
            ...(result.tool_calls ? { tool_calls: result.tool_calls } : {}),
          },
          finish_reason: result.tool_calls ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: result.inputTokens,
        completion_tokens: result.outputTokens,
        total_tokens: result.inputTokens + result.outputTokens,
        /** LayerFlow extension: what this call was charged, in micro-dollars. */
        cost_micro: actualMicro,
      },
      layerflow_savings: savings,
    };

    if (!direct) {
      await setExactCache(workspaceId, cacheKey, JSON.stringify(completion));
    }
    await writeGatewayLog({
      workspaceId,
      apiKeyId,
      method: "POST",
      path: "/v1/chat/completions",
      model,
      statusCode: 200,
      latencyMs: Date.now() - started,
      requestId,
    });

    c.header("x-layerflow-cache", "miss");
    setKeyModeHeaders(c, keyInfo.source, keyInfo.demo ?? null);
    for (const [k, v] of Object.entries(freeHeaders)) c.header(k, v);
    setSavingsHeaders(c, savings);
    return c.json(completion);
  } catch (err) {
    if (reservation) {
      await releaseBudget({
        reservationId: reservation.reservationId,
        jobId: reservation.jobId ?? null,
        jobReservedMicro: reservation.jobReservedMicro ?? 0,
      });
    }
    const status = err instanceof AppError ? err.status : 502;
    const code = err instanceof AppError ? err.code : "provider_error";
    await writeGatewayLog({
      workspaceId,
      apiKeyId,
      method: "POST",
      path: "/v1/chat/completions",
      model,
      statusCode: status,
      latencyMs: Date.now() - started,
      errorCode: code,
      requestId,
    });
    throw err instanceof AppError
      ? err
      : new AppError(status, code, err instanceof Error ? err.message : "provider error");
  }
});

// POST /v1/improve — improve a prompt (API-key authenticated for CLI access)
const improveRequestSchema = z.object({
  content: z.string().min(1).max(10000),
  targetModel: z.string().optional(),
});

gatewayRouter.post("/improve", async (c) => {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("apiKeyId") ?? "gateway";
  const body = improveRequestSchema.parse(await c.req.json());

  const result = await improvePrompt({
    workspaceId,
    userId,
    content: body.content,
    targetModel: body.targetModel,
  });

  return c.json(result);
});

// GET /v1/usage — workspace budget + plan info (API-key authenticated for CLI)
gatewayRouter.get("/usage", async (c) => {
  const workspaceId = c.get("workspaceId");

  const [budget, subscription, allowance, free] = await Promise.all([
    buildCurrentBudgetResponse(workspaceId),
    getCurrentSubscription(workspaceId),
    getManagedAllowance(workspaceId),
    getFreeTierStatus(workspaceId),
  ]);

  return c.json({
    budget: {
      monthlyLimitMicro: budget.budget.monthlyLimitMicro,
      spentMicro: budget.budget.spentMicro,
      remainingMicro: budget.remainingMicro,
      percentUsed: budget.percentUsed,
      blocked: budget.blocked,
      hardBlock: budget.budget.hardBlock,
    },
    plan: {
      plan: subscription.plan,
      active: subscription.active,
      currentPeriodEnd: subscription.currentPeriodEnd,
    },
    /** LayerFlow-paid models this month (plan cap + trial credit), micro-dollars. */
    managed: {
      allowanceMicro: allowance.allowanceMicro,
      planCapMicro: allowance.planCapMicro,
      trialRemainingMicro: allowance.trialRemainingMicro,
    },
    /** Free hosted models today: tokens, not dollars. */
    free: {
      limitTokens: free.limitTokens,
      usedTokens: free.usedTokens,
      remainingTokens: free.remainingTokens,
      resetsAt: free.resetsAt,
    },
  });
});
