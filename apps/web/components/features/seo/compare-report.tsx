"use client";

import { useState } from "react";
import { AlertTriangle, ArrowRight, Loader2, ShieldCheck } from "@/components/ui/icons";
import { businessService } from "@/lib/services/business";
import type { Severity, SiteComparison } from "@layerflow/contracts";
import { cn } from "@/lib/utils";

/**
 * Competitor gap report.
 *
 * Design rules this screen follows, and why:
 *
 *   1. Every number is labelled with where it came from. A finding shows the
 *      measured fact beside it, so a sceptical reader can check one and find
 *      it true.
 *
 *   2. The questions the report cannot answer are shown, not omitted. The
 *      "not measured" panel is the most honest part of the screen and the
 *      first thing that should be built, not the last.
 *
 *   3. Unreachable competitors are named. Silently comparing two sites and
 *      presenting it as a three-way analysis is the failure this design
 *      exists to prevent.
 */

const SEVERITY_STYLE: Record<Severity, string> = {
  critical: "border-red-500/40 bg-red-500/5 text-red-600",
  warning: "border-amber-500/40 bg-amber-500/5 text-amber-600",
  note: "border-hairline bg-surface/60 text-muted",
};

export function CompareForm({ defaultSubject = "" }: { defaultSubject?: string }) {
  const [subject, setSubject] = useState(defaultSubject);
  const [competitors, setCompetitors] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SiteComparison | null>(null);

  const urls = competitors
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  async function run() {
    setError(null);

    if (!/^https?:\/\//i.test(subject.trim())) {
      setError("Your site needs to be a full URL, starting with http:// or https://");
      return;
    }
    if (urls.length === 0) {
      setError("Add at least one competitor URL");
      return;
    }

    setBusy(true);
    try {
      setReport(await businessService.compare(subject.trim(), urls));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not run the comparison");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-hairline p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-xs font-medium text-ink">Your site</span>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="https://yoursite.com"
              className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-brand focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-ink">Competitors</span>
            <input
              value={competitors}
              onChange={(e) => setCompetitors(e.target.value)}
              placeholder="https://a.com https://b.com"
              className="mt-1 w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-brand focus:outline-none"
            />
            <span className="mt-1 block text-[11px] text-dim">
              Up to 12, separated by spaces or commas.
            </span>
          </label>
        </div>

        <div className="mt-3 flex items-center gap-3">
          <button
            type="button"
            onClick={run}
            disabled={busy}
            className={cn(
              "inline-flex items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white",
              "disabled:opacity-60",
            )}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {busy ? "Measuring…" : "Measure and compare"}
          </button>
          <span className="text-[11px] text-dim">
            Fetches each page directly. No model involved, no cost.
          </span>
        </div>

        {error ? (
          <p className="mt-3 flex items-start gap-2 text-xs text-red-500">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </p>
        ) : null}
      </div>

      {report ? <Report report={report} /> : null}
    </div>
  );
}

function Report({ report }: { report: SiteComparison }) {
  const measured = report.competitors.filter((c) => c.ok);

  return (
    <div className="space-y-6">
      {/* ── what could not be measured ── */}
      {report.unreachable.length > 0 ? (
        <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">
            {report.unreachable.length} site{report.unreachable.length === 1 ? "" : "s"} could not be
            measured
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            They are excluded from the comparison. Anything below was measured against{" "}
            {report.competitorsMeasured} of {report.competitorsRequested}.
          </p>
          <ul className="mt-2 space-y-1">
            {report.unreachable.map((u) => (
              <li key={u.url} className="text-[11px] text-dim">
                <span className="font-mono">{u.url}</span> — {u.reason}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* ── subject findings ── */}
      {report.subject.ok ? (
        <section>
          <h2 className="mb-1 text-sm font-semibold text-ink">What we found on your site</h2>
          <p className="mb-3 text-xs text-muted">
            {report.subject.findings.length} issue
            {report.subject.findings.length === 1 ? "" : "s"} measured on the page as it loads today.
          </p>
          {report.subject.findings.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted">
              Nothing flagged on this page. Word count is approximate
              (~{report.subject.signals?.wordCount}).
            </p>
          ) : (
            <ul className="space-y-2">
              {report.subject.findings.map((f) => (
                <li
                  key={f.code}
                  className={cn("rounded-lg border px-3 py-2.5", SEVERITY_STYLE[f.severity])}
                >
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 shrink-0 text-[10px] font-semibold uppercase tracking-wide">
                      {f.severity}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm text-ink">{f.message}</p>
                      <p className="mt-1 font-mono text-[11px] opacity-70">{f.evidence}</p>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <section className="rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-3">
          <p className="text-sm font-medium text-ink">Your site could not be measured</p>
          <p className="mt-0.5 text-xs text-muted">
            {report.subject.error}. No comparison is shown, because a gap list built from
            competitors alone would read as though your site were clean.
          </p>
        </section>
      )}

      {/* ── competitive gaps, ranked ── */}
      <section>
        <h2 className="mb-1 text-sm font-semibold text-ink">What competitors have that you don&apos;t</h2>
        <p className="mb-3 text-xs text-muted">
          Ranked by severity per hour of work. Both numbers are shown so you can re-sort them
          yourself.
        </p>
        {report.priorities.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted">
            No gaps found against the {measured.length} site{measured.length === 1 ? "" : "s"}
            measured.
          </p>
        ) : (
          <ol className="space-y-2">
            {report.priorities.map((p, i) => (
              <li
                key={p.code}
                className="flex items-start gap-3 rounded-lg border border-hairline bg-surface/50 px-3 py-2.5"
              >
                <span className="mt-0.5 shrink-0 font-mono text-[11px] text-dim">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-ink">{p.summary}</p>
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-dim">
                    <span className={cn("rounded px-1.5 py-0.5", SEVERITY_STYLE[p.severity])}>
                      {p.severity}
                    </span>
                    <span>{p.effortHours}h estimated</span>
                    <span>score {p.score}</span>
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* ── measured side by side ── */}
      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink">Measured, side by side</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[540px] text-left text-xs">
            <thead>
              <tr className="border-b border-hairline text-[11px] uppercase tracking-wide text-dim">
                <th className="py-2 pr-3 font-medium">Metric</th>
                <th className="py-2 pr-3 font-medium">Yours</th>
                {measured.map((c) => (
                  <th key={c.requestedUrl} className="py-2 pr-3 font-medium">
                    {new URL(c.requestedUrl).hostname.replace(/^www\./, "")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="tabular-nums">
              <Row
                label="Words (approx)"
                values={[
                  report.subject.signals?.wordCount ?? null,
                  ...measured.map((c) => c.signals?.wordCount ?? null),
                ]}
              />
              <Row
                label="Internal links"
                values={[
                  report.subject.signals?.internalLinkCount ?? null,
                  ...measured.map((c) => c.signals?.internalLinkCount ?? null),
                ]}
              />
              <Row
                label="Headings"
                values={[
                  report.subject.signals?.headings.length ?? null,
                  ...measured.map((c) => c.signals?.headings.length ?? null),
                ]}
              />
              <Row
                label="Schema types"
                values={[
                  report.subject.signals?.schemaTypes.join(", ") || "none",
                  ...measured.map((c) => c.signals?.schemaTypes.join(", ") || "none"),
                ]}
                raw
              />
              <Row
                label="Title length"
                values={[
                  report.subject.signals?.title?.length ?? null,
                  ...measured.map((c) => c.signals?.title?.length ?? null),
                ]}
              />
            </tbody>
          </table>
        </div>
      </section>

      {/* ── what this report does not know ── */}
      <section className="rounded-xl border border-dashed border-border p-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <ShieldCheck className="h-4 w-4 text-brand" />
          What this report does not tell you
        </h2>
        <p className="mt-1 text-xs text-muted">
          These need a paid data provider we have not connected. We would rather show the gap than
          fill it with a guess.
        </p>
        <ul className="mt-2 space-y-1.5">
          {report.needsProviderData.map((n) => (
            <li key={n} className="flex items-start gap-2 text-xs text-muted">
              <ArrowRight className="mt-0.5 h-3 w-3 shrink-0 text-dim" />
              {n}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function Row({
  label,
  values,
  raw = false,
}: {
  label: string;
  values: (number | string | null)[];
  raw?: boolean;
}) {
  return (
    <tr className="border-b border-hairline/60">
      <td className="py-1.5 pr-3 font-medium text-muted">{label}</td>
      {values.map((v, i) => (
        <td
          key={i}
          className={cn(
            "py-1.5 pr-3",
            i === 0 ? "text-ink" : "text-muted",
            v === null && "text-dim",
          )}
        >
          {v === null ? "—" : raw ? v : v}
        </td>
      ))}
    </tr>
  );
}