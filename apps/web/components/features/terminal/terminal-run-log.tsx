import { runsService } from "@/lib/services/runs";
import { syncService } from "@/lib/services/sync";
import { Badge } from "@/components/ui/badge";
import { Clock } from "@/components/ui/icons";
import { formatMoney, timeAgo } from "@/lib/data/providers";

/**
 * Sync operations and recent runs — the "why did that not happen?" view.
 *
 * Split out of the terminal page and loaded on demand, because it answers a
 * question you have only *after* something failed. It was previously a
 * permanent half of the page, pushing the thing you actually came to use below
 * the fold.
 */

export async function TerminalRunLog() {
  const [ops, runs] = await Promise.all([
    syncService.operationsServer({ limit: 20 }).catch(() => null),
    runsService.list({ limit: 25 }).catch(() => null),
  ]);

  const operations = ops?.operations ?? [];
  const recentRuns = runs?.runs ?? [];

  if (operations.length === 0 && recentRuns.length === 0) {
    return (
      <p className="border-t border-border px-5 py-8 text-center text-xs text-muted">
        Nothing yet. Commands you run and patches you generate show up here.
      </p>
    );
  }

  return (
    <div className="grid gap-px border-t border-border bg-border lg:grid-cols-2">
      <div className="bg-surface">
        <h2 className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-muted">
          Sync activity
        </h2>
        {operations.length === 0 ? (
          <p className="px-5 pb-5 text-xs text-faint">No syncs.</p>
        ) : (
          <ul className="max-h-72 divide-y divide-border overflow-y-auto">
            {operations.map((op) => (
              <li key={op.op_id} className="flex items-center gap-3 px-5 py-2.5">
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                  {op.entity}/{op.entity_id.slice(0, 8)}
                </span>
                <span className="shrink-0 text-[10.5px] text-faint">
                  {timeAgo(op.created_at)}
                </span>
                <Badge
                  tone={
                    op.state === "synced"
                      ? "mint"
                      : op.state === "pending"
                        ? "amber"
                        : "neutral"
                  }
                >
                  {op.state}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="bg-surface">
        <h2 className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-muted">
          Recent runs
        </h2>
        {recentRuns.length === 0 ? (
          <p className="px-5 pb-5 text-xs text-faint">No runs yet.</p>
        ) : (
          <ul className="max-h-72 divide-y divide-border overflow-y-auto">
            {recentRuns.map((run) => (
              <li key={run.id} className="px-5 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[12px] text-ink">
                    {run.model.includes("/")
                      ? run.model.slice(run.model.lastIndexOf("/") + 1)
                      : run.model}
                  </span>
                  <Badge
                    tone={
                      run.status === "succeeded"
                        ? "mint"
                        : run.status === "failed" || run.status === "blocked"
                          ? "red"
                          : "neutral"
                    }
                  >
                    {run.status}
                  </Badge>
                </div>
                <p className="mt-0.5 text-[10.5px] text-faint">
                  <Clock className="mr-0.5 inline h-2.5 w-2.5" />
                  {timeAgo(run.createdAt)} ·{" "}
                  {formatMoney(run.costMicro / 1_000_000)} ·{" "}
                  {run.inputTokens + run.outputTokens} tokens
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
