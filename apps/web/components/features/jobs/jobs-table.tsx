import type { JobDto } from "@layerflow/contracts";
import { formatUsd } from "@/lib/services/jobs";
import { BudgetBar, JobLink, OriginBadge, StatePill, timeAgo } from "./job-parts";

/**
 * Every job, whichever surface ran it (chat, terminal, agent), one row each.
 * Shown on Activity; it used to be a page of its own at /jobs.
 */
export function JobsTable({ jobs }: { jobs: JobDto[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-border text-[11px] uppercase tracking-wide text-faint">
            <th className="px-4 py-2.5 font-medium">Job</th>
            <th className="px-4 py-2.5 font-medium">State</th>
            <th className="hidden px-4 py-2.5 font-medium md:table-cell">Budget</th>
            <th className="px-4 py-2.5 text-right font-medium">Spent</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.id} className="border-b border-border transition-colors last:border-0 hover:bg-surface-2/40">
              <td className="px-4 py-3">
                <JobLink jobId={job.id} className="block max-w-md truncate font-medium text-ink hover:text-brand">
                  {job.title || job.objective?.slice(0, 60) || "Untitled job"}
                </JobLink>
                <div className="mt-0.5">
                  <OriginBadge origin={job.origin} />
                  <span className="ml-2 text-[11px] text-faint">{timeAgo(job.createdAt)}</span>
                </div>
              </td>
              <td className="px-4 py-3">
                <StatePill state={job.state} />
              </td>
              <td className="hidden w-56 px-4 py-3 md:table-cell">
                <BudgetBar budgetMicro={job.budgetMicro} spentMicro={job.spentMicro} reservedMicro={job.reservedMicro} />
              </td>
              <td className="px-4 py-3 text-right font-medium tabular-nums text-ink">{formatUsd(job.spentMicro)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
