import { describe, expect, it, vi } from "vitest";

const redirect = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT ${url}`);
});
vi.mock("next/navigation", () => ({ redirect: (url: string) => redirect(url) }));

const { movedRoute, withSearchParams } = await import("./moved-route");

describe("withSearchParams", () => {
  it("returns the bare path without a query", () => {
    expect(withSearchParams("/settings/keys", {})).toBe("/settings/keys");
  });

  it("keeps every value, including repeated keys", () => {
    expect(withSearchParams("/history", { tab: "jobs", id: ["a", "b"], skip: undefined })).toBe(
      "/history?tab=jobs&id=a&id=b",
    );
  });
});

describe("movedRoute", () => {
  it("redirects to the new home with the old query string", async () => {
    const Page = movedRoute("/settings/integrations");
    await expect(Page({ searchParams: Promise.resolve({ server: "x y" }) })).rejects.toThrow(
      "NEXT_REDIRECT /settings/integrations?server=x+y",
    );
    expect(redirect).toHaveBeenCalledWith("/settings/integrations?server=x+y");
  });
});
