"use client";

/**
 * Chat access notice — the onboarding + limit surface.
 *
 * Shown inside the chat thread when the user can't (or soon can't) use a model:
 *
 *   variant="no-keys"  → no AI provider is usable yet. Two clear options:
 *      1) "Start with LayerFlow's keys" — free platform keys, zero setup.
 *      2) "Add your own key" — BYOK under API Keys → Private own keys.
 *
 *   variant="limit"    → a usage limit was hit (daily demo cap or budget cap).
 *      Two clear options: "Upgrade plan" (Pro checkout) or "Top up"
 *      (raise your budget cap). Nothing here charges money on its own.
 *
 * The same two-option mental model the founder asked for: platform keys vs
 * BYOK to get in, and upgrade vs top-up when a limit is reached.
 */

import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  KeyRound,
  Sparkles,
  TrendingUp,
  Wallet,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type AccessNoticeVariant = "no-keys" | "limit";

export function ChatAccessNotice({
  variant,
  message,
  onUsePlatformKeys,
  onDismiss,
  className,
}: {
  variant: AccessNoticeVariant;
  /** Optional server-provided detail (e.g. the limit message). */
  message?: string;
  /** For "no-keys": switch the session to Auto so platform keys are used. */
  onUsePlatformKeys?: () => void;
  onDismiss?: () => void;
  className?: string;
}) {
  if (variant === "no-keys") {
    return (
      <div
        className={cn("rounded-2xl border border-amber-500/25 bg-amber-500/[0.06] p-4", className)}
        role="status"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-amber-400">
            <KeyRound className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink">No AI provider key is set up yet</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              You have two ways to start chatting — pick either one:
            </p>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-brand" />
                  <p className="text-xs font-semibold text-ink">1. Use LayerFlow&apos;s keys</p>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted">
                  Free, no provider account needed. We route to a working model for you.
                </p>
                {onUsePlatformKeys ? (
                  <Button size="sm" variant="secondary" className="mt-2.5" onClick={onUsePlatformKeys}>
                    Start chatting now
                  </Button>
                ) : (
                  <p className="mt-2.5 text-[11px] font-semibold text-brand">Pick “Auto” in the model menu ↑</p>
                )}
              </div>

              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-brand" />
                  <p className="text-xs font-semibold text-ink">2. Bring your own key</p>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted">
                  Add an OpenAI, Claude, Gemini, DeepSeek or Groq key. Zero markup, your prices.
                </p>
                <Link href="/keys" className="mt-2.5 inline-block">
                  <Button size="sm" variant="outline" icon={<ArrowRight className="h-3.5 w-3.5" />}>
                    Add a key
                  </Button>
                </Link>
              </div>
            </div>

            <p className="mt-2.5 text-[11px] text-faint">
              Whichever you choose, the same keys power chat, agents, and the terminal.
            </p>
          </div>
          {onDismiss ? (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss"
              className="shrink-0 text-faint transition-colors hover:text-ink"
            >
              ✕
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // variant === "limit"
  return (
    <div className={cn("rounded-2xl border border-rose-500/25 bg-rose-500/[0.06] p-4", className)} role="status">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/10 text-rose-400">
          <AlertTriangle className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-ink">You&apos;ve reached your usage limit</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {message ?? "Your free usage for now is used up. Two ways to keep going:"}
          </p>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <Link
              href="/pricing"
              className="rounded-xl border border-border bg-surface p-3 transition-colors hover:border-brand/40"
            >
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-brand" />
                <p className="text-xs font-semibold text-ink">Upgrade your plan</p>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                Go Pro for unlimited managed requests and every model.
              </p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-brand">
                View plans <ArrowRight className="h-3 w-3" />
              </span>
            </Link>

            <Link
              href="/costs"
              className="rounded-xl border border-border bg-surface p-3 transition-colors hover:border-brand/40"
            >
              <div className="flex items-center gap-2">
                <Wallet className="h-4 w-4 text-brand" />
                <p className="text-xs font-semibold text-ink">Top up</p>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                Raise your budget cap to keep using models on your current plan.
              </p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-brand">
                Set a higher cap <ArrowRight className="h-3 w-3" />
              </span>
            </Link>
          </div>

          <p className="mt-2.5 text-[11px] text-faint">
            Or add your own provider key (BYOK) — your own keys are never limited by us.
          </p>
        </div>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="shrink-0 text-faint transition-colors hover:text-ink"
          >
            ✕
          </button>
        ) : null}
      </div>
    </div>
  );
}

