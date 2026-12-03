"use client";

import { startTransition, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import type {
  ChatEvent,
  ChatKeyHealth,
  ChatMessageRecord,
  ImprovePromptResponse,
} from "@layerflow/contracts";
import {
  Archive,
  ClipboardPaste,
  LifeBuoy,
  History,
  Loader2,
  MoreHorizontal,
  Sparkles,
  Trash2,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Modal } from "@/components/ui/modal";
import { formatMoney } from "@/lib/data/providers";
import { chatService, streamChatMessage, type ChatSession } from "@/lib/services/chat";
import { ApiClientError } from "@/lib/api/client";
import { improveService } from "@/lib/services/improve";
import { memoryService } from "@/lib/services/memory";
import { rescueService } from "@/lib/services/rescue";
import { cn } from "@/lib/utils";
import { Composer } from "./composer";
import { ImprovePanel } from "./improve-panel";
import { MessageBubble, TypingIndicator, type UiMessage } from "./message-bubble";
import { ModelPicker } from "./model-picker";
import { PICKER_MODELS, hasAnyUsableProvider } from "./chat-models";
import { RescueDialog } from "./rescue-dialog";
import { ChatAccessNotice } from "./access-notice";
import { chatBlockFor, type ChatBlock } from "./chat-errors";
import { ChatProjectChip, ChatProjectSelect, useChatProject } from "./project-select";
import { Landing } from "./landing";
import { SessionList, SessionRailHeader } from "./session-list";
import { sessionDisplayTitle } from "./session-grouping";
import { CHAT_STARTERS } from "./starters";

/**
 * Height available to this page.
 *
 * The shell above it is a `h-14` topbar plus `<main>` padding — `py-6` on a
 * phone and `md:py-7` from md up. One flat `100dvh - 7rem` was therefore 8px too
 * tall below md, and because `<main>` already scrolls, the overflow showed up as
 * a second scrollbar on a page that has no reason to scroll at all.
 */
const SESSION_HEIGHT = "h-[calc(100dvh-6.5rem)] md:h-[calc(100dvh-7rem)]";

/** The `lg` breakpoint, where the chat rail stops being a drawer. */
const RAIL_STATIC_QUERY = "(min-width: 1024px)";

/**
 * Whether the rail is pinned as a column rather than a drawer.
 *
 * SSR-safe in the same shape as the shell's sidebar: server and first hydration
 * render assume wide (so the rail is never briefly inert on a desktop), then it
 * flips from `matchMedia`. Needed in JS because `inert` is a real attribute, not
 * a style — CSS can move the drawer off-screen but cannot take it out of the tab
 * order, which is how it used to be reachable behind a closed panel.
 */
function useRailIsStatic(): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const mql = window.matchMedia(RAIL_STATIC_QUERY);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(RAIL_STATIC_QUERY).matches,
    () => true,
  );
}

function toUi(m: ChatMessageRecord): UiMessage {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    model: m.model,
    provider: m.provider,
    keyHint: m.keyHint,
    cost: m.cost,
    createdAt: Date.parse(m.createdAt),
    error: m.errorMessage,
    switchedFrom: m.switchedFrom,
  };
}

export function ChatClient() {
  const params = useParams();
  const router = useRouter();
  const sessionId = typeof params?.id === "string" ? params.id : undefined;

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [health, setHealth] = useState<ChatKeyHealth[]>([]);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [active, setActive] = useState<ChatSession | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [rescueOpen, setRescueOpen] = useState(false);
  const [busy, setBusy] = useState<"rescue" | "new" | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [improveOpen, setImproveOpen] = useState(false);
  const [improveBusy, setImproveBusy] = useState(false);
  const [improveError, setImproveError] = useState<string | null>(null);
  const [improveResult, setImproveResult] = useState<ImprovePromptResponse | null>(null);

  const [saveBusy, setSaveBusy] = useState(false);
  const [lastReply, setLastReply] = useState<{ userText: string; text: string } | null>(null);

  // Onboarding + limit surfaces.
  const [noKeysDismissed, setNoKeysDismissed] = useState(false);
  /** `?welcome=1` from onboarding step 2: point at step 3 (connect the CLI). */
  const searchParams = useSearchParams();
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  /** A refused request the user can act on: spend cap, suspension, paused AI. */
  const [block, setBlock] = useState<ChatBlock | null>(null);
  /** The project new chats are created in (POST /api/chat/sessions). */
  const { projects, projectId: newChatProjectId, setProjectId: setNewChatProjectId } = useChatProject();

  // The sessions rail used to be `hidden lg:flex` — no drawer, no toggle, so
  // on a phone there was no way to reach a previous chat at all. The whole
  // point of this screen is picking a thread back up away from a desk.
  const [railOpen, setRailOpen] = useState(false);
  const railIsStatic = useRailIsStatic();
  /** A closed drawer — off-screen, and about to be taken out of the tab order. */
  const railHidden = !railIsStatic && !railOpen;

  const [stream, setStream] = useState<{
    placeholderId: string;
    content: string;
    model?: string;
    provider?: string;
  } | null>(null);
  const contentRef = useRef("");
  const streamAbortRef = useRef<AbortController | null>(null);
  /** Set by the Stop button so its abort keeps the partial reply. */
  const userStoppedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const wasStreamingRef = useRef(false);
  /**
   * A prompt chosen on the landing screen, carried across the session create +
   * route change so it lands in the composer of the new thread. A ref rather
   * than state because the value must survive the navigation without being
   * rendered anywhere in between.
   */
  const pendingPromptRef = useRef<string | null>(null);

  const streaming = stream !== null;
  const currentModel = active?.defaultModel ?? null;
  const autoSwitch = active?.autoSwitch ?? true;

  const refreshSessions = useCallback(async () => {
    try {
      const res = await chatService.list({ limit: 50 });
      setSessions(res.sessions);
    } catch {
      /* keep the stale list */
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    void (async () => {
      try {
        const res = await chatService.list({ limit: 50 });
        if (!ignore) setSessions(res.sessions);
      } catch {
        /* keep stale list */
      }
      try {
        const healthRes = await chatService.keysHealth();
        if (!ignore) setHealth(healthRes.providers);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      ignore = true;
    };
  }, []);

  // Load the active session whenever the route id changes.
  useEffect(() => {
    if (!sessionId) {
      startTransition(() => {
        setActive(null);
        setMessages([]);
        setLoading(false);
      });
      return;
    }
    let cancelled = false;
    startTransition(() => {
      setLoading(true);
    });
    chatService
      .get(sessionId)
      .then((res) => {
        if (cancelled) return;
        setActive(res.session);
        setMessages(res.messages.map(toUi));
        // A starter chosen on the landing screen arrives here as a filled
        // composer, not an auto-sent message — the user picked a direction, not
        // a finished question, and should get to edit it before it costs money.
        if (pendingPromptRef.current) {
          setDraft(pendingPromptRef.current);
          pendingPromptRef.current = null;
        }
        const lastUser = [...res.messages].reverse().find((m) => m.role === "user");
        const lastAssistant = [...res.messages].reverse().find((m) => m.role === "assistant");
        setLastReply(
          lastUser && lastAssistant
            ? { userText: lastUser.content, text: lastAssistant.content }
            : null,
        );
      })
      .catch(() => {
        if (!cancelled) router.push("/chat");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, router]);

  // Auto-scroll on new content (skip when the user has scrolled up).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: messages.length > 4 && stream ? "smooth" : "auto" });
    }
  }, [messages, stream]);

  // When a stream finishes, the TypingIndicator unmounts and the final message
  // bubble re-renders, which shifts scrollHeight and can leave the viewport a
  // few pixels short. Force the bottom sentinel into view after the paint so
  // the latest answer is always fully visible.
  useEffect(() => {
    if (wasStreamingRef.current && !stream) {
      const el = bottomRef.current;
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "end" });
      }
    }
    wasStreamingRef.current = Boolean(stream);
  }, [stream]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const openSession = useCallback(
    (id: string) => {
      if (streaming) return;
      router.push(`/chat/${id}`);
    },
    [router, streaming],
  );

  async function newSession() {
    if (busy) return;
    setBusy("new");
    try {
      const created = await chatService.create(newChatProjectId ? { projectId: newChatProjectId } : {});
      streamAbortRef.current?.abort();
      router.push(`/chat/${created.session.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      const friendly =
        /fetch|network|ECONNREFUSED|Failed to fetch/i.test(msg)
          ? "Cannot reach the API server. Make sure the backend is running (npm run dev)."
          : msg || "Could not create the chat. Please try again.";
      setToast(friendly);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Start a chat from a prompt chosen on the landing screen.
   *
   * Same create-then-route as `newSession`, but the text is carried through so
   * the new thread opens with a filled composer. Filling rather than sending is
   * deliberate: the suggestion is a direction, and the user should get to shape
   * it before it costs anything.
   */
  async function startWithPrompt(prompt: string) {
    if (busy) return;
    setBusy("new");
    try {
      const created = await chatService.create(newChatProjectId ? { projectId: newChatProjectId } : {});
      pendingPromptRef.current = prompt;
      streamAbortRef.current?.abort();
      router.push(`/chat/${created.session.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      setToast(
        /fetch|network|ECONNREFUSED|Failed to fetch/i.test(msg)
          ? "Cannot reach the API server. Make sure the backend is running."
          : msg || "Could not create the chat. Please try again.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function importRescue() {
    if (busy) return;
    setBusy("rescue");
    try {
      const reports = await rescueService.listRescueReports();
      if (reports.length === 0) {
        setToast("No finished rescue report yet — rescue a chat right here to get one.");
        setRescueOpen(true);
        return;
      }
      const latest = reports[0];
      const created = await chatService.create({
        rescueReportId: latest.id,
        summary: latest.summary,
      });
      streamAbortRef.current?.abort();
      router.push(`/chat/${created.session.id}`);
      setToast("Rescue imported — continue your conversation from here.");
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not import the rescue.");
    } finally {
      setBusy(null);
    }
  }

  async function chooseModel(model: string) {
    if (!sessionId) return;
    // Reset the live stream before switching: abort the current provider call,
    // drop the temporary assistant draft, and clear cached stream state so the
    // next send goes to the NEW model with a clean provider session.
    if (streaming) {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      contentRef.current = "";
      setStream(null);
      setMessages((prev) => prev.filter((m) => m.id !== stream?.placeholderId));
    }
    try {
      const res = await chatService.switchModel(sessionId, model);
      setActive(res.session);
      void refreshSessions();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not switch the model.");
    }
  }

  async function toggleAuto(v: boolean) {
    if (!sessionId) return;
    try {
      const res = await chatService.setAutoSwitch(sessionId, v);
      setActive(res.session);
    } catch {
      /* keep the current toggle */
    }
  }

  /**
   * Archive a chat from the list.
   *
   * Removing a thread used to mean opening it and finding the trash icon in
   * its header, which is a strange amount of ceremony for "get this out of my
   * way". Archiving rather than deleting is deliberate — it is recoverable,
   * so a mis-click is not a lost conversation.
   *
   * The row disappears locally on failure to avoid a flash-back, and is put
   * back if the call did not actually succeed.
   */
  async function archiveSession(session: ChatSession) {
    const previous = sessions;
    setSessions((prev) => prev.filter((s) => s.id !== session.id));
    try {
      await chatService.archive(session.id);
    } catch {
      setSessions(previous);
    }
    if (session.id === sessionId) router.push("/chat");
    void refreshSessions();
  }

  async function deleteSession() {
    if (!sessionId) return;
    try {
      await chatService.archive(sessionId);
    } catch {
      /* ignore */
    }
    setConfirmDelete(false);
    router.push("/chat");
    void refreshSessions();
  }

  async function runImprove() {
    const text = draft.trim();
    if (text.length < 10 || improveBusy) return;
    setImproveBusy(true);
    setImproveError(null);
    setImproveOpen(true);
    setImproveResult(null);
    try {
      const res = await improveService.improve({ content: text, sessionId });
      setImproveResult(res);
    } catch (err) {
      const message = /key/i.test(err instanceof Error ? err.message : "")
        ? "No usable API key yet — add one for any supported provider to use Improve."
        : err instanceof Error
          ? err.message
          : "Could not improve the prompt.";
      setImproveError(message);
    } finally {
      setImproveBusy(false);
    }
  }

  function useImprovedPrompt(prompt: string) {
    setDraft(prompt);
    setImproveOpen(false);
    setImproveResult(null);
  }

  async function saveMemory() {
    if (!lastReply || saveBusy || streaming) return;
    setSaveBusy(true);
    try {
      await memoryService.create({
        title: lastReply.userText.slice(0, 48),
        body: lastReply.text,
        sourceType: "session",
        sourceId: sessionId,
      });
      setToast("Saved to memory — find it under Learnings.");
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not save to memory.");
    } finally {
      setSaveBusy(false);
    }
  }

  async function runImprovedPrompt(prompt: string) {
    setDraft(prompt);
    setImproveOpen(false);
    setImproveResult(null);
    if (sessionId && active) await sendMessage(prompt);
  }

  /** Stop button: abort the stream and keep whatever text already arrived. */
  function stopStreaming() {
    if (!streaming) return;
    userStoppedRef.current = true;
    streamAbortRef.current?.abort();
  }

  async function sendMessage(override?: string) {
    if (!sessionId || !active) return;
    const text = (override ?? draft).trim();
    if (!text || streaming) return;

    const uiUser: UiMessage = {
      id: `local-user-${Date.now()}`,
      role: "user",
      content: text,
      createdAt: Date.now(),
    };
    const placeholderId = `local-ai-${Date.now()}`;
    const uiPlaceholder: UiMessage = {
      id: placeholderId,
      role: "assistant",
      content: "",
      streaming: true,
      createdAt: Date.now(),
    };

    setDraft("");
    setBlock(null);
    setMessages((prev) => [...prev.filter((m) => m.id !== placeholderId), uiUser, uiPlaceholder]);
    setStream({ placeholderId, content: "" });
    contentRef.current = "";
    nearBottomRef.current = true;
    userStoppedRef.current = false;

    const controller = new AbortController();
    streamAbortRef.current = controller;

    let switchedFrom: UiMessage["switchedFrom"] | null = null;
    let started: { model: string; provider: string } | null = null;
    let settled = false;

    /**
     * End the turn without a saved reply. Text that already streamed is kept
     * (an error or a Stop must never wipe what the user could read a moment
     * ago); with no text and no error, the empty draft is simply removed.
     */
    const settle = ({ error, note }: { error?: string; note?: string }) => {
      if (settled) return;
      settled = true;
      const partial = contentRef.current;
      setMessages((prev) => {
        const rest = prev.filter((m) => m.id !== placeholderId);
        if (!partial && !error) return rest;
        return [
          ...rest,
          {
            id: placeholderId,
            role: "assistant" as const,
            content: partial,
            model: started?.model,
            provider: started?.provider,
            error: error ?? null,
            note: note ?? null,
            streaming: false,
            createdAt: Date.now(),
            switchedFrom: switchedFrom ?? undefined,
          },
        ];
      });
      if (partial) setLastReply({ userText: text, text: partial });
      setStream(null);
    };

    const applyDelta = (delta: string) => {
      contentRef.current += delta;
      setStream((s) =>
        s && s.placeholderId === placeholderId ? { ...s, content: contentRef.current } : s,
      );
    };

    const onEvent = (event: ChatEvent) => {
      switch (event.type) {
        case "start":
          started = { model: event.model, provider: event.provider };
          setStream((s) =>
            s && s.placeholderId === placeholderId
              ? { ...s, model: event.model, provider: event.provider }
              : s,
          );
          break;
        case "delta":
          applyDelta(event.text);
          break;
        case "switched":
          switchedFrom = {
            fromModel: event.fromModel,
            toModel: event.toModel,
            reason: event.reason,
          };
          break;
        case "done": {
          settled = true;
          const done = toUi(event.message);
          setLastReply({ userText: text, text: event.message.content });
          setMessages((prev) => [
            ...prev.filter((m) => m.id !== placeholderId),
            { ...done, switchedFrom: switchedFrom ?? done.switchedFrom },
          ]);
          if (switchedFrom) {
            setMessages((prev) =>
              prev.concat({
                id: `sys-${Date.now()}`,
                role: "system" as const,
                content: "",
                switchedFrom,
                createdAt: Date.now(),
              }),
            );
          }
          setStream(null);
          break;
        }
        case "error": {
          const refused = chatBlockFor(0, event.code, event.message);
          if (refused) setBlock(refused);
          settle({ error: refused?.message ?? event.message });
          break;
        }
      }
    };

    try {
      const end = await streamChatMessage({
        sessionId,
        content: text,
        model: active.defaultModel ?? undefined,
        autoSwitch,
        signal: controller.signal,
        onEvent,
      });
      if (end === "eof") {
        // The connection closed with no final frame (proxy timeout, deploy,
        // dropped network). Keep the text and say so instead of leaving a
        // reply that looks like it is still being written.
        settle(
          contentRef.current
            ? { note: "The connection closed before this reply finished." }
            : { error: "The reply did not arrive. Send it again." },
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        if (userStoppedRef.current) {
          settle({ note: "Stopped." });
        } else {
          // Model switch or navigation: chooseModel already dropped the draft.
          settled = true;
          setStream(null);
        }
        return;
      }
      const msg = err instanceof Error ? err.message : "";
      const status = err instanceof ApiClientError ? err.status : 0;
      const code = err instanceof ApiClientError ? err.code : "";
      const refused = chatBlockFor(status, code, msg);
      if (refused) setBlock(refused);
      const friendlyMsg = refused
        ? refused.message
        : /fetch|network|ECONNREFUSED|Failed to fetch/i.test(msg)
          ? "Cannot reach the API server. Check your connection and try again."
          : msg || "Could not reach the chat server.";
      settle({ error: friendlyMsg });
    } finally {
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      userStoppedRef.current = false;
      setStream((s) => (s && s.placeholderId === placeholderId ? null : s));
      void refreshSessions();
    }
  }

  return (
    <div className={cn("flex overflow-hidden", SESSION_HEIGHT)}>
      {/* Sessions rail.

          A fixed column on wide screens, a drawer below lg. It used to carry
          `hidden lg:flex`, which is not "responsive" so much as "absent on
          phones" — and this is precisely the screen you open on a phone to
          pick up a thread you started on a laptop. */}
      <>
        {railOpen ? (
          <button
            type="button"
            aria-label="Close chats"
            onClick={() => setRailOpen(false)}
            className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          />
        ) : null}

        <aside
          // Named so it is not just "the first aside on the page" — the
          // dashboard shell has one too, which made this column unreachable to
          // assistive tech (and to every test that tried to scope to it).
          aria-label="Chat history"
          // Off-screen is not the same as out of the way: without this the
          // closed drawer stayed tabbable and kept answering to `getByRole`,
          // so "New chat" matched the copy behind the drawer before the one on
          // the page. Static from lg up, where it must stay interactive.
          inert={railHidden || undefined}
          aria-hidden={railHidden || undefined}
          className={cn(
            // 256px — wide enough for a real title plus its metadata, narrow
            // enough that the thread stays the focus on a 1280 screen.
            "flex w-64 shrink-0 flex-col border-r border-border bg-surface/60",
            "fixed inset-y-0 left-0 z-40 transition-transform lg:static lg:z-auto lg:translate-x-0",
            railOpen ? "translate-x-0" : "-translate-x-full",
          )}
        >
          <SessionRailHeader count={sessions.length} onNew={newSession} busy={busy === "new"} />
          <ChatProjectSelect
            id="chat-project-rail"
            projects={projects}
            value={newChatProjectId}
            onChange={setNewChatProjectId}
            className="border-b border-border px-3 py-2"
          />

          <SessionList
            sessions={sessions}
            activeId={sessionId}
            loading={loading && sessions.length === 0}
            onOpen={(id) => {
              setRailOpen(false);
              openSession(id);
            }}
            onArchive={(session) => void archiveSession(session)}
          />

          {/* Secondary. These are recovery paths, not the main way in, so they
              read as quiet text actions rather than two more full-weight
              buttons competing with the conversation list. */}
          <div className="shrink-0 space-y-0.5 border-t border-border p-2.5">
            <button
              type="button"
              onClick={() => setRescueOpen(true)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted transition-colors hover:bg-surface-2 hover:text-ink"
            >
              <LifeBuoy className="h-3.5 w-3.5 shrink-0 text-faint" />
              Rescue a past chat
            </button>
            <button
              type="button"
              onClick={importRescue}
              disabled={busy === "rescue"}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-60"
            >
              {busy === "rescue" ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-faint" />
              ) : (
                <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-faint" />
              )}
              Import last rescue
            </button>
          </div>
        </aside>
      </>

      {/* Thread */}
      <section className="flex min-w-0 flex-1 flex-col bg-bg">
        {loading ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted" />
          </div>
        ) : !sessionId || !active ? (
          <Landing
            sessions={sessions}
            onOpen={(id) => openSession(id)}
            onArchive={(session) => void archiveSession(session)}
            onOpenRail={() => setRailOpen(true)}
            onRescueImport={importRescue}
            onNewChat={newSession}
            onStart={(prompt) => void startWithPrompt(prompt)}
            onOpenRescue={() => setRescueOpen(true)}
            busy={busy}
            projectSlot={
              <ChatProjectSelect
                id="chat-project-landing"
                projects={projects}
                value={newChatProjectId}
                onChange={setNewChatProjectId}
                className="w-full max-w-xs"
              />
            }
          />
        ) : (
          <>
            {/* Header */}
            <div className="flex items-center gap-2 border-b border-border px-3 py-2.5 md:px-5">
              {/* The only way to reach your other chats on a phone. */}
              <button
                type="button"
                onClick={() => setRailOpen(true)}
                aria-label="Open chats"
                aria-expanded={railOpen}
                className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-ink lg:hidden"
              >
                <History className="h-4 w-4" />
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-[14.5px] font-semibold leading-6 text-ink">
                    {sessionDisplayTitle(active)}
                  </h1>
                  {active.source === "rescue" ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted">
                      <LifeBuoy className="h-3 w-3" /> Rescue import
                    </span>
                  ) : null}
                  {active.projectId ? <ChatProjectChip projectId={active.projectId} projects={projects} /> : null}
                </div>
                {/* Metadata only when it exists — "0 messages · $0.00" on a
                    brand-new thread is noise, not information. The model is NOT
                    repeated here; it has its own control on the right, and the
                    same string twice in a 40px band reads as a rendering bug. */}
                <p className="truncate text-[11.5px] leading-5 text-faint">
                  {[
                    active.messageCount > 0
                      ? `${active.messageCount} message${active.messageCount === 1 ? "" : "s"}`
                      : null,
                    active.cost > 0 ? `~${formatMoney(active.cost)} spent` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "New conversation"}
                </p>
              </div>

              {/* The composer carries its own model chip below sm, so hiding
                  this one there costs nothing and stops the header wrapping. */}
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                title="Change the model for this chat"
                className="hidden h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-surface-2 sm:inline-flex"
              >
                {PICKER_MODELS.find((m) => m.id === (currentModel ?? "auto"))?.label}
              </button>

              <DropdownMenu
                align="end"
                trigger={() => (
                  <button
                    type="button"
                    aria-label="Chat actions"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-surface-2 hover:text-ink"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                )}
                items={[
                  {
                    id: "archive",
                    label: "Archive chat",
                    description: "Removes it from your list",
                    icon: <Archive className="h-3.5 w-3.5" />,
                    onSelect: () => void archiveSession(active),
                  },
                  {
                    id: "delete",
                    label: "Delete chat",
                    description: "Permanently removes it and its messages",
                    icon: <Trash2 className="h-3.5 w-3.5" />,
                    destructive: true,
                    onSelect: () => setConfirmDelete(true),
                  },
                ]}
              />
            </div>

            {searchParams?.get("welcome") === "1" && active.projectId && !welcomeDismissed ? (
              <div
                role="status"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-brand/20 bg-brand/[0.06] px-4 py-2 text-[12.5px] text-ink md:px-5"
              >
                <span className="min-w-0 flex-1">
                  Your project is ready and this chat uses its brief. Last step: connect the lf CLI to the same project.
                </span>
                <Link
                  href={`/onboarding?step=cli&project=${encodeURIComponent(active.projectId)}`}
                  className="shrink-0 font-semibold text-brand underline-offset-2 hover:underline"
                >
                  Connect the CLI →
                </Link>
                <button
                  type="button"
                  onClick={() => setWelcomeDismissed(true)}
                  aria-label="Dismiss setup hint"
                  className="shrink-0 rounded text-faint hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
                >
                  ✕
                </button>
              </div>
            ) : null}

            {/* Messages */}
            <div
              ref={scrollRef}
              onScroll={onScroll}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <div className="mx-auto w-full max-w-3xl space-y-5 px-4 py-6 md:px-6">
                {messages.length === 0 ? (
                  /* A brand-new thread. The composer sits directly below, so
                     the copy states the situation once and the openers do the
                     actual work of getting someone started. */
                  <div className="flex flex-col items-center pt-6 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-2 text-brand">
                      <Sparkles className="h-5 w-5" />
                    </span>
                    <h2 className="mt-4 text-[15px] font-semibold text-ink">
                      Start a new conversation
                    </h2>
                    <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted">
                      Any model, one thread. LayerFlow keeps the context together
                      even when it switches providers mid-answer.
                    </p>
                    <div className="mt-6 grid w-full max-w-lg gap-2 sm:grid-cols-2">
                      {CHAT_STARTERS.map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => setDraft(s)}
                          className="rounded-xl border border-border bg-surface/60 px-3.5 py-2.5 text-left text-[12.5px] leading-snug text-muted transition-colors hover:border-border-strong hover:bg-surface-2 hover:text-ink"
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  messages.map((m, i) => (
                    <MessageBubble
                      key={m.id}
                      showMeta={
                        i === 0 ||
                        messages[i - 1].role !== m.role ||
                        (m.role === "assistant" && messages[i - 1].provider !== m.provider)
                      }
                      message={m.id === stream?.placeholderId ? { ...m, content: stream.content } : m}
                    />
                  ))
                )}
                {streaming ? <span role="status" className="sr-only">AI is generating a response</span> : null}
                {streaming ? <TypingIndicator /> : null}
                <div ref={bottomRef} className="h-px" aria-hidden="true" />
              </div>
            </div>

            {/* Access notices: onboarding when no key, or a refused request
                (402 spend cap, 403 suspended account or paused AI). */}
            <div className="mx-auto w-full max-w-3xl px-4 md:px-6">
              {block ? (
                <ChatAccessNotice
                  variant={block.kind}
                  message={block.message}
                  onDismiss={() => setBlock(null)}
                  className="mb-3"
                />
              ) : !noKeysDismissed && health.length > 0 && !hasAnyUsableProvider(health) ? (
                <ChatAccessNotice
                  variant="no-keys"
                  onUsePlatformKeys={() => {
                    // Switch this session to Auto so LayerFlow's platform keys are used.
                    void chooseModel("auto");
                    setNoKeysDismissed(true);
                  }}
                  onDismiss={() => setNoKeysDismissed(true)}
                  className="mb-3"
                />
              ) : null}
            </div>

            {/* Composer — CLI conversations are read-only here; they continue in the terminal. */}
            <div className="mx-auto w-full max-w-3xl px-4 pb-4 md:px-6">
              {active.origin === "cli" ? (
                <p role="note" className="rounded-xl border border-border bg-surface-2 px-4 py-3 text-sm text-muted">
                  This conversation came from the <code>lf</code> CLI. Continue it in your terminal; it syncs here.
                </p>
              ) : (
              <Composer
                value={draft}
                onChange={setDraft}
                onSend={() => sendMessage()}
                onStop={stopStreaming}
                streaming={streaming}
                onOpenModel={() => setPickerOpen(true)}
                onImprove={() => runImprove()}
                onSaveMemory={() => void saveMemory()}
                currentModel={currentModel}
                disabled={streaming}
                improveBusy={improveBusy}
                saveBusy={saveBusy}
                autoSwitch={autoSwitch}
                onToggleAutoSwitch={(v) => toggleAuto(v)}
              />
              )}
            </div>
          </>
        )}
      </section>

      <ModelPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        health={health}
        current={currentModel}
        onSelect={(m) => chooseModel(m)}
      />

      <ImprovePanel
        open={improveOpen}
        original={draft}
        result={improveResult}
        busy={improveBusy}
        error={improveError}
        onClose={() => {
          if (!improveBusy) {
            setImproveOpen(false);
            setImproveResult(null);
          }
        }}
        onUse={useImprovedPrompt}
        onRun={runImprovedPrompt}
        onRetry={() => runImprove()}
      />

      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this chat?">
        <p className="text-sm text-muted">
          This removes the session and its messages from your workspace. This can&apos;t be undone.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setConfirmDelete(false)}>
            Cancel
          </Button>
          <Button variant="danger" size="sm" onClick={deleteSession}>
            Delete
          </Button>
        </div>
      </Modal>

      <RescueDialog
        open={rescueOpen}
        onClose={() => {
          setRescueOpen(false);
          void refreshSessions();
        }}
        onStarted={refreshSessions}
      />

      {toast ? (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full border border-border bg-surface px-4 py-2 text-xs text-ink shadow-xl">
          {toast}
          <button type="button" className="ml-3 text-faint" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      ) : null}
    </div>
  );
}