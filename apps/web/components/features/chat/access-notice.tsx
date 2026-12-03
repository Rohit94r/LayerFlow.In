"use client";

/**
 * Chat access notice — the onboarding + limit surface.
 *
 * Shown inside the chat thread when the user can't (or soon can't) use a model:
 *
 *   variant="no-keys"  → no model is reachable (no healthy platform or own
 *      key). A one-line notice that says so and links to Settings → Keys.
 *
 *   variant="limit"     → 402: the plan's AI spend cap is used up. Options:
 *      upgrade the plan (/billing) or bring your own key (/keys). The cap is
 *      the plan's, so there is no "raise your cap" here.
 *   variant="suspended" → 403: the account was suspended by an operator.
 *   variant="paused"    → AI was paused for everyone by an operator.
 */

import Link from "next/link";
import { AlertTriangle, ArrowRight, KeyRound, TrendingUp } from "@/components/ui/icons";
import { appConfig } from "@/lib/config/site";
import { cn } from "@/lib/utils";

export type AccessNoticeVariant = "no-keys" | "limit" | "suspended" | "paused";

export function ChatAccessNotice({
  variant,
  message,
  onDismiss,
  className,
}: {
  variant: AccessNoticeVariant;
  /** Optional server-provided detail (e.g. the limit message). */
  message?: string;
  onDismiss?: () => void;
  className?: string;
}) {
  if (variant === "no-keys") {
    // One line, not a two-card panel: it sits above the composer, and on a
    // phone the old panel took the whole message area. It also no longer
    // offers "Start chatting now" — when no model is reachable, switching the
    // chat to Auto changes nothing, so that button was a promise it could not
    // keep.
    return (
      <div
        className={cn(
          "flex items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-[12.5px]",
          className,
        )}
        role="status"
      >
        <KeyRound className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        <p className="min-w-0 flex-1 leading-snug text-ink">
          No AI model is reachable right now, so replies will fail.{" "}
          <span className="text-muted">You can add your own provider key meanwhile.</span>
        </p>
        <Link
          href="/settings/keys"
          className="inline-flex shrink-0 items-center gap-1 font-semibold text-brand underline-offset-2 hover:underline"
        >
          Add a key <ArrowRight className="h-3 w-3" />
        </Link>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="shrink-0 rounded text-faint transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
          >
            ✕
          </button>
        ) : null}
      </div>
    );
  }

  const dismiss = onDismiss ? (
    <button
      type="button"
      onClick={onDismiss}
      aria-label="Dismiss"
      className="shrink-0 rounded text-faint transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
    >
      ✕
    </button>
  ) : null;

  if (variant === "suspended" || variant === "paused") {
    const suspended = variant === "suspended";
    return (
      <div className={cn("rounded-2xl border border-amber-500/25 bg-amber-500/[0.06] p-4", className)} role="alert">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-amber-500">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink">
              {suspended ? "Your account is suspended" : "AI is paused right now"}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-muted">{message}</p>
            {suspended ? (
              <a
                href={`mailto:${appConfig.supportEmail}`}
                className="mt-2 inline-flex items-center gap-1 text-[11.5px] font-semibold text-brand hover:underline"
              >
                Contact {appConfig.supportEmail} <ArrowRight className="h-3 w-3" />
              </a>
            ) : null}
          </div>
          {dismiss}
        </div>
      </div>
    );
  }

  // variant === "limit" — the plan's AI spend cap (402). The cap is set by
  // the plan, not by the user, so the ways forward are a bigger plan or the
  // user's own provider key.
  return (
    <div className={cn("rounded-2xl border border-rose-500/25 bg-rose-500/[0.06] p-4", className)} role="alert">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/10 text-rose-400">
          <AlertTriangle className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-ink">You&apos;ve reached your plan&apos;s AI limit</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {message ?? "You've used this period's AI allowance on your plan."} Two ways to keep going:
          </p>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <Link
              href="/billing"
              className="rounded-xl border border-border bg-surface p-3 transition-colors hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-brand"
            >
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-brand" />
                <p className="text-xs font-semibold text-ink">Upgrade your plan</p>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                A bigger plan comes with a bigger monthly AI allowance.
              </p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-brand">
                See plans <ArrowRight className="h-3 w-3" />
              </span>
            </Link>

            <Link
              href="/settings/keys"
              className="rounded-xl border border-border bg-surface p-3 transition-colors hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-brand"
            >
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-brand" />
                <p className="text-xs font-semibold text-ink">Use your own key</p>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                Add an OpenAI, Anthropic or other provider key. Your own keys don&apos;t count against the plan limit.
              </p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-brand">
                Add a key <ArrowRight className="h-3 w-3" />
              </span>
            </Link>
          </div>

          <p className="mt-2.5 text-[11px] text-faint">The allowance resets at the start of your next billing period.</p>
        </div>
        {dismiss}
      </div>
    </div>
  );
}
