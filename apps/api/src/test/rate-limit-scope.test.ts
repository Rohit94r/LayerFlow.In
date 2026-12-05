import { afterAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { rateLimit } from "../middleware/rate-limit";
import { redis } from "../redis/client";
import { AppError } from "../middleware/app-error";
import type { AppEnv } from "../types";

/**
 * Found by the browser sweep: the per-user session limiter and the 30/min chat
 * limiter shared one Redis counter, so any 30 API calls of any kind made the
 * user's first chat message answer 429. Limiters with their own scope count
 * separately.
 */
afterAll(() => redis.disconnect());

function appWith() {
  const app = new Hono<AppEnv>();
  app.onError((err, c) =>
    err instanceof AppError ? c.json({ error: err.code }, err.status as 429) : c.json({ error: "x" }, 500),
  );
  const user = `u-${Date.now()}-${Math.random()}`;
  const keyFn = () => user;
  app.use("/general", rateLimit({ requestsPerMinute: 100, keyFn }));
  app.use("/chat", rateLimit({ requestsPerMinute: 3, keyFn, scope: "chat-test" }));
  app.get("/general", (c) => c.text("ok"));
  app.get("/chat", (c) => c.text("ok"));
  return app;
}

describe("rate limit scopes", () => {
  it("a route limiter does not count requests made to other limited routes", async () => {
    const app = appWith();
    for (let i = 0; i < 20; i++) expect((await app.request("/general")).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await app.request("/chat")).status).toBe(200);
    expect((await app.request("/chat")).status).toBe(429);
  });
});
