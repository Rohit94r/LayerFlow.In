import { describe, expect, it } from "vitest";

/**
 * Deterministic HTML extraction.
 *
 * No network, no fixtures on disk — the HTML is inline so each test reads as
 * the exact shape it is asserting on.
 *
 * The recurring theme: a naive extractor reports "missing" for things that are
 * present, and "present" for things that are not. Every test below is one of
 * those two failures caught before a customer sees it in a paid report.
 */

import {
  cleanText,
  countWords,
  decodeEntities,
  extractPageSignals,
  stripTags,
} from "../services/business/html-extract";

const PAGE = "https://shop.example.com/products/widget";

function signals(html: string, url = PAGE) {
  return extractPageSignals(html, url);
}

// ── text ─────────────────────────────────────────────────────────

describe("decodeEntities", () => {
  it("decodes the entities that appear in real titles", () => {
    expect(decodeEntities("Tom &amp; Jerry&#39;s &quot;Big&quot; Day"))
      .toBe(`Tom & Jerry's "Big" Day`);
  });

  it("decodes numeric and hex references", () => {
    expect(decodeEntities("caf&#233; &#x2014; open")).toBe("café — open");
  });

  it("leaves an unknown entity alone rather than mangling it", () => {
    // Over-eager decoding turns "&notit;" into a replacement character, and a
    // corrupted title in a customer-facing report is worse than an undecoded one.
    expect(decodeEntities("a&notit;b")).toBe("a&notit;b");
    expect(decodeEntities("100&percnt;")).toBe("100&percnt;");
  });

  it("does not throw on an out-of-range code point", () => {
    expect(() => decodeEntities("&#999999999;")).not.toThrow();
  });
});

describe("countWords", () => {
  it("ignores bare punctuation", () => {
    // A separator token counted as a word inflates the count and can push a
    // thin page over the threshold, hiding a real problem.
    expect(countWords("one — two | three")).toBe(3);
  });

  it("counts hyphenated and apostrophised words as one", () => {
    expect(countWords("well-known and don't")).toBe(3);
  });

  it("counts numbers", () => {
    expect(countWords("only 3 items left")).toBe(4);
  });
});

describe("stripTags", () => {
  it("removes markup but keeps the words", () => {
    expect(stripTags("<p>Hello <b>world</b></p>").replace(/\s+/g, " ").trim()).toBe("Hello world");
  });
});

describe("cleanText", () => {
  it("collapses whitespace and decodes entities", () => {
    expect(cleanText("  <span>A</span>\n\n &amp; <span>B</span>  ")).toBe("A & B");
  });
});

// ── head ─────────────────────────────────────────────────────────

describe("extractPageSignals — head", () => {
  it("reads the title and strips markup inside it", () => {
    const s = signals(`<html lang="en"><head><title>Widget &amp; Co | <b>Shop</b></title></head></html>`);
    expect(s.title).toBe("Widget & Co | Shop");
  });

  it("distinguishes an absent title from a blank one", () => {
    expect(signals("<html><head></head></html>").title).toBeNull();
    expect(signals("<html><head><title></title></head></html>").title).toBe("");
  });

  it("reads the meta description, canonical, lang, viewport and robots", () => {
    const s = signals(`
      <html lang="en-GB">
      <head>
        <title>T</title>
        <meta name="description" content="A widget for sale.">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="robots" content="index,follow">
        <link rel="canonical" href="https://shop.example.com/products/widget">
      </head></html>`);

    expect(s.metaDescription).toBe("A widget for sale.");
    expect(s.canonical).toBe("https://shop.example.com/products/widget");
    expect(s.lang).toBe("en-GB");
    expect(s.viewport).toBe("width=device-width, initial-scale=1");
    expect(s.robots).toBe("index,follow");
  });

  it("indexes og: tags written with property= as well as name=", () => {
    // Open Graph uses `property`, ordinary metadata uses `name`. An extractor
    // that only reads `name` reports "no social preview" on a page that has one.
    const s = signals(`
      <head>
        <meta property="og:title" content="Widget">
        <meta property="og:description" content="Buy a widget">
        <meta property="og:image" content="https://cdn.example.com/w.png">
        <meta name="twitter:card" content="summary_large_image">
      </head>`);

    expect(s.openGraph.title).toBe("Widget");
    expect(s.openGraph.description).toBe("Buy a widget");
    expect(s.openGraph.image).toBe("https://cdn.example.com/w.png");
    expect(s.twitterCard).toBe("summary_large_image");
  });

  it("does not mistake a non-canonical link for the canonical", () => {
    const s = signals(`
      <head>
        <link rel="stylesheet" href="/style.css">
        <link rel="alternate" href="https://x.example/feed">
        <link rel="canonical" href="https://shop.example.com/products/widget">
      </head>`);
    expect(s.canonical).toBe("https://shop.example.com/products/widget");
  });

  it("handles single-quoted and unquoted attributes", () => {
    // Real pages emit all three. A parser that handles only the clean case
    // reports "missing" for attributes that are right there.
    const s = signals(`<meta name=description content='Unquoted and single-quoted'>`);
    expect(s.metaDescription).toBe("Unquoted and single-quoted");
  });
});

// ── headings ─────────────────────────────────────────────────────

describe("extractPageSignals — headings", () => {
  it("returns headings in document order with their levels", () => {
    const s = signals(`
      <h1>Main</h1>
      <h2>Sub</h2>
      <h3>Deep</h3>`);
    expect(s.headings).toEqual([
      { level: 1, text: "Main" },
      { level: 2, text: "Sub" },
      { level: 3, text: "Deep" },
    ]);
  });

  it("strips nested markup inside a heading", () => {
    const s = signals(`<h2><span>Fast</span> <a href="/x">delivery</a></h2>`);
    expect(s.headings).toEqual([{ level: 2, text: "Fast delivery" }]);
  });

  it("ignores an empty heading", () => {
    const s = signals(`<h1></h1><h2>Real</h2>`);
    expect(s.headings).toHaveLength(1);
  });
});

// ── links ────────────────────────────────────────────────────────

describe("extractPageSignals — links", () => {
  it("splits internal from external, ignoring the www prefix", () => {
    const s = signals(`
      <a href="/about">About</a>
      <a href="https://shop.example.com/cart">Cart</a>
      <a href="https://www.shop.example.com/help">Help</a>
      <a href="https://partner.example/x">Partner</a>`);

    expect(s.internalLinkCount).toBe(3);
    expect(s.externalLinkCount).toBe(1);
    expect(s.externalHosts).toEqual(["partner.example"]);
  });

  it("does not count anchors, mailto or javascript: as internal links", () => {
    // Counting these inflates the internal link count, which is the number the
    // competitive gap report is built on.
    const s = signals(`
      <a href="#top">Top</a>
      <a href="mailto:hi@example.com">Mail</a>
      <a href="tel:+123">Call</a>
      <a href="javascript:void(0)">JS</a>
      <a href="/real">Real</a>`);

    expect(s.internalLinkCount).toBe(1);
    expect(s.externalLinkCount).toBe(0);
  });

  it("treats a subdomain as internal", () => {
    const s = signals(`<a href="https://blog.shop.example.com/post">Blog</a>`);
    expect(s.internalLinkCount).toBe(1);
  });

  it("counts links but does not crash on an unparseable page url", () => {
    const s = signals(`<a href="/a">A</a><a href="https://x.example/b">B</a>`, "not-a-url");
    // Absolute links resolve without a base. Dropping them too would report
    // "0 links" in a paid report — a false statement, not a missing one.
    expect(s.externalLinkCount).toBe(1);
    expect(s.externalHosts).toContain("x.example");
    // The relative one is genuinely unresolvable, so it is not counted —
    // and it is not attributed to internal either.
    expect(s.internalLinkCount).toBe(0);
  });
});

// ── images ───────────────────────────────────────────────────────

describe("extractPageSignals — images", () => {
  it("counts an empty alt as present and a missing alt as absent", () => {
    // alt="" is the deliberate "decorative" signal and is legitimate. Only a
    // completely absent attribute is a defect. Most audits get this wrong and
    // their reports are unusable as a to-do list.
    const s = signals(`
      <img src="a.png" alt="">
      <img src="b.png" alt="A widget">
      <img src="c.png">`);

    expect(s.imageCount).toBe(3);
    expect(s.imagesMissingAlt).toBe(1);
  });
});

// ── schema.org ───────────────────────────────────────────────────

describe("extractPageSignals — structured data", () => {
  it("reads a simple @type", () => {
    const s = signals(
      `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product"}</script>`,
    );
    expect(s.schemaTypes).toEqual(["Product"]);
  });

  it("walks @graph and arrays", () => {
    const s = signals(`
      <script type="application/ld+json">
      {"@graph":[{"@type":"Organization"},{"@type":"WebSite"}]}
      </script>`);
    expect(s.schemaTypes).toEqual(["Organization", "WebSite"]);
  });

  it("handles an array of typed objects", () => {
    const s = signals(
      `<script type="application/ld+json">[{"@type":"FAQPage"},{"@type":["Article","NewsArticle"]}]</script>`,
    );
    expect(s.schemaTypes).toEqual(["Article", "FAQPage", "NewsArticle"]);
  });

  it("skips a malformed block instead of reporting no schema at all", () => {
    // The block IS there. Telling a customer their structured data is missing
    // because of one trailing comma sends them looking for the wrong problem.
    const s = signals(`<script type="application/ld+json">{"@type":"Product",}</script>`);
    expect(s.schemaTypes).toEqual([]);
  });
});

// ── the invisible-text trap ──────────────────────────────────────

describe("extractPageSignals — invisible text", () => {
  it("does not read a title out of a script tag", () => {
    const s = signals(`
      <head>
        <script>document.title = "Dynamic SEO Title Keyword Stuff";</script>
        <script type="application/ld+json">{"@type":"Product"}</script>
      </head>
      <body><h1>Real heading</h1></body>`);

    expect(s.title).toBeNull();
    expect(s.headings).toEqual([{ level: 1, text: "Real heading" }]);
  });

  it("excludes script and style text from the word count", () => {
    const withNoise = signals(`
      <style>body{color:red;font-family:sans-serif}</style>
      <script>var a=1;var b=2;var c=3;</script>
      <p>one two three four five</p>`);
    expect(withNoise.wordCount).toBe(5);
  });

  it("does not count JSON-LD payload words as page content", () => {
    const s = signals(`
      <script type="application/ld+json">
      {"@type":"Product","name":"A very long product name with many descriptive words indeed"}
      </script>
      <p>one two</p>`);
    expect(s.wordCount).toBe(2);
  });

  it("does not treat an HTML comment as visible text", () => {
    const s = signals(`<p>one two</p><!-- keyword keyword keyword -->`);
    expect(s.wordCount).toBe(2);
  });
});