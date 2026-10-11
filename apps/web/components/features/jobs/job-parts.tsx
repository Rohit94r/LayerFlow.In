import Link from "next/link";
import { Layers, Bot, TerminalSquare, AiChat, Globe } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import type { JobOriginWire } from "@layerflow/contracts";

/**
 * Shared presentation for a job's state, origin and budget.
 *
 * Lives in its own file because the list and the timeline both render them,
 * and a status pill that differs by one shade between the two screens is the
 * kind of thing nobody notices until a customer points at it.
 */

const STATE_STYLE: Record<string, { label: string; cls: string }> = {
  open: { label: "Open", cls: "text-muted border-hairline" },
  running: { label: "Running", cls: "text-brand border-brand/40 bg-brand/5" },
  blocked: { label: "Blocked", cls: "text-red-500 border-red-500/40 bg-red-500/5" },
  completed: { label: "Completed", cls: "text-emerald-500 border-emerald-500/40 bg-emerald-500/5" },
  failed: { label: "Failed", cls: "text-red-500 border-red-500/40 bg-red-500/5" },
  cancelled: { label: "Cancelled", cls: "text-muted border-hairline" },
};

export function StatePill({ state }: { state: string }) {
  const s = STATE_STYLE[state] ?? STATE_STYLE.open;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
        s.cls,
      )}
    >
      {s.label}
    </span>
  );
}

const ORIGIN_META: Record<string, { label: string; Icon: typeof Layers }> = {
  chat: { label: "Chat", Icon: AiChat },
  terminal: { label: "Terminal", Icon: TerminalSquare },
  agent: { label: "Agents", Icon: Bot },
  api: { label: "API", Icon: Globe },
};

/**
 * Where the job started. This is the whole point of the unified container, so
 * it is shown rather than buried — a user should be able to see at a glance
 * that a browser thread and a terminal run are the same piece of work.
 */
export function OriginBadge({ origin }: { origin: JobOriginWire }) {
  const meta = ORIGIN_META[origin] ?? ORIGIN_META.chat;
  const { Icon } = meta;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted">
      <Icon className="h-3 w-3" />
      {meta.label}
    </span>
  );
}

/**
 * Budget bar.
 *
 * Shows spent against the ceiling, and segments the bar between settled and
 * in-flight (reserved) spend. Without that split a bar at 70% is ambiguous —
 * is that money already gone, or money claimed by a running agent? The answer
 * matters when the thing you are watching is spending on its own.
 */
export function BudgetBar({
  budgetMicro,
  spentMicro,
  reservedMicro,
}: {
  budgetMicro: number | null;
  spentMicro: number;
  reservedMicro: number;
}) {
  if (!budgetMicro) {
    return (
      <span className="text-[11px] text-dim" title="No ceiling set on this job">
        no ceiling
      </span>
    );
  }

  const spent = Math.min(spentMicro, budgetMicro);
  const reserved = Math.min(Math.max(reservedMicro, 0), budgetMicro - spent);
  const spentPct = (spent / budgetMicro) * 100;
  const reservedPct = (reserved / budgetMicro) * 100;
  const remaining = Math.max(0, budgetMicro - spent - reserved);

  return (
    <div className="w-full">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-hairline">
        <div className="flex h-full">
          <div
            className="h-full bg-brand"
            style={{ width: `${spentPct}%` }}
            title="Settled"
          />
          <div
            className="h-full bg-brand/40"
            style={{ width: `${reservedPct}%` }}
            title="In flight (reserved)"
          />
        </div>
      </div>
      <div className="mt-1 flex items-center justify-between text-[11px] text-dim">
        <span>
          {formatUsdShort(spent)} spent
          {reserved > 0 ? ` · ${formatUsdShort(reserved)} in flight` : ""}
        </span>
        <span>{formatUsdShort(remaining)} left</span>
      </div>
    </div>
  );
}

function formatUsdShort(micro: number): string {
  const usd = micro / 1_000_000;
  if (usd === 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  if (usd < 1) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(2)}`;
}

/** Relative time without pulling in a date library. */
export function timeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Link into a job's timeline.
 *
 * Takes only the id: the origin is rendered by OriginBadge beside it, so
 * accepting it here too would invite the two to disagree.
 */
export function JobLink({
  jobId,
  children,
  className,
}: {
  jobId: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link href={`/jobs/${jobId}`} className={className}>
      {children}
    </Link>
  );
}