/**
 * HTML → on-page signals. Pure functions, no network, no model.
 *
 * This exists because of one rule: the SEO report may only contain numbers we
 * measured. If the numbers come from a language model reading the page, they
 * are guesses wearing a decimal point, and a customer who checks one will
 * never trust the other forty. So extraction is deterministic here, and the
 * model is only allowed to describe and prioritise what this file returns.
 *
 * SCOPE AND LIMITS — read before trusting an output:
 *
 *   This is a targeted extractor, not a spec-compliant HTML parser. It handles
 *   what real marketing pages emit (unquoted attributes, single or double
 *   quotes, mixed case, unclosed tags) and deliberately ignores the rest. It
 *   does NOT run JavaScript, so anything client-rendered — including most
 *   single-page apps — will report as a thin page with no headings. That is a
 *   false negative a reviewer should see, not a number to hide.
 *
 *   Word counts exclude script/style/template/noscript text, and count
 *   whitespace-separated tokens. They are close to what a crawler like
 *   Google counts, not identical to it. We label them "approx" everywhere
 *   they surface in a report.
 */

/** Signals pulled off a single page. */
export interface PageSignals {
  /** <title> contents, entity-decoded and whitespace-collapsed. */
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  lang: string | null;
  viewport: string | null;
  robots: string | null;
  /** Open Graph, if present. */
  openGraph: { title: string | null; description: string | null; image: string | null };
  twitterCard: string | null;

  /** Every heading, in document order. */
  headings: Array<{ level: number; text: string }>;

  /** Approximate visible word count. */
  wordCount: number;
  internalLinkCount: number;
  externalLinkCount: number;
  externalHosts: string[];
  imageCount: number;
  imagesMissingAlt: number;
  /** @type values found in application/ld+json blocks. */
  schemaTypes: string[];
}

/** Elements whose text is never visible to a reader. Stripped before counting. */
const INVISIBLE = /<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi;

const COMMENTS = /<!--[\s\S]*?-->/g;

export function extractPageSignals(html: string, pageUrl: string): PageSignals {
  // Strip the invisible regions FIRST. A title scraped out of an inline
  // script tag is the classic way this goes wrong.
  const withoutInvisible = html.replace(INVISIBLE, " ").replace(COMMENTS, " ");

  const meta = parseMeta(withoutInvisible);

  return {
    // A page with no <title> must report null, not "". Empty string and
    // missing are different states and the audit rules treat them
    // differently — one is a bug to fix, the other is a page to write.
    title: matchFirst(withoutInvisible, /<title\b[^>]*>([\s\S]*?)<\/title>/i),
    metaDescription: meta.description ?? null,
    canonical: attrOfFirst(withoutInvisible, /<link\b[^>]*>/gi, "href", /rel\s*=\s*["']?canonical["']?/i),
    lang: attrOfFirst(withoutInvisible, /<html\b[^>]*>/gi, "lang", null),
    viewport: meta.viewport,
    robots: meta.robots,
    openGraph: {
      title: meta["og:title"] ?? null,
      description: meta["og:description"] ?? null,
      image: meta["og:image"] ?? null,
    },
    twitterCard: meta["twitter:card"] ?? null,
    headings: parseHeadings(withoutInvisible),
    wordCount: countWords(stripTags(withoutInvisible)),
    ...parseLinks(withoutInvisible, pageUrl),
    ...parseImages(withoutInvisible),
    schemaTypes: parseSchemaTypes(html),
  };
}

// ── meta ─────────────────────────────────────────────────────────

/**
 * Collect every <meta> into a name→content map.
 *
 * Both `name=` and `property=` are indexed under the same key because Open
 * Graph uses `property` and ordinary metadata uses `name`. A report that
 * reports "no social preview" on a page that has og:title is worse than
 * reporting nothing at all.
 */
function parseMeta(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /<meta\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1];
    const key =
      attrOf(attrs, "name") ?? attrOf(attrs, "property") ?? attrOf(attrs, "http-equiv");
    const content = attrOf(attrs, "content");
    if (key && content && !(key.toLowerCase() in out)) {
      out[key.toLowerCase()] = decodeEntities(content);
    }
  }
  return out;
}

// ── headings ─────────────────────────────────────────────────────

/**
 * Headings in document order.
 *
 * Inner tags are stripped rather than searched around: an <h2> containing a
 * <span> and an <a> must yield the reader-visible text, not empty or the raw
 * markup.
 */
function parseHeadings(html: string): Array<{ level: number; text: string }> {
  const out: Array<{ level: number; text: string }> = [];
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = cleanText(stripTags(m[2]));
    if (text) out.push({ level: Number(m[1]), text });
  }
  return out;
}

// ── links ────────────────────────────────────────────────────────

function parseLinks(html: string, pageUrl: string): Pick<
  PageSignals,
  "internalLinkCount" | "externalLinkCount" | "externalHosts"
> {
  let internal = 0;
  let external = 0;
  const hosts = new Set<string>();

  // Parse the base ONCE, and keep it null rather than throwing. A page URL we
  // cannot parse must not abort the whole link pass — see the resolution
  // below.
  let base: URL | null = null;
  try {
    base = new URL(pageUrl);
  } catch {
    base = null;
  }
  const baseHost = base?.hostname.replace(/^www\./, "").toLowerCase() ?? null;

  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const href = m[1].trim();
    // Anchors, mailto, tel and javascript: are not navigable pages and have
    // no host to compare. Counting them as internal links inflates the very
    // number the gap report is built on.
    if (!href || href.startsWith("#")) continue;
    if (/^(mailto:|tel:|javascript:|data:|sms:)/i.test(href)) continue;

    // Absolute hrefs resolve on their own. Relative ones need the base, and
    // are genuinely unresolvable without it — but skipping those must not
    // also discard the absolute links, or a page fetched under an unusual URL
    // reports "0 links" in a report the customer is paying for.
    let resolved: URL;
    try {
      resolved = new URL(href);
    } catch {
      if (!base) continue;
      try {
        resolved = new URL(href, base);
      } catch {
        continue;
      }
    }

    const host = resolved.hostname.replace(/^www\./, "").toLowerCase();
    if (!host) continue;

    if (baseHost && (host === baseHost || host.endsWith(`.${baseHost}`))) {
      internal += 1;
    } else {
      external += 1;
      hosts.add(host);
    }
  }

  return {
    internalLinkCount: internal,
    externalLinkCount: external,
    externalHosts: [...hosts].sort(),
  };
}

// ── images ───────────────────────────────────────────────────────

function parseImages(html: string): Pick<PageSignals, "imageCount" | "imagesMissingAlt"> {
  const re = /<img\b([^>]*)>/gi;
  let total = 0;
  let missing = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    total += 1;
    const alt = attrOf(m[1], "alt");
    // An empty alt is a deliberate "decorative" signal and is legitimate. Only
    // a COMPLETELY absent attribute counts against the page, which is the
    // distinction most audits get wrong and which makes their reports
    // unusable as a to-do list.
    if (alt === null) missing += 1;
  }
  return { imageCount: total, imagesMissingAlt: missing };
}

// ── schema.org ───────────────────────────────────────────────────

/**
 * @type values from JSON-LD blocks.
 *
 * Blocks that fail to parse are skipped rather than reported as "no schema":
 * the block IS present, and telling a customer their structured data is
 * missing when a single trailing comma broke the parse would send them
 * looking for the wrong problem.
 */
function parseSchemaTypes(html: string): string[] {
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const types = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeEntities(m[1].trim()));
    } catch {
      continue;
    }
    collectTypes(parsed, types);
  }
  return [...types].sort();
}

/** @graph wrappers and arrays are common; walk rather than assume one shape. */
function collectTypes(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectTypes(item, out, depth + 1);
    return;
  }
  const rec = node as Record<string, unknown>;
  const t = rec["@type"];
  if (typeof t === "string") out.add(t);
  else if (Array.isArray(t)) for (const v of t) if (typeof v === "string") out.add(v);

  for (const [key, value] of Object.entries(rec)) {
    if (key === "@type") continue;
    collectTypes(value, out, depth + 1);
  }
}

// ── text helpers ─────────────────────────────────────────────────

export function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

/**
 * Approximate word count.
 *
 * Tokens containing a letter or digit — so a stray "—" or "|" does not inflate
 * the count and push a thin page over a threshold.
 */
export function countWords(text: string): number {
  const tokens = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return tokens.length;
}

export function cleanText(s: string): string {
  return decodeEntities(stripTags(s)).replace(/\s+/g, " ").trim();
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
  "#34": '"',
  "#8217": "’",
  "#8216": "‘",
  "#8220": "“",
  "#8221": "”",
};

/**
 * Decode the entities that actually show up in title/meta/heading text.
 *
 * Deliberately not a full HTML entity decoder. An over-eager one that turns
 * "&amp;notit;" into a replacement char produces a title that looks corrupted
 * in a customer-facing report, which is worse than leaving it alone.
 */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, name: string) => {
    const key = name.toLowerCase();
    if (key in ENTITIES) return ENTITIES[key];
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code, full) : full;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code, full) : full;
    }
    return full;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

// ── attribute helpers ────────────────────────────────────────────

/**
 * Read one attribute out of a raw tag string.
 *
 * Handles single quotes, double quotes, unquoted values and uppercase tags,
 * because real pages emit all four and a parser that only handles the clean
 * case reports "missing" for attributes that are present.
 */
function attrOf(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = re.exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function attrOfFirst(
  html: string,
  tagRe: RegExp,
  attr: string,
  mustMatch: RegExp | null,
): string | null {
  const re = new RegExp(tagRe.source, tagRe.flags.includes("g") ? tagRe.flags : `${tagRe.flags}g`);
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (mustMatch && !mustMatch.test(m[0])) continue;
    const v = attrOf(m[0], attr);
    if (v) return v;
  }
  return null;
}

/**
 * Inner text of the first match, entity-decoded and whitespace-collapsed.
 *
 * Returns null when the ELEMENT is absent and "" when it is present but
 * empty. Both mean "no usable title", and the audit rule catches either, but
 * keeping them distinct means a caller can tell "the page has no title tag"
 * from "the title tag is blank" — different problems with different fixes.
 */
function matchFirst(html: string, re: RegExp): string | null {
  const m = re.exec(html);
  if (!m) return null;
  return cleanText(m[1] ?? "");
}