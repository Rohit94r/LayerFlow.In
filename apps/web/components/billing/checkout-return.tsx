"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, AlertTriangle } from "@/components/ui/icons";
import { appConfig } from "@/lib/config/site";

const POLL_MS = 3_000;
const MAX_POLLS = 10;

/**
 * The banner after Dodo checkout sends the user back to
 * `/billing?status=success|cancelled`.
 *
 * The plan only changes once the verified webhook lands, which can trail the
 * redirect by a few seconds. While the plan still reads "free" after a
 * successful payment, re-render the server page every few seconds instead of
 * telling a paying customer they are on the free plan.
 */
export function CheckoutReturn({
  status,
  planActive,
  planLabel,
}: {
  status: "success" | "cancelled";
  planActive: boolean;
  planLabel: string;
}) {
  const router = useRouter();
  const [polls, setPolls] = useState(0);
  const waiting = status === "success" && !planActive && polls < MAX_POLLS;

  useEffect(() => {
    if (!waiting) return;
    const t = window.setTimeout(() => {
      setPolls((n) => n + 1);
      router.refresh();
    }, POLL_MS);
    return () => window.clearTimeout(t);
  }, [waiting, polls, router]);

  if (status === "cancelled") {
    return (
      <div role="status" className="rounded-2xl border border-border bg-surface-2/60 px-5 py-4 text-sm text-muted">
        Checkout was cancelled. Nothing was charged; your plan is unchanged.
      </div>
    );
  }

  if (planActive) {
    return (
      <div
        role="status"
        className="flex items-start gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.06] px-5 py-4"
      >
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
        <div>
          <p className="text-sm font-semibold text-ink">You&apos;re on {planLabel}. Thank you!</p>
          <p className="mt-0.5 text-xs text-muted">Your receipt is on its way by email. The new limits apply now.</p>
        </div>
      </div>
    );
  }

  if (waiting) {
    return (
      <div role="status" className="flex items-start gap-3 rounded-2xl border border-brand/30 bg-brand/[0.06] px-5 py-4">
        <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-brand" aria-hidden />
        <div>
          <p className="text-sm font-semibold text-ink">Payment received. Activating your plan…</p>
          <p className="mt-0.5 text-xs text-muted">This usually takes a few seconds. The page updates by itself.</p>
        </div>
      </div>
    );
  }

  return (
    <div role="alert" className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] px-5 py-4">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden />
      <div>
        <p className="text-sm font-semibold text-ink">Your payment is still being confirmed</p>
        <p className="mt-0.5 text-xs text-muted">
          Refresh this page in a minute. If the plan has not changed by then, email{" "}
          <a className="text-brand hover:underline" href={`mailto:${appConfig.supportEmail}`}>
            {appConfig.supportEmail}
          </a>{" "}
          and we will sort it out.
        </p>
      </div>
    </div>
  );
}
