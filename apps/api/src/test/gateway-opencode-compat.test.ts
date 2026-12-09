import type { CreateApiKeyResponse } from "@layerflow/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * What opencode (`lf`) sends and expects from the OpenAI-compatible gateway:
 * extra request fields, tool round trips, tool-call stream deltas, a usage
 * chunk, and proper HTTP errors when the provider fails before streaming.
 */
const stopDb = await startTestDb();

describe("gateway opencode compatibility", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });
  afterAll(async () => {
    const { resetAdapterForTests } = await import("../services/ai/providers");
    resetAdapterForTests("openai");
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function setup() {
    const { createApp } = await import("../app");
    const { createTestSession } = await import("./auth");
    const app = createApp();
    const session = await createTestSession();
    await app.request("/api/budgets/current", {
      method: "PUT",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ monthlyLimitMicro: 10_000_000, hardBlock: false }),
    });
    const keyRes = await app.request("/api/keys", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "opencode compat" }),
    });
    const { secret } = (await keyRes.json()) as CreateApiKeyResponse;
    const post = (body: unknown) =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          "x-lf-provider-key": "sk-direct-opencode-compat-0001",
        },
        body: JSON.stringify(body),
      });
    return { post };
  }

  const tools = [
    {
      type: "function",
      function: { name: "execute", description: "run", parameters: { type: "object", properties: {} } },
    },
  ];

  it("accepts opencode's extra fields, tool messages and content arrays; streams tool calls + usage", async () => {
    const { setAdapterForTests } = await import("../services/ai/providers");
    let seen: { messages: Array<Record<string, unknown>> } | null = null;
    setAdapterForTests("openai", {
      provider: "openai",
      async chatCompletion() {
        throw new Error("non-stream path not expected");
      },
      async chatCompletionStream(req, handlers) {
        seen = req as unknown as typeof seen;
        await handlers.onDelta("Let me look. ");
        const tc = { id: "call_1", type: "function" as const, function: { name: "execute", arguments: '{"code":"1"}' } };
        await handlers.onToolCall?.(tc);
        await handlers.onToolCall?.({ ...tc, id: "call_2" });
        return { content: "Let me look. ", tool_calls: [tc, { ...tc, id: "call_2" }], inputTokens: 40, outputTokens: 9, latencyMs: 1 };
      },
    });
    const { post } = await setup();
    const res = await post({
      model: "gpt-4o-mini",
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: "auto",
      parallel_tool_calls: true,
      max_completion_tokens: 1000,
      temperature: 0,
      top_p: 0.9,
      stop: "END",
      tools,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: [{ type: "text", text: "read a.txt" }] },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_0", type: "function", function: { name: "execute", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_0", content: "file body" },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = text
      .split("\n\n")
      .filter((e) => e.startsWith("data: "))
      .map((e) => e.slice(6));
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    const toolDeltas = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
    expect(toolDeltas.map((t: { index: number; id: string }) => [t.index, t.id])).toEqual([
      [0, "call_1"],
      [1, "call_2"],
    ]);
    const last = chunks.at(-1);
    expect(last.choices[0].finish_reason).toBe("tool_calls");
    expect(last.usage.prompt_tokens).toBe(40);
    expect(last.usage.completion_tokens).toBe(9);
    // The tool result chain reached the adapter intact.
    const msgs = seen!.messages;
    expect(msgs[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_0" }] });
    expect(msgs[3]).toMatchObject({ role: "tool", tool_call_id: "call_0", content: "file body" });
    // Sampling and tool controls are forwarded, not dropped.
    expect(seen).toMatchObject({ temperature: 0, topP: 0.9, stop: ["END"], toolChoice: "auto", maxTokens: 1000 });
  });

  it("returns a real HTTP error (not a 200 stream) when the provider fails before any output", async () => {
    const { setAdapterForTests } = await import("../services/ai/providers");
    const { AppError } = await import("../middleware/app-error");
    setAdapterForTests("openai", {
      provider: "openai",
      async chatCompletion() {
        throw new Error("unused");
      },
      async chatCompletionStream() {
        throw new AppError(429, "provider_error", "upstream rate limited");
      },
    });
    const { post } = await setup();
    const res = await post({ model: "gpt-4o-mini", stream: true, messages: [{ role: "user", content: "x" }] });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: { code: "provider_error", message: "upstream rate limited", type: "provider_error" },
    });
  });

  it("reports a failure after output has started as an in-stream error chunk", async () => {
    const { setAdapterForTests } = await import("../services/ai/providers");
    setAdapterForTests("openai", {
      provider: "openai",
      async chatCompletion() {
        throw new Error("unused");
      },
      async chatCompletionStream(_req, handlers) {
        await handlers.onDelta("partial");
        throw new Error("connection reset");
      },
    });
    const { post } = await setup();
    const res = await post({ model: "gpt-4o-mini", stream: true, messages: [{ role: "user", content: "y" }] });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"content":"partial"');
    expect(text).toContain('"error":{"code":"provider_error","message":"connection reset"}');
  });
});
