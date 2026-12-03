"use client";

import Link from "next/link";
import { PLATFORM_PROVIDER_IDS } from "@layerflow/contracts";
import { Bot, DollarSign, Layers, Users } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { ErrorState } from "@/components/ui/error-state";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Stat } from "@/components/shared/stat";
import { formatMicroAsUsd } from "@/lib/api/money";
import { adminService } from "@/lib/services/admin";
import { CapBar, useResource } from "./shared";

/** GET /api/admin/overview — the operator's one-screen health check. */
export function AdminOverview() {
  const { data, error, loading, reload } = useResource(adminService.overview);

  if (loading) {
    return (
      <div className="grid gap-4 md:grid-cols-2">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }
  if (error || !data) {
    return <ErrorState title="Could not load the overview" description={error ?? undefined} onRetry={() => void reload()} />;
  }

  const providers = new Map(data.providers.map((p) => [p.provider, p]));
  const enabledCount = data.providers.filter((p) => p.configured && p.enabled).length;

  return (
    <div className="space-y-4">
      {data.aiPaused || data.agentsPaused ? (
        <div role="status" className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
          {data.aiPaused ? "Platform AI is paused — every managed call is refused. " : ""}
          {data.agentsPaused ? "Agents are paused — the worker skips all runs. " : ""}
          <Link href="/admin/settings" className="font-medium underline">
            Change in Settings
          </Link>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat
          label="Users"
          value={data.users.total}
          hint={`${data.users.verified} verified · ${data.users.suspended} suspended`}
          icon={<Users className="h-4 w-4" />}
        />
        <Stat label="Paying" value={data.paying} hint="active paid plans" icon={<DollarSign className="h-4 w-4" />} />
        <Stat
          label="Agents"
          value={data.agents.total}
          hint={`${data.agents.scheduled} scheduled · ${data.agents.runningNow} running`}
          icon={<Bot className="h-4 w-4" />}
        />
        <Stat
          label="Queue waiting"
          value={data.queue.waiting}
          hint={`${data.queue.active} active · ${data.queue.delayed} delayed · ${data.queue.failed} failed`}
          icon={<Layers className="h-4 w-4" />}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Platform spend"
            description="Managed (platform-key) spend against the global caps."
            action={
              <Link href="/admin/settings" className="text-xs font-medium text-brand hover:underline">
                Edit caps
              </Link>
            }
          />
          <PanelBody className="space-y-4">
            <CapBar label="Today (UTC)" spent={data.spend.todayMicro} cap={data.spend.globalDailyCapMicro} format={formatMicroAsUsd} />
            <CapBar label="This month" spent={data.spend.monthMicro} cap={data.spend.globalMonthlyCapMicro} format={formatMicroAsUsd} />
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title="Providers"
            description={`${enabledCount} of ${PLATFORM_PROVIDER_IDS.length} serving traffic.`}
            action={
              <Link href="/admin/providers" className="text-xs font-medium text-brand hover:underline">
                Manage
              </Link>
            }
          />
          <PanelBody>
            <ul className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
              {PLATFORM_PROVIDER_IDS.map((id) => {
                const p = providers.get(id);
                const state = !p?.configured ? "no key" : p.enabled ? "on" : "off";
                return (
                  <li key={id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate text-ink">{id}</span>
                    <Badge tone={state === "on" ? "green" : state === "off" ? "amber" : "neutral"}>{state}</Badge>
                  </li>
                );
              })}
            </ul>
          </PanelBody>
        </Panel>
      </div>

      <Panel>
        <PanelBody className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium text-muted">Kill switches</span>
          <Badge tone={data.aiPaused ? "red" : "green"}>AI {data.aiPaused ? "paused" : "running"}</Badge>
          <Badge tone={data.agentsPaused ? "red" : "green"}>Agents {data.agentsPaused ? "paused" : "running"}</Badge>
        </PanelBody>
      </Panel>
    </div>
  );
}
