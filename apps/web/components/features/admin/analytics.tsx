"use client";

import { Bug, DollarSign, Terminal, Users } from "@/components/ui/icons";
import { ErrorState } from "@/components/ui/error-state";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Stat } from "@/components/shared/stat";
import { formatMicroAsUsd } from "@/lib/api/money";
import { adminService } from "@/lib/services/admin";
import { useResource } from "./shared";

function Bars({ title, rows, total }: { title: string; rows: { day: string; count: number }[]; total?: number }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  const sum = rows.reduce((n, r) => n + r.count, 0);
  return (
    <Panel>
      <PanelHeader title={title} description={`${total ?? sum} in the last 30 days`} />
      <PanelBody>
        <div className="flex h-28 items-end gap-0.5" role="img" aria-label={`${title}, last 30 days`}>
          {rows.map((r) => (
            <div
              key={r.day}
              title={`${r.day}: ${r.count}`}
              className="min-h-px flex-1 rounded-sm bg-brand/80"
              style={{ height: `${Math.max(2, (r.count / max) * 100)}%`, opacity: r.count ? 1 : 0.25 }}
            />
          ))}
        </div>
        <div className="mt-1 flex justify-between text-[10px] text-faint">
          <span>{rows[0]?.day}</span>
          <span>{rows[rows.length - 1]?.day}</span>
        </div>
      </PanelBody>
    </Panel>
  );
}

function Breakdown({ title, rows }: { title: string; rows: { key: string; count: number }[] }) {
  return (
    <Panel>
      <PanelHeader title={title} />
      <PanelBody>
        {rows.length === 0 ? (
          <p className="text-xs text-muted">No installs yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {rows.map((r) => (
              <li key={r.key} className="flex justify-between text-xs">
                <span className="text-ink">{r.key}</span>
                <span className="tabular-nums text-muted">{r.count}</span>
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </Panel>
  );
}

/** GET /api/admin/telemetry: logins, signups, terminal installs, usage, bugs. */
export function AdminAnalytics() {
  const { data, error, loading, reload } = useResource(adminService.telemetry);
  if (loading) {
    return (
      <div className="grid gap-4 md:grid-cols-2">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }
  if (error || !data) {
    return <ErrorState title="Could not load analytics" description={error ?? undefined} onRetry={() => void reload()} />;
  }
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Logged in today" value={data.logins.activeToday} hint="distinct users, UTC" icon={<Users className="h-4 w-4" />} />
        <Stat label="Terminal installs" value={data.installs.total} hint="all time" icon={<Terminal className="h-4 w-4" />} />
        <Stat
          label="AI requests (30d)"
          value={data.usage.requests30d}
          hint={`${formatMicroAsUsd(data.usage.costMicro30d)} provider cost`}
          icon={<DollarSign className="h-4 w-4" />}
        />
        <Stat label="Open bugs" value={data.bugs.open} hint={`${data.bugs.total} logged`} icon={<Bug className="h-4 w-4" />} />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Bars title="Users logging in per day" rows={data.logins.perDay} />
        <Bars title="New signups per day" rows={data.signups.perDay} />
        <Bars title="Terminal installs per day" rows={data.installs.perDay} />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Breakdown title="Installs by platform" rows={data.installs.byOs} />
        <Breakdown title="Installs by lf version" rows={data.installs.byVersion} />
      </div>
    </div>
  );
}
