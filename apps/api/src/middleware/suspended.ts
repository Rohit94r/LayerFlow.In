import type { MiddlewareHandler } from "hono";
import { auth } from "../auth";
import { findApiKeyBySecret } from "../services/keys/api-keys";
import { getSuspendedUserIds, isWorkspaceOwnerSuspended } from "../services/platform/suspension";
import type { AppEnv } from "../types";
import { AppError } from "./app-error";

/**
 * Refuses suspended accounts with 403 `account_suspended` on /api/* and /v1/*.
 *
 * - Session callers: refused when their own user is suspended.
 * - API-key callers (Bearer lf_live_…): refused when the key's workspace owner
 *   is suspended (keys carry no creator, so the owner stands for the account).
 *
 * Mounted ahead of every router, so it resolves the identity itself. When
 * nobody is suspended (the normal case) it costs nothing per request: the
 * suspended set is cached for at most 10 s.
 */
export const refuseSuspended: MiddlewareHandler<AppEnv> = async (c, next) => {
  const suspended = await getSuspendedUserIds();
  if (suspended.size === 0) return next();

  const header = c.req.header("authorization");
  const bearer = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (bearer.startsWith("lf_live_")) {
    const key = await findApiKeyBySecret(bearer);
    if (key && (await isWorkspaceOwnerSuspended(key.workspaceId))) throw suspendedError();
    return next();
  }

  const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
  if (session && suspended.has(session.user.id)) throw suspendedError();
  return next();
};

function suspendedError(): AppError {
  return new AppError(403, "account_suspended", "This account is suspended. Contact support.");
}
