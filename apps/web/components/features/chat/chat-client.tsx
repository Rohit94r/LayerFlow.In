"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ChatEvent, ChatKeyHealth, ChatMessageRecord, ImprovePromptResponse } from "@layerflow/contracts";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ClipboardPaste,
  History,
  LifeBuoy,
  Loader2,
  MoreHorizontal,
  Plus,
  Sparkles,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { formatMoney } from "@/lib/data/providers";
import { chatService, streamChatMessage, type ChatSession } from "@/lib/services/chat";
import { ApiClientError } from "@/lib/api/client";
import { improveService } from "@/lib/services/improve";
import { memoryService } from "@/lib/services/memory";
import { rescueService } from "@/lib/services/rescue";
import { cn } from "@/lib/utils";
import { Composer } from "./composer";
import { ImprovePanel } from "./improve-panel";
import { MessageBubble, type UiMessage } from "./message-bubble";
import { CodeCitationProvider } from "./code-citations";
import { ModelPicker } from "./model-picker";
import { PICKER_MODELS, hasAnyUsableProvider } from "./chat-models";
import { RescueDialog } from "./rescue-dialog";
import { ChatAccessNotice } from "./access-notice";
import { chatBlockFor, type ChatBlock } from "./chat-errors";
import { ChatProjectChip, ChatProjectSelect, useChatProject } from "./project-select";
import { SessionList, SessionRailHeader } from "./session-list";
import { sessionDisplayTitle } from "./session-grouping";
import { isNearBottom } from "./chat-scroll";
import { CHAT_STARTERS } from "./starters";
import { CreateTaskDialog } from "./create-task-dialog";
import { looksLikePlan } from "./plan";

/** The `lg` breakpoint, where the chat rail stops being a drawer. */
const RAIL_STATIC_QUERY = "(min-width: 1024px)";

/**
 * Whether the rail is pinned as a column rather than a drawer. Needed in JS
 * because `inert` is an attribute: CSS can move a closed drawer off-screen but
 * cannot take it out of the tab order.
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
    // A stopped reply keeps the text that arrived (saved server-side): it is a
    // note on that text, not an error.
    error: m.errorCode === "cancelled" && m.content ? null : m.errorMessage,
    note: m.errorCode === "cancelled" && m.content ? "Stopped." : null,
    switchedFrom: m.switchedFrom,
  };
}

function friendlyNetworkError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : "";
  if (/fetch|network|ECONNREFUSED|Failed to fetch/i.test(msg)) {
    return "Cannot reach the server. Check your connection and try again.";
  }
  return msg || fallback;
}

type LoadState = { kind: "idle" } | { kind: "loading" } | { kind: "error"; message: string };

/**
 * The chat screen.
 *
 * Mounted once by `app/(dashboard)/chat/layout.tsx` and kept alive across
 * /chat ↔ /chat/[id], so starting a chat, opening another one or sending the
 * first message never remounts the screen. The frame is fixed: rail on the
 * left, then a header, a message list that is the only thing that scrolls,
 * and the composer pinned at the bottom. Loading and empty states render
 * inside the message list, so the header and composer never move.
 *
 * A new chat is created when its first message is sent (not when "New chat"
 * is clicked), and the URL moves to /chat/[id] while the reply streams.
 */
export function ChatClient() {
  const params = useParams();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const sessionId = typeof params?.id === "string" ? params.id : undefined;

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [health, setHealth] = useState<ChatKeyHealth[]>([]);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [active, setActive] = useState<ChatSession | null>(null);
  const [load, setLoad] = useState<LoadState>(sessionId ? { kind: "loading" } : { kind: "idle" });
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [rescueOpen, setRescueOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  /** Model and auto-switch chosen before a new chat exists; sent with its create. */
  const [newChatModel, setNewChatModel] = useState<string | null>(null);
  const [newChatAutoSwitch, setNewChatAutoSwitch] = useState(true);

  const [improveOpen, setImproveOpen] = useState(false);
  const [improveBusy, setImproveBusy] = useState(false);
  const [improveError, setImproveError] = useState<string | null>(null);
  const [improveResult, setImproveResult] = useState<ImprovePromptResponse | null>(null);

  const [saveBusy, setSaveBusy] = useState(false);
  /** Plan mode (project chats): replies are structured plans that can become tasks. */
  const [planMode, setPlanMode] = useState(false);
  const [planReplyIds, setPlanReplyIds] = useState<Set<string>>(() => new Set());
  const [taskFromReply, setTaskFromReply] = useState<{ key: string; content: string } | null>(null);
  const [lastReply, setLastReply] = useState<{ userText: string; text: string } | null>(null);

  const [noKeysDismissed, setNoKeysDismissed] = useState(false);
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  /** A refused request the user can act on: spend cap, suspension, paused AI. */
  const [block, setBlock] = useState<ChatBlock | null>(null);
  const { projects, projectId: newChatProjectId, setProjectId: setNewChatProjectId } = useChatProject();

  const [railOpen, setRailOpen] = useState(false);
  const railIsStatic = useRailIsStatic();
  const railHidden = !railIsStatic && !railOpen;

  const [stream, setStream] = useState<{ placeholderId: string; content: string } | null>(null);
  const contentRef = useRef("");
  const streamAbortRef = useRef<AbortController | null>(null);
  /** Set by the Stop button so its abort keeps the partial reply. */
  const userStoppedRef = useRef(false);
  /**
   * The id of a chat this screen just created. When the URL catches up to it,
   * the session is already on screen (and probably streaming), so it must not
   * be re-fetched and replaced.
   */
  const [adoptedId, setAdoptedId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  /** Follow new content only while the reader is at the bottom. */
  const stickRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const streaming = stream !== null;
  // The list refreshes after every turn; prefer its copy for counts and cost.
  const activeView = active ? (sessions.find((s) => s.id === active.id) ?? active) : null;
  const currentModel = activeView ? (activeView.defaultModel ?? null) : newChatModel;
  const autoSwitch = activeView ? (activeView.autoSwitch ?? true) : newChatAutoSwitch;

  // ?rescue=1 (command palette "Rescue a past chat") opens the rescue dialog,
  // including when this screen is already mounted.
  const rescueParam = searchParams?.get("rescue") === "1";
  const [lastRescueParam, setLastRescueParam] = useState(false);
  if (rescueParam !== lastRescueParam) {
    setLastRescueParam(rescueParam);
    if (rescueParam) setRescueOpen(true);
  }

  const refreshSessions = useCallback(async () => {
    try {
      const res = await chatService.list({ limit: 50 });
      setSessions(res.sessions);
    } catch {
      /* keep the stale list */
    } finally {
      setSessionsLoaded(true);
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    chatService
      .list({ limit: 50 })
      .then((res) => {
        if (!ignore) setSessions(res.sessions);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!ignore) setSessionsLoaded(true);
      });
    chatService
      .keysHealth()
      .then((res) => {
        if (!ignore) setHealth(res.providers);
      })
      .catch(() => undefined);
    return () => {
      ignore = true;
    };
  }, []);

  // The URL named a different chat (or none): reset during render, so the
  // previous thread never paints under the new header.
  const [shownFor, setShownFor] = useState(sessionId);
  if (sessionId !== shownFor) {
    setShownFor(sessionId);
    if (!sessionId) {
      setAdoptedId(null);
      setActive(null);
      setMessages([]);
      setLastReply(null);
      setBlock(null);
      setLoad({ kind: "idle" });
    } else if (sessionId !== adoptedId) {
      setAdoptedId(null);
      setActive(null);
      setMessages([]);
      setLastReply(null);
      setBlock(null);
      setLoad({ kind: "loading" });
    }
  }

  // Fetch the session named in the URL, unless this screen just created it.
  useEffect(() => {
    if (!sessionId || sessionId === adoptedId) return;
    let cancelled = false;
    chatService
      .get(sessionId)
      .then((res) => {
        if (cancelled) return;
        setActive(res.session);
        setMessages(res.messages.map(toUi));
        stickRef.current = true;
        const lastUser = [...res.messages].reverse().find((m) => m.role === "user");
        const lastAssistant = [...res.messages].reverse().find((m) => m.role === "assistant");
        setLastReply(lastUser && lastAssistant ? { userText: lastUser.content, text: lastAssistant.content } : null);
        setLoad({ kind: "idle" });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiClientError && (err.status === 404 || err.status === 403)) {
          setToast("That chat could not be found. It may have been archived.");
          router.replace("/chat");
          return;
        }
        setActive(null);
        setLoad({ kind: "error", message: friendlyNetworkError(err, "This chat could not be loaded.") });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, adoptedId, reloadKey, router]);

  // Abort a reply in flight when the screen goes away.
  useEffect(() => () => streamAbortRef.current?.abort(), []);

  // Follow the bottom as content grows — before paint, so tokens never render
  // one frame below the fold and then jump into view.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, stream?.content, load.kind]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = isNearBottom(el);
    stickRef.current = atBottom;
    setShowJump((prev) => (prev === !atBottom ? prev : !atBottom));
  };

  /** Scrolling up with a wheel stops following immediately, even mid-token. */
  const onWheel = (e: React.WheelEvent) => {
    if (e.deltaY < 0) stickRef.current = false;
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const focusComposer = () => window.requestAnimationFrame(() => composerRef.current?.focus());

  /** Stop button: abort the stream and keep whatever text already arrived. */
  function stopStreaming() {
    if (!streaming) return;
    userStoppedRef.current = true;
    streamAbortRef.current?.abort();
  }

  /** Leaving a thread mid-reply ends that reply (the server keeps what it saved). */
  function abortForNavigation() {
    userStoppedRef.current = false;
    streamAbortRef.current?.abort();
  }

  const openSession = (id: string) => {
    setRailOpen(false);
    if (id === sessionId) return;
    abortForNavigation();
    router.push(`/chat/${id}`);
  };

  function newChat() {
    setRailOpen(false);
    if (sessionId) {
      abortForNavigation();
      router.push("/chat");
    }
    focusComposer();
  }

  async function importRescue() {
    if (importing) return;
    setImporting(true);
    try {
      const reports = await rescueService.listRescueReports();
      if (reports.length === 0) {
        setToast("No finished rescue report yet — rescue a chat to get one.");
        setRescueOpen(true);
        return;
      }
      const latest = reports[0];
      // Importing from a new chat with a project chosen lands it in that project.
      const created = await chatService.create({
        rescueReportId: latest.id,
        summary: latest.summary,
        ...(!active && newChatProjectId ? { projectId: newChatProjectId } : {}),
      });
      abortForNavigation();
      setRailOpen(false);
      void refreshSessions();
      router.push(`/chat/${created.session.id}`);
    } catch (err) {
      setToast(friendlyNetworkError(err, "Could not import the rescue."));
    } finally {
      setImporting(false);
    }
  }

  async function chooseModel(model: string) {
    if (!active) {
      setNewChatModel(model);
      return;
    }
    // Switching mid-reply: end the current reply, keep what arrived.
    if (streaming) stopStreaming();
    try {
      const res = await chatService.switchModel(active.id, model);
      setActive(res.session);
      void refreshSessions();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not switch the model.");
    }
  }

  async function toggleAuto(v: boolean) {
    if (!active) {
      setNewChatAutoSwitch(v);
      return;
    }
    try {
      const res = await chatService.setAutoSwitch(active.id, v);
      setActive(res.session);
    } catch {
      /* keep the current toggle */
    }
  }

  /** Archive (recoverable) — from the rail or the thread's menu. */
  async function archiveSession(session: ChatSession) {
    const previous = sessions;
    setSessions((prev) => prev.filter((s) => s.id !== session.id));
    try {
      await chatService.archive(session.id);
    } catch {
      setSessions(previous);
      setToast("Could not archive the chat.");
      return;
    }
    if (session.id === sessionId || session.id === active?.id) {
      abortForNavigation();
      router.push("/chat");
    }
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
      const res = await improveService.improve({ content: text, sessionId: active?.id });
      setImproveResult(res);
    } catch (err) {
      const message = /key/i.test(err instanceof Error ? err.message : "")
        ? "No usable model is available for Improve right now."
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

  async function runImprovedPrompt(prompt: string) {
    setImproveOpen(false);
    setImproveResult(null);
    await sendMessage(prompt);
  }

  async function saveMemory() {
    if (!lastReply || saveBusy || streaming) return;
    setSaveBusy(true);
    try {
      await memoryService.create({
        title: lastReply.userText.slice(0, 48),
        body: lastReply.text,
        sourceType: "session",
        sourceId: active?.id,
        // A project chat's memory is that project's: other projects never retrieve it.
        ...(active?.projectId ? { projectId: active.projectId } : {}),
      });
      setToast("Saved to memory.");
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not save to memory.");
    } finally {
      setSaveBusy(false);
    }
  }

  async function sendMessage(override?: string) {
    const text = (override ?? draft).trim();
    if (!text || streaming || creating || load.kind !== "idle") return;

    // A new chat is created by its first message.
    let session = active;
    if (!session) {
      setCreating(true);
      try {
        const created = await chatService.create({
          ...(newChatProjectId ? { projectId: newChatProjectId } : {}),
          ...(newChatModel ? { defaultModel: newChatModel } : {}),
          autoSwitch: newChatAutoSwitch,
        });
        session = created.session;
      } catch (err) {
        setToast(friendlyNetworkError(err, "Could not start the chat. Please try again."));
        return;
      } finally {
        setCreating(false);
      }
      setAdoptedId(session.id);
      setActive(session);
      setSessions((prev) => [session as ChatSession, ...prev.filter((s) => s.id !== session?.id)]);
      setNewChatModel(null);
      setNewChatAutoSwitch(true);
      router.push(`/chat/${session.id}`);
    }

    const targetId = session.id;
    const asPlan = planMode && Boolean(session.projectId);
    const now = Date.now();
    const uiUser: UiMessage = { id: `local-user-${now}`, role: "user", content: text, createdAt: now };
    const placeholderId = `local-ai-${now}`;
    const uiPlaceholder: UiMessage = { id: placeholderId, role: "assistant", content: "", streaming: true, createdAt: now };

    setDraft("");
    setBlock(null);
    stickRef.current = true;
    setShowJump(false);
    setMessages((prev) => [...prev, uiUser, uiPlaceholder]);
    setStream({ placeholderId, content: "" });
    contentRef.current = "";
    userStoppedRef.current = false;

    const controller = new AbortController();
    streamAbortRef.current = controller;

    let switchedFrom: UiMessage["switchedFrom"] | null = null;
    let started: { model: string; provider: string } | null = null;
    let settled = false;

    /**
     * End the turn without a saved reply. Text that already streamed is kept
     * (an error or a Stop never wipes what the user could read); with no text
     * and no error, the empty placeholder is removed.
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

    const onEvent = (event: ChatEvent) => {
      switch (event.type) {
        case "start":
          started = { model: event.model, provider: event.provider };
          setMessages((prev) =>
            prev.map((m) => (m.id === placeholderId ? { ...m, model: event.model, provider: event.provider } : m)),
          );
          break;
        case "delta":
          contentRef.current += event.text;
          setStream((s) => (s && s.placeholderId === placeholderId ? { ...s, content: contentRef.current } : s));
          break;
        case "switched":
          switchedFrom = { fromModel: event.fromModel, toModel: event.toModel, reason: event.reason };
          break;
        case "done": {
          settled = true;
          const done = toUi(event.message);
          if (asPlan) setPlanReplyIds((prev) => new Set(prev).add(done.id));
          const switched = switchedFrom;
          setLastReply({ userText: text, text: event.message.content });
          setMessages((prev) => {
            const next = [
              ...prev.filter((m) => m.id !== placeholderId),
              { ...done, switchedFrom: switched ?? done.switchedFrom },
            ];
            return switched
              ? next.concat({ id: `sys-${Date.now()}`, role: "system" as const, content: "", switchedFrom: switched, createdAt: Date.now() })
              : next;
          });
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
        sessionId: targetId,
        content: text,
        model: session.defaultModel ?? undefined,
        autoSwitch: session.autoSwitch ?? true,
        ...(asPlan ? { mode: "plan" as const } : {}),
        signal: controller.signal,
        onEvent,
      });
      if (end === "eof") {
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
          // Navigated away: the next thread replaces these messages anyway.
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
      settle({
        error: refused ? refused.message : friendlyNetworkError(err, "Could not reach the chat server."),
      });
    } finally {
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      userStoppedRef.current = false;
      setStream((s) => (s && s.placeholderId === placeholderId ? null : s));
      void refreshSessions();
    }
  }

  const isNewChat = !sessionId && !active;
  const loadingThread = load.kind === "loading";
  const showWelcome = searchParams?.get("welcome") === "1" && Boolean(activeView?.projectId) && !welcomeDismissed;
  const chatProjectId = activeView ? (activeView.projectId ?? null) : newChatProjectId || null;
  const modelLabel = PICKER_MODELS.find((m) => m.id === (currentModel ?? "auto"))?.label ?? "Auto";

  return (
    <div className="flex min-h-0 flex-1">
      {/* Sessions rail: a column from lg up, a drawer below. */}
      {railOpen ? (
        <button
          type="button"
          aria-label="Close chats"
          onClick={() => setRailOpen(false)}
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
        />
      ) : null}
      <aside
        aria-label="Chat history"
        inert={railHidden || undefined}
        aria-hidden={railHidden || undefined}
        className={cn(
          "flex w-64 shrink-0 flex-col border-r border-border bg-bg",
          "fixed inset-y-0 left-0 z-40 transition-transform lg:static lg:z-auto lg:translate-x-0",
          railOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <SessionRailHeader count={sessions.length} onNew={newChat} busy={false} />
        <SessionList
          sessions={sessions}
          activeId={active?.id ?? sessionId}
          loading={!sessionsLoaded}
          onOpen={openSession}
          onArchive={(session) => void archiveSession(session)}
        />
        <div className="shrink-0 space-y-0.5 border-t border-border p-2.5">
          <button
            type="button"
            onClick={() => {
              setRailOpen(false);
              setRescueOpen(true);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted transition-colors hover:bg-surface-2 hover:text-ink"
          >
            <LifeBuoy className="h-3.5 w-3.5 shrink-0 text-faint" />
            Rescue a past chat
          </button>
          <button
            type="button"
            onClick={() => void importRescue()}
            disabled={importing}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-60"
          >
            {importing ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-faint" />
            ) : (
              <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-faint" />
            )}
            Import last rescue
          </button>
        </div>
      </aside>

      {/* Thread: header / messages (the only scroller) / composer. */}
      <section aria-label="Conversation" className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3 md:px-5">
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
            {loadingThread ? (
              <div aria-hidden className="space-y-1.5">
                <div className="h-3.5 w-40 animate-pulse rounded bg-surface-2" />
                <div className="h-2.5 w-24 animate-pulse rounded bg-surface-2/70" />
              </div>
            ) : activeView ? (
              <>
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-[14.5px] font-semibold leading-6 text-ink">
                    {sessionDisplayTitle(activeView)}
                  </h1>
                  {activeView.source === "rescue" ? (
                    <span className="hidden shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted sm:inline-flex">
                      <LifeBuoy className="h-3 w-3" /> Rescue import
                    </span>
                  ) : null}
                  {activeView.projectId ? <ChatProjectChip projectId={activeView.projectId} projects={projects} /> : null}
                </div>
                <p className="truncate text-[11.5px] leading-5 text-faint">
                  {[
                    activeView.messageCount > 0
                      ? `${activeView.messageCount} message${activeView.messageCount === 1 ? "" : "s"}`
                      : null,
                    activeView.cost > 0 ? `~${formatMoney(activeView.cost)} spent` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "New conversation"}
                </p>
              </>
            ) : (
              <div className="flex min-w-0 items-center gap-3">
                <h1 className="shrink-0 text-[14.5px] font-semibold leading-6 text-ink">New chat</h1>
                <ChatProjectSelect
                  id="chat-project"
                  projects={projects}
                  value={newChatProjectId}
                  onChange={setNewChatProjectId}
                  className="min-w-0 max-w-xs"
                />
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            title="Change the model for this chat"
            className="hidden h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-surface-2 sm:inline-flex"
          >
            {modelLabel}
          </button>

          <button
            type="button"
            onClick={newChat}
            aria-label="New chat"
            title="New chat"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-ink lg:hidden"
          >
            <Plus className="h-4 w-4" />
          </button>

          {activeView ? (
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
                  onSelect: () => void archiveSession(activeView),
                },
              ]}
            />
          ) : null}
        </header>

        {showWelcome && activeView?.projectId ? (
          <div
            role="status"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-brand/20 bg-brand/[0.06] px-4 py-2 text-[12.5px] text-ink md:px-5"
          >
            <span className="min-w-0 flex-1">
              Your project is ready and this chat uses its brief. Last step: connect the lf CLI to the same project.
            </span>
            <Link
              href={`/onboarding?step=cli&project=${encodeURIComponent(activeView.projectId)}`}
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

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            onWheel={onWheel}
            className="h-full overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
          >
            <div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
              {loadingThread ? (
                <div className="flex justify-center py-16" role="status" aria-label="Loading chat">
                  <Loader2 className="h-5 w-5 animate-spin text-muted" />
                </div>
              ) : load.kind === "error" ? (
                <div className="mx-auto flex max-w-sm flex-col items-center py-16 text-center" role="alert">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted">
                    <AlertTriangle className="h-5 w-5" />
                  </span>
                  <p className="mt-4 text-[15px] font-semibold text-ink">This chat did not load</p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted">{load.message}</p>
                  <Button size="sm" variant="outline" className="mt-5" onClick={() => {
                      setLoad({ kind: "loading" });
                      setReloadKey((k) => k + 1);
                    }}
                  >
                    Try again
                  </Button>
                </div>
              ) : messages.length === 0 ? (
                <EmptyThread
                  isNewChat={isNewChat}
                  hasHistory={sessions.length > 0}
                  onPick={(s) => {
                    setDraft(s);
                    focusComposer();
                  }}
                  onOpenRail={() => setRailOpen(true)}
                />
              ) : (
                <CodeCitationProvider projectId={chatProjectId}>
                <ol className="space-y-5">
                  {messages.map((m, i) => (
                    <li key={m.id}>
                      <MessageBubble
                        showMeta={
                          i === 0 ||
                          messages[i - 1].role !== m.role ||
                          (m.role === "assistant" && messages[i - 1].provider !== m.provider)
                        }
                        message={m.id === stream?.placeholderId ? { ...m, content: stream.content } : m}
                      />
                      {m.role === "assistant" &&
                      activeView?.projectId &&
                      activeView.origin !== "cli" &&
                      m.id !== stream?.placeholderId &&
                      m.content &&
                      (planReplyIds.has(m.id) || looksLikePlan(m.content)) ? (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setTaskFromReply({ key: m.id, content: m.content })}
                          >
                            Create task
                          </Button>
                          <span className="text-[11.5px] text-faint">Hand this plan to the lf CLI in this project.</span>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ol>
                </CodeCitationProvider>
              )}
              {streaming ? (
                <span role="status" className="sr-only">
                  AI is generating a response
                </span>
              ) : null}
            </div>
          </div>

          {showJump ? (
            <button
              type="button"
              onClick={jumpToLatest}
              className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink shadow-lg transition-colors hover:bg-surface-2"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              Jump to latest
            </button>
          ) : null}
        </div>

        <div className="shrink-0 border-t border-border/60 bg-bg">
          <div className="mx-auto w-full max-w-3xl px-4 pb-4 pt-3 md:px-6">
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
                onDismiss={() => setNoKeysDismissed(true)}
                className="mb-3"
              />
            ) : null}

            {activeView?.origin === "cli" ? (
              <p role="note" className="rounded-xl border border-border bg-surface-2 px-4 py-3 text-sm text-muted">
                This conversation came from the <code>lf</code> CLI. Continue it in your terminal; it syncs here.
              </p>
            ) : (
              <Composer
                ref={composerRef}
                value={draft}
                onChange={setDraft}
                onSend={() => void sendMessage()}
                onStop={stopStreaming}
                streaming={streaming}
                sending={creating}
                onOpenModel={() => setPickerOpen(true)}
                onImprove={() => void runImprove()}
                onSaveMemory={() => void saveMemory()}
                canSaveMemory={Boolean(lastReply) && !streaming}
                currentModel={currentModel}
                disabled={load.kind !== "idle"}
                improveBusy={improveBusy}
                saveBusy={saveBusy}
                autoSwitch={autoSwitch}
                onToggleAutoSwitch={(v) => void toggleAuto(v)}
                planMode={planMode && Boolean(chatProjectId)}
                onTogglePlan={chatProjectId ? setPlanMode : undefined}
              />
            )}
          </div>
        </div>
      </section>

      <ModelPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        health={health}
        current={currentModel}
        onSelect={(m) => void chooseModel(m)}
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
        onRetry={() => void runImprove()}
      />

      {taskFromReply && activeView?.projectId ? (
        <CreateTaskDialog
          key={taskFromReply.key}
          open
          onClose={() => setTaskFromReply(null)}
          projectId={activeView.projectId}
          sessionId={activeView.id}
          reply={taskFromReply.content}
        />
      ) : null}

      <RescueDialog
        open={rescueOpen}
        onClose={() => {
          setRescueOpen(false);
          if (rescueParam && pathname) router.replace(pathname);
          void refreshSessions();
        }}
        onStarted={refreshSessions}
      />

      {toast ? (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full border border-border bg-surface px-4 py-2 text-xs text-ink shadow-xl"
        >
          {toast}
          <button type="button" aria-label="Dismiss" className="ml-3 text-faint" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the message list shows before the first message. It sits inside the
 * scroll area, so replacing it with the first message changes nothing around
 * it: same header, same composer, same widths.
 */
function EmptyThread({
  isNewChat,
  hasHistory,
  onPick,
  onOpenRail,
}: {
  isNewChat: boolean;
  hasHistory: boolean;
  onPick: (starter: string) => void;
  onOpenRail: () => void;
}) {
  return (
    <div className="flex flex-col items-center pt-8 text-center md:pt-14">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-2 text-brand">
        <Sparkles className="h-5 w-5" />
      </span>
      <h2 className="mt-4 text-[16px] font-semibold tracking-tight text-ink">
        {isNewChat ? "What are we working on?" : "Start the conversation"}
      </h2>
      <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-muted">
        Plan a change, ask about your code, or think out loud. Pick a model below, or leave it on Auto.
      </p>
      <div className="mt-6 grid w-full max-w-lg gap-2 sm:grid-cols-2">
        {CHAT_STARTERS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onPick(s)}
            className="rounded-xl border border-border bg-surface/60 px-3.5 py-2.5 text-left text-[12.5px] leading-snug text-muted transition-colors hover:border-border-strong hover:bg-surface-2 hover:text-ink"
          >
            {s}
          </button>
        ))}
      </div>
      {isNewChat && hasHistory ? (
        <button
          type="button"
          onClick={onOpenRail}
          className="mt-5 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-muted underline-offset-2 hover:text-ink hover:underline lg:hidden"
        >
          <History className="h-3.5 w-3.5" />
          Your previous chats
        </button>
      ) : null}
    </div>
  );
}
