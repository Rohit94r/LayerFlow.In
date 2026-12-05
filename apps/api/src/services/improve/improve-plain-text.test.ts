import { describe, expect, it, vi } from "vitest";

/**
 * Found by the browser sweep: a model that answered Improve with plain prose
 * (not the JSON envelope) made the endpoint answer 502, although the code
 * documents "never throws for bad JSON".
 */
vi.mock("../chat/health", () => ({ hasUsableProviderKey: vi.fn(async () => true) }));
vi.mock("../runs/execute", () => ({
  executeRun: vi.fn(async () => ({
    run: { status: "succeeded", output: "Write a clearer, shorter prompt.", model: "mock", errorMessage: null, inputTokens: 5, outputTokens: 5, costMicro: 1 },
  })),
}));

describe("improvePrompt with a non-JSON model answer", () => {
  it("returns the model text as the rewrite instead of failing", async () => {
    const { improvePrompt } = await import("./improve");
    const res = await improvePrompt({ workspaceId: "ws_x", userId: "u_x", content: "make it better please" });
    expect(res.improvedPrompt).toBe("Write a clearer, shorter prompt.");
  });
});
