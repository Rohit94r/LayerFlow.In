"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, FileText, RefreshCw } from "@/components/ui/icons";
import type { BlackboardRecordDto } from "@layerflow/contracts";
import { cn } from "@/lib/utils";

/**
 * Shared blackboard, rendered as a running log.
 *
 * This panel is the visible proof of the whole multi-agent premise: one
 * agent's output becomes the next agent's input, and you can watch it happen.
 * A blackboard that works but cannot be seen is half-built — the user has to
 * be able to verify the claim rather than take it on trust.
 */

const TYPE_LABEL: Record<string, string> = {
  plan: "Plan",
  research: "Research",
  finding: "Finding",
  artifact: "Artifact",
  decision: "Decision",
  constraint: "Constraint",
  handoff: "Handoff",
  result: "Result",
};

export function BlackboardPanel({
  records,
  /** Polls while true. Off for a finished job — no point re-reading it. */
  live = false,
}: {
  records: BlackboardRecordDto[];
  live?: boolean;
}) {
  if (records.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted">
        Nothing shared yet. The first agent to finish writes here, and every
        later agent reads it instead of re-deriving the same context.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {live ? (
        <div className="flex items-center gap-1.5 text-[11px] text-dim">
          <RefreshCw className="h-3 w-3 animate-spin" />
          updating while the job runs
        </div>
      ) : null}
      {records.map((r) => (
        <Entry key={r.id} record={r} />
      ))}
    </div>
  );
}

function Entry({ record }: { record: BlackboardRecordDto }) {
  const [open, setOpen] = useState(false);
  const body = JSON.stringify(record.payload, null, 2);
  // Collapse anything long enough to swamp the panel — the point is the shape
  // of the finding, not a wall of JSON.
  const long = body.length > 320;
  const shown = long && !open ? `${body.slice(0, 320)}…` : body;

  return (
    <div className="rounded-lg border border-hairline bg-surface/50">
      <button
        type="button"
        onClick={() => long && setOpen((v) => !v)}
        className={cn(
          "flex w-full items-center gap-2 px-3 py-2 text-left",
          long && "cursor-pointer hover:bg-surface",
        )}
        aria-expanded={long ? open : undefined}
      >
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-brand">
          <FileText className="h-3 w-3" />
          {TYPE_LABEL[record.type] ?? record.type}
        </span>
        <span className="truncate font-mono text-[11px] text-muted">{record.key}</span>
        <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-dim">
          <Bot className="h-3 w-3" />
          {record.writtenBy}
          <span>v{record.version}</span>
        </span>
      </button>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words px-3 pb-2 text-[11px] leading-relaxed text-muted">
        {shown}
      </pre>
    </div>
  );
}

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

/**
 * True while a job is still doing something worth polling for.
 *
 * `blocked` is deliberately NOT active. It means the job is stopped waiting on
 * a person, and it may stay that way for an hour — polling every four seconds
 * for an hour is pure battery and bandwidth for a state that only changes when
 * somebody clicks a button. The approval panel handles its own refresh.
 *
 * Treating `blocked` as active was a bug: a job waiting on a human could
 * never stop its own timer.
 */
export function isActive(state: string | undefined): boolean {
  return !!state && !TERMINAL_STATES.has(state) && state !== "blocked";
}

/**
 * Poll a job timeline while it runs.
 *
 * Two decisions matter here:
 *
 *  - Polling stops for good the moment the job reaches a terminal state. A
 *    finished job never changes, and a timer that keeps polling it is pure
 *    battery and bandwidth.
 *
 *  - The interval is slow (4s default). This is a status view, not a live
 *    tail: someone watching a multi-agent run is reading it, not streaming
 *    every token.
 *
 * The in-flight flag lives in a ref so the interval callback never sees a
 * stale closure — a stale `active` is how polling hooks end up running
 * forever after the job finishes.
 */
export function useJobTimelinePolling<T>(
  fetcher: () => Promise<T>,
  /**
   * Decide from the LAST RECEIVED data whether to keep polling.
   *
   * Taking a predicate rather than a boolean is deliberate: the caller cannot
   * compute "is this active?" from the data it is about to receive without a
   * circular reference, and the staleness that workaround invites is exactly
   * what leaves a timer running against a finished job.
   */
  isStillActive: (data: T | null, fallback: boolean) => boolean,
  fallbackActive: boolean,
  intervalMs = 4000,
): { data: T | null; error: string | null; refresh: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  // Mirror of `data` for the interval callback. Written in an effect rather
  // than during render — assigning a ref while rendering is a React
  // anti-pattern that breaks under concurrent rendering.
  const latest = useRef<T | null>(null);
  useEffect(() => {
    latest.current = data;
  }, [data]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const load = useCallback(() => {
    fetcher()
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Could not refresh");
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load, tick]);

  useEffect(() => {
    if (!isStillActive(latest.current, fallbackActive)) return;

    const id = setInterval(() => {
      // Re-check through the ref: a stale closure would keep the timer alive
      // after the job reached a terminal state.
      if (!isStillActive(latest.current, fallbackActive)) {
        clearInterval(id);
        return;
      }
      load();
    }, intervalMs);

    return () => clearInterval(id);
     
     
  }, [isStillActive, fallbackActive, intervalMs, load]);

  return { data, error, refresh };
}
