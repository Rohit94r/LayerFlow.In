import { describe, expect, it } from "vitest";
import { listMemoriesQuerySchema } from "@layerflow/contracts";
import { MEMORY_PAGE_LIMIT } from "./memory-page";

// Found by the browser sweep: the page asked for 200, the API caps at 100, and /memory crashed with a 400.
describe("Memory page request", () => {
  it("is accepted by the API's query schema", () => {
    expect(listMemoriesQuerySchema.safeParse({ limit: MEMORY_PAGE_LIMIT }).success).toBe(true);
  });
});
