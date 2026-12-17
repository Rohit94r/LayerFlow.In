import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CreateApiKeyResponse, ListHistoryResponse } from "@layerflow/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canConnect, startTestDb } from "./helpers/integration-db";

/**
 * End to end, over real HTTP, with no mocked adapter: a fake Ollama server
 * speaks the OpenAI-compatible protocol (/v1/models, /v1/chat/completions,
 * streaming and not). The operator connects it in admin and imports its
 * models; a user signs up, makes a key, and lf-style streaming calls go
 * through the real Ollama adapter, the free allowance, the terminal history
 * and every load guard.
 */

const ADMIN_EMAIL = "e2e-admin@test.layerflow.dev";
process.env.ADMIN_EMAILS = ADMIN_EMAIL;
// Load guards, small enough to trip in a test.
process.env.FREE_MAX_CONCURRENT = "3";
process.env.FREE_MAX_CONCURRENT_PER_ACCOUNT = "2";
process.env.FREE_REQUESTS_PER_MINUTE = "8";
process.env.FREE_MAX_OUTPUT_TOKENS = "256";
process.env.FREE_QUEUE_WAIT_SECONDS = "0";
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
  "OLLAMA_BASE_URL",
]) {
  process.env[key] = "";
}

const stopDb = await startTestDb();
const redisUrl = new URL(process.env.REDIS_URL!);
const redisUp = await canConnect(redisUrl.hostname, Number(redisUrl.port || 6379));

const MODEL = `e2e-coder-${Date.now()}:7b`;

/** What the fake Ollama saw, and how slow it is. */
const ollama = { requests: [] as Array<Record<string, unknown>>, delayMs: 0, inFlight: 0, maxInFlight: 0 };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

async function fakeOllama(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
    return;
  }
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const body = JSON.parse(await readBody(req)) as Record<string, unknown> & { stream?: boolean };
  ollama.requests.push(body);
  ollama.inFlight += 1;
  ollama.maxInFlight = Math.max(ollama.maxInFlight, ollama.inFlight);
  await new Promise((r) => setTimeout(r, ollama.delayMs));
  ollama.inFlight -= 1;
  const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const piece of ["Hello", " from", " Ollama"]) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content: "Hello from Ollama" }, finish_reason: "stop" }],
      usage,
    }),
  );
}

describe.runIf(redisUp)("free models end to end (real HTTP, fake Ollama)", () => {
  let server: Server;
  let baseUrl: string;
  let admin: { cookie: string };

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    server = createServer((req, res) => void fakeOllama(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const { createTestSession } = await import("./auth");
    admin = await createTestSession({ email: ADMIN_EMAIL, name: "E2E Admin" });
  });

  afterAll(async () => {
    server?.close();
    const { DEFAULT_PLATFORM_SETTINGS, updatePlatformSettings } = await import("../services/platform/settings");
    await updatePlatformSettings({ ...DEFAULT_PLATFORM_SETTINGS }, null);
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function app(path: string, init: RequestInit & { cookie?: string; key?: string } = {}) {
    const { createApp } = await import("../app");
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.key) headers.set("authorization", `Bearer ${init.key}`);
    if (init.body) headers.set("content-type", "application/json");
    return createApp().request(path, { ...init, headers });
  }

  async function newUser(dailyRequestCap?: number) {
    const { createTestSession } = await import("./auth");
    const s = await createTestSession();
    const res = await app("/api/keys", {
      method: "POST",
      cookie: s.cookie,
      body: JSON.stringify({ name: "laptop", ...(dailyRequestCap ? { dailyRequestCap } : {}) }),
    });
    expect(res.status).toBe(201);
    return { ...s, key: ((await res.json()) as CreateApiKeyResponse).secret };
  }

  const chat = (key: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    app("/v1/chat/completions", {
      method: "POST",
      key,
      headers,
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: `hi ${Math.random()}` }], ...extra }),
    });

  async function code(res: Response) {
    return ((await res.json()) as { error: { code: string } }).error.code;
  }

  it("the operator connects Ollama over http and imports its models as free models", async () => {
    // http is refused for a hosted provider, allowed for self-hosted Ollama.
    const openai = await app("/api/admin/platform/providers/openai", {
      method: "PUT",
      cookie: admin.cookie,
      body: JSON.stringify({ baseUrl: "http://evil.example/v1" }),
    });
    expect(openai.status).toBe(400);

    const put = await app("/api/admin/platform/providers/ollama", {
      method: "PUT",
      cookie: admin.cookie,
      body: JSON.stringify({ baseUrl, enabled: true }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { source: string }).source).toBe("env");

    const imported = await app("/api/admin/platform/providers/ollama/import", { method: "POST", cookie: admin.cookie });
    expect(imported.status).toBe(200);
    expect(((await imported.json()) as { added: string[] }).added).toEqual([MODEL]);
  });

  it("a new user streams from the free model like lf does: no charge, allowance used, session in history", async () => {
    const u = await newUser();

    const models = await app("/v1/models", { key: u.key });
    const listed = ((await models.json()) as { data: Array<{ id: string; available: boolean }> }).data;
    expect(listed.find((m) => m.id === MODEL)?.available).toBe(true);

    const session = { "x-opencode-session-id": `ses_e2e_${Date.now()}`, "x-opencode-client": "lf" };
    const res = await chat(u.key, { stream: true, max_tokens: 5000 }, session);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-lf-key-mode")).toBe("free");
    const sse = await res.text();
    const chunks = sse
      .split("\n\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as { choices: Array<{ delta: { content?: string } }>; usage?: Record<string, number> });
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? "").join("")).toBe("Hello from Ollama");
    expect(chunks.at(-1)?.usage).toMatchObject({ prompt_tokens: 120, completion_tokens: 30, cost_micro: 0 });
    expect(sse.trimEnd().endsWith("data: [DONE]")).toBe(true);

    // The reply length was capped for the free model; the client's tool of choice is untouched.
    expect(ollama.requests.at(-1)).toMatchObject({ model: MODEL, max_tokens: 256, stream: true });

    const usage = await app("/v1/usage", { key: u.key });
    const free = ((await usage.json()) as { free: { usedTokens: number; remainingTokens: number; limitTokens: number } }).free;
    expect(free.usedTokens).toBe(150);
    expect(free.remainingTokens).toBe(free.limitTokens - 150);

    const history = await app("/api/history", { cookie: u.cookie });
    const items = ((await history.json()) as ListHistoryResponse).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "terminal", model: MODEL, messageCount: 2, tokens: 150, costMicro: 0 });

    const allowance = await app("/api/usage/allowance", { cookie: u.cookie });
    expect(((await allowance.json()) as { free: { usedTokens: number } }).free.usedTokens).toBe(150);
  });

  it("one account cannot run more than its share at once (429 + Retry-After), and the box cap holds across accounts (503)", async () => {
    ollama.delayMs = 600;
    ollama.maxInFlight = 0;
    try {
      const a = await newUser();
      const results = await Promise.all([chat(a.key), chat(a.key), chat(a.key), chat(a.key)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 429, 429]);
      const refused = results.find((r) => r.status === 429)!;
      expect(await code(refused)).toBe("free_concurrency_limited");
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);

      // Box-wide: 3 at once. Two accounts with 2 each: one call is turned away.
      const b = await newUser();
      const c = await newUser();
      const both = await Promise.all([chat(b.key), chat(b.key), chat(c.key), chat(c.key)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 200, 200, 503]);
      expect(await code(both.find((r) => r.status === 503)!)).toBe("free_models_busy");
      expect(ollama.maxInFlight).toBeLessThanOrEqual(3);
    } finally {
      ollama.delayMs = 0;
    }

    // Slots are released after each call: the same account can go again.
    const d = await newUser();
    expect((await chat(d.key)).status).toBe(200);
    expect((await chat(d.key)).status).toBe(200);
  });

  it("a flood from one account is cut off per minute", async () => {
    const u = await newUser();
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) statuses.push((await chat(u.key)).status);
    expect(statuses.slice(0, 8).every((s) => s === 200)).toBe(true);
    expect(statuses[8]).toBe(429);
    const res = await chat(u.key);
    expect(await code(res)).toBe("free_rate_limited");
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("a key's daily request cap is enforced, and a workspace cannot hoard keys", async () => {
    const u = await newUser(2);
    expect((await chat(u.key)).status).toBe(200);
    expect((await chat(u.key)).status).toBe(200);
    const third = await chat(u.key);
    expect(third.status).toBe(429);
    expect(await code(third)).toBe("key_daily_cap_reached");

    // 1 key exists; 24 more reach the limit of 25, the next is refused.
    for (let i = 0; i < 24; i++) {
      const r = await app("/api/keys", { method: "POST", cookie: u.cookie, body: JSON.stringify({ name: `k${i}` }) });
      expect(r.status).toBe(201);
    }
    const over = await app("/api/keys", { method: "POST", cookie: u.cookie, body: JSON.stringify({ name: "one too many" }) });
    expect(over.status).toBe(409);
    expect(await code(over)).toBe("too_many_keys");
  });

  it("one client IP flooding the gateway is cut off before key checks", async () => {
    const ip = { "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 200) + 1}` };
    let last = 0;
    for (let i = 0; i < 301; i++) {
      last = (
        await app("/v1/models", { headers: { ...ip, authorization: "Bearer lf_live_not_a_real_key" } })
      ).status;
    }
    // 300 bad-key attempts answered 401; the 301st is throttled.
    expect(last).toBe(429);
  });
});
