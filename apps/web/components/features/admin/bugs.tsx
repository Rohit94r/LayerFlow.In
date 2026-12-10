"use client";

import { useCallback, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { Panel, PanelBody } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { adminService } from "@/lib/services/admin";
import { adminErrorMessage, InlineStatus, useResource } from "./shared";

type Filter = "open" | "resolved" | "all";

/** Bug log: API errors, web crashes and lf reports, one row per distinct bug. */
export function AdminBugs() {
  const [filter, setFilter] = useState<Filter>("open");
  const load = useCallback(() => adminService.listBugs(filter), [filter]);
  const { data, error, loading, reload } = useResource(load);
  const [actionError, setActionError] = useState<string | null>(null);

  async function toggle(id: string, status: "open" | "resolved") {
    setActionError(null);
    try {
      await adminService.setBugStatus(id, status);
      await reload();
    } catch (err) {
      setActionError(adminErrorMessage(err));
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-1">
        {(["open", "resolved", "all"] as const).map((f) => (
          <Button key={f} size="sm" variant={filter === f ? "primary" : "secondary"} onClick={() => setFilter(f)}>
            {f}
          </Button>
        ))}
      </div>
      {actionError ? <InlineStatus tone="error">{actionError}</InlineStatus> : null}
      {loading ? (
        <SkeletonCard />
      ) : error || !data ? (
        <ErrorState title="Could not load bugs" description={error ?? undefined} onRetry={() => void reload()} />
      ) : data.length === 0 ? (
        <EmptyState title="No bugs here" description="Unhandled API errors, web crashes and lf reports show up here." />
      ) : (
        <div className="space-y-3">
          {data.map((b) => (
            <Panel key={b.id}>
              <PanelBody className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={b.source === "api" ? "red" : b.source === "web" ? "amber" : "neutral"}>{b.source}</Badge>
                  <Badge tone="neutral">×{b.occurrences}</Badge>
                  {b.version ? <Badge tone="neutral">v{b.version}</Badge> : null}
                  <span className="ml-auto text-xs text-muted">last seen {new Date(b.lastSeenAt).toLocaleString()}</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void toggle(b.id, b.status === "open" ? "resolved" : "open")}
                  >
                    {b.status === "open" ? "Mark resolved" : "Reopen"}
                  </Button>
                </div>
                <p className="text-sm font-medium text-ink">{b.message}</p>
                {b.url ? <p className="text-xs text-muted">{b.url}</p> : null}
                {b.stack ? (
                  <details className="text-xs text-muted">
                    <summary className="cursor-pointer">Stack trace</summary>
                    <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3">{b.stack}</pre>
                  </details>
                ) : null}
              </PanelBody>
            </Panel>
          ))}
        </div>
      )}
    </div>
  );
}
