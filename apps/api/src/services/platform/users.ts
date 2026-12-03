import type {
  AdminUser,
  ListAdminUsersResponse,
  UpdateAdminUserRequest,
} from "@layerflow/contracts";
import { and, asc, desc, eq, gte, ilike, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { isAdminEmail } from "../../config/admin";
import { db } from "../../db/client";
import { users } from "../../db/schema/auth";
import { usageLedger } from "../../db/schema/cost";
import { workspaceMembers, workspaces } from "../../db/schema/tenancy";
import { AppError } from "../../middleware/app-error";
import { getCurrentSubscription, grantPlan } from "../billing/dodo";
import { invalidateSuspendedUsersCache } from "./suspension";

/** Admin panel → Users: list, suspend, grant a plan. */

const PAGE_SIZE = 50;

type UserRow = typeof users.$inferSelect;

function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Opaque keyset cursor over (createdAt desc, id desc). */
function encodeCursor(row: UserRow): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [at, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const createdAt = new Date(at ?? "");
  const id = rest.join("|");
  if (Number.isNaN(createdAt.getTime()) || !id) {
    throw new AppError(400, "invalid_cursor", "Invalid cursor");
  }
  return { createdAt, id };
}

/**
 * Each user's own workspace: the oldest one they own, else their oldest
 * membership. Plan, grants and spend are per workspace.
 */
async function primaryWorkspaces(userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (userIds.length === 0) return out;
  const owned = await db
    .select({ userId: workspaces.ownerUserId, id: workspaces.id })
    .from(workspaces)
    .where(inArray(workspaces.ownerUserId, userIds))
    .orderBy(asc(workspaces.createdAt));
  for (const w of owned) if (!out.has(w.userId)) out.set(w.userId, w.id);
  const missing = userIds.filter((id) => !out.has(id));
  if (missing.length > 0) {
    const members = await db
      .select({ userId: workspaceMembers.userId, id: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(inArray(workspaceMembers.userId, missing))
      .orderBy(asc(workspaceMembers.createdAt));
    for (const m of members) if (!out.has(m.userId)) out.set(m.userId, m.id);
  }
  return out;
}

/** Managed (platform-key) spend this UTC month, per workspace, from the ledger. */
async function managedMonthSpend(workspaceIds: string[]): Promise<Map<string, number>> {
  if (workspaceIds.length === 0) return new Map();
  const rows = await db
    .select({
      workspaceId: usageLedger.workspaceId,
      spent: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)`,
    })
    .from(usageLedger)
    .where(
      and(
        inArray(usageLedger.workspaceId, workspaceIds),
        eq(usageLedger.keySource, "platform"),
        gte(usageLedger.createdAt, monthStart()),
      ),
    )
    .groupBy(usageLedger.workspaceId);
  return new Map(rows.map((r) => [r.workspaceId, Number(r.spent)]));
}

async function toAdminUsers(rows: UserRow[]): Promise<AdminUser[]> {
  const wsByUser = await primaryWorkspaces(rows.map((r) => r.id));
  const wsIds = [...new Set(wsByUser.values())];
  const [spend, subs] = await Promise.all([
    managedMonthSpend(wsIds),
    Promise.all(wsIds.map(async (id) => [id, await getCurrentSubscription(id)] as const)),
  ]);
  const subByWs = new Map(subs);
  return rows.map((u) => {
    const workspaceId = wsByUser.get(u.id) ?? null;
    const sub = workspaceId ? subByWs.get(workspaceId) : undefined;
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      emailVerified: u.emailVerified,
      createdAt: u.createdAt.toISOString(),
      suspendedAt: u.suspendedAt?.toISOString() ?? null,
      workspaceId,
      plan: sub?.active ? sub.plan : "free",
      planSource: sub?.planSource ?? "default",
      planExpiresAt: sub?.planSource === "admin" ? sub.planExpiresAt : null,
      monthSpendMicro: workspaceId ? (spend.get(workspaceId) ?? 0) : 0,
      // Mirrors the admin gate: a verified address on the ADMIN_EMAILS allowlist.
      isAdmin: u.emailVerified && isAdminEmail(u.email),
    };
  });
}

/** GET /api/admin/users?q=&cursor= — newest first, 50 per page. */
export async function listAdminUsers(opts: { q?: string; cursor?: string }): Promise<ListAdminUsersResponse> {
  const conditions: SQL[] = [];
  const q = opts.q?.trim();
  if (q) {
    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    conditions.push(or(ilike(users.email, pattern), ilike(users.name, pattern))!);
  }
  if (opts.cursor) {
    const { createdAt, id } = decodeCursor(opts.cursor);
    conditions.push(
      or(lt(users.createdAt, createdAt), and(eq(users.createdAt, createdAt), lt(users.id, id)))!,
    );
  }
  const rows = await db
    .select()
    .from(users)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(users.createdAt), desc(users.id))
    .limit(PAGE_SIZE + 1);
  const page = rows.slice(0, PAGE_SIZE);
  return {
    users: await toAdminUsers(page),
    nextCursor: rows.length > PAGE_SIZE ? encodeCursor(page[page.length - 1]!) : null,
  };
}

/** PATCH /api/admin/users/:id — suspend/unsuspend and/or grant a plan. */
export async function updateAdminUser(
  userId: string,
  body: UpdateAdminUserRequest,
  actorUserId: string,
): Promise<AdminUser> {
  const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, userId) });
  if (!user) throw new AppError(404, "not_found", "User not found");

  if (body.suspended !== undefined) {
    if (body.suspended && userId === actorUserId) {
      throw new AppError(400, "cannot_suspend_self", "You cannot suspend your own account");
    }
    await db
      .update(users)
      .set({ suspendedAt: body.suspended ? (user.suspendedAt ?? new Date()) : null })
      .where(eq(users.id, userId));
    invalidateSuspendedUsersCache();
  }

  if (body.plan !== undefined) {
    const expiresAt = body.planExpiresAt ? new Date(body.planExpiresAt) : null;
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new AppError(400, "invalid_expiry", "planExpiresAt must be in the future");
    }
    // Grants go to a workspace the user owns, never to one they only belong to.
    const [owned] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerUserId, userId))
      .orderBy(asc(workspaces.createdAt))
      .limit(1);
    if (!owned) throw new AppError(409, "no_workspace", "This user does not own a workspace");
    await grantPlan(owned.id, body.plan, expiresAt);
  }

  const fresh = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, userId) });
  const [out] = await toAdminUsers([fresh!]);
  return out!;
}
