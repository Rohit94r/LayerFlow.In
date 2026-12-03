import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, type Db } from "../../db/client";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import { projects } from "../../db/schema/workspace";

/**
 * Materialize CLI sync ops into the chat tables (origin = 'cli'), so the web
 * project page can list and open terminal conversations.
 *
 * Pinned payload contract (shared with terminal/internal/sync):
 *   entity "session", entity_id = CLI session id
 *     { title, model?, project_id?, created_at, updated_at }
 *   entity "message", entity_id = CLI message id
 *     { session_id, role: user|assistant|tool|system, content, model?, created_at, project_id? }
 * Timestamps are unix ms; values < 1e12 are read as seconds.
 *
 * Idempotent: the CLI session id lives in `ai_chat_sessions.external_id`
 * (unique per workspace) and a synced message's row id is derived from (chat
 * session id, CLI message id), so a replayed or re-sent op upserts the same
 * rows. Every lookup is scoped by the pushing workspace, and a
 * project_id that is not in that workspace is ignored. Malformed payloads are
 * skipped (the op itself is still stored in the sync log).
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface MaterializeContext {
  workspaceId: string;
  /** Owner of rows created from this push (session user, or the workspace owner for API keys). */
  userId: string;
  /** Per-push cache: project id → valid in this workspace. */
  projectCache: Map<string, boolean>;
}

export interface SyncOpInput {
  entity: string;
  entity_id: string;
  payload: Record<string, unknown>;
}

const ROLES = new Set(["user", "assistant", "tool", "system"]);
const PLACEHOLDER_TITLE = "CLI session";
const MAX_TITLE = 200;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Unix ms (or seconds when < 1e12) → Date; anything unusable → fallback. */
export function cliTime(value: unknown, fallback: Date): Date {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const date = new Date(n < 1e12 ? n * 1000 : n);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

/** Stable row id for a synced message: same session + CLI id → same row. */
export function cliMessageRowId(chatSessionId: string, cliMessageId: string): string {
  const hash = createHash("sha256").update(`${chatSessionId}:${cliMessageId}`).digest("hex");
  return `msg_cli_${hash.slice(0, 32)}`;
}

/** Postgres text cannot hold NUL bytes; terminal output sometimes does. */
function clean(text: string): string {
  return text.replace(/\u0000/g, "");
}

async function validProjectId(tx: Tx, ctx: MaterializeContext, value: unknown): Promise<string | null> {
  const id = str(value);
  if (!id) return null;
  let ok = ctx.projectCache.get(id);
  if (ok === undefined) {
    const row = await tx.query.projects.findFirst({
      where: and(eq(projects.id, id), eq(projects.workspaceId, ctx.workspaceId)),
      columns: { id: true },
    });
    ok = Boolean(row);
    ctx.projectCache.set(id, ok);
  }
  return ok ? id : null;
}

async function findCliSession(tx: Tx, workspaceId: string, externalId: string) {
  return tx.query.aiChatSessions.findFirst({
    where: and(eq(aiChatSessions.workspaceId, workspaceId), eq(aiChatSessions.externalId, externalId)),
  });
}

async function upsertSession(tx: Tx, ctx: MaterializeContext, externalId: string, p: Record<string, unknown>) {
  const now = new Date();
  const createdAt = cliTime(p.created_at, now);
  const updatedAt = cliTime(p.updated_at, createdAt);
  const title = str(p.title)?.slice(0, MAX_TITLE) ?? null;
  const model = str(p.model);
  const projectId = await validProjectId(tx, ctx, p.project_id);

  await tx
    .insert(aiChatSessions)
    .values({
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      externalId,
      origin: "cli",
      title: title ?? PLACEHOLDER_TITLE,
      defaultModel: model,
      projectId,
      createdAt,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [aiChatSessions.workspaceId, aiChatSessions.externalId],
      set: {
        // Absent fields keep what is there (a message op may have created a
        // placeholder first); timestamps only ever widen.
        ...(title ? { title } : {}),
        ...(model ? { defaultModel: model } : {}),
        ...(projectId ? { projectId } : {}),
        createdAt: sql`LEAST(${aiChatSessions.createdAt}, ${createdAt.toISOString()}::timestamptz)`,
        updatedAt: sql`GREATEST(${aiChatSessions.updatedAt}, ${updatedAt.toISOString()}::timestamptz)`,
      },
    });
}

async function upsertMessage(tx: Tx, ctx: MaterializeContext, externalId: string, p: Record<string, unknown>) {
  const sessionExternalId = str(p.session_id);
  const role = str(p.role);
  if (!sessionExternalId || !role || !ROLES.has(role)) return;

  const createdAt = cliTime(p.created_at, new Date());
  const projectId = await validProjectId(tx, ctx, p.project_id);

  let session = await findCliSession(tx, ctx.workspaceId, sessionExternalId);
  if (!session) {
    // Message before its session op: open a placeholder the session op fills in.
    await tx
      .insert(aiChatSessions)
      .values({
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        externalId: sessionExternalId,
        origin: "cli",
        title: PLACEHOLDER_TITLE,
        projectId,
        createdAt,
        updatedAt: createdAt,
      })
      .onConflictDoNothing({ target: [aiChatSessions.workspaceId, aiChatSessions.externalId] });
    session = await findCliSession(tx, ctx.workspaceId, sessionExternalId);
    if (!session) return;
  }
  // Only CLI mirrors take synced messages; a web chat can never be written to.
  if (session.origin !== "cli") return;

  const content = clean(typeof p.content === "string" ? p.content : "");
  const model = str(p.model);
  await tx
    .insert(aiChatMessages)
    .values({
      id: cliMessageRowId(session.id, externalId),
      sessionId: session.id,
      role: role as "user" | "assistant" | "tool" | "system",
      content,
      model,
      createdAt,
    })
    .onConflictDoUpdate({
      target: aiChatMessages.id,
      set: { role: role as "user" | "assistant" | "tool" | "system", content, ...(model ? { model } : {}) },
    });

  const at = createdAt.toISOString();
  await tx
    .update(aiChatSessions)
    .set({
      // GREATEST ignores NULL, so the first message simply sets it.
      lastMessageAt: sql`GREATEST(${aiChatSessions.lastMessageAt}, ${at}::timestamptz)`,
      updatedAt: sql`GREATEST(${aiChatSessions.updatedAt}, ${at}::timestamptz)`,
      ...(projectId && !session.projectId ? { projectId } : {}),
    })
    .where(eq(aiChatSessions.id, session.id));
}

/** Apply one newly stored op. Only session/message ops have a chat mirror. */
export async function materializeOp(tx: Tx, ctx: MaterializeContext, op: SyncOpInput): Promise<void> {
  if (op.entity === "session") return upsertSession(tx, ctx, op.entity_id, op.payload);
  if (op.entity === "message") return upsertMessage(tx, ctx, op.entity_id, op.payload);
}

/** Who owns chat rows created by this push: the signed-in user, else the workspace owner. */
export async function syncRowOwner(workspaceId: string, sessionUserId: string): Promise<string | null> {
  if (sessionUserId) return sessionUserId;
  const ws = await db.query.workspaces.findFirst({
    where: (w, { eq }) => eq(w.id, workspaceId),
    columns: { ownerUserId: true },
  });
  return ws?.ownerUserId ?? null;
}
