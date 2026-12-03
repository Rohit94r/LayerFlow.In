import { Hono } from "hono";
import {
  updateAdminUserRequestSchema,
  type AdminMeResponse,
  type AdminOverviewResponse,
  type ListAdminUsersResponse,
} from "@layerflow/contracts";
import { requireAdminEmail } from "../../middleware/admin";
import { requireAuth } from "../../middleware/auth";
import { writeAuditLog } from "../../services/audit/log";
import { getAdminOverview } from "../../services/platform/overview";
import { listAdminUsers, updateAdminUser } from "../../services/platform/users";
import type { AppEnv } from "../../types";

/**
 * GET /api/admin/me — any signed-in user; tells the web whether to show the
 * admin nav. It runs the real admin gate, so the answer always matches what
 * the admin routes will do.
 *
 * Mount BEFORE the other /api/admin routers: their router-wide admin guard
 * would otherwise answer 403 for non-admins first.
 */
export const adminMeRouter = new Hono<AppEnv>();

adminMeRouter.get("/me", requireAuth, async (c) => {
  let isAdmin = false;
  try {
    await requireAdminEmail(c, async () => {
      isAdmin = true;
    });
  } catch {
    isAdmin = false;
  }
  const response: AdminMeResponse = { isAdmin };
  return c.json(response);
});

/** /api/admin/users and /api/admin/overview — admin only. */
export const adminUsersRouter = new Hono<AppEnv>();

adminUsersRouter.get("/overview", requireAuth, requireAdminEmail, async (c) => {
  const response: AdminOverviewResponse = await getAdminOverview();
  return c.json(response);
});

adminUsersRouter.get("/users", requireAuth, requireAdminEmail, async (c) => {
  const q = c.req.query("q");
  const cursor = c.req.query("cursor");
  const response: ListAdminUsersResponse = await listAdminUsers({
    ...(q ? { q } : {}),
    ...(cursor ? { cursor } : {}),
  });
  return c.json(response);
});

adminUsersRouter.patch("/users/:id", requireAuth, requireAdminEmail, async (c) => {
  const id = c.req.param("id");
  const body = updateAdminUserRequestSchema.parse(await c.req.json());
  const user = await updateAdminUser(id, body, c.get("userId"));
  await writeAuditLog({
    ...(user.workspaceId ? { workspaceId: user.workspaceId } : {}),
    actorType: "user",
    actorId: c.get("userId"),
    action: "admin.user_updated",
    detail: { userId: id, ...body },
  });
  return c.json(user);
});
