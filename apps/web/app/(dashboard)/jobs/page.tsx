import { EmptyState } from "@/components/ui/empty-state";
import { Layers } from "@/components/ui/icons";
import { jobsService, formatUsd } from "@/lib/services/jobs";
import { BudgetBar, JobLink, OriginBadge, StatePill, timeAgo } from "@/components/features/jobs/job-parts";

export const metadata = { title: "Jobs — LayerFlow" };

/**
 * Jobs list.
 *
 * This screen exists to make the unified container visible. Before it, cost
 * was split across chat history, terminal runs and the agents page — three
 * numbers that never added up to one answer. Here they are one row each.
 */
export default async function JobsPage() {
  const { jobs } = await jobsService.list({ limit: 50 });

  if (jobs.length === 0) {
    return (
      <EmptyState
        icon={<Layers className="h-6 w-6" />}
        title="No jobs yet"
        description="A job is created when you chat, run a command in the terminal, or dispatch an agent. Each one carries its own budget, participants and audit trail."
      />
    );
  }

  const totalSpent = jobs.reduce((sum, j) => sum + j.spentMicro, 0);
  const active = jobs.filter((j) => j.state === "running" || j.state === "open").length;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink">Jobs</h1>
          <p className="mt-1 text-sm text-muted">
            Every piece of work, whichever surface ran it.
          </p>
        </div>
        <div className="flex items-center gap-5 text-right">
          <Stat label="Total" value={String(jobs.length)} />
          <Stat label="Active" value={String(active)} />
          <Stat label="Spend" value={formatUsd(totalSpent)} />
        </div>
      </header>

      <div className="overflow-hidden rounded-xl border border-hairline">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-hairline text-[11px] uppercase tracking-wide text-dim">
              <th className="px-4 py-2.5 font-medium">Job</th>
              <th className="px-4 py-2.5 font-medium">State</th>
              <th className="hidden px-4 py-2.5 font-medium sm:table-cell">Started</th>
              <th className="px-4 py-2.5 font-medium">Budget</th>
              <th className="px-4 py-2.5 text-right font-medium">Spent</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr
                key={job.id}
                className="border-b border-hairline last:border-0 transition-colors hover:bg-surface/60"
              >
                <td className="px-4 py-3">
                  <JobLink
                    jobId={job.id}
                    className="block max-w-md truncate font-medium text-ink hover:text-brand"
                  >
                    {job.title || job.objective?.slice(0, 60) || "Untitled job"}
                  </JobLink>
                  <div className="mt-0.5">
                    <OriginBadge origin={job.origin} />
                    <span className="ml-2 text-[11px] text-dim">{timeAgo(job.createdAt)}</span>
                  </div>
                </td>
                <td className="px-4 py-3">
                  <StatePill state={job.state} />
                </td>
                <td className="hidden px-4 py-3 text-xs text-muted sm:table-cell">
                  {new Date(job.createdAt).toLocaleString()}
                </td>
                <td className="w-56 px-4 py-3">
                  <BudgetBar
                    budgetMicro={job.budgetMicro}
                    spentMicro={job.spentMicro}
                    reservedMicro={job.reservedMicro}
                  />
                </td>
                <td className="px-4 py-3 text-right font-medium tabular-nums text-ink">
                  {formatUsd(job.spentMicro)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-dim">{label}</div>
      <div className="text-lg font-semibold tabular-nums text-ink">{value}</div>
    </div>
  );
}