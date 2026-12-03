"use client";

import type { ReactNode } from "react";
import type { ChatSession } from "@/lib/services/chat";
import {
  ClipboardPaste,
  History,
  LifeBuoy,
  Loader2,
  Plus,
  Sparkles,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { SessionList } from "./session-list";
import { CHAT_STARTERS } from "./starters";

/**
 * What `/chat` shows when no thread is open.
 *
 * It used to be a marketing hero on every visit — headline, tagline, two
 * buttons — including the thousandth. The person opening this screen almost
 * always has existing chats and wants one of them, so the screen they landed on
 * was the one screen that could not help.
 *
 * With chats, it leads with what you came back for and then offers a way to
 * start something new. With none, it is the hero. Either way the openers are
 * the same component the empty thread uses, so the two cannot drift.
 *
 * On a phone this is the whole page, which is why the list is not a "recent"
 * summary — the drawer behind the header button is a second tap away and there
 * is no reason to make the primary surface the smaller one.
 */

const RECENT_LIMIT = 6;

export function Landing({
  sessions,
  onOpen,
  onArchive,
  onOpenRail,
  onRescueImport,
  onNewChat,
  onStart,
  onOpenRescue,
  busy,
  projectSlot,
}: {
  sessions: ChatSession[];
  onOpen: (id: string) => void;
  onArchive: (session: ChatSession) => void;
  onOpenRail: () => void;
  onRescueImport: () => void;
  onNewChat: () => void;
  onStart: (prompt: string) => void;
  onOpenRescue: () => void;
  busy: "rescue" | "new" | null;
  /** Where new chats go (the project picker); hidden when there are no projects. */
  projectSlot?: ReactNode;
}) {
  /** Fills the new thread's composer — see ChatClient.startWithPrompt. */
  const newChatWith = (prompt: string) => onStart(prompt);

  if (sessions.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center overflow-y-auto px-5 py-10 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border bg-surface text-brand">
          <Sparkles className="h-5 w-5" />
        </span>
        <p className="mt-4 text-[17px] font-semibold tracking-tight text-ink">
          Continue any chat, on any AI
        </p>
        <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-muted">
          Pick a model per message — or let LayerFlow auto-switch when a key runs
          out. Your thread and context never get lost.
        </p>

        <div className="mt-7 grid w-full max-w-xl gap-2 sm:grid-cols-2">
          {CHAT_STARTERS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => newChatWith(s)}
              disabled={busy === "new"}
              className="rounded-xl border border-border bg-surface/60 px-3.5 py-3 text-left text-[12.5px] leading-snug text-muted transition-colors hover:border-border-strong hover:bg-surface-2 hover:text-ink disabled:opacity-60"
            >
              {s}
            </button>
          ))}
        </div>

        <div className="mt-7 flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            onClick={onNewChat}
            icon={
              busy === "new" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )
            }
          >
            New chat
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={onOpenRescue}
            icon={<LifeBuoy className="h-3.5 w-3.5" />}
          >
            Rescue a past chat
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onRescueImport}
            icon={
              busy === "rescue" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ClipboardPaste className="h-3.5 w-3.5" />
              )
            }
          >
            Import last rescue
          </Button>
        </div>
        {projectSlot ? <div className="mt-4 flex w-full justify-center">{projectSlot}</div> : null}
      </div>
    );
  }

  const recent = sessions.slice(0, RECENT_LIMIT);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[17px] font-semibold tracking-tight text-ink">
              Pick up where you left off
            </h1>
            <p className="mt-0.5 text-[12.5px] text-muted">
              {sessions.length} chat{sessions.length === 1 ? "" : "s"} in this
              workspace.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* The rail is pinned from lg up, so below lg this is the only way
                to the full list. The old `xl:hidden` left a window between 1024
                and 1280 where the rail was already on screen and this button
                offered a second route to the same column. */}
            <Button
              variant="outline"
              size="sm"
              className="lg:hidden"
              onClick={onOpenRail}
              icon={<History className="h-3.5 w-3.5" />}
            >
              All chats
            </Button>
            <Button
              size="sm"
              onClick={onNewChat}
              icon={
                busy === "new" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )
              }
            >
              New chat
            </Button>
          </div>
        </div>

        {projectSlot ? <div className="mt-3">{projectSlot}</div> : null}

        {/* Starters stay on this screen even once there is history. The most
            common reason to open /chat is still "do a thing", and the list
            below answers the less common "find a thing I did". */}
        <div className="mt-4 flex flex-wrap gap-2">
          {CHAT_STARTERS.slice(0, 3).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => newChatWith(s)}
              disabled={busy === "new"}
              className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-border bg-surface/60 py-1.5 pl-2.5 pr-3 text-[11.5px] font-medium text-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-60"
            >
              <Sparkles className="h-3 w-3 shrink-0 text-brand" />
              <span className="truncate">{s}</span>
            </button>
          ))}
        </div>

        <section className="mt-6 rounded-2xl border border-border bg-surface/40 p-1.5">
          <SessionList
            sessions={recent}
            activeId={undefined}
            onOpen={onOpen}
            onArchive={onArchive}
            totalCount={sessions.length}
          />
        </section>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-4">
          <Button
            variant="secondary"
            size="sm"
            onClick={onOpenRescue}
            icon={<LifeBuoy className="h-3.5 w-3.5" />}
          >
            Rescue a past chat
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onRescueImport}
            icon={
              busy === "rescue" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ClipboardPaste className="h-3.5 w-3.5" />
              )
            }
          >
            Import last rescue
          </Button>
        </div>
      </div>
    </div>
  );
}
