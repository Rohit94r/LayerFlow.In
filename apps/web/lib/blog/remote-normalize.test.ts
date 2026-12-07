import { describe, expect, it } from "vitest";
import { markdownToBlocks, normalizeArticle } from "./remote-normalize";

describe("markdownToBlocks", () => {
  it("maps headings, lists, callouts and paragraphs", () => {
    const b = markdownToBlocks("## Why now\n\nHello\nworld\n\n- a\n- b\n\n1. x\n\n> note");
    expect(b).toEqual([
      { type: "h2", id: "why-now", text: "Why now" },
      { type: "p", text: "Hello world" },
      { type: "ul", items: ["a", "b"] },
      { type: "ol", items: ["x"] },
      { type: "callout", text: "note" },
    ]);
  });
});

describe("normalizeArticle", () => {
  it("builds a post from markdown", () => {
    const p = normalizeArticle({ title: "Hello World!", content: "Body text here.", tags: ["a"], category: "cost control" });
    expect(p).toMatchObject({ slug: "hello-world", category: "Cost control", primaryKeyword: "a", author: "LayerFlow Team" });
    expect(p!.blocks).toHaveLength(1);
  });
  it("rejects missing title/body and non-https covers", () => {
    expect(normalizeArticle({ title: "x" })).toBeNull();
    expect(normalizeArticle({ content: "x" })).toBeNull();
    expect(normalizeArticle({ title: "t", content: "c", coverImage: "javascript:alert(1)" })!.coverImage).toBeUndefined();
  });
});

describe("LayerFlow Agents payload", () => {
  it("maps content.published fields", () => {
    const p = normalizeArticle({
      slug: "rbi-holds-repo", title: "RBI holds", summary: "short",
      body_markdown: "Para one.", tags: ["rbi"], image_url: "https://x.io/a.png",
      seo: { title_tag: "RBI Holds Repo", meta_description: "meta" },
      published_at: "2026-11-13T08:30:00Z",
    })!;
    expect(p).toMatchObject({ slug: "rbi-holds-repo", metaTitle: "RBI Holds Repo", description: "meta", coverImage: "https://x.io/a.png", publishedAt: "2026-11-13T08:30:00Z" });
  });
});
