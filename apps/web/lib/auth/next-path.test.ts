import { describe, expect, it } from "vitest";
import { safeNextPath, withNext } from "./next-path";

describe("safeNextPath", () => {
  it("keeps the query string — team invites travel as ?invite=<token>", () => {
    expect(safeNextPath("/team?invite=abc123")).toBe("/team?invite=abc123");
    expect(safeNextPath("/chat/ch_1?welcome=1#end")).toBe("/chat/ch_1?welcome=1#end");
  });

  it("accepts plain internal paths", () => {
    expect(safeNextPath("/onboarding")).toBe("/onboarding");
  });

  it("rejects anything that could leave the site", () => {
    for (const bad of [
      "//evil.com",
      "//evil.com/team?invite=x",
      "https://evil.com",
      "javascript:alert(1)",
      "/\\evil.com",
      "\\\\evil.com",
      "evil.com",
      "/\tevil",
      "",
    ]) {
      expect(safeNextPath(bad)).toBe("/home");
    }
  });

  it("falls back for non-strings and uses the given fallback", () => {
    expect(safeNextPath(null)).toBe("/home");
    expect(safeNextPath(undefined, "/onboarding")).toBe("/onboarding");
  });
});

describe("withNext", () => {
  it("omits next when it is the default", () => {
    expect(withNext("/sign-in", "/home")).toBe("/sign-in");
    expect(withNext("/sign-in", null)).toBe("/sign-in");
  });

  it("encodes the next path including its query", () => {
    expect(withNext("/sign-in", "/team?invite=t1")).toBe("/sign-in?next=%2Fteam%3Finvite%3Dt1");
    expect(withNext("/check-email?email=a%40b.co", "/team?invite=t1")).toBe(
      "/check-email?email=a%40b.co&next=%2Fteam%3Finvite%3Dt1",
    );
  });
});
