import { Hono } from "hono";
import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { waitlistSignups } from "../../db/schema/waitlist";
import { rateLimit } from "../../middleware/rate-limit";
import { requireAuth } from "../../middleware/auth";
import { requireAdminEmail } from "../../middleware/admin";
import { clientIp } from "../../middleware/client-ip";
import { logger } from "../../config/logger";
import type { AppEnv } from "../../types";

export const waitlistRouter = new Hono<AppEnv>();

/**
 * Public, unauthenticated.
 *
 * The landing page calls this on submit. It is rate limited by IP rather
 * than by key — there is no key before sign-up, which is the whole point
 * of a waitlist.
 */
waitlistRouter.use(
  "*",
  rateLimit({
    requestsPerMinute: 10,
    // Anonymous visitor: scope by client IP (right-most X-Forwarded-For, the
    // one our proxy added — the left-most is whatever the client sent).
    // Without one, everyone shares a key, so a bare proxy cannot hammer us.
    keyFn: (c) => `waitlist:${clientIp(c)}`,
  }),
);

const signupSchema = z.object({
  email: z.string().trim().email("Enter a valid email address").max(254),
  source: z.string().trim().max(64).optional(),
  referrer: z.string().trim().max(512).optional(),
});

/** POST /api/waitlist — store a lead. Idempotent on email. */
waitlistRouter.post("/", async (c) => {
  const parsed = signupSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        error: {
          code: "invalid_request",
          message: parsed.error.issues[0]?.message ?? "Invalid request",
        },
      },
      400,
    );
  }

  const email = parsed.data.email.toLowerCase();
  const { source, referrer } = parsed.data;

  try {
    // onConflictDoNothing: re-subscribing returns success, not a 500.
    await db
      .insert(waitlistSignups)
      .values({ email, source, referrer })
      .onConflictDoNothing({ target: waitlistSignups.email });

    return c.json({ ok: true }, 201);
  } catch (err) {
    logger.error({ err }, "waitlist signup failed");
    return c.json(
      { error: { code: "waitlist_failed", message: "Could not save signup" } },
      500,
    );
  }
});

/** GET /api/waitlist/count — internal-ish: how many leads we actually have. */
waitlistRouter.get("/count", async (c) => {
  const rows = await db
    .select({ createdAt: waitlistSignups.createdAt })
    .from(waitlistSignups)
    .orderBy(desc(waitlistSignups.createdAt));
  return c.json({ count: rows.length });
});

/** DELETE /api/waitlist — platform-admin removal of a lead. */
waitlistRouter.delete("/", requireAuth, requireAdminEmail, async (c) => {
  const parsed = signupSchema
    .pick({ email: true })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { error: { code: "invalid_request", message: "Invalid email" } },
      400,
    );
  }
  await db
    .delete(waitlistSignups)
    .where(and(eq(waitlistSignups.email, parsed.data.email.toLowerCase())));
  return c.json({ ok: true });
});