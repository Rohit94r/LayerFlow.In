import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { users } from "../../db/schema/auth";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import { agents } from "../../db/schema/agents";
import { usageLedger } from "../../db/schema/cost";
import { apiKeys } from "../../db/schema/gateway";
import { memories } from "../../db/schema/memory";
import { invitations, workspaceMembers, workspaces } from "../../db/schema/tenancy";
import { projects } from "../../db/schema/workspace";
import { AppError } from "../../middleware/app-error";
import { writeAuditLog } from "../audit/log";
import { isPayingSubscription } from "../billing/dodo";

/**
 * Account export and deletion (PRODUCT-V1 §5.1).
 *
 * Everything here is resolved from the signed-in user id alone, never from a
 * requested workspace: a user exports and deletes only what they own.
 */

/** Newest chat messages included in an export; the export says when it was cut. */
export const EXPORT_MESSAGE_LIMIT = 20_000;

export interface AccountExport {
  format: "layerflow.account-export";
  version: 1;
  exportedAt: string;
  profile: { id: string; name: string; email: string; emailVerified: boolean; createdAt: string };
  memberships: Array<{ workspaceId: string; role: string; joinedAt: string }>;
  workspaces: Array<{ id: string; name: string; slug: string; createdAt: string }>;
  projects: Array<{
    id: string;
    workspaceId: string;
    name: string;
    description: string | null;
    brief: string | null;
    status: string;
    createdAt: string;
  }>;
  chatSessions: Array<{
    id: string;
    workspaceId: string;
    projectId: string | null;
    title: string;
    origin: string;
    createdAt: string;
    messages: Array<{ id: string; role: string; content: string; model: string | null; createdAt: string }>;
  }>;
  chatMessagesTruncated: boolean;
  memories: Array<{ id: string; workspaceId: string; title: string; body: string; sourceType: string; createdAt: string }>;
  agents: Array<{
    id: string;
    workspaceId: string;
    name: string;
    goal: string | null;
    systemPrompt: string;
    modelId: string | null;
    status: string;
    schedule: string | null;
    scheduleCron: string | null;
    scheduleTz: string | null;
    schedulingEnabled: boolean;
    createdAt: string;
  }>;
  usage: Array<{ workspaceId: string; month: string; requests: number; inputTokens: number; outputTokens: number; costMicro: number }>;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : "");

/** Workspaces the user owns (the data they control). */
async function ownedWorkspaceIds(userId: string): Promise<string[]> {
  const rows = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.ownerUserId, userId));
  return rows.map((r) => r.id);
}

/**
 * The user's own data as JSON: profile, memberships, owned workspaces and
 * their projects / memories / agents / usage, and the user's own chats.
 * No secrets or key material: no password hashes, OAuth tokens, API key
 * hashes, provider keys or agent tool credentials.
 */
export async function exportAccount(userId: string): Promise<AccountExport> {
  const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, userId) });
  if (!user) throw new AppError(404, "not_found", "Account not found");

  const owned = await ownedWorkspaceIds(userId);

  const [memberRows, workspaceRows, projectRows, memoryRows, agentRows, usageRows, sessionRows] = await Promise.all([
    db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, userId)),
    owned.length ? db.select().from(workspaces).where(inArray(workspaces.id, owned)) : [],
    owned.length ? db.select().from(projects).where(inArray(projects.workspaceId, owned)) : [],
    owned.length ? db.select().from(memories).where(inArray(memories.workspaceId, owned)) : [],
    owned.length ? db.select().from(agents).where(inArray(agents.workspaceId, owned)) : [],
    owned.length
      ? db
          .select({
            workspaceId: usageLedger.workspaceId,
            month: sql<string>`to_char(date_trunc('month', ${usageLedger.createdAt}), 'YYYY-MM')`,
            requests: sql<number>`count(*)::int`,
            inputTokens: sql<number>`coalesce(sum(${usageLedger.inputTokens}), 0)::bigint`,
            outputTokens: sql<number>`coalesce(sum(${usageLedger.outputTokens}), 0)::bigint`,
            costMicro: sql<number>`coalesce(sum(${usageLedger.costMicro}), 0)::bigint`,
          })
          .from(usageLedger)
          .where(inArray(usageLedger.workspaceId, owned))
          .groupBy(usageLedger.workspaceId, sql`2`)
          .orderBy(sql`2`)
      : [],
    db.select().from(aiChatSessions).where(eq(aiChatSessions.userId, userId)),
  ]);

  const sessionIds = sessionRows.map((s) => s.id);
  const messageRows = sessionIds.length
    ? await db
        .select({
          id: aiChatMessages.id,
          sessionId: aiChatMessages.sessionId,
          role: aiChatMessages.role,
          content: aiChatMessages.content,
          model: aiChatMessages.model,
          createdAt: aiChatMessages.createdAt,
        })
        .from(aiChatMessages)
        .where(inArray(aiChatMessages.sessionId, sessionIds))
        .orderBy(desc(aiChatMessages.createdAt))
        .limit(EXPORT_MESSAGE_LIMIT + 1)
    : [];
  const truncated = messageRows.length > EXPORT_MESSAGE_LIMIT;
  const bySession = new Map<string, AccountExport["chatSessions"][number]["messages"]>();
  for (const m of messageRows.slice(0, EXPORT_MESSAGE_LIMIT).reverse()) {
    const list = bySession.get(m.sessionId) ?? [];
    list.push({ id: m.id, role: m.role, content: m.content, model: m.model, createdAt: iso(m.createdAt) });
    bySession.set(m.sessionId, list);
  }

  return {
    format: "layerflow.account-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    profile: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: iso(user.createdAt),
    },
    memberships: memberRows.map((m) => ({ workspaceId: m.workspaceId, role: m.role, joinedAt: iso(m.createdAt) })),
    workspaces: workspaceRows.map((w) => ({ id: w.id, name: w.name, slug: w.slug, createdAt: iso(w.createdAt) })),
    projects: projectRows.map((p) => ({
      id: p.id,
      workspaceId: p.workspaceId,
      name: p.name,
      description: p.description,
      brief: p.brief,
      status: p.status,
      createdAt: iso(p.createdAt),
    })),
    chatSessions: sessionRows.map((s) => ({
      id: s.id,
      workspaceId: s.workspaceId,
      projectId: s.projectId,
      title: s.title,
      origin: s.origin,
      createdAt: iso(s.createdAt),
      messages: bySession.get(s.id) ?? [],
    })),
    chatMessagesTruncated: truncated,
    memories: memoryRows.map((m) => ({
      id: m.id,
      workspaceId: m.workspaceId,
      title: m.title,
      body: m.body,
      sourceType: m.sourceType,
      createdAt: iso(m.createdAt),
    })),
    agents: agentRows.map((a) => ({
      id: a.id,
      workspaceId: a.workspaceId,
      name: a.name,
      goal: a.goal,
      systemPrompt: a.systemPrompt,
      modelId: a.modelId,
      status: a.status,
      schedule: a.schedule,
      scheduleCron: a.scheduleCron,
      scheduleTz: a.scheduleTz,
      schedulingEnabled: a.schedulingEnabled,
      createdAt: iso(a.createdAt),
    })),
    usage: usageRows.map((u) => ({
      workspaceId: u.workspaceId,
      month: u.month,
      requests: Number(u.requests),
      inputTokens: Number(u.inputTokens),
      outputTokens: Number(u.outputTokens),
      costMicro: Number(u.costMicro),
    })),
  };
}

/** How recent the session must be to delete the account. */
export const DELETE_SESSION_MAX_AGE_MS = 15 * 60 * 1000;

export interface DeleteAccountInput {
  userId: string;
  /** When the caller's session was created (sign-in time). */
  sessionCreatedAt: Date;
  /** What the user typed; must be their email address. */
  confirm: string;
}

/**
 * Delete an account and everything it owns, in one transaction.
 *
 * Refused unless the session is recent and the user typed their email, while
 * any owned workspace has a paid subscription with access (cancel first), and
 * while an owned workspace has other members (they would lose its data).
 *
 * Owned workspaces are deleted (their projects, chats, memories, agents,
 * keys, usage and subscription rows cascade). In other workspaces the user's
 * API keys are revoked, invitations they sent are withdrawn, and authored
 * rows that belong to the workspace are kept with the author cleared (the
 * foreign keys are ON DELETE SET NULL). Sessions and sign-in accounts go with
 * the user row. Billing events are kept for accounting with the workspace id
 * cleared.
 */
export async function deleteAccount(input: DeleteAccountInput): Promise<{ deletedWorkspaces: number }> {
  const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, input.userId) });
  if (!user) throw new AppError(404, "not_found", "Account not found");

  if (Date.now() - input.sessionCreatedAt.getTime() > DELETE_SESSION_MAX_AGE_MS) {
    throw new AppError(
      403,
      "reauthentication_required",
      "For your security, sign in again and then delete your account within 15 minutes.",
    );
  }
  if (input.confirm.trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new AppError(400, "confirmation_mismatch", "Type your account email address exactly to confirm.");
  }

  const owned = await ownedWorkspaceIds(user.id);

  if (owned.length) {
    const subs = await db.query.subscriptions.findMany({ where: (s, { inArray }) => inArray(s.workspaceId, owned) });
    if (subs.some((s) => isPayingSubscription(s))) {
      throw new AppError(
        409,
        "subscription_active",
        "You have an active paid subscription. Cancel it from Billing → Manage subscription first; you can delete your account once it has ended.",
      );
    }
    const others = await db
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(and(inArray(workspaceMembers.workspaceId, owned), ne(workspaceMembers.userId, user.id)))
      .limit(1);
    if (others.length) {
      throw new AppError(
        409,
        "workspace_has_members",
        "A workspace you own has other members. Remove them first so nobody loses data without warning.",
      );
    }
  }

  await db.transaction(async (tx) => {
    // Keys this user created in workspaces they do not own stop working now.
    await tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.createdByUserId, user.id), isNull(apiKeys.revokedAt)));
    // invitations.invited_by_user_id has no ON DELETE action.
    await tx.delete(invitations).where(eq(invitations.invitedByUserId, user.id));
    if (owned.length) await tx.delete(workspaces).where(inArray(workspaces.id, owned));
    // Cascades: sessions, accounts, memberships, the user's chats; SET NULL on authored rows.
    await tx.delete(users).where(eq(users.id, user.id));
  });

  // No personal data in the audit trail: the id only.
  await writeAuditLog({
    actorType: "user",
    actorId: user.id,
    action: "account.deleted",
    detail: { deletedWorkspaces: owned.length },
  });
  return { deletedWorkspaces: owned.length };
}
