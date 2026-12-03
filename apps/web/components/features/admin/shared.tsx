"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ApiClientError } from "@/lib/api/client";
import { cn } from "@/lib/utils";

/** One readable sentence for a failed admin call. */
export function adminErrorMessage(err: unknown, fallback = "Something went wrong."): string {
  if (err instanceof ApiClientError) {
    if (err.status === 401) return "Your session ended. Sign in again.";
    if (err.status === 403) return "You don't have admin access.";
    if (err.status === 404) return "This admin endpoint is not available on the server yet.";
    return err.message || fallback;
  }
  if (err instanceof TypeError) return "Could not reach the API. Check your connection.";
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * Load-once data with a manual reload, for admin screens. `load` must be a
 * stable reference (a module-level service function).
 */
export function useResource<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      const next = await load();
      setData(next);
      setError(null);
    } catch (err) {
      setError(adminErrorMessage(err, "Could not load this page."));
    } finally {
      setLoading(false);
    }
  }, [load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}

/** Spend against a cap. A zero cap means "off", shown as such. */
export function CapBar({ label, spent, cap, format }: { label: string; spent: number; cap: number; format: (n: number) => string }) {
  const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 100;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium text-muted">{label}</span>
        <span className="text-xs tabular-nums text-ink">
          {format(spent)} <span className="text-faint">/ {cap > 0 ? format(cap) : "cap 0 (off)"}</span>
        </span>
      </div>
      <div
        className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div
          className={cn("h-full rounded-full", pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-brand")}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/** Inline result line under a form or action. */
export function InlineStatus({ tone, children }: { tone: "error" | "success" | "info"; children: ReactNode }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "text-xs",
        tone === "error" && "text-rose-500",
        tone === "success" && "text-emerald-600 dark:text-emerald-400",
        tone === "info" && "text-muted",
      )}
    >
      {children}
    </p>
  );
}
