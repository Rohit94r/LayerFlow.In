import { describe, expect, it } from "vitest";
import { looksLikePatch } from "./generate";

/**
 * Pure unit tests for the terminal generate service's patch heuristic.
 * No DB / Redis / provider needed — looksLikePatch is a pure string check.
 */
describe("looksLikePatch", () => {
  it("detects a git diff header", () => {
    expect(looksLikePatch("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts")).toBe(true);
  });

  it("detects unified markers without a git header", () => {
    expect(looksLikePatch("--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-a\n+b")).toBe(true);
  });

  it("requires all three unified markers when there is no git header", () => {
    // Missing the hunk header.
    expect(looksLikePatch("--- a/x.ts\n+++ b/x.ts")).toBe(false);
  });

  it("rejects plain prose", () => {
    expect(looksLikePatch("I updated the function to fix the bug.")).toBe(false);
    expect(looksLikePatch("")).toBe(false);
  });

  it("matches markers only at line starts, not mid-line", () => {
    // "---" appearing inside prose should not count.
    expect(looksLikePatch("the value is a---b and c+++d but no hunk")).toBe(false);
  });
});
