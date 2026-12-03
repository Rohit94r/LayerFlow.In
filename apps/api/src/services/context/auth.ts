import type { MiddlewareHandler } from "hono";
import { AppError } from "../../middleware/app-error";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import type { AppEnv } from "../../types";
import { findApiKeyBySecret, touchApiKeyLastUsed } from "../keys/api-keys";

/** Per-key ceiling for CLI traffic on context/read routes (same as sessions). */
const API_KEY_RPM = 600;

/**
 * Session cookie OR workspace API key (`Authorization: Bearer lf_live_…`).
 *
 * For the routes the `lf` CLI calls with its key: project list/context/brief,
 * chat reads and job reads. A key belongs to exactly one workspace, so
 * X-LF-Workspace is ignored for key traffic, and `userId` is "" (keys have no
 * user). Anything that is not a `lf_live_` bearer falls through to the normal
 * session guard, so cookie behaviour is unchanged.
 */
export const requireSessionOrApiKey: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header("authorization");
  const secret = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!secret.startsWith("lf_live_")) return requireAuth(c, next);

  const key = await findApiKeyBySecret(secret);
  if (!key) throw new AppError(401, "unauthorized", "Invalid or revoked API key");

  c.set("userId", "");
  c.set("workspaceId", key.workspaceId);
  c.set("apiKeyId", key.id);
  c.set("apiKeyProjectId", key.projectId);
  void touchApiKeyLastUsed(key.id).catch(() => undefined);

  // Own counter per key: route limiters (e.g. jobs) default to the bare
  // apiKeyId, and sharing that counter would make each limit count twice.
  await rateLimit({
    requestsPerMinute: API_KEY_RPM,
    keyFn: (ctx) => `ctxkey:${ctx.get("apiKeyId") ?? ""}`,
  })(c, next);
};
