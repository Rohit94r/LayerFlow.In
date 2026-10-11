"use client";

import { useState } from "react";
import { AlertTriangle, Check, Loader2, X } from "@/components/ui/icons";
import { jobsService } from "@/lib/services/jobs";
import type { JobApprovalDto } from "@layerflow/contracts";
import { cn } from "@/lib/utils";

/**
 * The pause a person resolves.
 *
 * This is the screen that makes the whole product defensible: an agent can
 * produce a draft, and a human decides whether it ships. Everything else in
 * the pipeline exists to get a trustworthy draft to this panel.
 *
 * Two things it deliberately shows rather than hides:
 *
 *   - The OUTPUT, in full, before the buttons. An approver shown a label
 *     instead of the text is rubber-stamping.
 *   - The rejection box is always there on reject, and a note is mandatory.
 *     "No" with no reason tells the writer nothing to fix.
 */
export function ApprovalPanel({
  approval,
  onDecided,
}: {
  approval: JobApprovalDto;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState<"approved" | "rejected" | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: "approved" | "rejected") {
    setError(null);
    if (decision === "rejected" && !note.trim()) {
      setError("Say what needs fixing — a rejection with no reason is useless.");
      return;
    }
    setBusy(decision);
    try {
      await jobsService.decideApproval(approval.jobId, approval.id, {
        decision,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDecided();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record your decision");
    } finally {
      setBusy(null);
    }
  }

  const role = typeof approval.detail.role === "string" ? approval.detail.role : "this step";
  const keys = Array.isArray(approval.detail.blackboardKeys)
    ? (approval.detail.blackboardKeys as string[])
    : [];

  return (
    <section className="rounded-xl border-2 border-brand/40 bg-brand/[0.04] p-4">
      <header className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center rounded-full bg-brand/15 px-2 py-0.5 text-[11px] font-semibold text-brand">
          waiting on you
        </span>
        <h2 className="text-sm font-semibold text-ink">{approval.title}</h2>
      </header>

      <p className="mt-1 text-xs text-muted">
        The <span className="font-medium text-ink">{role}</span> step finished and produced this.
        Nothing after it runs until you decide.
        {keys.length > 0 ? (
          <>
            {" "}
            Written to{" "}
            {keys.map((k) => (
              <span key={k} className="font-mono text-[11px] text-brand">
                {k}
              </span>
            ))}
            .
          </>
        ) : null}
      </p>

      {/* The output, not a summary of it. */}
      <div className="mt-3 max-h-96 overflow-y-auto rounded-lg border border-hairline bg-surface px-3 py-2">
        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-ink">
          {approval.body ?? "(no output was produced)"}
        </pre>
      </div>

      {rejecting ? (
        <div className="mt-3 space-y-2">
          <label className="block">
            <span className="text-xs font-medium text-ink">What needs fixing?</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              autoFocus
              placeholder="e.g. the delivery-time claim is not in any source"
              className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-brand focus:outline-none"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => decide("rejected")}
              disabled={busy !== null}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white",
                "disabled:opacity-60",
              )}
            >
              {busy === "rejected" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
              Confirm rejection
            </button>
            <button
              type="button"
              onClick={() => {
                setRejecting(false);
                setNote("");
              }}
              className="rounded-lg px-3 py-1.5 text-xs text-muted hover:text-ink"
            >
              Back
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => decide("approved")}
            disabled={busy !== null}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-medium text-white",
              "disabled:opacity-60",
            )}
          >
            {busy === "approved" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            Approve and continue
          </button>
          <button
            type="button"
            onClick={() => setRejecting(true)}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-hairline px-3 py-1.5 text-xs font-medium text-muted hover:border-red-500/40 hover:text-red-500"
          >
            <X className="h-3.5 w-3.5" />
            Reject
          </button>
          <span className="text-[11px] text-dim">
            Approving releases the next step. It spends from the job budget.
          </span>
        </div>
      )}

      {error ? (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-red-500">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** Compact history of decisions already made on this job. */
export function ApprovalHistory({ approvals }: { approvals: JobApprovalDto[] }) {
  if (approvals.length === 0) return null;
  const decided = approvals.filter((a) => a.status !== "pending");

  if (decided.length === 0) return null;

  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold text-ink">Decisions</h2>
      <ul className="space-y-1.5">
        {decided.map((a) => (
          <li
            key={a.id}
            className={cn(
              "rounded-lg border px-3 py-2 text-xs",
              a.status === "approved"
                ? "border-emerald-500/30 bg-emerald-500/5 text-muted"
                : "border-red-500/30 bg-red-500/5 text-muted",
            )}
          >
            <span className="font-medium text-ink">
              {a.status === "approved" ? "Approved" : "Rejected"}
            </span>
            {typeof a.detail.role === "string" ? ` · ${a.detail.role}` : ""}
            {a.decisionNote ? <p className="mt-0.5 italic">“{a.decisionNote}”</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}