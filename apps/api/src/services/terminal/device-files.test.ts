import { describe, expect, it } from "vitest";
import { buildContextFromFiles } from "./device-files";

/**
 * Context assembly is where "the terminal knows my project" is either true or
 * a lie. These tests pin the parts that decide whether a generated diff can
 * actually be applied: the right paths, in a format the model can rely on.
 */

describe("buildContextFromFiles", () => {
  const files = [
    { path: "src/Navbar.tsx", content: "export const Navbar = () => null;", sizeBytes: 31, truncated: false },
    { path: "src/Button.tsx", content: "export const Button = () => null;", sizeBytes: 33, truncated: false },
  ];

  it("names every file so the diff can reference real paths", () => {
    const context = buildContextFromFiles(files);
    expect(context).toContain("--- src/Navbar.tsx ---");
    expect(context).toContain("--- src/Button.tsx ---");
    expect(context).toContain("export const Navbar = () => null;");
  });

  it("preserves order", () => {
    // The diff must match the order the model reads, or a change spanning two
    // files gets applied against a stale version of the second.
    const context = buildContextFromFiles(files);
    expect(context.indexOf("Navbar.tsx")).toBeLessThan(context.indexOf("Button.tsx"));
  });

  it("omits files that could not be read", () => {
    // A path that errored contributes nothing; including its empty body would
    // make the model believe the file is empty and happily delete its contents.
    const context = buildContextFromFiles([
      ...files,
      { path: "src/gone.ts", content: "", sizeBytes: 0, truncated: false, error: "not found" },
    ]);
    expect(context).not.toContain("gone.ts");
    expect(context).toContain("Navbar.tsx");
  });

  it("returns an empty string when nothing could be read", () => {
    expect(
      buildContextFromFiles([
        { path: "a", content: "", sizeBytes: 0, truncated: false, error: "offline" },
      ]),
    ).toBe("");
  });

  it("separates files with a blank line so boundaries are unambiguous", () => {
    // Without the blank line, the last line of one file and the first line of
    // the next read as a single line of code — which is exactly the kind of
    // mistake that produces a diff against a file that does not exist.
    const context = buildContextFromFiles(files);
    expect(context).toContain(
      "export const Navbar = () => null;\n\n--- src/Button.tsx ---",
    );
  });

  it("still separates cleanly when a file has no trailing newline", () => {
    const context = buildContextFromFiles([
      { path: "a.ts", content: "const a = 1;", sizeBytes: 11, truncated: false },
      { path: "b.ts", content: "const b = 2;", sizeBytes: 11, truncated: false },
    ]);
    expect(context).toContain("const a = 1;\n\n--- b.ts ---");
  });
});
