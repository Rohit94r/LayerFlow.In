import type { BlogBlock, BlogCategory, BlogPost } from "./types";

const CATEGORIES: BlogCategory[] = [
  "Prompt engineering",
  "Cost control",
  "Model comparison",
  "AI gateway",
  "Productivity",
  "Getting started",
  "Use cases",
];

const str = (v: unknown, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strArr = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim().slice(0, 100)).slice(0, 30) : [];

export const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 120);

/** Minimal markdown → blocks: ## / ### headings, -/* and 1. lists, paragraphs, > callouts. */
export function markdownToBlocks(md: string): BlogBlock[] {
  const blocks: BlogBlock[] = [];
  let list: { type: "ul" | "ol"; items: string[] } | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push({ type: "p", text: para.join(" ") });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (const line of md.replace(/\r/g, "").split("\n")) {
    const t = line.trim();
    let m: RegExpMatchArray | null;
    if (!t) { flushPara(); flushList(); continue; }
    if ((m = t.match(/^(#{1,3})\s+(.+)$/))) {
      flushPara(); flushList();
      const text = m[2]!;
      // "# Title" is the page h1 (rendered from post.title); treat it as h2 too.
      blocks.push({ type: m[1]!.length === 3 ? "h3" : "h2", id: slugify(text), text });
    } else if ((m = t.match(/^[-*]\s+(.+)$/))) {
      flushPara();
      if (list?.type !== "ul") { flushList(); list = { type: "ul", items: [] }; }
      list.items.push(m[1]!);
    } else if ((m = t.match(/^\d+[.)]\s+(.+)$/))) {
      flushPara();
      if (list?.type !== "ol") { flushList(); list = { type: "ol", items: [] }; }
      list.items.push(m[1]!);
    } else if ((m = t.match(/^>\s?(.+)$/))) {
      flushPara(); flushList();
      blocks.push({ type: "callout", text: m[1]! });
    } else {
      flushList();
      para.push(t);
    }
  }
  flushPara(); flushList();
  return blocks;
}

function validBlocks(v: unknown): BlogBlock[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const ok = v.every((b) => b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string" &&
    ["p", "h2", "h3", "ul", "ol", "callout", "faq"].includes((b as { type: string }).type));
  return ok ? (v as BlogBlock[]) : null;
}

/** Turn an arbitrary webhook article payload into a BlogPost, or null if it has no usable title/body. */
export function normalizeArticle(raw: Record<string, unknown>, now = new Date()): BlogPost | null {
  // LayerFlow Agents sends: title, slug, summary, body_markdown, body_html, tags,
  // image_url, seo{title_tag, meta_description}, published_at. Older/other shapes still work.
  const seo = (raw.seo && typeof raw.seo === "object" ? raw.seo : {}) as Record<string, unknown>;
  const title = str(raw.title, 200);
  const body = str(raw.body_markdown ?? raw.content ?? raw.markdown ?? raw.body, 200_000);
  const blocks = validBlocks(raw.blocks) ?? (body ? markdownToBlocks(body) : []);
  const slug = slugify(str(raw.slug, 200) || title);
  if (!title || !slug || blocks.length === 0) return null;

  const description = str(seo.meta_description ?? raw.description ?? raw.excerpt ?? raw.summary, 400) ||
    (blocks.find((b) => b.type === "p") as { text: string } | undefined)?.text.slice(0, 160) || title;
  const category = CATEGORIES.find((c) => c.toLowerCase() === str(raw.category).toLowerCase()) ?? "Productivity";
  const tags = strArr(raw.tags);
  const words = body ? body.split(/\s+/).length : blocks.length * 40;
  const cover = str(raw.image_url ?? raw.coverImage ?? raw.image, 1000);
  const pub = str(raw.published_at ?? raw.publishedAt, 40);

  return {
    slug,
    title,
    metaTitle: str(seo.title_tag ?? raw.metaTitle, 200) || title,
    description,
    publishedAt: pub && !Number.isNaN(Date.parse(pub)) ? pub : now.toISOString(),
    category,
    tags,
    primaryKeyword: str(raw.primaryKeyword, 100) || tags[0] || title,
    secondaryKeywords: strArr(raw.secondaryKeywords),
    readingTime: `${Math.max(1, Math.round(words / 220))} min read`,
    author: str(raw.author, 100) || "LayerFlow Team",
    ...(/^https:\/\//.test(cover) ? { coverImage: cover } : {}),
    relatedSlugs: [],
    blocks,
  };
}
