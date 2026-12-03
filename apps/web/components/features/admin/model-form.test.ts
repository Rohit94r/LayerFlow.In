import { describe, expect, it } from "vitest";
import { buildModelRequest, initialModelForm } from "./model-form";

describe("buildModelRequest", () => {
  const base = {
    ...initialModelForm(null),
    id: "deepseek/deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    input: "0.30",
    output: "1.20",
    cached: "0.006",
    contextWindow: "1000000",
  };

  it("converts $ per 1M tokens to micro-dollars for the contract", () => {
    const res = buildModelRequest(base);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.inputPricePerMTokMicro).toBe(300_000);
    expect(res.value.outputPricePerMTokMicro).toBe(1_200_000);
    expect(res.value.cachedInputPricePerMTokMicro).toBe(6_000);
    expect(res.value.contextWindow).toBe(1_000_000);
    expect(res.value.maxOutputTokens).toBeNull();
  });

  it("requires both prices — unpriced models are refused on platform keys", () => {
    expect(buildModelRequest({ ...base, output: "" }).ok).toBe(false);
    expect(buildModelRequest({ ...base, input: "-1" }).ok).toBe(false);
  });

  it("rejects a non-integer context window", () => {
    expect(buildModelRequest({ ...base, contextWindow: "12.5" }).ok).toBe(false);
  });

  it("round-trips an existing model through the form", () => {
    const res = buildModelRequest(base);
    if (!res.ok) throw new Error(res.error);
    const again = buildModelRequest(initialModelForm({ ...res.value, origin: "admin", cachedInputPricePerMTokMicro: 6_000, maxOutputTokens: null, vision: false, isDefault: false }));
    expect(again).toEqual(res);
  });
});
