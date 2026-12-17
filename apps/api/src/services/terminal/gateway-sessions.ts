import { and, desc, eq } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import { apiKeys } from "../../db/schema/gateway";
import { workspaces } from "../../db/schema/tenancy";

/**
 * Terminal history from the gateway.
 *
 * `lf` (the opencode fork) talks to LayerFlow only through /v1/chat/completions,
 * and sends `x-opencode-session-id` on every model call. That id is enough to
 * keep each terminal session as a thread in the same table as web chat
 * (ai_chat_sessions, origin 'cli'), with its own job for one cost total. So the
 * chat rail, Activity, the home page and the terminal page all show terminal
 * work next to chat and agent runs, from one database, with no client change.
 *
 * What is kept: the user's prompts, the model's text replies (and the names of
 * the tools it called), tokens, cost and latency. Tool results (file contents,
 * command output) are not stored.
 *
 * Every function here is best-effort: history must never break a model call.
 */

/** The headers a terminal client sends to name its session (lf, or any client). */
export function gatewaySessionRef(header: (name: string) => string | undefined): {
  sessionRef: string;
  parentRef: string | null;
  client: string | null;
} | null {
  const raw = header("x-lf-session") ?? header("x-opencode-session-id");
  const sessionRef = raw?.trim();
  if (!sessionRef || sessionRef.length > 200) return null;
  const parent = (header("x-lf-parent-session") ?? header("x-opencode-parent-session-id"))?.trim() || null;
  const client = header("x-opencode-client")?.trim() || null;
  return { sessionRef, parentRef: parent && parent.length <= 200 ? parent : null, client };
}

const PLACEHOLDER_TITLE = "Terminal session";
const MAX_TITLE = 100;
const MAX_CONTENT = 20_000;

type RawMessage = { role?: unknown; content?: unknown };

/** Plain text of an OpenAI message content (string or text parts). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * opencode names a session with a separate call whose prompt frames the first
 * message ("Here is the first message of the conversation: …"). That call is
 * not a turn: its reply becomes the thread title.
 */
function isTitleRequest(lastUser: string): boolean {
  return (
    /^Here is the (first message of the conversation|conversation so far):/.test(lastUser) &&
    /Reply with only (the|a different) title\.\s*$/.test(lastUser)
  );
}

function userTurns(messages: RawMessage[]): string[] {
  return messages.filter((m) => m.role === "user").map((m) => textOf(m.content).trim());
}

/** Who a terminal session belongs to: the key's creator, else the workspace owner. */
async function sessionOwner(workspaceId: string, apiKeyId: string | undefined): Promise<string | null> {
  if (apiKeyId) {
    const [key] = await db
      .select({ userId: apiKeys.createdByUserId })
      .from(apiKeys)
      .where(and(eq(apiKeys.id, apiKeyId), eq(apiKeys.workspaceId, workspaceId)))
      .limit(1);
    if (key?.userId) return key.userId;
  }
  const [ws] = await db
    .select({ owner: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return ws?.owner ?? null;
}

export interface GatewaySession {
  chatSessionId: string;
  jobId: string | null;
}

/**
 * The thread for this terminal session, created on its first call (with a
 * terminal job, so every later call in the session is one cost total).
 */
export async function ensureGatewaySession(input: {
  workspaceId: string;
  apiKeyId?: string;
  projectId: string | null;
  sessionRef: string;
  parentRef: string | null;
  client: string | null;
  model: string;
}): Promise<GatewaySession | null> {
  try {
    const existing = await db.query.aiChatSessions.findFirst({
      where: and(eq(aiChatSessions.workspaceId, input.workspaceId), eq(aiChatSessions.externalId, input.sessionRef)),
      columns: { id: true, jobId: true, origin: true },
    });
    if (existing) return existing.origin === "cli" ? { chatSessionId: existing.id, jobId: existing.jobId } : null;

    const userId = await sessionOwner(input.workspaceId, input.apiKeyId);
    if (!userId) return null;

    const title = input.parentRef ? "Subagent session" : PLACEHOLDER_TITLE;
    // The thread first: a parallel call in the same session (opencode names
    // the session while the first turn runs) loses the insert and creates
    // nothing, so no orphan job is left behind.
    const inserted = await db
      .insert(aiChatSessions)
      .values({
        workspaceId: input.workspaceId,
        userId,
        projectId: input.projectId,
        origin: "cli",
        externalId: input.sessionRef,
        title,
        defaultModel: input.model,
        context: {
          gateway: { userTurns: 0, client: input.client, parentSession: input.parentRef },
        },
      })
      .onConflictDoNothing({ target: [aiChatSessions.workspaceId, aiChatSessions.externalId] })
      .returning({ id: aiChatSessions.id });

    if (inserted[0]) {
      const chatSessionId = inserted[0].id;
      const { createJob } = await import("../jobs/jobs");
      const job = await createJob(input.workspaceId, userId, { origin: "terminal", title });
      const { jobs } = await import("../../db/schema/jobs");
      if (input.projectId) await db.update(jobs).set({ projectId: input.projectId }).where(eq(jobs.id, job.id));
      await db.update(aiChatSessions).set({ jobId: job.id }).where(eq(aiChatSessions.id, chatSessionId));

      const { recordActivity } = await import("../workspace/activity");
      await recordActivity({
        workspaceId: input.workspaceId,
        userId,
        projectId: input.projectId,
        type: "cli.session",
        title: input.parentRef ? "lf subagent session started" : "lf terminal session started",
        meta: { chatSessionId, jobId: job.id, client: input.client },
      });
      return { chatSessionId, jobId: job.id };
    }

    // A parallel call in the same session created it first: use that one.
    const winner = await db.query.aiChatSessions.findFirst({
      where: and(eq(aiChatSessions.workspaceId, input.workspaceId), eq(aiChatSessions.externalId, input.sessionRef)),
      columns: { id: true, jobId: true },
    });
    return winner ? { chatSessionId: winner.id, jobId: winner.jobId } : null;
  } catch (err) {
    logger.warn({ err }, "terminal session could not be recorded");
    return null;
  }
}

/** Append one completed model call to the session's thread. */
export async function recordGatewayTurn(input: {
  session: GatewaySession;
  requestMessages: RawMessage[];
  reply: { content: string | null; toolNames: string[] };
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  costMicro: number;
  latencyMs: number;
}): Promise<void> {
  try {
    const row = await db.query.aiChatSessions.findFirst({
      where: eq(aiChatSessions.id, input.session.chatSessionId),
      columns: { id: true, title: true, context: true, jobId: true, workspaceId: true },
    });
    if (!row) return;

    const turns = userTurns(input.requestMessages);
    const lastUser = turns.at(-1) ?? "";
    const context = (row.context ?? {}) as { gateway?: { userTurns?: number } } & Record<string, unknown>;
    const seen = context.gateway?.userTurns ?? 0;
    const replyText = (input.reply.content ?? "").trim();

    // The title call: rename the thread, record nothing else.
    if (isTitleRequest(lastUser)) {
      const title = clip(replyText.replace(/^["'#\s]+|["'\s]+$/g, "").split("\n")[0] ?? "", MAX_TITLE);
      if (title) {
        await db.update(aiChatSessions).set({ title }).where(eq(aiChatSessions.id, row.id));
        if (row.jobId) {
          const { jobs } = await import("../../db/schema/jobs");
          await db.update(jobs).set({ title }).where(eq(jobs.id, row.jobId));
        }
      }
      return;
    }

    // A new prompt is a user turn the thread has not seen. After opencode
    // compacts a session the count drops; then compare with the last stored one.
    let newPrompt = false;
    if (lastUser && turns.length > seen) {
      newPrompt = true;
    } else if (lastUser && turns.length < seen) {
      const [prev] = await db
        .select({ content: aiChatMessages.content })
        .from(aiChatMessages)
        .where(and(eq(aiChatMessages.sessionId, row.id), eq(aiChatMessages.role, "user")))
        .orderBy(desc(aiChatMessages.createdAt))
        .limit(1);
      newPrompt = prev?.content !== clip(lastUser, MAX_CONTENT);
    }

    if (newPrompt) {
      await db.insert(aiChatMessages).values({ sessionId: row.id, role: "user", content: clip(lastUser, MAX_CONTENT) });
      if (row.jobId && seen === 0) {
        const { jobs } = await import("../../db/schema/jobs");
        await db.update(jobs).set({ objective: clip(lastUser, 2_000) }).where(eq(jobs.id, row.jobId));
      }
    }

    const tools = [...new Set(input.reply.toolNames)];
    const content = [replyText, tools.length ? `_Used tools: ${tools.join(", ")}_` : ""].filter(Boolean).join("\n\n");
    await db.insert(aiChatMessages).values({
      sessionId: row.id,
      role: "assistant",
      content: clip(content || "_(no text reply)_", MAX_CONTENT),
      model: input.model,
      provider: input.provider,
      tokensIn: input.inputTokens,
      tokensOut: input.outputTokens,
      costMicro: input.costMicro,
      latencyMs: input.latencyMs,
    });

    const now = new Date();
    await db
      .update(aiChatSessions)
      .set({
        lastMessageAt: now,
        updatedAt: now,
        defaultModel: input.model,
        context: { ...context, gateway: { ...(context.gateway ?? {}), userTurns: turns.length } },
        // Until opencode's title call lands, name the thread after its first prompt.
        ...(newPrompt && (row.title === PLACEHOLDER_TITLE || row.title === "Subagent session")
          ? { title: clip(lastUser.split("\n")[0] ?? lastUser, MAX_TITLE) }
          : {}),
      })
      .where(eq(aiChatSessions.id, row.id));
  } catch (err) {
    logger.warn({ err }, "terminal turn could not be recorded");
  }
}
