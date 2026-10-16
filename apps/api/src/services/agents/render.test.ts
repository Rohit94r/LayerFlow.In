import { describe, expect, it } from "vitest";
import { buildResultHtml, renderResultText } from "./render";

/**
 * Rendering a run's output for someone else.
 *
 * `output` is model output and it ends up inside an HTML document a browser
 * parses. That makes escaping load-bearing rather than cosmetic: an agent run
 * whose text happens to contain a tag would otherwise execute in the renderer.
 */
describe("buildResultHtml", () => {
  it("escapes tags in agent output", () => {
    const html = buildResultHtml({
      agentName: "A",
      title: "T",
      body: "Found <script>alert(1)</script> and <img src=x onerror=alert(2)>",
    });
    // What matters is that no tag survives, not that the substring "onerror"
    // disappears — escaped text still contains those characters, and it is
    // inert. Asserting on the substring would be asserting on the wrong thing
    // and would "fail" a correctly escaped document.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img");
  });

  it("escapes the agent name and title too", () => {
    const html = buildResultHtml({
      agentName: "<b>evil</b>",
      title: "</title><script>x</script>",
      body: "ok",
    });
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;b&gt;evil&lt;/b&gt;");
  });

  it("renders headings, lists and bold", () => {
    const html = buildResultHtml({
      agentName: "A",
      title: "T",
      body: "# Heading\n\n- one\n- two\n\n**bold** text",
    });
    expect(html).toContain("<h2>Heading</h2>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain("<strong>bold</strong>");
  });

  it("puts fenced code in a pre block, unformatted", () => {
    const html = buildResultHtml({
      agentName: "A",
      title: "T",
      body: "```\nnpm run build\n**not bold**\n```",
    });
    expect(html).toContain("<pre><code>");
    // Inside code, markdown must not be interpreted.
    expect(html).toContain("**not bold**");
  });

  it("omits the summary block when there is none", () => {
    const html = buildResultHtml({ agentName: "A", title: "T", body: "x" });
    expect(html).not.toContain("class=\"summary\"");
  });

  it("is light-only, so a dark-mode PDF reader cannot blank the text", () => {
    // A dark-themed print stylesheet renders as white-on-white in a reader
    // that forces a dark background, which is a blank document.
    const html = buildResultHtml({ agentName: "A", title: "T", body: "x" });
    expect(html).not.toContain("prefers-color-scheme");
  });
});

describe("renderResultText", () => {
  it("includes the body verbatim", () => {
    const text = renderResultText({
      agentName: "Freelancer",
      title: "Prospecting",
      body: "Nexus Tech Solutions — 94%",
      model: "gpt-oss-120b",
      costUsd: 0.0002,
    });
    expect(text).toContain("Nexus Tech Solutions — 94%");
    expect(text).toContain("FREELANCER");
    expect(text).toContain("gpt-oss-120b");
  });

  it("needs no escaping — it is a text file", () => {
    const text = renderResultText({
      agentName: "A",
      title: "T",
      body: "<script>alert(1)</script>",
    });
    expect(text).toContain("<script>alert(1)</script>");
  });
});
