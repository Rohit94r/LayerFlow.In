import type { CreateApiKeyResponse, ListHistoryResponse } from "@layerflow/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { canConnect, startTestDb } from "./helpers/integration-db";

/**
 * Free hosted models (self-hosted Ollama) and terminal history from the
 * gateway: a free-plan account with no trial calls an Ollama model through
 * /v1, pays nothing, uses its daily token allowance, is refused when it runs
 * out; and an lf session (x-opencode-session-id) becomes one terminal thread
 * in the unified history. Provider calls are mocked adapters.
 */

process.env.OLLAMA_BASE_URL = "http://ollama.test:11434/v1";
for (const key of [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "KIMI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
  "OLLAMA_API_KEY",
]) {
  process.env[key] = "";
}

const stopDb = await startTestDb();
const redisUrl = new URL(process.env.REDIS_URL!);
const redisUp = await canConnect(redisUrl.hostname, Number(redisUrl.port || 6379));

const FREE_MODEL = `qwen-free-test-${Date.now()}`;

describe.runIf(redisUp)("free models and terminal history", () => {
  const captured: Array<{ model: string; baseUrl?: string }> = [];

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createPlatformModel } = await import("../services/platform/models");
    await createPlatformModel(
      {
        id: FREE_MODEL,
        provider: "ollama",
        displayName: "Qwen (free)",
        inputPricePerMTokMicro: 0,
        outputPricePerMTokMicro: 0,
        contextWindow: 32_768,
        toolCalling: true,
        enabled: true,
        minPlan: "free",
      },
      null,
    );
    const { setAdapterForTests } = await import("../services/ai/providers");
    setAdapterForTests("ollama", {
      provider: "ollama",
      async chatCompletion(req) {
        captured.push({ model: req.model, ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}) });
        const last = String(req.messages.at(-1)?.content ?? "");
        if (last.startsWith("Here is the first message of the conversation:")) {
          return { content: "Fix the login bug", inputTokens: 40, outputTokens: 5, latencyMs: 1, raw: {} };
        }
        return {
          content: "Done.",
          tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }],
          inputTokens: 300,
          outputTokens: 100,
          latencyMs: 1,
          raw: {},
        };
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    captured.length = 0;
    const { DEFAULT_PLATFORM_SETTINGS, updatePlatformSettings } = await import("../services/platform/settings");
    await updatePlatformSettings({ ...DEFAULT_PLATFORM_SETTINGS }, null);
  });

  afterAll(async () => {
    const { resetAdapterForTests } = await import("../services/ai/providers");
    resetAdapterForTests("ollama");
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function newSession() {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const session = await createTestSession();
    const res = await createApp().request("/api/keys", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "free tier" }),
    });
    const { secret } = (await res.json()) as CreateApiKeyResponse;
    return { ...session, secret };
  }

  async function complete(secret: string, messages: unknown[], headers: Record<string, string> = {}) {
    const { createApp } = await import("../app");
    return createApp().request("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: FREE_MODEL, messages }),
    });
  }

  it("a free-plan account with no trial calls a free model: no charge, tokens counted, refused when spent", async () => {
    const { updatePlatformSettings } = await import("../services/platform/settings");
    // No managed dollars at all: only the free allowance can serve this.
    await updatePlatformSettings({ trialCreditMicro: 0, freeTokensPerDay: 500 }, null);
    const s = await newSession();

    const first = await complete(s.secret, [{ role: "user", content: `hi ${Math.random()}` }]);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-lf-key-mode")).toBe("free");
    expect(first.headers.get("x-lf-free-tokens-remaining")).toBe("500");
    expect(((await first.json()) as { usage: { cost_micro: number } }).usage.cost_micro).toBe(0);
    expect(captured[0]).toEqual({ model: FREE_MODEL, baseUrl: "http://ollama.test:11434/v1" });

    const { db } = await import("../db/client");
    const rows = await db.query.usageLedger.findMany({ where: (l, { eq }) => eq(l.workspaceId, s.workspaceId) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ keySource: "free", costMicro: 0, inputTokens: 300, outputTokens: 100 });

    // 400 of 500 used: one more call is allowed (it may overshoot by its own size)...
    const { createApp } = await import("../app");
    const usage = await createApp().request("/v1/usage", { headers: { authorization: `Bearer ${s.secret}` } });
    expect(((await usage.json()) as { free: { remainingTokens: number } }).free.remainingTokens).toBe(100);
    expect((await complete(s.secret, [{ role: "user", content: `again ${Math.random()}` }])).status).toBe(200);

    // ...and then the allowance is spent.
    const refused = await complete(s.secret, [{ role: "user", content: `more ${Math.random()}` }]);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("free_tokens_exhausted");
  });

  it("free models are off when the allowance is 0, and listed in /v1/models otherwise", async () => {
    const s = await newSession();
    const { createApp } = await import("../app");
    const listed = await createApp().request("/v1/models", { headers: { authorization: `Bearer ${s.secret}` } });
    const models = ((await listed.json()) as { data: Array<{ id: string; available: boolean }> }).data;
    expect(models.find((m) => m.id === FREE_MODEL)?.available).toBe(true);

    const { updatePlatformSettings } = await import("../services/platform/settings");
    await updatePlatformSettings({ freeTokensPerDay: 0 }, null);
    const res = await complete(s.secret, [{ role: "user", content: `off ${Math.random()}` }]);
    expect(res.status).toBe(403);
  });

  it("an lf session becomes one terminal thread with prompts, replies and opencode's title", async () => {
    const s = await newSession();
    const sessionHeaders = { "x-opencode-session-id": `ses_test_${Date.now()}`, "x-opencode-client": "lf" };
    const prompt = "Fix the login bug in auth.ts";

    // Turn 1, then the agent loop's follow-up call (same prompt, tool result appended).
    expect((await complete(s.secret, [{ role: "user", content: prompt }], sessionHeaders)).status).toBe(200);
    expect(
      (
        await complete(
          s.secret,
          [
            { role: "user", content: prompt },
            { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "t1", content: "file contents" },
          ],
          sessionHeaders,
        )
      ).status,
    ).toBe(200);
    // opencode's title call.
    const titleAsk = `Here is the first message of the conversation:\n\n<message>\n${prompt}\n</message>\n\nReply with only the title.`;
    expect((await complete(s.secret, [{ role: "user", content: titleAsk }], sessionHeaders)).status).toBe(200);

    const { createApp } = await import("../app");
    const res = await createApp().request("/api/history?kind=terminal", { headers: { cookie: s.cookie } });
    expect(res.status).toBe(200);
    const history = (await res.json()) as ListHistoryResponse;
    expect(history.items).toHaveLength(1);
    const thread = history.items[0]!;
    expect(thread).toMatchObject({ kind: "terminal", title: "Fix the login bug", model: FREE_MODEL });
    // One prompt (not repeated by the follow-up) and two replies; the title call is not a turn.
    expect(thread.messageCount).toBe(3);
    expect(thread.tokens).toBe(800);
    expect(thread.jobId).toBeTruthy();

    const chat = await createApp().request(`/api/chat/${thread.id}`, { headers: { cookie: s.cookie } });
    const body = (await chat.json()) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(body.messages[0]!.content).toBe(prompt);
    expect(body.messages[1]!.content).toContain("Used tools: read");

    // The usage of every call in the session landed on the session's job.
    const { db } = await import("../db/client");
    const rows = await db.query.usageLedger.findMany({ where: (l, { eq }) => eq(l.workspaceId, s.workspaceId) });
    expect(rows.every((r) => r.jobId === thread.jobId)).toBe(true);
  });
});
