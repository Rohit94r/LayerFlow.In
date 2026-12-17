import { randomUUID } from "node:crypto";
import { getEnv, getRedisDownMode } from "../../config/env";
import { logger } from "../../config/logger";
import { AppError } from "../../middleware/app-error";
import { redis } from "../../redis/client";

/**
 * Load guards for the free (self-hosted Ollama) models.
 *
 * The free models run on LayerFlow's own box, so the scarce thing is not
 * money but compute: a flood of requests (one abusive client, a buggy agent
 * loop, many users at once) would queue inside Ollama until everything times
 * out. Three limits, all in Redis so every process (web, api, worker) shares
 * them:
 *
 *   - requests per minute per workspace  → 429 free_rate_limited
 *   - generations at once per workspace  → 429 free_concurrency_limited
 *   - generations at once, everyone      → wait up to FREE_QUEUE_WAIT_SECONDS
 *                                          for a slot, then 503 free_models_busy
 *
 * Every refusal carries Retry-After, which OpenAI-compatible clients (lf, the
 * OpenAI SDKs) honour. Slots are leases in a sorted set: a process that dies
 * mid-generation cannot leak one, it expires after LEASE_MS.
 */

const LEASE_MS = 5 * 60_000;
const POLL_MS = 250;
const GLOBAL_KEY = "lf:free:slots:global";
const accountKey = (tenantId: string) => `lf:free:slots:ws:${tenantId}`;

// Drop expired leases, then take a slot if one is free. Atomic.
const ACQUIRE_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

async function tryAcquire(key: string, limit: number, token: string): Promise<boolean> {
  const ok = (await redis.eval(ACQUIRE_LUA, 1, key, String(Date.now()), String(LEASE_MS), String(limit), token)) as number;
  return ok === 1;
}

async function release(key: string, token: string): Promise<void> {
  await redis.zrem(key, token).catch(() => undefined);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError(400, "client_closed", "The client disconnected"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new AppError(400, "client_closed", "The client disconnected"));
      },
      { once: true },
    );
  });
}

/** Redis trouble: refuse in production (REDIS_DOWN_MODE=deny), allow in dev. */
function onRedisError(err: unknown): void {
  if (err instanceof AppError) throw err;
  if (getRedisDownMode() === "deny") {
    logger.error({ err: err instanceof Error ? err.message : err }, "free-model limiter unavailable");
    throw new AppError(503, "free_models_unavailable", "Free models are unavailable right now. Try again shortly.", 10);
  }
  logger.warn({ err: err instanceof Error ? err.message : err }, "free-model limiter unavailable, allowing");
}

/** The longest reply a free model may produce. */
export function capFreeMaxTokens(requested: number | undefined): number {
  const cap = getEnv().FREE_MAX_OUTPUT_TOKENS;
  return requested == null ? cap : Math.min(requested, cap);
}

/**
 * Run `fn` holding a free-model slot. Throws 429/503 (with Retry-After) when
 * the workspace is over its rate or concurrency, or the box stays full.
 */
export async function withFreeSlot<T>(
  tenantId: string | undefined,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const env = getEnv();
  const token = randomUUID();
  const held: string[] = [];

  try {
    if (tenantId) {
      // Requests per minute: a fixed window per workspace.
      const minute = Math.floor(Date.now() / 60_000);
      const rpmKey = `lf:free:rpm:${tenantId}:${minute}`;
      try {
        const count = await redis.incr(rpmKey);
        if (count === 1) await redis.expire(rpmKey, 70);
        if (count > env.FREE_REQUESTS_PER_MINUTE) {
          throw new AppError(
            429,
            "free_rate_limited",
            `Free models allow ${env.FREE_REQUESTS_PER_MINUTE} requests a minute per account. Slow down and retry.`,
            60 - Math.floor((Date.now() % 60_000) / 1000),
          );
        }
        // Generations at once for this workspace: no waiting, one user must
        // not hold the whole box.
        if (!(await tryAcquire(accountKey(tenantId), env.FREE_MAX_CONCURRENT_PER_ACCOUNT, token))) {
          throw new AppError(
            429,
            "free_concurrency_limited",
            `You already have ${env.FREE_MAX_CONCURRENT_PER_ACCOUNT} free requests running. Wait for one to finish.`,
            5,
          );
        }
        held.push(accountKey(tenantId));
      } catch (err) {
        onRedisError(err);
      }
    }

    // Generations at once for everyone: queue briefly, then give up politely.
    try {
      const deadline = Date.now() + env.FREE_QUEUE_WAIT_SECONDS * 1000;
      let got = await tryAcquire(GLOBAL_KEY, env.FREE_MAX_CONCURRENT, token);
      while (!got && Date.now() < deadline) {
        await sleep(POLL_MS, signal);
        got = await tryAcquire(GLOBAL_KEY, env.FREE_MAX_CONCURRENT, token);
      }
      if (!got) {
        throw new AppError(
          503,
          "free_models_busy",
          "Free models are busy right now. Retry in a few seconds, or use a premium model.",
          10,
        );
      }
      held.push(GLOBAL_KEY);
    } catch (err) {
      onRedisError(err);
    }

    return await fn();
  } finally {
    for (const key of held) await release(key, token);
  }
}
