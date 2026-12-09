import { describe, expect, it } from "vitest";
import { formatPublished } from "./format";

describe("formatPublished", () => {
  it("shows date only for date-only values", () => {
    expect(formatPublished("2026-12-09")).toBe("Dec 9, 2026");
  });
  it("shows date and IST time for timestamps", () => {
    expect(formatPublished("2026-12-09T10:15:00Z")).toMatch(/^Dec 9, 2026 · 3:45 PM IST$/);
  });
});
