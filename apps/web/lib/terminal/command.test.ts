import { describe, expect, it } from "vitest";
import { extractPatch, looksLikePatch } from "./command";

/**
 * Parsing a model's diff, in the browser.
 *
 * The command-building half of this file moved to the API and its tests moved
 * with it — see apps/api/src/services/terminal/patches.test.ts. What is left is
 * what the UI genuinely needs to decide whether to show a diff or warn about
 * one.
 */

describe("extractPatch", () => {
  it("returns the body of a ```diff fenced block", () => {
    const raw = "Here you go:\n```diff\ndiff --git a/x b/x\n--- a/x\n```\nHope that helps!";
    expect(extractPatch(raw)).toBe("diff --git a/x b/x\n--- a/x");
  });

  it("returns the body of a ```patch fenced block", () => {
    expect(extractPatch("```patch\n--- a/x\n+++ b/x\n```")).toBe("--- a/x\n+++ b/x");
  });

  it("returns trimmed input when there is no fence", () => {
    // Models forget the fence often enough that this path is the common one,
    // not an edge case.
    expect(extractPatch("  diff --git a/x b/x\n--- a/x\n")).toBe(
      "diff --git a/x b/x\n--- a/x",
    );
  });

  it("handles a fence with no language tag", () => {
    expect(extractPatch("```\n--- a/x\n+++ b/x\n```")).toBe("--- a/x\n+++ b/x");
  });

  it("does not swallow the closing fence of the last block", () => {
    const raw = "```diff\n--- a/x\n```\nAnd also:\n```diff\n--- a/y\n```";
    expect(extractPatch(raw)).toBe("--- a/x");
  });
});

describe("looksLikePatch", () => {
  it("detects a git diff header", () => {
    expect(looksLikePatch("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@")).toBe(
      true,
    );
  });

  it("detects unified markers without a git header", () => {
    expect(looksLikePatch("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n")).toBe(true);
  });

  it("rejects prose", () => {
    expect(looksLikePatch("I was unable to complete that change.")).toBe(false);
  });

  it("rejects a fenced block that never produced a diff", () => {
    // This is the shape that matters: the model opened a fence, apologised,
    // and closed it. Applying that would be nonsense, so the badge has to say
    // so before the user tries.
    expect(
      looksLikePatch("```diff\nI could not find the file you mentioned.\n```"),
    ).toBe(false);
  });

  it("rejects a diff quoted inside prose", () => {
    expect(
      looksLikePatch("You asked for this diff:\n\nnot actually a diff at all"),
    ).toBe(false);
  });
});
