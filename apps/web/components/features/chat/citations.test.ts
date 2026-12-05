import { describe, expect, it } from "vitest";
import { citationLabel, mergeChunkLines, parseCitation, splitCitations } from "./citations";

describe("code citations", () => {
  it("parses path:start-end and path:line", () => {
    expect(parseCitation("src/app/auth.ts:10-40")).toEqual({ path: "src/app/auth.ts", startLine: 10, endLine: 40 });
    expect(parseCitation("README.md:7")).toEqual({ path: "README.md", startLine: 7, endLine: 7 });
    expect(citationLabel({ path: "a.go", startLine: 3, endLine: 3 })).toBe("a.go:3");
  });

  it("rejects things that are not citations", () => {
    expect(parseCitation("localhost:3000")).toBeNull();
    expect(parseCitation("example.com:8080")).toBeNull();
    expect(parseCitation("src/a.ts:40-10")).toBeNull();
    expect(parseCitation("../x.ts:1-2")).toBeNull();
    expect(parseCitation("src/a.ts")).toBeNull();
  });

  it("splits text around citations and ignores look-alikes", () => {
    const parts = splitCitations("See src/a.ts:1-5, and also lib/b.py:9. Visit example.com:80 too.");
    expect(parts).toEqual([
      "See ",
      { citation: { path: "src/a.ts", startLine: 1, endLine: 5 }, raw: "src/a.ts:1-5" },
      ", and also ",
      { citation: { path: "lib/b.py", startLine: 9, endLine: 9 }, raw: "lib/b.py:9" },
      ". Visit example.com:80 too.",
    ]);
  });

  it("rebuilds a file from overlapping chunks, each line once", () => {
    const lines = mergeChunkLines([
      { idx: 1, startLine: 3, content: "c\nd\ne" },
      { idx: 0, startLine: 1, content: "a\nb\nc\nd" },
    ]);
    expect(lines.map((l) => `${l.n}:${l.text}`)).toEqual(["1:a", "2:b", "3:c", "4:d", "5:e"]);
  });
});
