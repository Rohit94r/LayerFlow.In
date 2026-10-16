"use client";

import type { ChatSession } from "@layerflow/contracts";
import {
  ClipboardPaste,
  History,
  LifeBuoy,
  Loader2,
  Plus,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { SessionList } from "./session-list";

/**
 * What `/chat` shows when no thread is open.
 *
 * It used to be a marketing hero on every visit — headline, tagline, two
 * buttons — including the thousandth. The person opening this screen almost
 * always has existing chats and wants one of them, so the screen they land on
 * was the one screen that could not help.
 *
 * With chats, it is a list of them: the same component as the rail, so the
 * wording, grouping and actions cannot drift apart, plus the new-chat and
 * rescue affordances. With none, it falls back to the hero.
 *
 * On a phone this is the whole page, which is why it is a full list rather
 * than a "recent" summary — the drawer behind the header button is a second
 * tap away and there is no reason to make the primary surface the smaller one.
 */

const RECENT_LIMIT = 8;

export function Landing({
  sessions,
  onOpen,
  onArchive,
  onOpenRail,
  onRescueImport,
  onNewChat,
  onOpenRescue,
  busy,
}: {
  sessions: ChatSession[];
  onOpen: (id: string) => void;
  onArchive: (session: ChatSession) => void;
  onOpenRail: () => void;
  onRescueImport: () => void;
  onNewChat: () => void;
  onOpenRescue: () => void;
  busy: "rescue" | "new" | null;
}) {
  if (sessions.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
        <p className="text-xl font-semibold tracking-tight text-ink">
          Continue any chat, on any AI
        </p>
        <p className="max-w-md text-sm leading-relaxed text-muted">
          Pick a model per message — or let LayerFlow auto-switch when a key runs
          out. Your thread and context never get lost.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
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
      </div>
    );
  }

  const recent = sessions.slice(0, RECENT_LIMIT);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-ink">
              Pick up where you left off
            </h1>
            <p className="mt-1 text-xs text-muted">
              {sessions.length} chat{sessions.length === 1 ? "" : "s"} in this
              workspace.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="xl:hidden"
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

        {/* The rail's own list, capped. `totalCount` is what tells the user
            that there are more than they can see — without it a truncated list
            reads as the complete history. */}
        <div className="mt-4">
          <SessionList
            sessions={recent}
            activeId={undefined}
            onOpen={onOpen}
            onArchive={onArchive}
            totalCount={sessions.length}
          />
        </div>

        {sessions.length > RECENT_LIMIT ? (
          <button
            type="button"
            onClick={onOpenRail}
            className="mt-1 w-full rounded-lg border border-dashed border-border py-2.5 text-[11.5px] font-medium text-muted transition hover:border-brand/40 hover:text-brand"
          >
            Show all {sessions.length} chats
          </button>
        ) : null}

        <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-border pt-5">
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
