"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { TerminalPatch } from "@layerflow/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  FileDown,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  TerminalSquare,
  Trash2,
} from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { terminalService } from "@/lib/services/terminal";
import { formatMoney } from "@/lib/data/providers";
import { cn } from "@/lib/utils";

type Props = {
  /** Watches a command id and reports when it settles, so the row can update. */
  onCommandSettled?: (commandId: string, ok: boolean, output: string) => void;
};

const STATE_TONE: Record<
  TerminalPatch["state"],
  "neutral" | "mint" | "amber" | "red"
> = {
  ready: "neutral",
  applied: "mint",
  failed: "amber",
  discarded: "neutral",
};

const STATE_LABEL: Record<TerminalPatch["state"], string> = {
  ready: "ready",
  applied: "applied",
  failed: "failed",
  discarded: "discarded",
};

/**
 * The saved patches — what you come back to.
 *
 * This exists because the alternative is losing work. Generating a patch on a
 * phone, closing the tab, and finding it gone teaches you not to generate
 * patches on a phone, which defeats the feature.
 *
 * The list is an inbox, not a history log: patches in `ready` are waiting for
 * a decision, and the two buttons that matter are "apply it" and "throw it
 * away". Applied and failed patches stay visible below because the moment you
 * most want to know what happened is after you pressed apply and closed the
 * tab.
 */
export function PatchInbox({ onCommandSettled }: Props) {
  const [patches, setPatches] = useState<TerminalPatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [diff, setDiff] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [applyFor, setApplyFor] = useState<string | null>(null);
  const [repoPath, setRepoPath] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await terminalService.listPatches({ limit: 50 });
      setPatches(res.patches);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load patches.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Patches that are mid-apply are followed to completion, so the row stops
  // claiming "applied" while the device is still failing to apply it.
  const inFlight = useMemo(
    () => patches.filter((p) => p.state === "applied" && p.commandId).map((p) => p.commandId!),
    [patches],
  );

  useEffect(() => {
    if (inFlight.length === 0) return;
    const timer = setInterval(async () => {
      let changed = false;
      for (const commandId of inFlight) {
        try {
          const res = await terminalService.getCommand(commandId);
          const cmd = res.command;
          if (cmd.status === "pending" || cmd.status === "running") continue;
          const ok = cmd.status === "succeeded" && cmd.exit_code === 0;
          onCommandSettled?.(commandId, ok, cmd.output ?? "");
          if (!ok) {
            // Reflect the real outcome. The row was optimistically marked
            // applied at enqueue time, and leaving it there would tell the
            // user their change is on a machine when it is not.
            await terminalService
              .updatePatch(
                patches.find((p) => p.commandId === commandId)?.id ?? "",
                { state: "ready" },
              )
              .catch(() => undefined);
          }
          changed = true;
        } catch {
          /* keep polling */
        }
      }
      if (changed) void load();
    }, 2500);
    return () => clearInterval(timer);
  }, [inFlight, load, onCommandSettled, patches]);

  const openDiff = useCallback(async (patch: TerminalPatch) => {
    if (expanded === patch.id) {
      setExpanded(null);
      return;
    }
    setExpanded(patch.id);
    if (diff[patch.id]) return;
    try {
      const res = await terminalService.getPatch(patch.id);
      setDiff((prev) => ({ ...prev, [patch.id]: res.patch.patch ?? "" }));
    } catch {
      setDiff((prev) => ({ ...prev, [patch.id]: "" }));
    }
  }, [diff, expanded]);

  const download = useCallback((patch: TerminalPatch) => {
    const body = diff[patch.id];
    if (!body) return;
    const slug = patch.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const blob = new Blob([body], { type: "text/x-patch;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug || "layerflow-change"}.patch`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [diff]);

  const copy = useCallback(async (patch: TerminalPatch) => {
    const body = diff[patch.id];
    if (!body) return;
    try {
      await navigator.clipboard.writeText(body);
      setCopied(patch.id);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }, [diff]);

  const apply = useCallback(
    async (patch: TerminalPatch, push: boolean) => {
      setBusy(patch.id);
      try {
        const res = await terminalService.applyPatch(patch.id, {
          push,
          ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
          ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
        });
        setApplyFor(null);
        setCommitMessage("");
        setPatches((prev) =>
          prev.map((p) => (p.id === patch.id ? { ...p, ...res.patch } : p)),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not queue the apply.");
      } finally {
        setBusy(null);
      }
    },
    [commitMessage, repoPath],
  );

  const discard = useCallback(async (patch: TerminalPatch) => {
    setBusy(patch.id);
    try {
      const res = await terminalService.updatePatch(patch.id, { state: "discarded" });
      setPatches((prev) => prev.map((p) => (p.id === patch.id ? { ...p, ...res.patch } : p)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not discard.");
    } finally {
      setBusy(null);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading saved patches…
      </div>
    );
  }

  const waiting = patches.filter((p) => p.state === "ready");
  const settled = patches.filter((p) => p.state !== "ready");

  if (patches.length === 0) {
    return (
      <div className="px-4 py-12 text-center">
        <FileDown className="mx-auto h-7 w-7 text-faint" />
        <p className="mt-3 text-sm font-medium text-ink">No saved patches yet</p>
        <p className="mx-auto mt-1 max-w-sm text-xs leading-5 text-muted">
          Anything you generate is saved here automatically — so you can close
          this tab, come back on a different device, and apply it then.
        </p>
      </div>
    );
  }

  const renderRow = (patch: TerminalPatch) => (
    <li
      key={patch.id}
      className={cn(
        "px-4 py-3",
        patch.state === "discarded" && "opacity-50",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <button
          type="button"
          onClick={() => void openDiff(patch)}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[13px] font-medium text-ink">
              {patch.title}
            </span>
            <Badge tone={STATE_TONE[patch.state]}>{STATE_LABEL[patch.state]}</Badge>
            {!patch.looksValid ? (
              <span className="inline-flex items-center gap-1 text-[10.5px] text-amber-600 dark:text-amber-400">
                <AlertTriangle className="h-3 w-3" />
                not a clean diff
              </span>
            ) : null}
          </div>
          {patch.summary ? (
            <p className="mt-1 line-clamp-2 text-[11.5px] leading-4 text-muted">
              {patch.summary}
            </p>
          ) : null}
          <p className="mt-1 text-[10.5px] text-faint">
            {patch.model} · {formatMoney(patch.costMicro / 1_000_000)} ·{" "}
            <Clock className="inline h-2.5 w-2.5" />{" "}
            {new Date(patch.createdAt).toLocaleString()}
          </p>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {patch.state === "ready" ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setApplyFor(applyFor === patch.id ? null : patch.id)}
              >
                Apply
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void discard(patch)}
                disabled={busy === patch.id}
                aria-label={`Discard ${patch.title}`}
                icon={<Trash2 className="h-3.5 w-3.5" />}
              />
            </>
          ) : patch.state === "applied" ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-amber-500" />
          )}
        </div>
      </div>

      {patch.errorMessage && patch.state === "failed" ? (
        <p className="mt-2 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-600 dark:text-amber-400">
          {patch.errorMessage}
        </p>
      ) : null}

      {/* Apply panel */}
      {applyFor === patch.id ? (
        <div className="mt-3 space-y-2.5 rounded-xl border border-border bg-surface-2/50 p-3">
          <Input
            aria-label="Repo path on the device"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="Repo path on that machine (optional)"
            className="text-xs"
          />
          <Input
            aria-label="Commit message"
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            placeholder={patch.summary || "chore: apply LayerFlow change"}
            className="text-xs"
          />

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              size="sm"
              onClick={() => void apply(patch, false)}
              disabled={busy === patch.id}
              icon={
                busy === patch.id ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <TerminalSquare className="h-3.5 w-3.5" />
                )
              }
            >
              Apply &amp; commit
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void apply(patch, true)}
              disabled={busy === patch.id}
              icon={<Send className="h-3.5 w-3.5" />}
            >
              Apply, commit &amp; push
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setApplyFor(null)}
            >
              Cancel
            </Button>
          </div>

          {/* Push is the one that leaves the machine. Say so rather than
              making the user infer it from a button label. */}
          <p className="text-[10.5px] leading-4 text-faint">
            <span className="font-semibold text-ink">Apply &amp; commit</span> leaves
            the change on the branch for you to review.{" "}
            <span className="font-semibold text-ink">Push</span> sends it to the
            remote.
          </p>
        </div>
      ) : null}

      {expanded === patch.id ? (
        <div className="mt-3">
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-[#0b0f14] p-3 font-mono text-[11.5px] leading-5 text-zinc-200">
            {diff[patch.id] ?? "Loading diff…"}
          </pre>
          {diff[patch.id] ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => download(patch)}
                icon={<FileDown className="h-3.5 w-3.5" />}
              >
                Download .patch
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void copy(patch)}
                icon={
                  copied === patch.id ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )
                }
              >
                {copied === patch.id ? "Copied" : "Copy diff"}
              </Button>
              <span className="self-center text-[10.5px] text-faint">
                Apply it later with{" "}
                <code className="font-mono text-brand">git apply</code>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );

  return (
    <div>
      {error ? (
        <div className="mx-4 mt-3 flex items-start gap-2 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2.5 text-[11.5px] text-rose-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => void load()} className="shrink-0 underline">
            retry
          </button>
        </div>
      ) : null}

      {waiting.length > 0 ? (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Waiting on you
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void load()}
              aria-label="Reload patches"
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            />
          </div>
          <ul className="divide-y divide-border">{waiting.map(renderRow)}</ul>
        </>
      ) : null}

      {settled.length > 0 ? (
        <>
          <div className="border-y border-border bg-surface-2/40 px-4 py-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">
              Settled
            </span>
          </div>
          <ul className="divide-y divide-border">{settled.map(renderRow)}</ul>
        </>
      ) : null}

      {waiting.length > 0 && settled.length > 0 ? (
        <div className="flex items-center gap-2 border-t border-border px-4 py-2.5 text-[10.5px] text-faint">
          <GitBranch className="h-3 w-3" />
          Patches are kept until you discard them.
        </div>
      ) : null}
    </div>
  );
}
