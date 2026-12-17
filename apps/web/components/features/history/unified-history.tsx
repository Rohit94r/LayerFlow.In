"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HistoryItem, ListHistoryResponse } from "@layerflow/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { AiChat, Bot, History, Search, Terminal } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { Tabs } from "@/components/ui/tabs";
import { formatMicroPrecise } from "@/lib/api/money";
import { timeAgo } from "@/lib/data/providers";
import { historyService } from "@/lib/services/history";

type Kind = "all" | "chat" | "terminal" | "agent";

const KIND_META: Record<HistoryItem["kind"], { label: string; tone: "sky" | "amber" | "violet"; icon: React.ReactNode }> = {
  chat: { label: "Chat", tone: "sky", icon: <AiChat className="h-3.5 w-3.5" /> },
  terminal: { label: "Terminal", tone: "amber", icon: <Terminal className="h-3.5 w-3.5" /> },
  agent: { label: "Agent", tone: "violet", icon: <Bot className="h-3.5 w-3.5" /> },
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tokens`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tokens`;
  return `${n} tokens`;
}

/**
 * Everything done with AI in this workspace, in one list: web chats, terminal
 * (lf) sessions and agent runs. Same data the chat rail, the terminal page and
 * the agents pages show, read from one database.
 */
export function UnifiedHistory({
  initial,
  projectId,
  compact = false,
}: {
  initial: ListHistoryResponse | null;
  projectId?: string;
  /** Fewer controls, for embedding on other pages. */
  compact?: boolean;
}) {
  const [kind, setKind] = useState<Kind>("all");
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListHistoryResponse | null>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(initial ? null : "History could not be loaded.");
  const first = useRef(true);

  const load = useCallback(
    async (opts: { before?: string } = {}) => {
      setLoading(true);
      setError(null);
      try {
        const res = await historyService.list({
          kind,
          ...(q.trim() ? { q: q.trim() } : {}),
          ...(projectId ? { projectId } : {}),
          ...(opts.before ? { before: opts.before } : {}),
          limit: compact ? 10 : 30,
        });
        setData((prev) => (opts.before && prev ? { ...res, items: [...prev.items, ...res.items] } : res));
      } catch {
        setError("History could not be loaded. Try again.");
      } finally {
        setLoading(false);
      }
    },
    [kind, q, projectId, compact],
  );

  // Refetch when the filter changes (debounced for typing); skip the first
  // render, which already has the server's data.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const counts = data?.counts;
  const tabs = [
    { id: "all", label: counts ? `All ${counts.chat + counts.terminal + counts.agent}` : "All" },
    { id: "chat", label: counts ? `Chat ${counts.chat}` : "Chat", icon: KIND_META.chat.icon },
    { id: "terminal", label: counts ? `Terminal ${counts.terminal}` : "Terminal", icon: KIND_META.terminal.icon },
    { id: "agent", label: counts ? `Agents ${counts.agent}` : "Agents", icon: KIND_META.agent.icon },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs items={tabs} active={kind} onChange={(id) => setKind(id as Kind)} />
        {!compact ? (
          <div className="relative ml-auto w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search history"
              aria-label="Search history"
              className="pl-8"
            />
          </div>
        ) : null}
      </div>

      {error ? <p className="text-sm text-rose-500">{error}</p> : null}

      {data && data.items.length === 0 && !loading ? (
        <EmptyState
          icon={<History className="h-5 w-5" />}
          title={q ? "Nothing matches" : "No history yet"}
          description="Chats, terminal sessions from lf and agent runs all show up here."
        />
      ) : null}

      {data && data.items.length > 0 ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {data.items.map((item) => {
            const meta = KIND_META[item.kind];
            return (
              <li key={`${item.kind}:${item.id}`}>
                <Link
                  href={item.href}
                  className="flex items-start gap-3 px-3 py-2.5 transition-colors hover:bg-surface-2"
                >
                  <span className="mt-0.5 text-muted">{meta.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-ink">{item.title}</span>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      {item.kind === "agent" ? <Badge tone="neutral">{item.status}</Badge> : null}
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-[11px] text-faint">
                      {[
                        item.agentName,
                        item.model,
                        item.messageCount ? `${item.messageCount} messages` : null,
                        item.tokens ? formatTokens(item.tokens) : null,
                        item.costMicro ? formatMicroPrecise(item.costMicro) : item.tokens ? "free" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <span className="shrink-0 text-[11px] text-faint">{timeAgo(item.updatedAt)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}

      {data?.nextCursor && !compact ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            loading={loading}
            onClick={() => void load({ before: data.nextCursor ?? undefined })}
          >
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
