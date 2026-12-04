import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { blankProviderKeys } from "./helpers/api";

// The workspace holds a (fake) BYOK openai key: force local-hash embeddings so
// memory retrieval can never call the real OpenAI embeddings endpoint.
vi.mock("../services/search/embeddings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/search/embeddings")>();
  return {
    ...actual,
    embedText: async (_workspaceId: string, text: string) => ({
      vector: actual.localEmbed(text),
      model: actual.LOCAL_EMBEDDING_MODEL,
    }),
  };
});

/**
 * Cancelling a streamed chat reply (Stop button, closed tab, lost network)
 * keeps the text that already streamed: it is saved as the assistant message,
 * marked cancelled, so a reload shows it.
 *
 * The provider is a mocked streaming adapter that sends two deltas and then
 * hangs until the request is aborted; nothing leaves the box.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("chat stream cancellation", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  let cookie = "";
  let workspaceId = "";
  let userId = "";

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });

    const { createTestSession } = await import("./auth");
    const session = await createTestSession({ name: "Stopper" });
    cookie = session.cookie;
    workspaceId = session.workspaceId;
    userId = session.userId;

    const { eq } = await import("drizzle-orm");
    const { budgets } = await import("../db/schema/cost");
    const { providerKeys } = await import("../db/schema/gateway");
    const { encryptSecret } = await import("../services/crypto");
    // Soft budgets: reserve/settle degrade gracefully without a budget store.
    await db.update(budgets).set({ hardBlock: false }).where(eq(budgets.workspaceId, workspaceId));
    await db.insert(providerKeys).values({
      workspaceId,
      provider: "openai",
      keyHint: "tk-openai-cancel",
      ciphertext: await encryptSecret("sk-openai-test-secret"),
    });

    const providers = await import("../services/ai/providers");
    providers.setAdapterForTests("openai", {
      provider: "openai",
      async chatCompletion() {
        throw new Error("streaming only");
      },
      async chatCompletionStream(req, handlers) {
        // Plan mode: answer at once, echoing whether the plan instructions arrived.
        if (String(req.messages[0]?.content ?? "").includes("PLAN MODE")) {
          await handlers.onDelta("## Goal\nPlan received");
          return { content: "## Goal\nPlan received", inputTokens: 10, outputTokens: 5, latencyMs: 1 };
        }
        await handlers.onDelta("The first half ");
        await handlers.onDelta("of a long answer");
        // Hang until the caller goes away, like a slow provider mid-reply.
        await new Promise<void>((_, reject) => {
          const fail = () => reject(new Error("aborted"));
          if (req.signal?.aborted) fail();
          req.signal?.addEventListener("abort", fail, { once: true });
        });
        throw new Error("unreachable");
      },
    });

    const { createApp } = await import("../app");
    app = createApp();
  });

  afterAll(async () => {
    const providers = await import("../services/ai/providers");
    providers.resetAdapterForTests("openai");
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  it("saves the streamed text as a cancelled assistant message when the client aborts", async () => {
    const { createChatSession } = await import("../services/chat/store");
    const chat = await createChatSession({ workspaceId, userId, title: "cancel", source: "new", autoSwitch: false });

    const controller = new AbortController();
    const res = await app.request(`/api/chat/${chat.id}/messages`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ content: "Explain the plan", model: "gpt-4o-mini", autoSwitch: false }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);

    // Read until both deltas have arrived, then hang up.
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("of a long answer")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    expect(seen).toContain("The first half");
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const { getChatSession } = await import("../services/chat/store");
    let assistant: { content: string; errorCode?: string | null; model?: string | null } | undefined;
    for (let i = 0; i < 50; i++) {
      const thread = await getChatSession(workspaceId, chat.id);
      assistant = thread?.messages.find((m) => m.role === "assistant");
      if (assistant?.errorCode) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // A reload (GET) shows the partial reply, marked cancelled.
    const reload = await app.request(`/api/chat/${chat.id}`, { headers: { cookie } });
    const body = (await reload.json()) as { messages: Array<{ role: string; content: string; errorCode: string | null; model: string | null }> };
    const saved = body.messages.find((m) => m.role === "assistant");
    expect(saved).toMatchObject({
      content: "The first half of a long answer",
      errorCode: "cancelled",
      model: "gpt-4o-mini",
    });
    expect(assistant?.content).toBe("The first half of a long answer");
    expect(body.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["Explain the plan"]);
  });

  it("plan mode adds the structured-plan instructions to the system prompt", async () => {
    const { createChatSession } = await import("../services/chat/store");
    const chat = await createChatSession({ workspaceId, userId, title: "plan", source: "new", autoSwitch: false });
    const res = await app.request(`/api/chat/${chat.id}/messages`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ content: "Plan rate limiting", model: "gpt-4o-mini", autoSwitch: false, mode: "plan" }),
    });
    const text = await res.text();
    expect(text).toContain("Plan received");
    expect(text).toContain('"type":"done"');
  });
});
