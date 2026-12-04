import { Hono } from "hono";
import { z } from "zod";
import { auth } from "../../auth";
import { logger } from "../../config/logger";
import { AppError } from "../../middleware/app-error";
import { requireAuth } from "../../middleware/auth";
import { deleteAccount, exportAccount } from "../../services/account/account";
import type { AppEnv } from "../../types";

/**
 * The signed-in user's own account (PRODUCT-V1 §5.1). Session only: API keys
 * never reach these routes (requireAuth reads the session cookie).
 *
 *   GET    /api/account/export — JSON download of the user's own data
 *   DELETE /api/account        — delete the account; body { confirm: <email> }
 */
export const accountRouter = new Hono<AppEnv>();
accountRouter.use(requireAuth);

accountRouter.get("/export", async (c) => {
  const data = await exportAccount(c.get("userId"));
  const day = data.exportedAt.slice(0, 10);
  c.header("Content-Disposition", `attachment; filename="layerflow-export-${day}.json"`);
  c.header("Cache-Control", "no-store");
  return c.json(data);
});

const deleteSchema = z.object({ confirm: z.string().min(1).max(320) });

accountRouter.delete("/", async (c) => {
  const { confirm } = deleteSchema.parse(await c.req.json().catch(() => ({})));
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) throw new AppError(401, "unauthorized", "Sign in required");

  const result = await deleteAccount({
    userId: c.get("userId"),
    sessionCreatedAt: new Date(session.session.createdAt),
    confirm,
  });

  // The session rows are gone; also clear the browser's (cached) cookies.
  try {
    const res = await auth.api.signOut({ headers: c.req.raw.headers, asResponse: true });
    for (const cookie of res.headers.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
  } catch (err) {
    logger.warn({ err }, "sign-out after account deletion failed");
  }
  return c.json({ deleted: true, deletedWorkspaces: result.deletedWorkspaces });
});
