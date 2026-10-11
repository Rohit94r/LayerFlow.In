"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, Play, ShieldCheck } from "@/components/ui/icons";
import { businessService } from "@/lib/services/business";
import { jobsService } from "@/lib/services/jobs";
import type { Blueprint } from "@layerflow/contracts";
import { cn } from "@/lib/utils";

/**
 * Launch a pipeline.
 *
 * The screen exists to answer one objection before it is raised in a sales
 * conversation: "what can that agent actually do?"
 *
 * So the permission ceiling is printed on the card, in full, before the run
 * button — not buried in docs. A buyer can read that the content step cannot
 * write and cannot publish, without having to trust the sentence in the
 * marketing copy.
 *
 * Composing and running stay separate steps. Composing is free and shows the
 * graph; running spends.
 */
export function PipelineLauncher({ blueprints }: { blueprints: Blueprint[] }) {
  const [selected, setSelected] = useState<string>(blueprints[0]?.id ?? "");
  const [subject, setSubject] = useState("");
  const [objective, setObjective] = useState("");
  const [budget, setBudget] = useState("2.00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  const blueprint = blueprints.find((b) => b.id === selected);

  async function launch() {
    if (!blueprint) return;
    setError(null);

    const budgetMicro = Math.round(Number(budget) * 1_000_000);
    if (!Number.isFinite(budgetMicro) || budgetMicro <= 0) {
      setError("Set a budget in dollars — the pipeline cannot run without one.");
      return;
    }

    setBusy(true);
    try {
      // Open a job, compose the graph, then dispatch. Three calls because
      // they are three decisions: what this is, what will run, and whether to
      // pay for it.
      const { job } = await jobsService.create({
        // "agent", not the default "chat" — the origin badge is how a reader
        // tells a pipeline apart from a conversation, and the timeline sorts
        // by it.
        origin: "agent",
        title: blueprint.name,
        objective:
          objective.trim() ||
          subject.trim() ||
          "Analyse the site and report the measured gaps.",
        budgetMicro,
      });

      await businessService.applyBlueprint(job.id, blueprint.id);
      await jobsService.start(job.id);

      router.push(`/jobs/${job.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not launch the pipeline");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* ── pick a pipeline ── */}
      <div className="grid gap-3 sm:grid-cols-2">
        {blueprints.map((b) => {
          const active = b.id === selected;
          return (
            <button
              key={b.id}
              type="button"
              onClick={() => setSelected(b.id)}
              aria-pressed={active}
              className={cn(
                "rounded-xl border p-4 text-left transition-colors",
                active
                  ? "border-brand bg-brand/[0.04]"
                  : "border-hairline hover:border-brand/40",
              )}
            >
              <h3 className="text-sm font-semibold text-ink">{b.name}</h3>
              <p className="mt-1 text-xs text-muted">{b.description}</p>
              <p className="mt-2 text-[11px] text-dim">{b.valueLine}</p>
              <p className="mt-2 text-[11px] font-medium text-brand">
                {b.steps.length} step{b.steps.length === 1 ? "" : "s"}
              </p>
            </button>
          );
        })}
      </div>

      {/* ── what it will actually be allowed to do ── */}
      {blueprint ? (
        <section className="rounded-xl border border-hairline p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <ShieldCheck className="h-4 w-4 text-brand" />
            What each step may do
          </h2>
          <p className="mt-1 text-xs text-muted">
            These are the actual permissions the run is capped at. A step can only ever narrow
            them, never widen them.
          </p>
          <ol className="mt-3 space-y-2">
            {blueprint.steps.map((s, i) => (
              <li
                key={s.role}
                className="flex flex-wrap items-start gap-3 rounded-lg border border-hairline bg-surface/50 px-3 py-2"
              >
                <span className="mt-0.5 font-mono text-[11px] text-dim">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-ink">{s.role}</span>
                    {s.requiresHumanApproval ? (
                      <span className="rounded-full bg-brand/15 px-2 py-0.5 text-[10px] font-semibold text-brand">
                        needs your approval
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 font-mono text-[11px] text-muted">
                    {s.permissions.length > 0 ? s.permissions.join("  ·  ") : "no tools at all"}
                  </p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-[11px] text-dim">
            No step in this pipeline holds <code className="text-ink">write:*</code>,{" "}
            <code className="text-ink">admin:*</code> or <code className="text-ink">execute:shell</code>.
          </p>
        </section>
      ) : null}

      {/* ── launch ── */}
      <section className="rounded-xl border border-hairline p-4">
        <h2 className="text-sm font-semibold text-ink">Launch it</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label className="block sm:col-span-2">
            <span className="text-xs font-medium text-ink">What should it work on?</span>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="https://yoursite.com  (optional — used as the site under analysis)"
              className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-brand focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-ink">Budget (USD)</span>
            <input
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              inputMode="decimal"
              className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
            />
          </label>
        </div>
        <label className="mt-3 block">
          <span className="text-xs font-medium text-ink">Objective</span>
          <input
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            placeholder="Analyse the site and report the measured gaps"
            className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-brand focus:outline-none"
          />
        </label>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={launch}
            disabled={busy || !blueprint}
            className={cn(
              "inline-flex items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white",
              "disabled:opacity-60",
            )}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {busy ? "Launching…" : "Launch pipeline"}
          </button>
          <span className="text-[11px] text-dim">
            Runs real model calls, capped at the budget above.
          </span>
        </div>

        {error ? (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-red-500">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </p>
        ) : null}
      </section>
    </div>
  );
}