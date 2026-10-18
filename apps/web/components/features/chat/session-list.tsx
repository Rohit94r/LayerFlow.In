"use client";

import { useMemo, useState } from "react";
import type { ChatSession } from "@layerflow/contracts";
import {
  AiChat,
  Plus,
  History,
  LifeBuoy,
  MoreHorizontal,
  Search,
  Trash2,
  X,
} from "@/components/ui/icons";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { formatMoney, timeAgo } from "@/lib/data/providers";
import { cn } from "@/lib/utils";
import {
  filterSessions,
  groupSessionsByDate,
  sessionDisplayTitle,
  sessionTimestamp,
} from "./session-grouping";

/**
 * The list of previous chats.
 *
 * It existed before this as a flat, unsearchable column of 50 rows that was
 * `hidden lg:flex` — invisible on exactly the devices where you most want to
 * pick up a thread you started elsewhere. Three things were missing:
 *
 *   1. Any way to find a chat. Fifty rows in creation order means scrolling to
 *      find the one from Tuesday.
 *   2. Any sense of recency. `timeAgo` per row puts the ordering in your head.
 *   3. Any way to clear one out. Deleting required opening the chat and
 *      finding the trash icon in its header.
 *
 * Grouping by date does most of the work: the chat you want is almost always
 * from today, and "Today" should be the first thing you read rather than the
 * thing you scroll to.
 */

export interface SessionListProps {
  sessions: ChatSession[];
  activeId?: string;
  onOpen: (id: string) => void;
  onArchive: (session: ChatSession) => void;
  /** Total the workspace holds, when the list itself is capped. */
  totalCount?: number;
  loading?: boolean;
}

export function SessionList({
  sessions,
  activeId,
  onOpen,
  onArchive,
  totalCount,
  loading,
}: SessionListProps) {
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => filterSessions(sessions, query), [query, sessions]);
  const groups = useMemo(() => groupSessionsByDate(filtered), [filtered]);
  const hidden = totalCount != null ? Math.max(0, totalCount - sessions.length) : 0;

  if (loading) {
    return (
      <div className="space-y-1.5 px-2" aria-hidden>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-12 animate-pulse rounded-lg bg-surface-2/60" />
        ))}
      </div>
    );
  }

  if (sessions.length === 0) {
    return (
      <div className="px-3 py-4">
        <p className="text-[11.5px] leading-relaxed text-faint">
          No chats yet. Start one with a prompt, or bring in a conversation you
          rescued.
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Search. Only rendered once there are enough chats for it to earn its
          space — a filter box above three rows is furniture. */}
      {sessions.length > 5 ? (
        <div className="px-2 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search chats…"
              aria-label="Search chats"
              className="h-8 w-full rounded-lg border border-border bg-bg pl-8 pr-7 text-[12.5px] text-ink placeholder:text-faint focus:border-brand focus:outline-none"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-faint transition hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {groups.length === 0 ? (
          <div className="px-2.5 py-6 text-center">
            <Search className="mx-auto h-5 w-5 text-faint" />
            <p className="mt-2 text-[11.5px] text-muted">
              Nothing matches “{query}”.
            </p>
            <button
              type="button"
              onClick={() => setQuery("")}
              className="mt-2 text-[11.5px] font-medium text-brand hover:underline"
            >
              Clear search
            </button>
          </div>
        ) : (
          groups.map((group) => (
            <section key={group.label} className="mb-3">
              {/* A label and a hairline rule, not a filled bar. The band was
                  `bg-surface/95` across the full width, which read as a table
                  row with no cells; it is a date, so it should look like one. */}
              <h3 className="sticky top-0 z-10 flex items-center gap-2 bg-surface/90 px-2.5 pb-1.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-faint backdrop-blur">
                <span>{group.label}</span>
                <span className="h-px flex-1 bg-border" />
                <span className="font-normal tabular-nums">{group.sessions.length}</span>
              </h3>
              <ul className="space-y-0.5">
                {group.sessions.map((session) => {
                  const active = session.id === activeId;
                  const title = sessionDisplayTitle(session);
                  const meta: string[] = [];
                  // Metadata is secondary: it only appears when the data behind
                  // it actually exists. "0 msgs" on an untouched thread is noise,
                  // and a cost of $0.00 is worse than no cost at all.
                  if (session.messageCount > 0) {
                    meta.push(
                      `${session.messageCount} msg${session.messageCount === 1 ? "" : "s"}`,
                    );
                  }
                  if (session.cost > 0) meta.push(formatMoney(session.cost));
                  meta.push(timeAgo(sessionTimestamp(session)));
                  return (
                    <li key={session.id} className="group/item relative">
                      <button
                        type="button"
                        onClick={() => onOpen(session.id)}
                        onDoubleClick={() => onArchive(session)}
                        aria-current={active ? "true" : undefined}
                        className={cn(
                          "relative flex w-full items-start gap-2.5 rounded-lg py-2 pl-3 pr-8 text-left transition-colors",
                          active
                            ? "bg-surface-2 text-ink"
                            : "text-muted hover:bg-surface-2/60 hover:text-ink",
                        )}
                      >
                        {active ? (
                          <span
                            aria-hidden
                            className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full bg-brand"
                          />
                        ) : null}
                        <AiChat
                          className={cn(
                            "mt-0.5 h-4 w-4 shrink-0",
                            active ? "text-brand" : "text-faint",
                          )}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "truncate text-[13.5px] leading-5",
                                active ? "font-semibold" : "font-medium",
                                !active && session.messageCount === 0
                                  ? "text-faint italic"
                                  : null,
                              )}
                            >
                              {title}
                            </span>
                            {session.source === "rescue" ? (
                              <LifeBuoy className="h-3 w-3 shrink-0 text-sky-400" />
                            ) : null}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] leading-4 text-faint">
                            {meta.join(" · ")}
                          </span>
                        </span>
                      </button>

                      {/* Per-chat actions. Hover-revealed on pointers, always
                          shown on touch — and a menu rather than a bare bin so
                          it reads as "there are things here", not as a stray
                          icon. Rename is deliberately absent: the API exposes no
                          rename endpoint, and a control that cannot work is
                          worse than no control. */}
                      {/* Wrapper carries the positioning. The menu's own root
                          is `relative`, and `cn` is a plain joiner with no
                          tailwind-merge — so passing `absolute` through
                          `className` produced "relative … absolute …" and the
                          browser applied `relative`. The popup then laid out in
                          the flow, ~190px to the left, underneath the app
                          sidebar, where it could not be clicked at all. */}
                      <div
                        className={cn(
                          "absolute right-1.5 top-1.5",
                          "opacity-0 transition-opacity focus-within:opacity-100 group-hover/item:opacity-100",
                          "[@media(hover:none)]:opacity-100",
                        )}
                      >
                        <DropdownMenu
                          align="end"
                          trigger={() => (
                            <button
                              type="button"
                              aria-label={`More actions for ${title}`}
                              className={cn(
                                "flex h-6 w-6 items-center justify-center rounded-md text-faint",
                                "transition-colors hover:bg-surface-2 hover:text-ink",
                              )}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          )}
                          items={[
                            {
                              id: "archive",
                              label: "Archive chat",
                              description: "Removes it from this list",
                              icon: <Trash2 className="h-3.5 w-3.5" />,
                              destructive: true,
                              onSelect: () => onArchive(session),
                            },
                          ]}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}

        {hidden > 0 ? (
          <p className="px-2.5 py-3 text-[10.5px] leading-relaxed text-faint">
            {hidden} older chat{hidden === 1 ? "" : "s"} not shown. Search to find
            them by name.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Header for the rail — count plus the actions that belong to it. */
export function SessionRailHeader({
  count,
  onNew,
  busy,
}: {
  count: number;
  onNew: () => void;
  busy?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <History className="h-4 w-4 shrink-0 text-faint" />
        <h2 className="truncate text-[13px] font-semibold text-ink">Chats</h2>
        {count > 0 ? (
          <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted">
            {count}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onNew}
        disabled={busy}
        aria-label="New chat"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-ink disabled:opacity-50"
      >
        <Plus className="h-4 w-4" />
      </button>
    </div>
  );
}
