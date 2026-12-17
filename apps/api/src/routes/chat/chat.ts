import { Hono, type Context } from "hono";
import {
  createChatSessionRequestSchema,
  listChatSessionsQuerySchema,
  sendChatMessageRequestSchema,
  switchChatModelRequestSchema,
  setChatAutoSwitchRequestSchema,
  renameChatSessionRequestSchema,
  type ArchiveChatSessionResponse,
  type ChatEvent,
  type ChatKeysHealthResponse,
  type CreateChatSessionResponse,
  type GetChatSessionResponse,
  type ListChatSessionsResponse,
  type RenameChatSessionResponse,
  type SwitchChatModelResponse,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { logger } from "../../config/logger";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { rateLimit } from "../../middleware/rate-limit";
import { chatKeyHealthSnapshot } from "../../services/chat/health";
import { requireSessionOrApiKey } from "../../services/context/auth";
import { findWorkspaceProject } from "../../services/workspace/projects";
import { recordActivity } from "../../services/workspace/activity";
import { runChatMessage, type ChatRunEvent } from "../../services/chat/router";
import {
  archiveChatSession,
  createChatSession,
  getChatSession,
  importRescueToChatSession,
  listChatSessions,
  refreshSessionProjectContext,
  renameChatSession,
  sessionExtrasFor,
  setChatSessionAutoSwitch,
  setChatSessionModel,
  toSessionDto,
} from "../../services/chat/store";
import type { AppEnv } from "../../types";

export const chatRouter = new Hono<AppEnv>();
// Reads accept a session or an `lf_live_` key (the CLI and the project page
// list/open chats); everything that writes or spends stays session-only.
chatRouter.use((c, next) =>
  c.req.method === "GET" ? requireSessionOrApiKey(c, next) : requireAuth(c, next),
);

// Spend-generating endpoint: 30 streaming messages/min per user.
chatRouter.use("/:id/messages", rateLimit({ requestsPerMinute: 30, scope: "chat-messages", keyFn: (c) => String(c.get("userId")) }));

// POST /api/chat (alias POST /api/chat/sessions) — new session, optionally
// attached to a project or imported from a rescue report.
async function createSession(c: Context<AppEnv>) {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const body = createChatSessionRequestSchema.parse(await c.req.json());

  if (body.projectId) {
    // A rescue import may land in a project chat: the rescue summary and the
    // project block are separate context blocks (services/chat/context.ts).
    if (!(await findWorkspaceProject(workspaceId, body.projectId))) {
      throw new AppError(404, "not_found", "Project not found");
    }
  }

  if (body.rescueReportId) {
    const imported = await importRescueToChatSession({
      workspaceId,
      userId,
      rescueReportId: body.rescueReportId,
      title: body.summary ? body.summary.slice(0, 60) : undefined,
      projectId: body.projectId ?? null,
    });
    if (!imported) throw new AppError(404, "not_found", "Rescue report not found");
    await recordChatActivity(workspaceId, userId, imported.session, "rescue");
    const extras = await sessionExtrasFor(workspaceId, imported.session.id);
    const response: CreateChatSessionResponse = {
      session: toSessionDto(imported.session, extras),
    };
    return c.json(response, 201);
  }

  const session = await createChatSession({
    workspaceId,
    userId,
    title: body.title || "New chat",
    source: "new",
    defaultModel: body.defaultModel,
    autoSwitch: body.autoSwitch,
    projectId: body.projectId,
  });
  await recordChatActivity(workspaceId, userId, session, "new");
  const extras = await sessionExtrasFor(workspaceId, session.id);
  const response: CreateChatSessionResponse = {
    session: toSessionDto(session, extras),
  };
  return c.json(response, 201);
}

/** Every chat lands on the workspace Activity feed (and its project's, when it has one). */
async function recordChatActivity(
  workspaceId: string,
  userId: string,
  session: { id: string; title: string; projectId: string | null },
  kind: "new" | "rescue",
): Promise<void> {
  await recordActivity({
    workspaceId,
    userId: userId || undefined,
    projectId: session.projectId,
    type: kind === "rescue" ? "chat.imported" : "chat.created",
    title: kind === "rescue" ? `Imported a rescued chat "${session.title}"` : "Started a chat",
    meta: { projectId: session.projectId, chatSessionId: session.id },
  });
}

// GET /api/chat (alias GET /api/chat/sessions) — ?projectId= lists one
// project's chats, web and CLI.
async function listSessions(c: Context<AppEnv>) {
  const workspaceId = c.get("workspaceId");
  const query = listChatSessionsQuerySchema.parse(c.req.query());
  // A project-bound key only ever sees its own project's chats.
  const boundProject = c.get("apiKeyProjectId") ?? null;
  if (boundProject && query.projectId && query.projectId !== boundProject) {
    const empty: ListChatSessionsResponse = { sessions: [] };
    return c.json(empty);
  }
  const sessions = await listChatSessions(workspaceId, {
    limit: query.limit,
    offset: query.offset,
    q: query.q,
    projectId: boundProject ?? query.projectId,
    origin: query.origin,
  });
  const response: ListChatSessionsResponse = { sessions };
  return c.json(response);
}

// GET /api/chat/:id (alias GET /api/chat/sessions/:id) — works for CLI chats too.
async function getSession(c: Context<AppEnv>) {
  const workspaceId = c.get("workspaceId");
  const result = await getChatSession(workspaceId, c.req.param("id")!);
  const boundProject = c.get("apiKeyProjectId") ?? null;
  if (!result || (boundProject && result.session.projectId !== boundProject)) {
    throw new AppError(404, "not_found", "Chat session not found");
  }
  const response: GetChatSessionResponse = result;
  return c.json(response);
}

// The /sessions aliases are registered before "/:id" so "sessions" is literal.
chatRouter.post("/", createSession);
chatRouter.post("/sessions", createSession);
chatRouter.get("/", listSessions);
chatRouter.get("/sessions", listSessions);
chatRouter.get("/sessions/:id", getSession);

// GET /api/chat/keys-health — status dots for the model picker
chatRouter.get("/keys-health", async (c) => {
  const providers = await chatKeyHealthSnapshot(c.get("workspaceId"));
  const response: ChatKeysHealthResponse = { providers };
  return c.json(response);
});

// POST /api/chat/:id/switch — change the default model ("auto" = let the router pick)
chatRouter.post("/:id/switch", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { model } = switchChatModelRequestSchema.parse(await c.req.json());
  const next = model === "auto" ? null : model;
  const row = await setChatSessionModel(workspaceId, c.req.param("id"), next);
  if (!row) throw new AppError(404, "not_found", "Chat session not found");
  const extras = await sessionExtrasFor(workspaceId, row.id);
  const response: SwitchChatModelResponse = { session: toSessionDto(row, extras) };
  return c.json(response);
});

// PATCH /api/chat/:id/auto-switch
chatRouter.patch("/:id/auto-switch", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { autoSwitch } = setChatAutoSwitchRequestSchema.parse(await c.req.json());
  const row = await setChatSessionAutoSwitch(workspaceId, c.req.param("id"), autoSwitch);
  if (!row) throw new AppError(404, "not_found", "Chat session not found");
  const extras = await sessionExtrasFor(workspaceId, row.id);
  const response: SwitchChatModelResponse = { session: toSessionDto(row, extras) };
  return c.json(response);
});

// PATCH /api/chat/:id — rename the conversation title
chatRouter.patch("/:id", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { title } = renameChatSessionRequestSchema.parse(await c.req.json());
  const row = await renameChatSession(workspaceId, c.req.param("id"), title);
  if (!row) throw new AppError(404, "not_found", "Chat session not found");
  const extras = await sessionExtrasFor(workspaceId, row.id);
  const response: RenameChatSessionResponse = { session: toSessionDto(row, extras) };
  return c.json(response);
});

chatRouter.get("/:id", getSession);

// DELETE /api/chat/:id
chatRouter.delete("/:id", async (c) => {
  await archiveChatSession(c.get("workspaceId"), c.req.param("id"));
  const response: ArchiveChatSessionResponse = {
    id: c.req.param("id"),
    archived: true,
  };
  return c.json(response);
});

// POST /api/chat/:id/messages — streamed SSE reply
chatRouter.post("/:id/messages", async (c) => {
  const workspaceId = c.get("workspaceId");
  const sessionId = c.req.param("id");
  const body = sendChatMessageRequestSchema.parse(await c.req.json());

  const session = await db.query.aiChatSessions.findFirst({
    where: (s, { and, eq }) => and(eq(s.id, sessionId), eq(s.workspaceId, workspaceId)),
  });
  if (!session || session.status !== "active") {
    throw new AppError(404, "not_found", "Chat session not found");
  }
  // CLI chats are a one-way mirror of `lf` sessions (tool turns included):
  // replies sent here would never reach the terminal, so they are read-only.
  if (session.origin === "cli") {
    throw new AppError(409, "cli_session_read_only", "This conversation lives in the lf CLI; continue it there");
  }
  // V1 shared context: the project's brief/memory/results ride along as a
  // system message. Best-effort — a context failure must not block the chat.
  await refreshSessionProjectContext(session).catch((err) =>
    logger.warn({ err, sessionId }, "project context refresh failed"),
  );

  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
  const sse = new ReadableStream({
    async start(controller) {
      let closed = false;
      const emit = (obj: ChatEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      // Send initial connect frame immediately so proxies flush response headers
      // and the client connection transitions to active without buffering delay.
      try {
        controller.enqueue(encoder.encode(": connect\n\n"));
      } catch {
        /* client disconnected immediately */
      }

      // Keep-alive heartbeat so proxies never kill the connection while the
      // context window is being built (the first byte may take seconds).
      const heartbeat = setInterval(() => {
        if (signal.aborted) {
          clearInterval(heartbeat);
          safeClose();
          return;
        }
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          clearInterval(heartbeat);
          closed = true;
        }
      }, 15_000);

      const onAbort = () => {
        clearInterval(heartbeat);
        safeClose();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        await runChatMessage({
          workspaceId,
          sessionId,
          content: body.content,
          userModel: body.model,
          autoSwitch: body.autoSwitch ?? session.autoSwitch,
          mode: body.mode,
          signal,
          userId: c.get("userId"),
          onEvent: (e: ChatRunEvent) => {
            const event = toSseEvent(e);
            if (event) emit(event);
          },
        }).catch((err) => {
          const code = err instanceof AppError ? err.code : "internal_error";
          const message = err instanceof Error ? err.message : "Chat failed";
          emit({ type: "error", code, message });
        });

        try {
          controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
        } catch {
          /* client gone */
        }
      } finally {
        clearInterval(heartbeat);
        signal.removeEventListener("abort", onAbort);
        safeClose();
      }
    },
  });

  return new Response(sse, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

/** Map the router's events to the public SSE contract. */
function toSseEvent(e: ChatRunEvent): ChatEvent | null {
  switch (e.type) {
    case "start":
      return {
        type: "start",
        messageId: e.messageId!,
        model: e.model!,
        provider: e.provider!,
        keyHint: e.keyHint ?? null,
      };
    case "delta":
      return { type: "delta", text: e.text ?? "" };
    case "switched":
      return {
        type: "switched",
        fromModel: e.fromModel!,
        toModel: e.toModel!,
        reason: e.reason ?? "",
      };
    case "done":
      return e.reply ? { type: "done", message: e.reply } : null;
    case "error":
      return { type: "error", code: e.code ?? "internal_error", message: e.message ?? "Chat failed" };
    default:
      return null;
  }
}