"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Task, TaskEvent, TaskStatus } from "@layerflow/contracts";
import { ClipboardList } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { formatMicroPrecise } from "@/lib/api/money";
import { timeAgo } from "@/lib/data/providers";
import { tasksService } from "@/lib/services/tasks";
import { LfCommands } from "./lf-commands";

/** How often an open task's events are polled (`?after=<cursor>`). */
const POLL_MS = 3_000;
const TERMINAL: TaskStatus[] = ["completed", "failed", "cancelled"];

export const TASK_TONE: Record<TaskStatus, "green" | "red" | "sky" | "amber" | "neutral" | "violet"> = {
  draft: "neutral",
  offered: "violet",
  accepted: "sky",
  in_progress: "sky",
  awaiting_approval: "amber",
  blocked: "amber",
  completed: "green",
  failed: "red",
  cancelled: "neutral",
};

export function statusLabel(status: TaskStatus): string {
  return status.replace(/_/g, " ");
}

function testsLine(task: Task): string | null {
  const t = task.tests;
  if (!t) return null;
  if (t.passed !== undefined || t.failed !== undefined) {
    return `tests ${t.passed ?? 0} passed${t.failed ? `, ${t.failed} failed` : ""}`;
  }
  return t.exitCode !== undefined ? `tests exit ${t.exitCode}` : null;
}

/** The project's tasks (Plan mode → lf), each opening a live detail view. */
export function ProjectTasksPanel({ projectId }: { projectId: string }) {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setTasks(await tasksService.listForProject(projectId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load tasks.");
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
            <ClipboardList className="h-4 w-4 text-muted" /> Tasks
          </span>
        }
        description="Plans handed from chat to the lf CLI: status, files, tests and cost."
      />
      <PanelBody className="space-y-1">
        {error ? (
          <p role="alert" className="py-3 text-center text-sm text-muted">
            {error}{" "}
            <button type="button" onClick={() => void load()} className="font-medium text-brand hover:underline">
              Retry
            </button>
          </p>
        ) : tasks === null ? (
          <div aria-busy="true" className="h-12 animate-pulse rounded-lg bg-surface-2/60" />
        ) : tasks.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted">
            No tasks yet. Turn on Plan in a project chat, then use “Create task” on the reply.
          </p>
        ) : (
          tasks.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setOpenId(t.id)}
              className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left transition hover:bg-surface-2/60 focus-visible:outline-2 focus-visible:outline-brand"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Badge tone={TASK_TONE[t.status]}>{statusLabel(t.status)}</Badge>
                <span className="truncate text-sm text-ink">{t.title}</span>
              </span>
              <span className="shrink-0 text-[11px] tabular-nums text-faint">
                {[
                  t.filesChanged.length ? `${t.filesChanged.length} files` : null,
                  testsLine(t),
                  t.costMicro ? formatMicroPrecise(t.costMicro) : null,
                  timeAgo(t.updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>
          ))
        )}
      </PanelBody>
      {openId ? (
        <TaskDetail
          taskId={openId}
          onClose={() => {
            setOpenId(null);
            void load();
          }}
        />
      ) : null}
    </Panel>
  );
}

/** Task detail with an events timeline, polled by cursor while the task is open. */
export function TaskDetail({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [task, setTask] = useState<Task | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cursorRef = useRef(0);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function first() {
      try {
        const res = await tasksService.get(taskId);
        if (stop) return;
        setTask(res.task);
        setEvents(res.events);
        cursorRef.current = res.events.at(-1)?.cursor ?? 0;
        schedule(res.task.status);
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : "Could not load the task.");
      }
    }

    function schedule(status: TaskStatus) {
      if (stop || TERMINAL.includes(status)) return;
      timer = setTimeout(() => void poll(), POLL_MS);
    }

    async function poll() {
      try {
        const res = await tasksService.events(taskId, cursorRef.current);
        if (stop) return;
        if (res.events.length > 0) {
          cursorRef.current = res.cursor;
          setEvents((prev) => [...prev, ...res.events.filter((e) => !prev.some((p) => p.id === e.id))]);
        }
        setTask(res.task);
        schedule(res.task.status);
      } catch {
        // Keep polling through a blip; the cursor makes the next call catch up.
        if (!stop) timer = setTimeout(() => void poll(), POLL_MS * 2);
      }
    }

    void first();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [taskId]);

  async function act(kind: "offer" | "cancel") {
    if (!task || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = kind === "offer" ? await tasksService.offer(task.id, task.version) : await tasksService.cancel(task.id, task.version);
      setTask(next);
      const res = await tasksService.events(task.id, cursorRef.current);
      cursorRef.current = res.cursor;
      setEvents((prev) => [...prev, ...res.events.filter((e) => !prev.some((p) => p.id === e.id))]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }

  const open = task && !TERMINAL.includes(task.status);

  return (
    <Modal open onClose={onClose} title={task?.title ?? "Task"} className="max-w-2xl">
      {!task ? (
        error ? (
          <p role="alert" className="text-sm text-rose-500">
            {error}
          </p>
        ) : (
          <div aria-busy="true" className="h-24 animate-pulse rounded-lg bg-surface-2/60" />
        )
      ) : (
        <div className="max-h-[70vh] space-y-4 overflow-y-auto">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <Badge tone={TASK_TONE[task.status]}>{statusLabel(task.status)}</Badge>
            <span>v{task.version}</span>
            {task.deviceId ? <span>on {task.deviceId}</span> : null}
            {task.costMicro ? <span>{formatMicroPrecise(task.costMicro)}</span> : null}
            {task.baseBranch ? <span className="font-mono">{task.baseBranch}</span> : null}
            <span className="font-mono text-faint">{task.id}</span>
          </div>

          {task.requirements ? (
            <pre className="whitespace-pre-wrap rounded-lg bg-surface-2/50 p-3 font-sans text-xs leading-relaxed text-ink/90">
              {task.requirements}
            </pre>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <h4 className="mb-1 text-xs font-semibold text-ink">Proposed files</h4>
              {task.proposedFiles.length ? (
                <ul className="space-y-0.5 font-mono text-[11.5px] text-muted">
                  {task.proposedFiles.map((f) => (
                    <li key={f.path} title={f.reason}>
                      {f.path}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-faint">None listed.</p>
              )}
            </div>
            <div>
              <h4 className="mb-1 text-xs font-semibold text-ink">Acceptance tests</h4>
              {task.acceptanceTests.length ? (
                <ul className="space-y-0.5 font-mono text-[11.5px] text-muted">
                  {task.acceptanceTests.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-faint">None listed.</p>
              )}
            </div>
          </div>

          {task.filesChanged.length || task.tests ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <h4 className="mb-1 text-xs font-semibold text-ink">Files changed</h4>
                <ul className="space-y-0.5 font-mono text-[11.5px] text-muted">
                  {task.filesChanged.map((f) => (
                    <li key={f.path}>
                      {f.path}
                      {f.additions !== undefined || f.deletions !== undefined ? (
                        <span className="text-faint">
                          {" "}
                          +{f.additions ?? 0} −{f.deletions ?? 0}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
              {task.tests ? (
                <div>
                  <h4 className="mb-1 text-xs font-semibold text-ink">Latest tests</h4>
                  <p className="text-xs text-muted">{testsLine(task) ?? "reported"}</p>
                  {task.tests.command ? <p className="font-mono text-[11.5px] text-faint">{task.tests.command}</p> : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {task.status === "offered" || task.status === "draft" ? <LfCommands taskId={task.id} /> : null}

          <div>
            <h4 className="mb-1 text-xs font-semibold text-ink">Timeline</h4>
            <ol className="space-y-1.5 border-l border-border pl-3" aria-live="polite">
              {events.map((e) => (
                <li key={e.id} className="text-xs">
                  <span className="font-medium text-ink">{e.type.replace(/_/g, " ")}</span>
                  {e.status ? <span className="text-muted"> → {statusLabel(e.status)}</span> : null}
                  <span className="text-faint">
                    {" "}
                    · {e.actor}
                    {e.deviceId ? ` (${e.deviceId})` : ""} · {timeAgo(e.createdAt)}
                  </span>
                  {e.summary ? <p className="mt-0.5 text-muted">{e.summary}</p> : null}
                </li>
              ))}
            </ol>
            {open ? <p className="mt-2 text-[11px] text-faint">Updates appear here as the terminal reports them.</p> : null}
          </div>

          {error ? (
            <p role="alert" className="text-xs text-rose-500">
              {error}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            {task.status === "draft" ? (
              <Button size="sm" onClick={() => void act("offer")} loading={busy}>
                Offer to terminal
              </Button>
            ) : null}
            {open ? (
              <Button size="sm" variant="outline" onClick={() => void act("cancel")} disabled={busy}>
                Cancel task
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
