import type { CreateApiKeyResponse } from "@layerflow/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { canConnect, startTestDb } from "./helpers/integration-db";

/**
 * D4 money paths on platform (managed) keys: managed access, plan and global
 * caps, the AI pause, forced hard block, the budget ceiling, model refusals,
 * stream settlement, background metering, tool calls and the per-tenant
 * circuit breaker. Provider calls are mocked adapters; nothing leaves the box.
 */

const DEEPSEEK_KEY = "sk-deepseek-platform-env-key-0001";
const GROQ_KEY = "gsk-groq-platform-env-key-0002";

process.env.DEEPSEEK_API_KEY = DEEPSEEK_KEY;
process.env.GROQ_API_KEY = GROQ_KEY;
for (const key of [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "KIMI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
]) {
  process.env[key] = "";
}
// Free demo caps: 4 managed messages per owner per day (one test exhausts it);
// a huge global cap so the shared test Redis never trips it across runs.
process.env.DEMO_DAILY_MSGS_PER_USER = "4";
process.env.DEMO_DAILY_MSGS_GLOBAL = "100000000";

const stopDb = await startTestDb();
const redisUrl = new URL(process.env.REDIS_URL!);
const redisUp = await canConnect(redisUrl.hostname, Number(redisUrl.port || 6379));

type Session = { userId: string; workspaceId: string; cookie: string };
type Captured = { model: string; apiKey: string; tools?: unknown };

describe.runIf(redisUp)("managed spend (D4)", () => {
  const captured: Captured[] = [];

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    captured.length = 0;
    const { DEFAULT_PLATFORM_SETTINGS, updatePlatformSettings } = await import(
      "../services/platform/settings"
    );
    await updatePlatformSettings({ ...DEFAULT_PLATFORM_SETTINGS }, null);
    const { resetAdapterForTests } = await import("../services/ai/providers");
    for (const p of ["deepseek", "groq"] as const) resetAdapterForTests(p);
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  /** Mock a provider: fixed usage, records what it was called with. */
  async function mockProvider(
    provider: "deepseek" | "groq",
    usage = { inputTokens: 1_000, outputTokens: 500 },
  ) {
    const { setAdapterForTests } = await import("../services/ai/providers");
    setAdapterForTests(provider, {
      provider,
      async chatCompletion(req) {
        captured.push({ model: req.model, apiKey: req.apiKey, tools: req.tools });
        return { content: "ok", ...usage, latencyMs: 1, raw: {} };
      },
    });
  }

  async function newSession(): Promise<Session & { secret: string }> {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const session = await createTestSession();
    const res = await createApp().request("/api/keys", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "managed spend" }),
    });
    const { secret } = (await res.json()) as CreateApiKeyResponse;
    return { ...session, secret };
  }

  async function complete(secret: string, body: Record<string, unknown>) {
    const { createApp } = await import("../app");
    return createApp().request("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: `hi ${Math.random()}` }], ...body }),
    });
  }

  async function errorCode(res: Response): Promise<string> {
    return ((await res.json()) as { error: { code: string } }).error.code;
  }

  async function settings(patch: Record<string, unknown>) {
    const { updatePlatformSettings } = await import("../services/platform/settings");
    await updatePlatformSettings(patch, null);
  }

  async function ledger(workspaceId: string) {
    const { db } = await import("../db/client");
    return db.query.usageLedger.findMany({ where: (l, { eq }) => eq(l.workspaceId, workspaceId) });
  }

  async function addByok(session: Session, provider: string, secret: string) {
    const { createApp } = await import("../app");
    const res = await createApp().request("/api/provider-keys", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ provider, secret }),
    });
    expect(res.status).toBe(201);
  }

  describe("access and caps", () => {
    it("a verified free account uses its trial on the platform key; spend is priced and ledgered as platform", async () => {
      await mockProvider("deepseek");
      const s = await newSession();
      const res = await complete(s.secret, { model: "deepseek-flash" });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-lf-key-mode")).toBe("platform");
      // The CLI's status bar shows spend from this LayerFlow usage extension.
      expect(((await res.clone().json()) as { usage: { cost_micro: number } }).usage.cost_micro).toBe(900);
      expect(captured).toEqual([{ model: "deepseek-flash", apiKey: DEEPSEEK_KEY, tools: undefined }]);
      const rows = await ledger(s.workspaceId);
      expect(rows).toHaveLength(1);
      // 1000 in × $0.30/M + 500 out × $1.20/M = 300 + 600 micro-dollars.
      expect(rows[0]).toMatchObject({ keySource: "platform", costMicro: 900, provider: "deepseek" });
    });

    it("'default' resolves to the platform default model", async () => {
      await mockProvider("deepseek");
      const s = await newSession();
      const res = await complete(s.secret, { model: "default" });
      expect(res.status).toBe(200);
      expect(captured[0]?.model).toBe("deepseek-flash");
    });

    it("no plan cap and no trial → 402 managed_access_not_included; a plan grant opens it", async () => {
      await mockProvider("deepseek");
      await settings({ trialCreditMicro: 0 });
      const s = await newSession();
      const refused = await complete(s.secret, { model: "deepseek-flash" });
      expect(refused.status).toBe(402);
      expect(await errorCode(refused)).toBe("managed_access_not_included");
      expect(captured).toHaveLength(0);

      const { grantPlan } = await import("../services/billing/dodo");
      await grantPlan(s.workspaceId, "pro", null);
      expect((await complete(s.secret, { model: "deepseek-flash" })).status).toBe(200);
    });

    it("the per-workspace plan cap counts settled spend and then refuses with 402 plan_cap_exceeded", async () => {
      // 10k input tokens = 3000 micro per call, above a 2000 micro cap.
      await mockProvider("deepseek", { inputTokens: 10_000, outputTokens: 0 });
      await settings({ planMonthlyCapMicro: { free: 0, pro: 2_000, team: 40_000_000 } });
      const s = await newSession();
      const { grantPlan } = await import("../services/billing/dodo");
      await grantPlan(s.workspaceId, "pro", null);

      expect((await complete(s.secret, { model: "deepseek-flash", max_tokens: 50 })).status).toBe(200);
      const refused = await complete(s.secret, { model: "deepseek-flash", max_tokens: 50 });
      expect(refused.status).toBe(402);
      expect(await errorCode(refused)).toBe("plan_cap_exceeded");
      expect(captured).toHaveLength(1);
    });

    it("global daily and monthly caps refuse every platform call with 503 platform_cap_reached", async () => {
      await mockProvider("deepseek");
      const s = await newSession();
      await settings({ globalDailyCapMicro: 1 });
      const daily = await complete(s.secret, { model: "deepseek-flash" });
      expect(daily.status).toBe(503);
      expect(await errorCode(daily)).toBe("platform_cap_reached");

      await settings({ globalDailyCapMicro: 20_000_000, globalMonthlyCapMicro: 1 });
      const monthly = await complete(s.secret, { model: "deepseek-flash" });
      expect(monthly.status).toBe(503);
      expect(await errorCode(monthly)).toBe("platform_cap_reached");
      expect(captured).toHaveLength(0);
    });

    it("aiPaused refuses platform calls (503 ai_paused) while BYOK keeps working", async () => {
      await mockProvider("deepseek");
      await settings({ aiPaused: true });
      const managed = await newSession();
      const refused = await complete(managed.secret, { model: "deepseek-flash" });
      expect(refused.status).toBe(503);
      expect(await errorCode(refused)).toBe("ai_paused");

      // Web chat says the AI is paused (not "add a provider key").
      const { createApp } = await import("../app");
      const app = createApp();
      const chat = await app.request("/api/chat/sessions", {
        method: "POST",
        headers: { cookie: managed.cookie, "content-type": "application/json" },
        body: "{}",
      });
      const chatId = ((await chat.json()) as { session: { id: string } }).session.id;
      const sent = await app.request(`/api/chat/${chatId}/messages`, {
        method: "POST",
        headers: { cookie: managed.cookie, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ content: "hello" }),
      });
      const stream = await sent.text();
      expect(stream).toContain('"code":"ai_paused"');
      expect(stream).not.toContain("no_provider");

      const byok = await newSession();
      await addByok(byok, "deepseek", "sk-own-deepseek-key-1234");
      const ok = await complete(byok.secret, { model: "deepseek-flash" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("x-lf-key-mode")).toBe("byok");
      expect(captured.map((c) => c.apiKey)).toEqual(["sk-own-deepseek-key-1234"]);
      expect((await ledger(byok.workspaceId))[0]?.keySource).toBe("byok");
    });

    it("hard block is forced on platform spend even when the workspace turned it off", async () => {
      await mockProvider("deepseek");
      const s = await newSession();
      const { createApp } = await import("../app");
      const put = await createApp().request("/api/budgets/current", {
        method: "PUT",
        headers: { cookie: s.cookie, "content-type": "application/json" },
        body: JSON.stringify({ monthlyLimitMicro: 100, hardBlock: false }),
      });
      expect(put.status).toBe(200);
      const refused = await complete(s.secret, { model: "deepseek-flash" });
      expect(refused.status).toBe(402);
      expect(await errorCode(refused)).toBe("budget_exceeded");
      expect(captured).toHaveLength(0);
    });

    it("the free demo cap still applies to platform calls", async () => {
      await mockProvider("deepseek", { inputTokens: 1, outputTokens: 1 });
      const s = await newSession();
      for (let i = 0; i < 4; i++) {
        expect((await complete(s.secret, { model: "deepseek-flash", max_tokens: 10 })).status).toBe(200);
      }
      const capped = await complete(s.secret, { model: "deepseek-flash", max_tokens: 10 });
      expect(capped.status).toBe(429);
      expect(await errorCode(capped)).toBe("demo_daily_limit_reached");
    });
  });

  describe("budget ceiling", () => {
    it("a managed workspace cannot raise its budget above its plan allowance; BYOK workspaces can", async () => {
      const { createApp } = await import("../app");
      const s = await newSession();
      const put = (monthlyLimitMicro: number) =>
        createApp().request("/api/budgets/current", {
          method: "PUT",
          headers: { cookie: s.cookie, "content-type": "application/json" },
          body: JSON.stringify({ monthlyLimitMicro }),
        });

      const raise = await put(50_000_000);
      expect(raise.status).toBe(422);
      expect(await errorCode(raise)).toBe("budget_above_plan_cap");
      expect((await put(1_000)).status).toBe(200); // lowering is always allowed
      expect((await put(400_000)).status).toBe(200); // within the $0.50 trial
      expect((await put(600_000)).status).toBe(422);

      await addByok(s, "openai", "sk-own-openai-key-for-budget");
      expect((await put(50_000_000)).status).toBe(200);
    });
  });

  describe("model refusals on platform keys", () => {
    it("refuses unknown, unpriced, disabled and above-plan models before any provider call", async () => {
      await mockProvider("deepseek");
      const { createPlatformModel, patchPlatformModel, deletePlatformModel } = await import(
        "../services/platform/models"
      );
      const s = await newSession();

      const unknown = await complete(s.secret, { model: "deepseek-not-in-catalog" });
      expect(unknown.status).toBe(400);
      expect(await errorCode(unknown)).toBe("unknown_model");

      const base = {
        provider: "deepseek" as const,
        displayName: "x",
        contextWindow: 64_000,
        toolCalling: true,
        enabled: true,
        minPlan: "free" as const,
      };
      await createPlatformModel(
        { ...base, id: "deepseek-unpriced", inputPricePerMTokMicro: 0, outputPricePerMTokMicro: 0 },
        null,
      );
      const unpriced = await complete(s.secret, { model: "deepseek-unpriced" });
      expect(unpriced.status).toBe(403);
      expect(await errorCode(unpriced)).toBe("model_not_enabled");

      await createPlatformModel(
        { ...base, id: "deepseek-pro-only", inputPricePerMTokMicro: 1, outputPricePerMTokMicro: 1, minPlan: "pro" },
        null,
      );
      const proOnly = await complete(s.secret, { model: "deepseek-pro-only" });
      expect(proOnly.status).toBe(402);
      expect(await errorCode(proOnly)).toBe("plan_model_not_included");

      await patchPlatformModel("deepseek-flash", { enabled: false }, null);
      const disabled = await complete(s.secret, { model: "deepseek-flash" });
      expect(disabled.status).toBe(403);
      expect(await errorCode(disabled)).toBe("model_not_enabled");

      expect(captured).toHaveLength(0);
      await deletePlatformModel("deepseek-flash");
      await deletePlatformModel("deepseek-unpriced");
      await deletePlatformModel("deepseek-pro-only");
    });

    it("an admin-added model routes to the provider on its row", async () => {
      await mockProvider("groq");
      const { createPlatformModel, deletePlatformModel } = await import("../services/platform/models");
      await createPlatformModel(
        {
          id: "acme-house-model",
          provider: "groq",
          displayName: "House model",
          inputPricePerMTokMicro: 100_000,
          outputPricePerMTokMicro: 100_000,
          contextWindow: 32_000,
          toolCalling: false,
          enabled: true,
          minPlan: "free",
        },
        null,
      );
      const s = await newSession();
      const res = await complete(s.secret, { model: "acme-house-model" });
      expect(res.status).toBe(200);
      expect(captured).toEqual([{ model: "acme-house-model", apiKey: GROQ_KEY, tools: undefined }]);
      await deletePlatformModel("acme-house-model");
    });
  });

  describe("streaming", () => {
    function sseEvents(text: string): Array<Record<string, any>> {
      return text
        .split("\n\n")
        .map((l) => l.replace(/^data: /, "").trim())
        .filter((l) => l && l !== "[DONE]")
        .map((l) => JSON.parse(l) as Record<string, any>);
    }

    it("a stream that breaks after output settles at the reserve estimate, never $0", async () => {
      const { setAdapterForTests } = await import("../services/ai/providers");
      setAdapterForTests("deepseek", {
        provider: "deepseek",
        async chatCompletion() {
          throw new Error("unused");
        },
        async chatCompletionStream(_req, handlers) {
          await handlers.onDelta("partial answer");
          throw new Error("upstream connection reset");
        },
      });
      const s = await newSession();
      const res = await complete(s.secret, { model: "deepseek-flash", stream: true, max_tokens: 1_000 });
      const events = sseEvents(await res.text());
      expect(events.some((e) => e.error?.code === "provider_error")).toBe(true);

      const rows = await ledger(s.workspaceId);
      expect(rows).toHaveLength(1);
      // The estimate covers max_tokens (1000 × $1.20/M = 1200) plus the prompt.
      expect(rows[0]!.costMicro).toBeGreaterThan(1_200);
      expect(rows[0]!.keySource).toBe("platform");
    });

    it("streamed tool calls carry their index and finish with tool_calls", async () => {
      const { setAdapterForTests } = await import("../services/ai/providers");
      setAdapterForTests("deepseek", {
        provider: "deepseek",
        async chatCompletion() {
          throw new Error("unused");
        },
        async chatCompletionStream(req, handlers) {
          captured.push({ model: req.model, apiKey: req.apiKey, tools: req.tools });
          await handlers.onToolCall?.({
            id: "call_a",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"a"}' },
          });
          await handlers.onToolCall?.({
            id: "call_b",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"b"}' },
          });
          return { content: "", inputTokens: 10, outputTokens: 10, latencyMs: 1 };
        },
      });
      const s = await newSession();
      const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }];
      const res = await complete(s.secret, { model: "deepseek-flash", stream: true, tools });
      expect(res.status).toBe(200);
      const events = sseEvents(await res.text());
      const calls = events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? []);
      expect(calls.map((c: { index: number; id: string }) => [c.index, c.id])).toEqual([
        [0, "call_a"],
        [1, "call_b"],
      ]);
      const finish = events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean);
      expect(finish).toEqual(["tool_calls"]);
      // 10 in × $0.30/M + 10 out × $1.20/M = 3 + 12 micro-dollars, reported in the final chunk.
      expect(events.at(-1)?.usage?.cost_micro).toBe(15);
      expect(captured[0]?.tools).toEqual(tools);
    });

    it("refuses tools for a model without gateway tool calling (Anthropic/Gemini)", async () => {
      const s = await newSession();
      const res = await complete(s.secret, {
        model: "claude-sonnet-4",
        tools: [{ type: "function", function: { name: "x" } }],
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("tools_not_supported");
    });
  });

  describe("background calls are metered", () => {
    it("meteredCompletion reserves and settles on the platform key, and stops when AI is paused", async () => {
      await mockProvider("deepseek", { inputTokens: 2_000, outputTokens: 100 });
      const { meteredCompletion } = await import("../services/ai/metered");
      const s = await newSession();
      const input = {
        workspaceId: s.workspaceId,
        provider: "deepseek" as const,
        model: "deepseek-flash",
        messages: [{ role: "user" as const, content: "extract facts" }],
        maxTokens: 200,
        source: "memory_extract",
      };
      const result = await meteredCompletion(input);
      expect(result?.content).toBe("ok");
      const rows = await ledger(s.workspaceId);
      // 2000 × 0.30 + 100 × 1.20 = 600 + 120 micro-dollars.
      expect(rows).toEqual([expect.objectContaining({ source: "memory_extract", keySource: "platform", costMicro: 720 })]);

      await settings({ aiPaused: true });
      captured.length = 0;
      expect(await meteredCompletion(input)).toBeNull();
      expect(captured).toHaveLength(0);
    });

    it("embeddings on a BYOK OpenAI key are metered from the reported usage", async () => {
      const original = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/embeddings")) {
          return new Response(
            JSON.stringify({
              data: [{ embedding: Array.from({ length: 1536 }, () => 0.01) }],
              usage: { prompt_tokens: 1_000 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return original(url, init);
      });
      const { embedText, OPENAI_EMBEDDING_MODEL, LOCAL_EMBEDDING_MODEL } = await import(
        "../services/search/embeddings"
      );

      // No OpenAI key anywhere: local embeddings, no network call, no spend.
      const plain = await newSession();
      expect((await embedText(plain.workspaceId, "hello")).model).toBe(LOCAL_EMBEDDING_MODEL);
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).endsWith("/embeddings"))).toHaveLength(0);

      const s = await newSession();
      await addByok(s, "openai", "sk-own-openai-embeddings-key");
      const out = await embedText(s.workspaceId, "remember the budget meter");
      expect(out.model).toBe(OPENAI_EMBEDDING_MODEL);
      const rows = await ledger(s.workspaceId);
      // 1000 tokens × $0.02/M = 20 micro-dollars.
      expect(rows).toEqual([expect.objectContaining({ source: "embedding", keySource: "byok", costMicro: 20 })]);
    });
  });

  describe("per-tenant provider circuit breaker", () => {
    it("a platform-key auth failure cools down only that workspace, briefly", async () => {
      const { markKeyFailed, listKeyHealth, isKeyUsable, platformKeyIdentity, PLATFORM_KEY_COOLDOWN_SECONDS } =
        await import("../services/chat/health");
      const a = await newSession();
      const b = await newSession();

      await markKeyFailed(platformKeyIdentity(a.workspaceId, "deepseek"), { statusCode: 401 });
      const rowA = (await listKeyHealth(a.workspaceId)).find((r) => r.keyHint === "platform:deepseek");
      expect(rowA?.status).toBe("degrading");
      expect(isKeyUsable(rowA)).toBe(false);
      const until = rowA!.cooldownUntil!.getTime();
      expect(until - Date.now()).toBeLessThanOrEqual(PLATFORM_KEY_COOLDOWN_SECONDS * 1000);
      // After the cooldown the key is tried again.
      expect(isKeyUsable(rowA, new Date(until + 1_000))).toBe(true);

      expect((await listKeyHealth(b.workspaceId)).find((r) => r.keyHint === "platform:deepseek")).toBeUndefined();
      // Workspace B still reaches the platform key for background work.
      const { resolveBackgroundKey } = await import("../services/ai/metered");
      expect((await resolveBackgroundKey(b.workspaceId, "deepseek", "deepseek-flash"))?.source).toBe("platform");
      expect(await resolveBackgroundKey(a.workspaceId, "deepseek", "deepseek-flash")).toBeNull();
    });
  });
});
