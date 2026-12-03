import { eq, isNotNull } from "drizzle-orm";
import { db } from "../../db/client";
import { users } from "../../db/schema/auth";
import { workspaces } from "../../db/schema/tenancy";

/**
 * Suspended users, cached in-process for at most 10 s (invalidated on admin
 * writes in this process). The set is tiny, so the common case (nobody
 * suspended) costs one indexed query per 10 s and nothing per request.
 */
const CACHE_TTL_MS = 10_000;
let cache: { at: number; ids: Set<string> } | null = null;

export async function getSuspendedUserIds(): Promise<Set<string>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.ids;
  const rows = await db.select({ id: users.id }).from(users).where(isNotNull(users.suspendedAt));
  cache = { at: Date.now(), ids: new Set(rows.map((r) => r.id)) };
  return cache.ids;
}

export function invalidateSuspendedUsersCache(): void {
  cache = null;
}

export async function isUserSuspended(userId: string): Promise<boolean> {
  return (await getSuspendedUserIds()).has(userId);
}

/** A suspended owner takes the workspace's API keys and managed AI with them. */
export async function isWorkspaceOwnerSuspended(workspaceId: string): Promise<boolean> {
  const ids = await getSuspendedUserIds();
  if (ids.size === 0) return false;
  const [row] = await db
    .select({ owner: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row ? ids.has(row.owner) : false;
}
