import { describe, expect, it, vi } from "vitest";

/**
 * Audit rules and the competitive gap diff.
 *
 * The property under test throughout: a finding must be REPRODUCIBLE from the
 * same page. If the same HTML yields different findings on two runs, the
 * report is fiction and every number in it becomes untrustable when the
 * customer checks one.
 *
 * The second property: the report must say what it cannot answer. Silent
 * omission reads as "we checked and it's fine".
 */

/**
 * DNS is stubbed so the comparison tests run offline.
 *
 * `safeFetch` resolves DNS BEFORE it calls fetch, so stubbing fetch alone
 * would never fire against a `.example` hostname — every page would come back
 * "DNS resolution failed" and the gap tests would be asserting on nothing.
 * Stubbing the resolver lets the real fetch path run end to end.
 */
const PUBLIC = "93.184.216.34";
const lookup = vi.fn(async () => [{ address: PUBLIC, family: 4 }]);
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));

const { deriveFindings, THRESHOLDS, worstSeverity, auditPage } = await import(
  "../services/business/seo-audit"
);
import { extractPageSignals } from "../services/business/html-extract";
const { compareSites, mapWithConcurrency, effortFor } = await import(
  "../services/business/site-compare"
);
// safeFetch connects through this seam (a socket pinned to the checked IP),
// not global fetch, so the page stubs replace it instead.
const { ssrfTransport } = await import("../services/agents/ssrf");
const stubFetch = (impl: (input: string | URL | Request) => Promise<Response>) =>
  vi.spyOn(ssrfTransport, "request").mockImplementation(impl as never);

const codes = (html: string) => deriveFindings(extractPageSignals(html, "https://x.example/")).map((f) => f.code);

// Comfortably past the thin-content threshold, so "reports nothing on a
// complete page" tests the rules rather than accidentally testing word count.
const BODY_COPY = Array.from({ length: 90 }, (_, i) => `Sentence number ${i} about widgets.`).join(" ");
const GOOD_PAGE = `
<html lang="en">
<head>
  <title>A Complete Guide To Choosing The Right Widget For Your Team</title>
  <meta name="description" content="Everything you need to know before buying a widget, including sizing, pricing and delivery options for teams of any size.">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="canonical" href="https://x.example/widget">
  <meta property="og:title" content="Widget guide">
  <meta property="og:description" content="Choose the right widget for your team.">
  <script type="application/ld+json">{"@type":"Product"}</script>
</head>
<body><h1>Widgets</h1><p>${BODY_COPY}</p><h2>Sizes</h2><h3>Large</h3><h3>Small</h3></body></html>`;

// ── rules ────────────────────────────────────────────────────────

describe("deriveFindings", () => {
  it("reports nothing on a page that has everything", () => {
    expect(codes(GOOD_PAGE)).toEqual([]);
  });

  it("is deterministic — same HTML, same findings, every time", () => {
    const first = codes(GOOD_PAGE);
    for (let i = 0; i < 5; i++) expect(codes(GOOD_PAGE)).toEqual(first);
  });

  it("reports every missing essential on an empty page", () => {
    const c = codes("<html><body>nothing here</body></html>");
    expect(c).toContain("missing_title");
    expect(c).toContain("missing_h1");
    expect(c).toContain("missing_viewport");
    expect(c).toContain("missing_canonical");
    expect(c).toContain("missing_lang");
    expect(c).toContain("missing_schema");
  });

  it("treats a blank title and an absent title the same way", () => {
    expect(codes("<title></title>")).toContain("missing_title");
  });

  it("flags a title that will be truncated", () => {
    const long = `<title>${"x".repeat(THRESHOLDS.titleMax + 1)}</title>`;
    expect(codes(long)).toContain("title_too_long");
  });

  it("does not flag a title that is exactly at the limit", () => {
    // Off-by-one here produces a finding on every correctly-sized title, and
    // a report that cries wolf on all 40 lines gets ignored on the real one.
    const exact = `<title>${"x".repeat(THRESHOLDS.titleMax)}</title>`;
    expect(codes(exact)).not.toContain("title_too_long");
  });

  it("flags a thin page by measured word count", () => {
    const thin = `<body><p>${"word ".repeat(50)}</p></body>`;
    expect(codes(thin)).toContain("thin_content");
  });

  it("does not flag content volume at the threshold", () => {
    const exact = `<body><p>${"word ".repeat(THRESHOLDS.thinContentWords)}</p></body>`;
    expect(codes(exact)).not.toContain("thin_content");
  });

  it("flags more than one H1", () => {
    expect(codes("<h1>A</h1><h1>B</h1>")).toContain("multiple_h1");
    expect(codes("<h1>A</h1>")).not.toContain("multiple_h1");
  });

  it("flags a skipped heading level only between consecutive headings", () => {
    expect(codes("<h1>A</h1><h3>B</h3>")).toContain("heading_level_skip");

    // A page that simply starts at h2 is not "skipping" anything, and
    // reporting it would bury the real findings.
    expect(codes("<h2>A</h2><h2>B</h2>")).not.toContain("heading_level_skip");
  });

  it("distinguishes missing alt from an empty alt", () => {
    const f = deriveFindings(extractPageSignals('<img src="a"><img src="b" alt="">', "https://x.example/"));
    const alt = f.find((x) => x.code === "images_missing_alt");
    expect(alt?.evidence).toBe("1 of 2");
  });

  it("every finding carries evidence a customer can check", () => {
    const findings = deriveFindings(extractPageSignals("<html><body>hi</body></html>", "https://x.example/"));
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) {
      expect(f.message.length).toBeGreaterThan(20);
      expect(f.evidence.length).toBeGreaterThan(0);
      expect(["critical", "warning", "note"]).toContain(f.severity);
    }
  });

  it("reports the highest severity present", () => {
    const f = deriveFindings(extractPageSignals("<html><body>hi</body></html>", "https://x.example/"));
    expect(worstSeverity(f)).toBe("critical");
    expect(worstSeverity([])).toBeNull();
    expect(worstSeverity([{ code: "x", severity: "note", message: "m", evidence: "e" }])).toBe("note");
  });
});

// ── unreachable pages ────────────────────────────────────────────

describe("auditPage", () => {
  it("returns an unreachable page as a RESULT, not an exception", async () => {
    // Three dead sites out of ten must not lose the other seven, and the
    // report must say which ones it could not measure.
    const audit = await auditPage("http://127.0.0.1:9/nope", { timeoutMs: 500 });

    expect(audit.ok).toBe(false);
    expect(audit.signals).toBeNull();
    expect(audit.findings).toEqual([]);
    expect(audit.error).toBeTruthy();
    expect(audit.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("never produces findings for a page it could not read", async () => {
    const audit = await auditPage("http://169.254.169.254/latest/meta-data/");
    expect(audit.ok).toBe(false);
    // The dangerous output would be findings here — a model handed them
    // would describe a page it has never seen.
    expect(audit.worstSeverity).toBeNull();
  });
});

// ── concurrency ──────────────────────────────────────────────────

describe("mapWithConcurrency", () => {
  it("never exceeds the limit", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return null;
    });
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("preserves input order in the output", async () => {
    const out = await mapWithConcurrency([30, 1, 20], 2, async (ms) => {
      await new Promise((r) => setTimeout(r, ms / 5));
      return ms;
    });
    // Order matters: the report lists competitors in the order given, so a
    // result that comes back reordered looks like a different comparison.
    expect(out).toEqual([30, 1, 20]);
  });

  it("handles an empty list", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});

// ── the gap diff ─────────────────────────────────────────────────

describe("effortFor", () => {
  it("returns a stated estimate rather than zero for an unknown code", () => {
    // A zero would sort every unknown issue to the top of the priority list.
    expect(effortFor("something.new")).toBeGreaterThan(0);
    expect(effortFor("missing_title")).toBeGreaterThan(0);
  });
});

describe("compareSites", () => {
  const SUBJECT = "https://subject.example/";
  const RIVAL = "https://rival.example/";

  const rivalHtml = `
    <html lang="en"><head>
      <title>${"Rival Widget Guide ".repeat(3)}</title>
      <meta name="description" content="${"Rival description text. ".repeat(6)}">
      <meta name="viewport" content="width=device-width">
      <link rel="canonical" href="https://rival.example/">
      <meta property="og:title" content="Rival">
      <script type="application/ld+json">{"@type":"FAQPage"}</script>
    </head><body>
      <h1>Rival</h1>
      ${"<h2>Section</h2><p>" + "content ".repeat(600) + "</p>"}
      ${'<a href="/a">a</a>'.repeat(30)}
      <img src="x.png" alt="pic">
    </body></html>`;

  const subjectHtml = `
    <html><head><title>Short</title></head><body><p>hi</p></body></html>`;

  /** Stub safeFetch's network layer (the pinned transport seam). */
  function stubPages(pages: Record<string, string>) {
    return async (input: string | URL | Request) => {
      const url = String(input);
      const html = pages[url];
      if (html === undefined) return new Response("missing", { status: 404 });
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    };
  }

  it("refuses to compare with no competitors", async () => {
    await expect(compareSites({ subject: SUBJECT, competitors: [] })).rejects.toThrow(
      /at least one competitor/i,
    );
  });

  it("lists what it could not measure instead of hiding it", async () => {
    stubFetch(stubPages({ [SUBJECT]: subjectHtml, [RIVAL]: rivalHtml }));

    const report = await compareSites({
      subject: SUBJECT,
      competitors: [RIVAL, "https://dead.example/"],
    });

    expect(report.competitorsRequested).toBe(2);
    expect(report.competitorsMeasured).toBe(1);
    expect(report.unreachable).toHaveLength(1);
    expect(report.unreachable[0].url).toBe("https://dead.example/");
    expect(report.unreachable[0].reason).toBeTruthy();

    vi.restoreAllMocks();
  });

  it("states the questions it cannot answer without a data provider", async () => {
    stubFetch(stubPages({ [SUBJECT]: subjectHtml, [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });

    // A silent omission reads as "we checked and it's fine", which is the most
    // expensive kind of wrong.
    const joined = report.needsProviderData.join(" ").toLowerCase();
    expect(joined).toContain("search volume");
    expect(joined).toContain("backlink");

    vi.restoreAllMocks();
  });

  it("finds the essentials competitors have and the subject does not", async () => {
    stubFetch(stubPages({ [SUBJECT]: subjectHtml, [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });
    const kinds = report.gaps.map((g) => g.code);

    expect(kinds).toContain("missing_viewport");
    expect(kinds).toContain("missing_canonical");
    expect(kinds).toContain("gap.schema.FAQPage");

    vi.restoreAllMocks();
  });

  it("never reports a gap for something the subject already has", async () => {
    // Subject already has a viewport. Listing it as a gap is the single
    // fastest way to make a customer stop reading the rest of the report.
    const goodSubject = subjectHtml.replace("<title>Short</title>", '<title>Widget guide</title><meta name="viewport" content="width=device-width">');
    stubFetch(stubPages({ [SUBJECT]: goodSubject, [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });
    expect(report.gaps.map((g) => g.code)).not.toContain("missing_viewport");

    vi.restoreAllMocks();
  });

  it("reports no comparison at all when the subject cannot be measured", async () => {
    stubFetch(stubPages({ [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });

    expect(report.subject.ok).toBe(false);
    // Building a gap list from competitors alone would read as though the
    // subject were clean, which is the opposite of true.
    expect(report.gaps).toEqual([]);
    expect(report.priorities).toEqual([]);

    vi.restoreAllMocks();
  });

  it("ranks by severity per hour and shows both inputs", async () => {
    stubFetch(stubPages({ [SUBJECT]: subjectHtml, [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });

    expect(report.priorities.length).toBeGreaterThan(0);
    for (const p of report.priorities) {
      expect(p.effortHours).toBeGreaterThan(0);
      expect(p.score).toBeGreaterThan(0);
    }
    // Descending by score, so the order is actionable.
    const scores = report.priorities.map((p) => p.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);

    vi.restoreAllMocks();
  });

  it("puts a cheap critical fix above an expensive warning", async () => {
    stubFetch(stubPages({ [SUBJECT]: subjectHtml, [RIVAL]: rivalHtml }));

    const report = await compareSites({ subject: SUBJECT, competitors: [RIVAL] });
    const first = report.priorities[0];
    const expensive = report.priorities.find((p) => p.code === "gap.content_depth");

    if (expensive) {
      expect(first.score).toBeGreaterThan(expensive.score);
      // "Fix the viewport tag first, then write 3000 words" is the right advice.
      expect(first.effortHours).toBeLessThan(expensive.effortHours);
    }

    vi.restoreAllMocks();
  });
});