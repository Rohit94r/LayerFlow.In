"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Task, TaskStatus } from "@layerflow/contracts";
import { Badge } from "@/components/ui/badge";
import { ClipboardList, History, Terminal } from "@/components/ui/icons";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { TASK_TONE, TaskDetail, statusLabel } from "@/components/features/projects/project-tasks";
import { timeAgo } from "@/lib/data/providers";
import { chatService, type ChatSession } from "@/lib/services/chat";
import { syncService, type SyncDevice } from "@/lib/services/sync";
import { tasksService } from "@/lib/services/tasks";

/** Tasks the CLI can pick up or is working on. */
const OPEN_TASK_STATUSES: TaskStatus[] = ["offered", "accepted", "in_progress", "awaiting_approval", "blocked"];

type Loaded<T> = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; items: T[] };

function useList<T>(load: () => Promise<T[]>): [Loaded<T>, () => void] {
  const [value, setValue] = useState<Loaded<T>>({ state: "loading" });
  const run = useCallback(() => {
    load().then(
      (items) => setValue({ state: "ready", items }),
      (err: unknown) => setValue({ state: "error", message: err instanceof Error ? err.message : "Could not load." }),
    );
  }, [load]);
  useEffect(() => {
    run();
  }, [run]);
  return [value, run];
}

const loadDevices = async () => (await syncService.devices()).devices;
const loadSessions = async () => (await chatService.list({ origin: "cli", limit: 10 })).sessions;
const loadTasks = () => tasksService.recent(OPEN_TASK_STATUSES, 20);

/**
 * What the lf CLI has actually done for this workspace: the devices that have
 * synced (with when each was last heard from: there is no live connection to
 * report, so this never claims one), the latest CLI sessions, and the tasks
 * waiting for or running in a terminal.
 */
export function CliStatus() {
  const [devices, reloadDevices] = useList<SyncDevice>(loadDevices);
  const [sessions, reloadSessions] = useList<ChatSession>(loadSessions);
  const [tasks, reloadTasks] = useList<Task>(loadTasks);
  const [openTask, setOpenTask] = useState<string | null>(null);

  return (
    <div className="grid max-w-5xl gap-4 lg:grid-cols-3">
      <Section icon={<Terminal className="h-4 w-4 text-muted" />} title="Linked devices" value={devices} retry={reloadDevices} empty="No device has synced yet. Run lf login, then lf sync.">
        {(d) => (
          <li key={d.id} className="flex items-start justify-between gap-2 text-xs">
            <span className="min-w-0 truncate text-ink/90" title={d.device_id}>
              {d.name || d.device_id}
            </span>
            <span className="shrink-0 text-[11px] text-faint" title={new Date(d.last_seen_at).toLocaleString()}>
              last seen {timeAgo(d.last_seen_at)}
            </span>
          </li>
        )}
      </Section>

      <Section icon={<History className="h-4 w-4 text-muted" />} title="Recent CLI sessions" value={sessions} retry={reloadSessions} empty="No CLI sessions synced yet.">
        {(s) => (
          <li key={s.id} className="flex items-start justify-between gap-2 text-xs">
            <Link href={`/chat/${s.id}`} className="min-w-0 truncate text-ink/90 hover:text-brand">
              {s.title || "Untitled session"}
            </Link>
            <span className="shrink-0 text-[11px] text-faint">{timeAgo(s.lastMessageAt ?? s.updatedAt)}</span>
          </li>
        )}
      </Section>

      <Section icon={<ClipboardList className="h-4 w-4 text-muted" />} title="Open tasks" value={tasks} retry={reloadTasks} empty="No task is offered or in progress.">
        {(t) => (
          <li key={t.id} className="flex items-start justify-between gap-2 text-xs">
            <button type="button" onClick={() => setOpenTask(t.id)} className="min-w-0 truncate text-left text-ink/90 hover:text-brand">
              {t.title}
            </button>
            <span className="flex shrink-0 items-center gap-1.5">
              <Badge tone={TASK_TONE[t.status]}>{statusLabel(t.status)}</Badge>
              <span className="text-[11px] text-faint">{timeAgo(t.updatedAt)}</span>
            </span>
          </li>
        )}
      </Section>

      {openTask ? (
        <TaskDetail
          taskId={openTask}
          onClose={() => {
            setOpenTask(null);
            reloadTasks();
          }}
        />
      ) : null}
    </div>
  );
}

function Section<T>({
  icon,
  title,
  value,
  retry,
  empty,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  value: Loaded<T>;
  retry: () => void;
  empty: string;
  children: (item: T) => React.ReactNode;
}) {
  return (
    <Panel>
      <PanelHeader
        title={
          <span className="inline-flex items-center gap-2">
            {icon} {title}
          </span>
        }
      />
      <PanelBody>
        {value.state === "loading" ? (
          <div aria-busy="true" className="h-10 animate-pulse rounded-lg bg-surface-2/60" />
        ) : value.state === "error" ? (
          <p role="alert" className="py-3 text-center text-sm text-muted">
            {value.message}{" "}
            <button type="button" onClick={retry} className="font-medium text-brand hover:underline">
              Retry
            </button>
          </p>
        ) : value.items.length === 0 ? (
          <p className="py-3 text-center text-sm text-muted">{empty}</p>
        ) : (
          <ul className="space-y-1.5">{value.items.map(children)}</ul>
        )}
      </PanelBody>
    </Panel>
  );
}
