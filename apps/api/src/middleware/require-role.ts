import type { MiddlewareHandler } from "hono";
import { db } from "../db/client";
import type { AppEnv } from "../types";
import { AppError } from "./app-error";

/**
 * Workspace roles (db/schema/tenancy.ts `workspace_members.role`):
 *   owner  — created the workspace; cannot be demoted or removed
 *   admin  — manages members, keys, integrations and devices
 *   member — read-only
 */
export type WorkspaceRole = "owner" | "admin" | "member";

const RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 };

/**
 * The caller's role in a workspace, or null when they hold none. API-key
 * traffic has no user (`userId` is ""), so it never has a role.
 */
export async function workspaceRole(
  workspaceId: string | undefined,
  userId: string | undefined,
): Promise<WorkspaceRole | null> {
  if (!workspaceId || !userId) return null;
  const membership = await db.query.workspaceMembers.findFirst({
    where: (m, { and, eq }) => and(eq(m.workspaceId, workspaceId), eq(m.userId, userId)),
    columns: { role: true },
  });
  return membership?.role ?? null;
}

/**
 * Role guard for mutations. Mount after `requireAuth`, which sets the active
 * workspace (honouring X-LF-Workspace) and the user:
 *
 *   router.post("/", requireRole("admin"), handler)
 *
 * Fails closed: no membership, or an API-key caller, is a 403.
 */
export function requireRole(min: WorkspaceRole): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const role = await workspaceRole(c.get("workspaceId"), c.get("userId"));
    if (!role || RANK[role] < RANK[min]) {
      throw new AppError(
        403,
        "forbidden",
        min === "owner" ? "Owner permission required" : "Admin permission required",
      );
    }
    await next();
  };
}
