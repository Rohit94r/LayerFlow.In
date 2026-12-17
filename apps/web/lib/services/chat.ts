import { z } from "zod";
import type { ChatEvent } from "@layerflow/contracts";
import {
  archiveChatSessionResponseSchema,
  chatKeysHealthResponseSchema,
  chatSessionSchema,
  createChatSessionRequestSchema,
  getChatSessionResponseSchema,
  idSchema,
  switchChatModelResponseSchema,
  type ArchiveChatSessionResponse,
  type ChatKeysHealthResponse,
  type CreateChatSessionRequest,
  type SwitchChatModelResponse,
} from "@layerflow/contracts";
import { apiFetch, ApiClientError, getServerCookieHeader } from "@/lib/api/client";
import { getApiBaseUrl } from "@/lib/api/config";

/**
 * Chat sessions as the web reads them.
 *
 * The CTX stream adds `projectId` to sessions (and CLI-synced sessions to the
 * same table). Until the shared contract carries those, the web extends it
 * here: `projectId` is read when present, and a `source` value this build
 * does not know (e.g. "cli") reads as "new" instead of failing the whole
 * parse — which would bounce the user out of a chat they opened from a
 * project page.
 */
export const chatSessionWithProjectSchema = chatSessionSchema.extend({
  projectId: idSchema.nullish(),
  source: chatSessionSchema.shape.source.catch("new"),
});
export type ChatSession = z.infer<typeof chatSessionWithProjectSchema>;

const createChatSessionResponseSchema = z.object({ session: chatSessionWithProjectSchema });
const listChatSessionsResponseSchema = z.object({ sessions: z.array(chatSessionWithProjectSchema) });
const getChatSessionResponseWithProjectSchema = getChatSessionResponseSchema.extend({
  session: chatSessionWithProjectSchema,
});
type ListChatSessionsResponse = z.infer<typeof listChatSessionsResponseSchema>;
type CreateChatSessionResponse = z.infer<typeof createChatSessionResponseSchema>;
type GetChatSessionResponse = z.infer<typeof getChatSessionResponseWithProjectSchema>;

export type CreateChatSessionInput = CreateChatSessionRequest & { projectId?: string };

/**
 * Multi-AI chat workspace — frontend service.
 * Answers stream over SSE; the rest are normal JSON calls through apiFetch.
 */
export const chatService = {
  list: async (opts: { q?: string; limit?: number; offset?: number; origin?: "web" | "cli" } = {}) =>
    apiFetch<ListChatSessionsResponse>(
      "/api/chat",
      { query: { q: opts.q, limit: opts.limit, offset: opts.offset, origin: opts.origin } },
      listChatSessionsResponseSchema,
    ),

  /** Server-component variant — forwards the session cookie (same-origin API). */
  listServer: async (opts: { limit?: number; origin?: "web" | "cli" } = {}): Promise<ListChatSessionsResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListChatSessionsResponse>(
      "/api/chat",
      { query: { limit: opts.limit, origin: opts.origin }, ...(headers.Cookie ? { headers } : {}) },
      listChatSessionsResponseSchema,
    );
  },

  /**
   * Start a chat. With a project, POST /api/chat/sessions (V1 route map) so
   * the thread carries the project's context; if that route is not mounted
   * on this server yet, fall back to POST /api/chat so chatting still works.
   */
  create: async ({ projectId, ...rest }: CreateChatSessionInput): Promise<CreateChatSessionResponse> => {
    const body = createChatSessionRequestSchema.parse(rest);
    if (!projectId) {
      return apiFetch("/api/chat", { method: "POST", body }, createChatSessionResponseSchema);
    }
    try {
      return await apiFetch(
        "/api/chat/sessions",
        { method: "POST", body: { ...body, projectId } },
        createChatSessionResponseSchema,
      );
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 404 || err.status === 405)) {
        return apiFetch("/api/chat", { method: "POST", body: { ...body, projectId } }, createChatSessionResponseSchema);
      }
      throw err;
    }
  },

  get: async (id: string) =>
    apiFetch<GetChatSessionResponse>(`/api/chat/${id}`, {}, getChatSessionResponseWithProjectSchema),

  switchModel: async (id: string, model: string) =>
    apiFetch<SwitchChatModelResponse>(
      `/api/chat/${id}/switch`,
      { method: "POST", body: { model } },
      switchChatModelResponseSchema,
    ),

  setAutoSwitch: async (id: string, autoSwitch: boolean) =>
    apiFetch<SwitchChatModelResponse>(
      `/api/chat/${id}/auto-switch`,
      { method: "PATCH", body: { autoSwitch } },
      switchChatModelResponseSchema,
    ),

  archive: async (id: string) =>
    apiFetch<ArchiveChatSessionResponse>(
      `/api/chat/${id}`,
      { method: "DELETE" },
      archiveChatSessionResponseSchema,
    ),

  keysHealth: async () =>
    apiFetch<ChatKeysHealthResponse>(
      "/api/chat/keys-health",
      {},
      chatKeysHealthResponseSchema,
    ),
};

/**
 * How a reply stream ended:
 *   done  — the server sent its final `done` frame (the reply is saved)
 *   error — the server sent an `error` frame
 *   eof   — the connection closed without either (proxy timeout, deploy,
 *           dropped network); whatever text arrived is all there is
 */
export type ChatStreamEnd = "done" | "error" | "eof";

/**
 * Send a message and consume the SSE stream.
 *
 * Non-2xx answers throw ApiClientError (status + code, so the caller can tell
 * a spend cap (402) from a suspended account or paused AI (403)). An abort
 * through `signal` throws the fetch AbortError. Otherwise it resolves with how
 * the stream ended — never silently, so a reply cut off mid-way is not left
 * looking like it is still being typed.
 */
export async function streamChatMessage(input: {
  sessionId: string;
  content: string;
  model?: string;
  autoSwitch?: boolean;
  /** "plan": ask for a structured plan that can become a task. */
  mode?: "chat" | "plan";
  signal?: AbortSignal;
  onEvent: (event: ChatEvent) => void;
}): Promise<ChatStreamEnd> {
  const { sessionId, content, model, autoSwitch, mode, signal, onEvent } = input;

  const res = await fetch(`${getApiBaseUrl()}/api/chat/${sessionId}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ content, model, autoSwitch, ...(mode === "plan" ? { mode } : {}) }),
    credentials: "include",
    signal,
  });

  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = res.statusText || `Request failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: { code?: string; message?: string } | string; message?: string };
      if (typeof json.error === "string") code = json.error;
      else if (json.error?.code) code = json.error.code;
      if (typeof json.error === "object" && json.error?.message) message = json.error.message;
      else if (json.message) message = json.message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiClientError(res.status, code, message);
  }

  if (!res.body) {
    throw new ApiClientError(0, "no_stream", "No response stream from the server");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let end: ChatStreamEnd | null = null;

  /** Handle one SSE frame; returns true once the stream is finished. */
  const handleFrame = (frame: string): boolean => {
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === "[DONE]") {
        end ??= "eof";
        return true;
      }
      let event: ChatEvent;
      try {
        event = JSON.parse(data) as ChatEvent;
      } catch {
        continue; // malformed frame
      }
      if (event.type === "done") end = "done";
      else if (event.type === "error") end ??= "error";
      onEvent(event);
    }
    return false;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      if (handleFrame(frame)) return end ?? "eof";
    }
  }
  // A last frame the server flushed without the blank line after it.
  buffer += decoder.decode();
  if (buffer.trim()) handleFrame(buffer);
  return end ?? "eof";
}
