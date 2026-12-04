"use client";

import { useCallback, useEffect, useState } from "react";
import type { ActivityEvent } from "@layerflow/contracts";
import { History } from "@/components/ui/icons";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { timeAgo } from "@/lib/data/providers";
import { projectsService } from "@/lib/services/projects";

/** What happened in this project: chats, CLI sessions, tasks, brief edits. */
export function ProjectActivityPanel({ projectId }: { projectId: string }) {
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setEvents(await projectsService.activity(projectId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load activity.");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Panel>
      <PanelHeader
        title={
          <span className="inline-flex items-center gap-2">
            <History className="h-4 w-4 text-muted" /> Activity
          </span>
        }
      />
      <PanelBody className="space-y-1.5">
        {error ? (
          <p role="alert" className="py-3 text-center text-sm text-muted">
            {error}{" "}
            <button type="button" onClick={() => void load()} className="font-medium text-brand hover:underline">
              Retry
            </button>
          </p>
        ) : events === null ? (
          <div aria-busy="true" className="h-10 animate-pulse rounded-lg bg-surface-2/60" />
        ) : events.length === 0 ? (
          <p className="py-3 text-center text-sm text-muted">Nothing has happened here yet.</p>
        ) : (
          <ol className="space-y-1.5">
            {events.map((e) => (
              <li key={e.id} className="flex items-start justify-between gap-2 text-xs">
                <span className="min-w-0 text-ink/90">{e.title}</span>
                <span className="shrink-0 text-[11px] text-faint">{timeAgo(e.createdAt)}</span>
              </li>
            ))}
          </ol>
        )}
      </PanelBody>
    </Panel>
  );
}
