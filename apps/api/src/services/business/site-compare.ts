/**
 * Competitor comparison — a gap report built only from measured pages.
 *
 * The value proposition here is "we do in minutes what takes a person a
 * week". That claim only survives if every number in the output was measured
 * on a real page. So this module never asks a model what a competitor is
 * doing; it fetches each site, extracts the same signals, and differences
 * them.
 *
 * What it deliberately does NOT do:
 *   - Claim traffic, rankings, or backlink counts. Those need a paid data
 *     provider, and inventing them is the single fastest way to lose a paying
 *     customer the first time they check. Where a plan needs them, the gap is
 *     reported as `needs_provider_data`.
 *   - Crawl a whole site. It audits the URLs it is given. A competitor with
 *     400 pages gets one measured page unless pages are supplied.
 *
 * Partial failure is a first-class outcome. Three of five sites unreachable
 * still produces a report, and it says so at the top rather than quietly
 * reporting a comparison across two sites as if it were five.
 */

import { auditPage, worstSeverity, type Finding, type PageAudit, type Severity } from "./seo-audit";

/** Concurrent fetches. Enough to be quick, few enough not to look like an attack. */
const CONCURRENCY = 4;

/** Refuse more than this in one report. */
export const MAX_SITES = 12;

export type GapKind =
  | "missing_onpage"
  | "schema_gap"
  | "content_depth"
  | "internal_linking"
  | "heading_structure"
  | "image_alt";

export interface Gap {
  kind: GapKind;
  /** Machine code, e.g. "schema.Organization". */
  code: string;
  /** Written for a business owner. */
  summary: string;
  /** The measured numbers this gap is based on. Never interpolated prose. */
  evidence: string;
  severity: Severity;
  /** Fixed hours, from `EFFORT_HOURS`. An estimate, and labelled as one. */
  effortHours: number;
}

/**
 * Fixed effort estimate per finding code.
 *
 * These are a stated constant per issue type, not a prediction about any
 * particular site. Declared here so a reader can disagree with a specific
 * number instead of having to distrust the whole model.
 */
const EFFORT_HOURS: Record<string, number> = {
  missing_title: 0.3,
  missing_meta_description: 0.5,
  missing_h1: 0.3,
  multiple_h1: 0.5,
  heading_level_skip: 0.5,
  thin_content: 8,
  missing_canonical: 0.3,
  missing_viewport: 0.5,
  missing_lang: 0.2,
  missing_schema: 2,
  images_missing_alt: 0.2,
  missing_open_graph: 0.5,
  title_too_long: 0.2,
  title_too_short: 0.2,
  meta_description_too_long: 0.3,
  meta_description_too_short: 0.3,
  // Measured gaps.
  "gap.schema": 2,
  "gap.content_depth": 8,
  "gap.internal_linking": 4,
  "gap.heading_structure": 2,
  "gap.image_alt": 0.5,
};

export function effortFor(code: string): number {
  return EFFORT_HOURS[code] ?? 1;
}

/** Measured gaps below this ratio are noise, not an opportunity. */
const DEPTH_RATIO = 1.5;

export interface SiteComparison {
  subject: PageAudit;
  competitors: PageAudit[];
  /** Competitors that could not be measured, with the reason. */
  unreachable: Array<{ url: string; reason: string }>;
  /** Companies they mention that we do not — measured from page text. */
  gaps: Gap[];
  /** Things this report could not answer without a paid data provider. */
  needsProviderData: string[];
  /** Ranked by severity per unit of stated effort. Inputs shown, not hidden. */
  priorities: Array<{ code: string; summary: string; severity: Severity; effortHours: number; score: number }>;
  competitorsRequested: number;
  competitorsMeasured: number;
}

export interface CompareInput {
  /** The customer's own site — the thing being improved. */
  subject: string;
  competitors: string[];
  timeoutMs?: number;
}

export async function compareSites(input: CompareInput): Promise<SiteComparison> {
  const requested = input.competitors;

  if (requested.length > MAX_SITES) {
    throw new Error(`Too many competitor sites: ${requested.length}. The limit is ${MAX_SITES}.`);
  }
  if (requested.length === 0) {
    throw new Error("At least one competitor URL is required.");
  }

  const subject = await auditPage(input.subject, { timeoutMs: input.timeoutMs });
  const competitors = await mapWithConcurrency(requested, CONCURRENCY, (url) =>
    auditPage(url, { timeoutMs: input.timeoutMs }),
  );

  const unreachable = competitors
    .filter((c): c is PageAudit => !c.ok)
    .map((c) => ({ url: c.requestedUrl, reason: c.error ?? "unknown" }));

  const measured = competitors.filter((c) => c.ok);

  // No subject measurement means no comparison is possible — and a gap list
  // built from competitors alone would read as though the subject were clean.
  const gaps = subject.ok ? diffAgainst(subject, measured) : [];

  const priorities = rankByImpactPerHour(gaps);

  return {
    subject,
    competitors,
    unreachable,
    gaps,
    needsProviderData: providerDataGaps(),
    priorities,
    competitorsRequested: requested.length,
    competitorsMeasured: measured.length,
  };
}

/**
 * The gaps we deliberately refuse to answer.
 *
 * Stated in the output rather than omitted. A silent omission reads as "we
 * checked and it's fine", which is the most expensive kind of wrong.
 */
function providerDataGaps(): string[] {
  return [
    "Search volume and ranking positions — needs a SERP data provider (not connected).",
    "Backlink profiles — needs a link index (not connected).",
    "Competitor traffic estimates — needs a traffic provider (not connected).",
    "Page-level crawl beyond the URLs supplied — supply more URLs or run a crawl.",
  ];
}

// ── the diff ─────────────────────────────────────────────────────

function diffAgainst(subject: PageAudit, competitors: PageAudit[]): Gap[] {
  const gaps: Gap[] = [];
  const s = subject.signals!;

  // ── structured data ──
  // Per-type rather than a single "they have schema, we don't": a competitor
  // carrying FAQPage and we carry nothing is a very different job from one
  // missing a single Product type.
  const subjectTypes = new Set(s.schemaTypes);
  const competitorTypes = new Set<string>();
  for (const c of competitors) {
    for (const t of c.signals?.schemaTypes ?? []) competitorTypes.add(t);
  }
  for (const t of [...competitorTypes].sort()) {
    if (!subjectTypes.has(t)) {
      gaps.push({
        kind: "schema_gap",
        code: `gap.schema.${t}`,
        summary: `Competitors publish ${t} structured data; this site publishes ${s.schemaTypes.length === 0 ? "none" : s.schemaTypes.join(", ")}.`,
        evidence: `competitors=${[...competitorTypes].sort().join(",") || "none"}; subject=${s.schemaTypes.join(",") || "none"}`,
        severity: t === "FAQPage" || t === "Product" || t === "LocalBusiness" ? "warning" : "note",
        effortHours: effortFor("gap.schema"),
      });
    }
  }

  // ── missing on-page essentials ──
  // Inverted deliberately: we report what THEY have that WE lack, never the
  // reverse. A report that lists things we already do is noise on the one
  // screen a customer will actually read.
  const essentials: Array<{ code: string; label: string; has: (a: PageAudit) => boolean; sev: Severity }> = [
    { code: "missing_title", label: "a title tag", has: (a) => !!a.signals?.title, sev: "critical" },
    { code: "missing_meta_description", label: "a meta description", has: (a) => !!a.signals?.metaDescription, sev: "warning" },
    { code: "missing_h1", label: "an H1 heading", has: (a) => (a.signals?.headings.filter((h) => h.level === 1).length ?? 0) > 0, sev: "critical" },
    { code: "missing_canonical", label: "a canonical URL", has: (a) => !!a.signals?.canonical, sev: "warning" },
    { code: "missing_viewport", label: "a viewport tag", has: (a) => !!a.signals?.viewport, sev: "critical" },
    { code: "missing_open_graph", label: "Open Graph tags", has: (a) => !!a.signals?.openGraph.title, sev: "note" },
  ];

  for (const e of essentials) {
    if (e.has(subject)) continue;
    const holders = competitors.filter((c) => e.has(c));
    if (holders.length === 0) continue; // Industry-wide absence, not a gap.
    gaps.push({
      kind: "missing_onpage",
      code: e.code,
      summary: `${holders.length} of ${competitors.length} competitors have ${e.label}; this page does not.`,
      evidence: `competitors_with=${holders.length}/${competitors.length}; subject=absent`,
      severity: e.sev,
      effortHours: effortFor(e.code),
    });
  }

  // ── content depth ──
  const deepest = competitors.reduce(
    (best, c) => Math.max(best, c.signals?.wordCount ?? 0),
    0,
  );
  if (deepest > s.wordCount * DEPTH_RATIO) {
    gaps.push({
      kind: "content_depth",
      code: "gap.content_depth",
      summary: `The deepest competitor page runs ~${deepest} words against ~${s.wordCount} here — about ${Math.round(deepest / Math.max(s.wordCount, 1))}× longer.`,
      evidence: `subject_approx_words=${s.wordCount}; competitor_max_approx_words=${deepest}`,
      severity: "warning",
      effortHours: effortFor("gap.content_depth"),
    });
  }

  // ── internal linking ──
  const mostLinked = competitors.reduce(
    (best, c) => Math.max(best, c.signals?.internalLinkCount ?? 0),
    0,
  );
  if (mostLinked > s.internalLinkCount * 2 && mostLinked - s.internalLinkCount >= 10) {
    gaps.push({
      kind: "internal_linking",
      code: "gap.internal_linking",
      summary: `The best-linked competitor page has ${mostLinked} internal links against ${s.internalLinkCount} here. Internal links are how a reader — and a crawler — find the rest of the site.`,
      evidence: `subject=${s.internalLinkCount}; competitor_max=${mostLinked}`,
      severity: "warning",
      effortHours: effortFor("gap.internal_linking"),
    });
  }

  // ── heading structure ──
  const deepestStructure = competitors.reduce((best, c) => {
    const hs = c.signals?.headings ?? [];
    return Math.max(best, hs.length);
  }, 0);
  if (deepestStructure >= s.headings.length + 5) {
    gaps.push({
      kind: "heading_structure",
      code: "gap.heading_structure",
      summary: `A competitor page is broken into ${deepestStructure} headings against ${s.headings.length} here. Deeper structure covers more subtopics.`,
      evidence: `subject=${s.headings.length}; competitor_max=${deepestStructure}`,
      severity: "note",
      effortHours: effortFor("gap.heading_structure"),
    });
  }

  // ── image alt coverage ──
  const bestCoverage = competitors.reduce((best, c) => {
    const sig = c.signals;
    if (!sig || sig.imageCount === 0) return best;
    const pct = ((sig.imageCount - sig.imagesMissingAlt) / sig.imageCount) * 100;
    return Math.max(best, pct);
  }, 0);
  if (s.imageCount > 0) {
    const ours = ((s.imageCount - s.imagesMissingAlt) / s.imageCount) * 100;
    if (bestCoverage - ours >= 10) {
      gaps.push({
        kind: "image_alt",
        code: "gap.image_alt",
        summary: `Best alt-text coverage among competitors is ${Math.round(bestCoverage)}% against ${Math.round(ours)}% here.`,
        evidence: `subject=${Math.round(ours)}% (${s.imageCount - s.imagesMissingAlt}/${s.imageCount}); competitor_max=${Math.round(bestCoverage)}%`,
        severity: "note",
        effortHours: effortFor("gap.image_alt"),
      });
    }
  }

  return gaps;
}

// ── ranking ──────────────────────────────────────────────────────

/**
 * Rank gaps by severity per hour of effort.
 *
 * Score = severity weight / stated hours. Both inputs are in the output, so a
 * customer who thinks the weighting is wrong can re-sort it themselves. The
 * point is the ORDER of what to do first, not a claim about traffic gained —
 * and no such claim is made anywhere in this file.
 */
function rankByImpactPerHour(gaps: Gap[]) {
  const WEIGHT: Record<Severity, number> = { critical: 10, warning: 5, note: 2 };

  return gaps
    .map((g) => ({
      code: g.code,
      summary: g.summary,
      severity: g.severity,
      effortHours: g.effortHours,
      score: Number((WEIGHT[g.severity] / Math.max(g.effortHours, 0.1)).toFixed(2)),
    }))
    .sort((a, b) => b.score - a.score || a.effortHours - b.effortHours);
}

// ── concurrency ──────────────────────────────────────────────────

/**
 * Run tasks with a fixed number in flight.
 *
 * Needed because auditing ten sites at once from one IP is how a customer
 * gets their own host rate-limited, which would make the tool look broken
 * for exactly the competitors they care most about.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  });

  await Promise.all(workers);
  return results;
}

/** Re-exported so callers can weigh a single audit against the comparison. */
export { worstSeverity, type Finding };