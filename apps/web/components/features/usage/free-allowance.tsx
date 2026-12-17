"use client";

import { useEffect, useState } from "react";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Badge } from "@/components/ui/badge";
import { formatMicroAsUsd } from "@/lib/api/money";
import { usageService, type UsageAllowance } from "@/lib/services/usage";

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

/**
 * What this account can still use: free hosted models (tokens per day) and,
 * on a paid plan or trial, LayerFlow-paid models (dollars per month). Every
 * key in the workspace, the web chat and agents share these.
 */
export function FreeAllowance() {
  const [data, setData] = useState<UsageAllowance | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    usageService.allowance().then(setData, () => setFailed(true));
  }, []);

  if (failed || !data) return null;
  const { free, managed } = data;
  const pct = free.limitTokens > 0 ? Math.min(100, Math.round((free.usedTokens / free.limitTokens) * 100)) : 0;
  const resets = new Date(free.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <Panel>
      <PanelHeader
        title="Your free allowance"
        description="Free hosted models cost nothing: each account gets a daily token allowance. Every key, the web chat and agents share it."
        action={<Badge tone={free.limitTokens > 0 ? "mint" : "neutral"}>{free.limitTokens > 0 ? "Free models on" : "Free models off"}</Badge>}
      />
      <PanelBody className="space-y-3">
        {free.limitTokens > 0 ? (
          <div>
            <div className="flex items-baseline justify-between text-xs">
              <span className="font-medium text-ink">
                {fmt(free.remainingTokens)} of {fmt(free.limitTokens)} free tokens left today
              </span>
              <span className="text-faint">resets {resets}</span>
            </div>
            <div
              className="mt-2 h-2 overflow-hidden rounded-full bg-surface-2"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Free tokens used today"
            >
              <div className="h-full rounded-full bg-brand" style={{ width: `${pct}%` }} />
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted">The operator has not switched free models on yet.</p>
        )}
        <p className="text-[11px] text-faint">
          {managed.allowanceMicro > 0
            ? `Premium models: ${formatMicroAsUsd(managed.allowanceMicro)} included this month on your ${managed.plan} plan${managed.trialRemainingMicro > 0 ? " (with trial credit)" : ""}.`
            : `Premium models are not included on the ${managed.plan} plan. Upgrade, or add your own provider key.`}
        </p>
      </PanelBody>
    </Panel>
  );
}
