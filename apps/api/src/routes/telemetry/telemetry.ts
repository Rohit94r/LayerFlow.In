import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db/client";
import { installEvents } from "../../db/schema/telemetry";
import { clientIp } from "../../middleware/client-ip";
import { rateLimit } from "../../middleware/rate-limit";
import { recordBug } from "../../services/telemetry/bugs";
import type { AppEnv } from "../../types";

/**
 * Public, anonymous telemetry: the installers ping /install, and the web app
 * and `lf` post crashes to /bug. Rate limited by IP; stores no IP.
 */
export const telemetryRouter = new Hono<AppEnv>();

telemetryRouter.use(
  "*",
  rateLimit({
    requestsPerMinute: 20,
    scope: "telemetry",
    keyFn: (c) => `telemetry:${clientIp(c)}`,
  }),
);

const label = z.string().trim().min(1).max(40).regex(/^[\w.\-+ ]+$/);

const installSchema = z.object({
  os: label,
  arch: label,
  version: label,
  source: label.optional(),
});

telemetryRouter.post("/install", async (c) => {
  const parsed = installSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ ok: false }, 400);
  const { os, arch, version, source } = parsed.data;
  await db.insert(installEvents).values({ os, arch, version, source: source ?? "sh" });
  return c.json({ ok: true }, 201);
});

const bugSchema = z.object({
  source: z.enum(["web", "lf", "user"]),
  message: z.string().trim().min(1).max(1000),
  stack: z.string().max(8000).optional(),
  url: z.string().max(500).optional(),
  version: z.string().max(40).optional(),
});

telemetryRouter.post("/bug", async (c) => {
  const parsed = bugSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ ok: false }, 400);
  await recordBug({ ...parsed.data, userAgent: c.req.header("user-agent") ?? null });
  return c.json({ ok: true }, 201);
});
