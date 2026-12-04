import { and, asc, desc, eq, ilike, inArray, ne, sql } from "drizzle-orm";
import type { ChatMessageRecord, ChatSession } from "@layerflow/contracts";
import { getModel } from "@layerflow/model-registry";
import { db } from "../../db/client";
import {
  aiChatMessages,
  aiChatSessions,
  type AiChatMessageRow,
  type AiChatSessionRow,
} from "../../db/schema/chat";
import { rescueReports } from "../../db/schema/rescue";
import { logger } from "../../config/logger";
import { AppError } from "../../middleware/app-error";

// ── DTO mapping ──────────────────────────────────────────────

export function toMessageDto(row: AiChatMessageRow): ChatMessageRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    // CLI tool output is stored as "tool"; the wire role stays within the
    // contract's three and the flag below says what it really is.
    role: row.role === "tool" ? "assistant" : row.role,
    ...(row.role === "tool" ? { tool: true } : {}),
    content: row.content,
    model: row.model ?? null,
    provider: row.provider ?? null,
    keyHint: row.keyHint ?? null,
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    cost: (row.costMicro ?? 0) / 1_000_000,
    latencyMs: row.latencyMs ?? null,
    switchedFrom: row.switchedFrom as ChatMessageRecord["switchedFrom"],
    errorCode: row.errorCode ?? null,
    errorMessage: row.errorMessage ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toSessionDto(
  row: AiChatSessionRow,
  extras?: { messageCount?: number; costMicro?: number },
): ChatSession {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    // Phase 2: the client dispatches work into this job so an agent run
    // started from the thread joins the same timeline.
    jobId: row.jobId ?? null,
    title: row.title,
    source: row.source as ChatSession["source"],
    projectId: row.projectId ?? null,
    origin: row.origin === "cli" ? "cli" : "web",
    rescueReportId: row.rescueReportId ?? null,
    defaultModel: row.defaultModel ?? null,
    autoSwitch: row.autoSwitch,
    status: row.status as ChatSession["status"],
    messageCount: extras?.messageCount ?? 0,
    cost: (extras?.costMicro ?? 0) / 1_000_000,
    lastMessageAt: row.lastMessageAt ? row.lastMessageAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ── Sessions ─────────────────────────────────────────────────

export interface CreateChatSessionInput {
  workspaceId: string;
  userId: string;
  title: string;
  source: "new" | "rescue";
  rescueReportId?: string;
  defaultModel?: string;
  autoSwitch?: boolean;
  context?: Record<string, unknown>;
  /** V1: project in the same workspace (callers validate ownership). */
  projectId?: string | null;
}

export async function createChatSession(input: CreateChatSessionInput): Promise<AiChatSessionRow> {
  // Phase 2: every chat thread gets a job. This is what makes a conversation
  // continuable from the terminal and cost-attributable as one number.
  const { createJob } = await import("../jobs/jobs");
  const job = await createJob(input.workspaceId, input.userId, {
    origin: "chat",
    title: input.title,
    // The opening message is the objective. Filled in on first send when we
    // know what was actually asked.
  });

  // V1: the chat's job belongs to the chat's project.
  if (input.projectId) {
    const { jobs } = await import("../../db/schema/jobs");
    await db
      .update(jobs)
      .set({ projectId: input.projectId })
      .where(and(eq(jobs.id, job.id), eq(jobs.workspaceId, input.workspaceId)));
  }

  const [row] = await db
    .insert(aiChatSessions)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      jobId: job.id,
      projectId: input.projectId ?? null,
      title: input.title,
      source: input.source,
      rescueReportId: input.rescueReportId ?? null,
      defaultModel: input.defaultModel ?? null,
      autoSwitch: input.autoSwitch ?? true,
      context: input.context ?? {},
    })
    .returning();
  return row;
}

/** Per-session message count + spend for list views (single grouped query). */
export async function sessionExtras(
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, { messageCount: number; costMicro: number }>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db
    .select({
      sessionId: aiChatMessages.sessionId,
      messageCount: sql<number>`count(*)`,
      costMicro: sql<number>`coalesce(sum(${aiChatMessages.costMicro}), 0)`,
    })
    .from(aiChatMessages)
    .where(inArray(aiChatMessages.sessionId, sessionIds))
    .groupBy(aiChatMessages.sessionId);
  return new Map(
    rows.map((r) => [r.sessionId, { messageCount: Number(r.messageCount), costMicro: Number(r.costMicro) }]),
  );
}

/** Cheap helper for single-session updates (switch / auto-switch endpoints). */
export async function sessionExtrasFor(
  workspaceId: string,
  sessionId: string,
): Promise<{ messageCount: number; costMicro: number }> {
  const map = await sessionExtras(workspaceId, [sessionId]);
  return map.get(sessionId) ?? { messageCount: 0, costMicro: 0 };
}

export async function listChatSessions(
  workspaceId: string,
  opts: { limit?: number; offset?: number; q?: string; projectId?: string; origin?: "web" | "cli" } = {},
): Promise<ChatSession[]> {
  const where = and(
    eq(aiChatSessions.workspaceId, workspaceId),
    eq(aiChatSessions.status, "active"),
    opts.q ? ilike(aiChatSessions.title, `%${opts.q}%`) : undefined,
    opts.projectId ? eq(aiChatSessions.projectId, opts.projectId) : undefined,
    opts.origin === "cli"
      ? eq(aiChatSessions.origin, "cli")
      : opts.origin === "web"
        ? ne(aiChatSessions.origin, "cli")
        : undefined,
  );
  const rows = await db.query.aiChatSessions.findMany({
    where,
    orderBy: [desc(aiChatSessions.updatedAt)],
    limit: opts.limit ?? 50,
    offset: opts.offset ?? 0,
  });
  const extras = await sessionExtras(
    workspaceId,
    rows.map((r) => r.id),
  );
  return rows.map((r) => {
    const e = extras.get(r.id);
    return toSessionDto(r, { messageCount: e?.messageCount ?? 0, costMicro: e?.costMicro ?? 0 });
  });
}

export async function getChatSession(
  workspaceId: string,
  sessionId: string,
): Promise<{ session: ChatSession; messages: ChatMessageRecord[] } | null> {
  const row = await db.query.aiChatSessions.findFirst({
    where: and(
      eq(aiChatSessions.id, sessionId),
      eq(aiChatSessions.workspaceId, workspaceId),
      eq(aiChatSessions.status, "active"),
    ),
  });
  if (!row) return null;

  const [messages, extras] = await Promise.all([
    db.query.aiChatMessages.findMany({
      where: eq(aiChatMessages.sessionId, sessionId),
      orderBy: [asc(aiChatMessages.createdAt)],
    }),
    sessionExtras(workspaceId, [row.id]),
  ]);
  const e = extras.get(row.id);

  return {
    session: toSessionDto(row, { messageCount: e?.messageCount ?? 0, costMicro: e?.costMicro ?? 0 }),
    messages: messages.map(toMessageDto),
  };
}

// ── Messages ─────────────────────────────────────────────────

export interface InsertMessageInput {
  sessionId: string;
  role: "system" | "user" | "assistant";
  content: string;
  model?: string;
  provider?: string;
  keyHint?: string;
  keyId?: string | null;
  tokensIn?: number;
  tokensOut?: number;
  costMicro?: number;
  latencyMs?: number;
  switchedFrom?: Record<string, unknown> | null;
  errorCode?: string;
  errorMessage?: string;
}

export async function insertChatMessage(input: InsertMessageInput): Promise<AiChatMessageRow> {
  const [row] = await db
    .insert(aiChatMessages)
    .values({
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      model: input.model ?? null,
      provider: input.provider ?? null,
      keyHint: input.keyHint ?? null,
      keyId: input.keyId ?? null,
      tokensIn: input.tokensIn ?? 0,
      tokensOut: input.tokensOut ?? 0,
      costMicro: input.costMicro ?? 0,
      latencyMs: input.latencyMs ?? null,
      switchedFrom: input.switchedFrom ?? null,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
    })
    .returning();
  return row;
}

export async function updateChatMessage(
  messageId: string,
  set: Partial<InsertMessageInput>,
): Promise<AiChatMessageRow> {
  const [row] = await db
    .update(aiChatMessages)
    .set({
      content: set.content ?? "",
      model: set.model ?? null,
      provider: set.provider ?? null,
      keyHint: set.keyHint ?? null,
      keyId: set.keyId ?? null,
      tokensIn: set.tokensIn ?? 0,
      tokensOut: set.tokensOut ?? 0,
      costMicro: set.costMicro ?? 0,
      latencyMs: set.latencyMs ?? null,
      switchedFrom: set.switchedFrom ?? null,
      errorCode: set.errorCode ?? null,
      errorMessage: set.errorMessage ?? null,
    })
    .where(eq(aiChatMessages.id, messageId))
    .returning();
  return row;
}

export async function countSessionMessages(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(aiChatMessages)
    .where(eq(aiChatMessages.sessionId, sessionId));
  return row?.count ?? 0;
}

/** Bump last_message_at + updated_at after a message lands; set title once. */
export async function touchChatSession(
  sessionId: string,
  opts: { title?: string },
): Promise<void> {
  await db
    .update(aiChatSessions)
    .set({
      lastMessageAt: new Date(),
      ...(opts.title ? { title: opts.title } : {}),
    })
    .where(eq(aiChatSessions.id, sessionId));
}

export async function setChatSessionModel(
  workspaceId: string,
  sessionId: string,
  model: string | null,
): Promise<AiChatSessionRow | null> {
  const [row] = await db
    .update(aiChatSessions)
    .set({ defaultModel: model })
    .where(and(eq(aiChatSessions.id, sessionId), eq(aiChatSessions.workspaceId, workspaceId)))
    .returning();
  return row ?? null;
}

export async function setChatSessionAutoSwitch(
  workspaceId: string,
  sessionId: string,
  autoSwitch: boolean,
): Promise<AiChatSessionRow | null> {
  const [row] = await db
    .update(aiChatSessions)
    .set({ autoSwitch })
    .where(and(eq(aiChatSessions.id, sessionId), eq(aiChatSessions.workspaceId, workspaceId)))
    .returning();
  return row ?? null;
}

export async function renameChatSession(
  workspaceId: string,
  sessionId: string,
  title: string,
): Promise<AiChatSessionRow | null> {
  const [row] = await db
    .update(aiChatSessions)
    .set({ title })
    .where(and(eq(aiChatSessions.id, sessionId), eq(aiChatSessions.workspaceId, workspaceId)))
    .returning();
  return row ?? null;
}

export async function archiveChatSession(
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .update(aiChatSessions)
    .set({ status: "archived" })
    .where(and(eq(aiChatSessions.id, sessionId), eq(aiChatSessions.workspaceId, workspaceId)))
    .returning();
  return Boolean(row);
}

// ── V1 project context ───────────────────────────────────────

/**
 * Inject the shared project context into a project chat, before each turn.
 *
 * The project's contextText is stored under its own key in the session's
 * `context` JSONB (`projectContext`, with `projectContextFor` naming the
 * project). buildMessages (services/chat/context.ts) turns it into one system
 * block capped to its own share of the model's budget, separate from a rescue
 * import's conversation summary, so the two can live in the same chat. Older
 * rows wrote the text into `currentState`; that copy is removed on refresh.
 * A chat whose project is gone loses the block.
 */
export async function refreshSessionProjectContext(session: AiChatSessionRow): Promise<void> {
  const { PROJECT_CONTEXT_FOR_KEY, PROJECT_CONTEXT_TEXT_KEY } = await import("./context");
  const context = { ...((session.context ?? {}) as Record<string, unknown>) };
  let text = "";
  if (session.projectId) {
    const { buildProjectContextText } = await import("../context/project-context");
    text = await buildProjectContextText(session.workspaceId, session.projectId);
  }

  const hadBlock = Boolean(context[PROJECT_CONTEXT_FOR_KEY]);
  // Legacy rows kept the project text in the rescue slot.
  if (hadBlock && !(PROJECT_CONTEXT_TEXT_KEY in context)) delete context.currentState;

  if (text) {
    context[PROJECT_CONTEXT_TEXT_KEY] = text;
    context[PROJECT_CONTEXT_FOR_KEY] = session.projectId;
  } else if (hadBlock) {
    delete context[PROJECT_CONTEXT_TEXT_KEY];
    delete context[PROJECT_CONTEXT_FOR_KEY];
  } else {
    return;
  }

  await db
    .update(aiChatSessions)
    .set({ context })
    .where(and(eq(aiChatSessions.id, session.id), eq(aiChatSessions.workspaceId, session.workspaceId)));
}

// ── Rescue import ────────────────────────────────────────────

/**
 * Turn a completed rescue report into a chat session pre-seeded with the
 * improved prompt as message #1 — Rescue becomes the import pipeline for the
 * chat product (docs/conversation.md §4 Flow A).
 */
export async function importRescueToChatSession(input: {
  workspaceId: string;
  userId: string;
  rescueReportId: string;
  title?: string;
  /** V1: import into a project chat (callers validate the project). */
  projectId?: string | null;
}): Promise<{ session: AiChatSessionRow; messages: AiChatMessageRow[] } | null> {
  const report = await db.query.rescueReports.findFirst({
    where: and(
      eq(rescueReports.id, input.rescueReportId),
      eq(rescueReports.workspaceId, input.workspaceId),
    ),
  });
  if (!report) return null;
  if (report.status !== "completed") {
    throw new Error("That rescue report is still processing — wait a few seconds and retry.");
  }

  const defaultModel = getModel(report.recommendedModelId)
    ? report.recommendedModelId
    : undefined;

  const session = await createChatSession({
    workspaceId: input.workspaceId,
    userId: input.userId,
    title:
      input.title ??
      (report.summary ? report.summary.slice(0, 60) : `Rescued from ${report.sourceTool}`),
    source: "rescue",
    rescueReportId: report.id,
    defaultModel,
    context: report.context as Record<string, unknown>,
    projectId: input.projectId ?? null,
  });

  const seeded: AiChatMessageRow[] = [];

  const contextNote =
    `I rescued this conversation from ${report.sourceTool}${
      report.sourceModel && report.sourceModel !== "unknown" ? ` (${report.sourceModel})` : ""
    }. ` +
    `Context that matters, so the thread survives: goal — ${String(
      (report.context as { goal?: string }).goal ?? "unknown",
    )}; next action — ${String((report.context as { nextAction?: string }).nextAction ?? "—")}. ` +
    `Continue from here without asking me to repeat anything above.`;
  seeded.push(
    await insertChatMessage({ sessionId: session.id, role: "system", content: contextNote }),
  );
  seeded.push(
    await insertChatMessage({ sessionId: session.id, role: "user", content: report.improvedPrompt }),
  );

  await db
    .update(aiChatSessions)
    .set({ lastMessageAt: new Date() })
    .where(eq(aiChatSessions.id, session.id));

  return { session, messages: seeded };
}
// -- Session Resume ----------------------------------------------------------

/**
 * Resume a previous session from a given state point.
 *
 * Creates a new chat session that continues from a previous session's context,
 * preserving messages up to a cutoff point. Used by the terminal's reconnect
 * feature and the agent runtime to continue interrupted conversations.
 */
export async function resumeSession(input: {
  workspaceId: string;
  userId: string;
  previousSessionId: string;
  /** Optional: new title for the resumed session */
  title?: string;
  /** Optional: only include messages up to this timestamp */
  cutoffAt?: string;
  /** Optional: override the default model */
  defaultModel?: string;
}): Promise<{ session: AiChatSessionRow; messages: AiChatMessageRow[] }> {
  // Get the previous session.
  const previousSession = await db.query.aiChatSessions.findFirst({
    where: and(
      eq(aiChatSessions.id, input.previousSessionId),
      eq(aiChatSessions.workspaceId, input.workspaceId),
    ),
  });
  if (!previousSession) {
    throw new AppError(404, "not_found", "Previous session not found");
  }

  // Create a new session that references the old one.
  const newSession = await createChatSession({
    workspaceId: input.workspaceId,
    userId: input.userId,
    title: input.title ?? `${previousSession.title} (resumed)`,
    source: "new",
    defaultModel: input.defaultModel ?? previousSession.defaultModel ?? undefined,
    autoSwitch: previousSession.autoSwitch,
    projectId: previousSession.projectId,
    context: {
      ...(previousSession.context as Record<string, unknown>),
      resumedFrom: input.previousSessionId,
      resumedAt: new Date().toISOString(),
    },
  });

  // Copy messages from the previous session, optionally up to a cutoff.
  const messageQuery = db.query.aiChatMessages.findMany({
    where: and(
      eq(aiChatMessages.sessionId, input.previousSessionId),
    ),
    orderBy: [asc(aiChatMessages.createdAt)],
  });

  // We need to apply the cutoff in a filter, so use db.select directly.
  const previousMessages = await messageQuery;

  let messagesToCopy = previousMessages;
  if (input.cutoffAt) {
    const cutoffDate = new Date(input.cutoffAt);
    messagesToCopy = previousMessages.filter((m) => m.createdAt <= cutoffDate);
  }

  // Re-insert the copied messages into the new session.
  const copiedMessages: AiChatMessageRow[] = [];
  for (const msg of messagesToCopy) {
    const [copied] = await db
      .insert(aiChatMessages)
      .values({
        sessionId: newSession.id,
        role: msg.role,
        content: msg.content,
        model: msg.model,
        provider: msg.provider,
        keyHint: msg.keyHint,
        keyId: msg.keyId,
        tokensIn: msg.tokensIn,
        tokensOut: msg.tokensOut,
        costMicro: msg.costMicro,
        latencyMs: msg.latencyMs,
        switchedFrom: msg.switchedFrom,
        errorCode: msg.errorCode,
        errorMessage: msg.errorMessage,
      })
      .returning();
    copiedMessages.push(copied);
    // Throttle: yield to event loop every 10 messages to avoid blocking.
    if (copiedMessages.length % 10 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // Update the new session's lastMessageAt.
  if (copiedMessages.length > 0) {
    const lastMsg = copiedMessages[copiedMessages.length - 1];
    await db
      .update(aiChatSessions)
      .set({ lastMessageAt: lastMsg.createdAt })
      .where(eq(aiChatSessions.id, newSession.id));
  }

  // Add a system message noting the resume.
  await insertChatMessage({
    sessionId: newSession.id,
    role: "system",
    content: `Session resumed from ${previousSession.title} (${messagesToCopy.length} messages carried forward).`,
  });

  logger.info(
    {
      previousSessionId: input.previousSessionId,
      newSessionId: newSession.id,
      messagesCopied: messagesToCopy.length,
      userId: input.userId,
    },
    "session resumed",
  );

  return { session: newSession, messages: copiedMessages };
}
