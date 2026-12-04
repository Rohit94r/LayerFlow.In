import type { MiddlewareHandler } from "hono";
import { getEnv } from "../config/env";
import type { AppEnv } from "../types";
import { AppError } from "./app-error";

/** Server feature flags for deferred features (env, default off). */
export type FeatureFlag = "FEATURE_TEAM" | "FEATURE_PROMPT_LIBRARY";

export function featureEnabled(flag: FeatureFlag): boolean {
  return getEnv()[flag];
}

/**
 * 404 for every request while `flag` is off, as if the routes were not
 * mounted. `keepOpen` lists exact paths that stay reachable (e.g. accepting
 * an invitation that was sent before the feature was turned off). The data
 * behind the routes is never touched.
 */
export function requireFeature(
  flag: FeatureFlag,
  opts: { keepOpen?: ReadonlyArray<{ method: string; path: string }> } = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!featureEnabled(flag)) {
      const path = c.req.path.replace(/\/+$/, "");
      const open = opts.keepOpen?.some((r) => r.method === c.req.method && r.path === path);
      if (!open) throw new AppError(404, "not_found", "Not found");
    }
    await next();
  };
}
