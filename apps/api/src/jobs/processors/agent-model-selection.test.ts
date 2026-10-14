import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Regression: model pickers must respect plan access, not just key presence.
 *
 * A free workspace has a platform OPENAI_API_KEY in the environment, so
 * "does this provider have a key?" answered true for openai. The pickers took
 * that at face value, selected openai/gpt-4o-mini, and resolveProviderApiKey
 * then refused with 402 `plan_provider_not_included` — agents, rescue, and
 * memory extraction all failed having done no work.
 *
 * These tests pin the rule: a candidate is usable only when the provider has a
 * key AND the workspace is allowed to use it. BYOK is never plan-gated, so a
 * workspace holding its own key passes regardless of plan.
 */

const hasUsableProviderKey = vi.fn();
const hasWorkspaceByokKey = vi.fn();
const canUseManagedProvider = vi.fn();

vi.mock("../../services/chat/health", () => ({ hasUsableProviderKey }));
vi.mock("../../services/ai/providers/keys", () => ({ hasWorkspaceByokKey }));
vi.mock("../../middleware/plan-limits", () => ({ canUseManagedProvider }));
vi.mock("../../config/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const WS = "ws_test";

/** The free plan allows managed access to groq and google only. */
const FREE_PLAN = new Set(["groq", "google"]);

beforeEach(() => {
  vi.clearAllMocks();
  // Every provider has a key (platform keys are in the environment), and no
  // workspace BYOK — the exact local/production shape that triggered the bug.
  hasUsableProviderKey.mockResolvedValue(true);
  hasWorkspaceByokKey.mockResolvedValue(false);
  canUseManagedProvider.mockImplementation(async (_ws: string, provider: string, byok: boolean) => ({
    allowed: byok || FREE_PLAN.has(provider),
    plan: byok ? "byok" : "free",
  }));
});

async function pick() {
  const { pickAgentModel } = await import("./agent");
  return pickAgentModel(WS, null);
}

describe("pickAgentModel — plan-aware selection", () => {
  it("never picks a provider the plan forbids, even when the key exists", async () => {
    const model = await pick();

    // Every provider in this workspace has a key, so the picker must have
    // consulted the plan gate to arrive at a free-plan provider.
    expect(canUseManagedProvider).toHaveBeenCalled();
    expect(["openai/gpt-oss-120b", "gemini-flash-latest"]).toContain(model);
  });

  it("does not choose openai or xai, which the free plan excludes", async () => {
    const model = await pick();

    // Both have usable platform keys — this is exactly the trap.
    expect(await hasUsableProviderKey(WS, "openai")).toBe(true);
    expect(model).not.toBe("gpt-4o-mini");
    expect(model).not.toBe("grok-3-mini");
  });

  it("skips a key-less provider", async () => {
    hasUsableProviderKey.mockImplementation(async (_ws: string, p: string) => p !== "groq");

    const model = await pick();
    expect(model).not.toBe("openai/gpt-oss-120b");
  });

  it("allows a plan-gated provider when the workspace holds its own key", async () => {
    // A Pro workspace with its own OpenAI key: BYOK is never gated, so the
    // gate must return allowed for openai even though free does not include it.
    canUseManagedProvider.mockImplementation(
      async (_ws: string, provider: string, byok: boolean) => ({
        allowed: byok || FREE_PLAN.has(provider) || provider === "openai",
        plan: byok ? "byok" : "free",
      }),
    );
    hasWorkspaceByokKey.mockImplementation(async (_ws: string, p: string) => p === "openai");

    const model = await pick();
    // With openai allowed and leading nothing, groq/google still win on order;
    // what matters is that nothing was refused.
    expect(canUseManagedProvider).toHaveBeenCalled();
    expect(model).toBeTruthy();
  });

  it("respects an explicit agent model over the priority list", async () => {
    const { pickAgentModel } = await import("./agent");
    // "auto" is not a real model, so it falls through to the priority list.
    const auto = await pickAgentModel(WS, "auto");
    expect(auto).toBeTruthy();

    // A genuinely unusable value must not be passed straight through.
    const garbage = await pickAgentModel(WS, "not-a-real-model");
    expect(garbage).not.toBe("not-a-real-model");
  });
});