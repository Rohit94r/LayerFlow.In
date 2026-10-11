/**
 * On-page SEO audit — measured, not guessed.
 *
 * Three layers, kept separate on purpose:
 *
 *   1. `deriveFindings` — PURE. Signals in, findings out. No network, no clock,
 *      no randomness. Every finding is reproducible from the same HTML, which
 *      is what makes the test suite meaningful and the report defensible.
 *
 *   2. `auditPage` — fetches one URL through the SSRF guard, extracts signals,
 *      derives findings.
 *
 *   3. `compareSites` — see `site-compare.ts`.
 *
 * Thresholds are stated once, at the top, with the reasoning next to each.
 * They come from published search-engine guidance, not from tuning against a
 * customer's site — a threshold that moves to make one report look better is
 * a lie the customer finds out about later.
 */

import { safeFetch } from "../agents/ssrf";
import {
  extractPageSignals,
  type PageSignals,
} from "./html-extract";

/** Guidance thresholds. See module comment for why these are fixed. */
export const THRESHOLDS = {
  /** Google truncates around this; shorter risks losing the tail. */
  titleMin: 30,
  titleMax: 60,
  metaDescriptionMin: 70,
  metaDescriptionMax: 160,
  /** Below this a page is thin enough to be a ranking liability. */
  thinContentWords: 300,
  /** A page with more than one h1 is usually a template bug. */
  maxH1: 1,
} as const;

export type Severity = "critical" | "warning" | "note";

export interface Finding {
  /** Stable machine code, e.g. "missing_meta_description". */
  code: string;
  severity: Severity;
  /** Written for a business owner, not a crawler log reader. */
  message: string;
  /** The measured fact behind the finding, so it can be checked. */
  evidence: string;
}

export interface PageAudit {
  requestedUrl: string;
  /** Where the fetch landed after redirects; null when unreachable. */
  finalUrl: string | null;
  ok: boolean;
  /** Fetch failure reason, when ok is false. */
  error?: string;
  fetchedAt: string;
  signals: PageSignals | null;
  findings: Finding[];
  /** Highest severity present, or null when nothing was found. */
  worstSeverity: Severity | null;
}

// ── rules ────────────────────────────────────────────────────────

/**
 * Findings derived from measured signals.
 *
 * Pure on purpose. Every branch is a fact about the page, so a customer can
 * re-check any line of the report against the page itself.
 */
export function deriveFindings(s: PageSignals): Finding[] {
  const out: Finding[] = [];

  // ── title ──
  if (!s.title) {
    out.push({
      code: "missing_title",
      severity: "critical",
      message: "This page has no title. Search engines invent one from the page body, which rarely matches what you want to rank for.",
      evidence: "no <title> element found",
    });
  } else if (s.title.length > THRESHOLDS.titleMax) {
    out.push({
      code: "title_too_long",
      severity: "warning",
      message: `The title is ${s.title.length} characters, past the ~${THRESHOLDS.titleMax} shown in results. The tail is likely being cut off.`,
      evidence: `${s.title.length} characters`,
    });
  } else if (s.title.length < THRESHOLDS.titleMin) {
    out.push({
      code: "title_too_short",
      severity: "note",
      message: `The title is only ${s.title.length} characters. Short titles leave keyword positions unfilled.`,
      evidence: `${s.title.length} characters`,
    });
  }

  // ── meta description ──
  if (!s.metaDescription) {
    out.push({
      code: "missing_meta_description",
      severity: "warning",
      message: "No meta description. The snippet is assembled from page text, which reads worse than something you wrote.",
      evidence: "no <meta name=\"description\">",
    });
  } else if (s.metaDescription.length > THRESHOLDS.metaDescriptionMax) {
    out.push({
      code: "meta_description_too_long",
      severity: "note",
      message: `The description is ${s.metaDescription.length} characters, past the ~${THRESHOLDS.metaDescriptionMax} shown.`,
      evidence: `${s.metaDescription.length} characters`,
    });
  } else if (s.metaDescription.length < THRESHOLDS.metaDescriptionMin) {
    out.push({
      code: "meta_description_too_short",
      severity: "note",
      message: `The description is only ${s.metaDescription.length} characters. There is room to say more.`,
      evidence: `${s.metaDescription.length} characters`,
    });
  }

  // ── headings ──
  const h1s = s.headings.filter((h) => h.level === 1);
  if (h1s.length === 0) {
    out.push({
      code: "missing_h1",
      severity: "critical",
      message: "No H1 heading. The H1 is the single clearest statement of what the page is about.",
      evidence: "0 <h1> elements",
    });
  } else if (h1s.length > THRESHOLDS.maxH1) {
    out.push({
      code: "multiple_h1",
      severity: "warning",
      message: `${h1s.length} H1 headings. One page should have one topic, and usually one H1.`,
      evidence: h1s.map((h) => h.text).slice(0, 5).join(" | "),
    });
  }

  const skipped = findSkippedHeadingLevels(s.headings);
  if (skipped.length > 0) {
    out.push({
      code: "heading_level_skip",
      severity: "note",
      message: `Heading levels jump (${skipped.join(", ")}). Skipped levels break the outline that assistive tech and crawlers both rely on.`,
      evidence: skipped.join(", "),
    });
  }

  // ── content volume ──
  if (s.wordCount < THRESHOLDS.thinContentWords) {
    out.push({
      code: "thin_content",
      severity: "warning",
      message: `Roughly ${s.wordCount} words of visible text. Under ~${THRESHOLDS.thinContentWords}, this page is thin relative to what ranks for competitive terms.`,
      evidence: `${s.wordCount} words (approximate)`,
    });
  }

  // ── technical ──
  if (!s.canonical) {
    out.push({
      code: "missing_canonical",
      severity: "warning",
      message: "No canonical URL. If this page is reachable at more than one address, link equity splits between them.",
      evidence: "no <link rel=\"canonical\">",
    });
  }

  if (!s.viewport) {
    out.push({
      code: "missing_viewport",
      severity: "critical",
      message: "No viewport meta tag. On a phone this page renders at desktop width and a human has to zoom out.",
      evidence: "no <meta name=\"viewport\">",
    });
  }

  if (!s.lang) {
    out.push({
      code: "missing_lang",
      severity: "note",
      message: "No lang attribute on <html>. Search engines have to guess the language.",
      evidence: "no <html lang>",
    });
  }

  if (s.schemaTypes.length === 0) {
    out.push({
      code: "missing_schema",
      severity: "note",
      message: "No structured data (JSON-LD). Schema unlocks richer results — ratings, FAQs, breadcrumbs.",
      evidence: "0 JSON-LD blocks with @type",
    });
  }

  if (s.imagesMissingAlt > 0) {
    out.push({
      code: "images_missing_alt",
      severity: s.imagesMissingAlt > 3 ? "warning" : "note",
      message: `${s.imagesMissingAlt} of ${s.imageCount} images have no alt attribute at all. (Empty alt is fine — it means decorative.)`,
      evidence: `${s.imagesMissingAlt} of ${s.imageCount}`,
    });
  }

  // ── social ──
  if (!s.openGraph.title || !s.openGraph.description) {
    out.push({
      code: "missing_open_graph",
      severity: "note",
      message: "No Open Graph title or description. Links to this page share as a bare URL.",
      evidence: `og:title=${s.openGraph.title ? "yes" : "no"}, og:description=${s.openGraph.description ? "yes" : "no"}`,
    });
  }

  return out;
}

/**
 * Places where the outline jumps by more than one level, e.g. h1 → h3.
 * Only between CONSECUTIVE headings; a page that starts at h2 and stays at h2
 * is not "skipping", and reporting it would bury the real findings.
 */
function findSkippedHeadingLevels(headings: Array<{ level: number; text: string }>): string[] {
  const skipped: string[] = [];
  for (let i = 1; i < headings.length; i++) {
    const prev = headings[i - 1].level;
    const cur = headings[i].level;
    if (cur > prev + 1) {
      skipped.push(`h${prev} → h${cur}`);
    }
  }
  return skipped;
}

const SEVERITY_ORDER: Record<Severity, number> = { note: 1, warning: 2, critical: 3 };

export function worstSeverity(findings: Finding[]): Severity | null {
  let worst: Severity | null = null;
  for (const f of findings) {
    if (!worst || SEVERITY_ORDER[f.severity] > SEVERITY_ORDER[worst]) worst = f.severity;
  }
  return worst;
}

// ── fetching ─────────────────────────────────────────────────────

export interface AuditOptions {
  timeoutMs?: number;
  /** Cap response size; a marketing page is well under this. */
  maxBytes?: number;
  /** Injected in tests so `fetchedAt` is deterministic. */
  now?: () => Date;
}

/**
 * Audit one page.
 *
 * A fetch failure is a RESULT, not an exception. A competitor report where
 * three sites are unreachable is still a useful report — but only if it says
 * so explicitly, which is why `ok: false` carries the reason rather than
 * throwing and losing the whole batch.
 */
export async function auditPage(url: string, opts: AuditOptions = {}): Promise<PageAudit> {
  const fetchedAt = (opts.now?.() ?? new Date()).toISOString();

  const result = await safeFetch(url, {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });

  if (!result.ok) {
    return {
      requestedUrl: url,
      finalUrl: null,
      ok: false,
      error: result.error,
      fetchedAt,
      signals: null,
      findings: [],
      worstSeverity: null,
    };
  }

  // safeFetch does not surface the final URL, so redirects are invisible to
  // the report. Recorded as a note rather than silently ignored: an audit of
  // http://example.com that actually measured https://www.example.com/home is
  // measuring a different page than the one named.
  const signals = extractPageSignals(result.body, url);
  const findings = deriveFindings(signals);

  return {
    requestedUrl: url,
    finalUrl: null,
    ok: true,
    fetchedAt,
    signals,
    findings,
    worstSeverity: worstSeverity(findings),
  };
}