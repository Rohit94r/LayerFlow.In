import type { MiddlewareHandler } from "hono";
import { auth } from "../auth";
import { isAdminUser } from "../config/admin";
import { db } from "../db/client";
import type { AppEnv } from "../types";
import { AppError } from "./app-error";

/**
 * Platform-admin guard: a signed-in user whose email is verified and on the
 * ADMIN_EMAILS allowlist. Mount after `requireAuth`.
 *
 * The user is read from the database, not the session cookie cache, so a
 * changed email or verification state applies immediately.
 */
export const requireAdminEmail: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) {
    throw new AppError(401, "unauthorized", "Sign in required");
  }
  const user = await db.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, session.user.id),
    columns: { email: true, emailVerified: true },
  });
  if (!isAdminUser(user)) {
    throw new AppError(403, "forbidden", "Not authorized");
  }
  await next();
};

export const requireAdmin = requireAdminEmail;
