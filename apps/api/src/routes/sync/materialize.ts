import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, type Db } from "../../db/client";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import { memories } from "../../db/schema/memory";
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
 *   entity "memory", entity_id = CLI memory id
 *     { title?, body (or content), project_id?, deleted?: true, created_at?, updated_at? }
 *     → a `memories` row (source_type 'cli', source_id = CLI memory id), scoped
 *       to project_id when that project is in the workspace, else workspace-level.
 *       `deleted: true` removes it.
 * Timestamps are unix ms; values < 1e12 are read as seconds.
 *
 * Idempotent: the CLI session id lives in `ai_chat_sessions.external_id`
 * (unique per workspace) and a synced message's row id is derived from (chat
 * session id, CLI message id), so a replayed or re-sent op upserts the same
 * rows; a synced memory's row id is derived from (workspace, CLI memory id)
 * the same way. Every lookup is scoped by the pushing workspace, and a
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
  /**
   * Work that must see the committed rows (memory embedding reads through the
   * pool, not the transaction). The push route runs it after each commit.
   */
  afterCommit?: Array<() => Promise<unknown>>;
  /** CLI session ids already announced in this push. */
  seenSessions?: Set<string>;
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

  const [row] = await tx
    .select({ id: aiChatSessions.id, projectId: aiChatSessions.projectId })
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.workspaceId, ctx.workspaceId), eq(aiChatSessions.externalId, externalId)))
    .limit(1);
  const firstSeen = !ctx.seenSessions?.has(externalId) && (await isNewCliSession(tx, row?.id));
  ctx.seenSessions?.add(externalId);
  if (row?.projectId && firstSeen) recordCliSession(ctx, row.id, row.projectId, title);
}

/** A CLI session is announced once: when its project activity row does not exist yet. */
async function isNewCliSession(tx: Tx, chatSessionId: string | undefined): Promise<boolean> {
  if (!chatSessionId) return false;
  const existing = await tx.execute<{ id: string }>(
    sql`SELECT id FROM activity_events WHERE type = 'cli.session' AND meta ->> 'chatSessionId' = ${chatSessionId} LIMIT 1`,
  );
  return existing.rows.length === 0;
}

function recordCliSession(ctx: MaterializeContext, chatSessionId: string, projectId: string, title: string | null) {
  ctx.afterCommit?.push(async () => {
    const { recordActivity } = await import("../../services/workspace/activity");
    await recordActivity({
      workspaceId: ctx.workspaceId,
      projectId,
      type: "cli.session",
      title: title ? `lf session "${title}"` : "lf session synced",
      meta: { projectId, chatSessionId },
    });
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

/** Stable row id for a synced memory: same workspace + CLI id → same row. */
export function cliMemoryRowId(workspaceId: string, cliMemoryId: string): string {
  const hash = createHash("sha256").update(`${workspaceId}:${cliMemoryId}`).digest("hex");
  return `mem_cli_${hash.slice(0, 32)}`;
}

const MEMORY_TITLE_MAX = 200;
const MEMORY_BODY_MAX = 20_000;

async function upsertMemory(tx: Tx, ctx: MaterializeContext, externalId: string, p: Record<string, unknown>) {
  const id = cliMemoryRowId(ctx.workspaceId, externalId);
  if (p.deleted === true) {
    await tx.delete(memories).where(and(eq(memories.id, id), eq(memories.workspaceId, ctx.workspaceId)));
    return;
  }
  const rawBody = str(p.body) ?? str(p.content);
  if (!rawBody) return;
  const body = clean(rawBody).slice(0, MEMORY_BODY_MAX);
  const title = clean(str(p.title) ?? body.split("\n")[0] ?? "").slice(0, MEMORY_TITLE_MAX).trim() || "CLI memory";
  const projectId = await validProjectId(tx, ctx, p.project_id);
  const now = new Date();
  const createdAt = cliTime(p.created_at, now);
  const updatedAt = cliTime(p.updated_at, now);

  await tx
    .insert(memories)
    .values({
      id,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      projectId,
      sourceType: "cli",
      sourceId: externalId,
      title,
      body,
      meta: { syncedFrom: "cli" },
      createdAt,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: memories.id,
      // Only this workspace's row: the id is derived from the workspace, so a
      // conflict from elsewhere cannot happen, but the guard keeps it explicit.
      setWhere: eq(memories.workspaceId, ctx.workspaceId),
      set: { title, body, projectId, updatedAt },
    });

  ctx.afterCommit?.push(async () => {
    const { scheduleMemoryEmbedding } = await import("../../services/memory/embed");
    await scheduleMemoryEmbedding(id, ctx.workspaceId);
  });
}

/** Apply one newly stored op: session/message ops mirror into chat, memory ops into memories. */
export async function materializeOp(tx: Tx, ctx: MaterializeContext, op: SyncOpInput): Promise<void> {
  if (op.entity === "session") return upsertSession(tx, ctx, op.entity_id, op.payload);
  if (op.entity === "message") return upsertMessage(tx, ctx, op.entity_id, op.payload);
  if (op.entity === "memory") return upsertMemory(tx, ctx, op.entity_id, op.payload);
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
