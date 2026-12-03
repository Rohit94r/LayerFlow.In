import type { Context } from "hono";

/**
 * The client IP for rate limiting anonymous routes: the right-most
 * X-Forwarded-For entry, which our own proxy appended. Entries to its left
 * came from the client and can be anything. Falls back to X-Real-IP.
 */
export function clientIp(c: Context): string {
  const forwarded = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return forwarded.at(-1) ?? c.req.header("x-real-ip") ?? "unknown";
}
