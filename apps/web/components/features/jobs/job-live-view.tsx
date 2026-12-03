"use client";

import Link from "next/link";
import { Layers, RefreshCw, AlertTriangle, Loader2 } from "@/components/ui/icons";
import { jobsService } from "@/lib/services/jobs";
import { useState } from "react";
import { cn } from "@/lib/utils";
import {
  BudgetBar,
  OriginBadge,
  StatePill,
  timeAgo,
} from "@/components/features/jobs/job-parts";
import {
  BlackboardPanel,
  isActive,
  useJobTimelinePolling,
} from "@/components/features/jobs/blackboard-panel";
import {
  ApprovalHistory,
  ApprovalPanel,
} from "@/components/features/jobs/approval-panel";

/**
 * Live job view.
 *
 * The server component renders the first frame so the page is useful without
 * JavaScript; this takes over for a running job and polls until it finishes.
 *
 * Two states are handled deliberately:
 *   - a running job polls, and stops permanently on the first terminal state
 *   - a finished job renders once and never re-fetches
 */
export function JobLiveView({ jobId, initialState }: { jobId: string; initialState: string }) {
  const { data, error, refresh } = useJobTimelinePolling(
    () => jobsService.timeline(jobId),
    (d) => isActive(d?.job.state),
    isActive(initialState),
  );

  if (error && !data) {
    return (
      <div className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
        <div>
          <p className="text-sm font-medium text-ink">Could not load this job</p>
          <p className="mt-0.5 text-xs text-muted">{error}</p>
          <button
            type="button"
            onClick={refresh}
            className="mt-2 text-xs font-medium text-brand hover:underline"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-hairline px-4 py-8 text-center text-sm text-muted">
        Loading job…
      </div>
    );
  }

  const { job, agents, transitions, blackboard, budget, approvals } = data;
  const running = isActive(job.state);
  const pending = approvals.find((a) => a.status === "pending");

  return (
    <div className="space-y-6">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-ink">
            {job.title || job.objective?.slice(0, 80) || "Untitled job"}
          </h1>
          <StatePill state={job.state} />
          {running ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-dim">
              <RefreshCw className="h-3 w-3 animate-spin" />
              live
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-muted">
          <OriginBadge origin={job.origin} />
          <span>started {timeAgo(job.createdAt)}</span>
          <Link
            href="/history"
            className="inline-flex items-center gap-1 text-[11px] text-dim hover:text-brand"
          >
            <Layers className="h-3 w-3" />
            all activity
          </Link>
          <span className="font-mono text-[11px] text-dim">{job.id}</span>
        </div>
        {job.objective ? (
          <p className="max-w-3xl rounded-lg border border-hairline bg-surface/60 px-4 py-3 text-sm text-muted">
            {job.objective}
          </p>
        ) : null}
      </header>

      {/* What the job needs from a person comes before anything else. A
          stopped job that renders as "running" is the failure this replaces. */}
      {pending ? (
        <ApprovalPanel approval={pending} onDecided={refresh} />
      ) : null}

      {!pending && (job.state === "open" || job.state === "blocked") ? (
        <RunControls jobId={job.id} state={job.state} onDone={refresh} />
      ) : null}

      <section className="rounded-xl border border-hairline p-4">
        <h2 className="mb-3 text-sm font-semibold text-ink">Budget</h2>
        <BudgetBar
          budgetMicro={budget.budgetMicro}
          spentMicro={budget.spentMicro}
          reservedMicro={budget.reservedMicro}
        />
      </section>

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <div className="space-y-6">
          <section>
            <h2 className="mb-1 text-sm font-semibold text-ink">Shared context</h2>
            <p className="mb-3 text-xs text-muted">
              What each step wrote for the ones after it. Nobody re-derives this.
            </p>
            <BlackboardPanel records={blackboard} live={running} />
          </section>

          <section>
            <h2 className="mb-3 text-sm font-semibold text-ink">Timeline</h2>
            <ol className="relative space-y-0 border-l border-hairline pl-5">
              {transitions.map((t) => (
                <li key={t.id} className="relative pb-5 last:pb-0">
                  <span className="absolute -left-[25px] top-1 h-2 w-2 rounded-full bg-brand/60" />
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-sm font-medium text-ink">{t.toState}</span>
                    {t.fromState ? (
                      <span className="text-[11px] text-dim">from {t.fromState}</span>
                    ) : null}
                    <span className="ml-auto text-[11px] text-dim">{timeAgo(t.createdAt)}</span>
                  </div>
                  {t.reason ? <p className="mt-0.5 text-xs text-muted">{t.reason}</p> : null}
                </li>
              ))}
              {transitions.length === 0 ? (
                <li className="pb-0 text-sm text-muted">No activity recorded yet.</li>
              ) : null}
            </ol>
          </section>
        </div>

        <section>
          <h2 className="mb-3 text-sm font-semibold text-ink">Steps</h2>
          {agents.length === 0 ? (
            <p className="text-sm text-muted">
              No steps composed yet. Add participants to run this job as a
              pipeline.
            </p>
          ) : (
            <ul className="space-y-2">
              {agents.map((a) => (
                <li
                  key={a.id}
                  className="rounded-lg border border-hairline bg-surface/50 px-3 py-2.5"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-ink">{a.role}</span>
                    <span className="ml-auto text-[11px] text-dim">{a.status}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-dim">
                    <span className="tabular-nums">
                      {((a.costMicro ?? 0) / 1_000_000).toFixed(4)} USD
                    </span>
                    {a.permissions.length > 0 ? (
                      <span>{a.permissions.length} permission{a.permissions.length === 1 ? "" : "s"}</span>
                    ) : (
                      <span>unrestricted</span>
                    )}
                    {a.parentAgentId ? <span>· delegated</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        <ApprovalHistory approvals={approvals} />
      </div>
    </div>
  );
}

/**
 * Start or resume a job.
 *
 * Shown only when there is genuinely something to do — a job that is blocked
 * on an approval shows the approval panel instead, and a running job shows
 * neither. A button that is always visible teaches people that buttons do
 * nothing.
 */
function RunControls({
  jobId,
  state,
  onDone,
}: {
  jobId: string;
  state: string;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      await jobsService.start(jobId);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start this job");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-hairline px-4 py-3">
      <button
        type="button"
        onClick={start}
        disabled={busy}
        className={cn(
          "inline-flex items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white",
          "disabled:opacity-60",
        )}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {state === "blocked" ? "Resume" : "Run pipeline"}
      </button>
      <span className="text-[11px] text-dim">
        This dispatches real model calls and spends from the job budget.
      </span>
      {error ? <span className="text-xs text-red-500">{error}</span> : null}
    </div>
  );
}