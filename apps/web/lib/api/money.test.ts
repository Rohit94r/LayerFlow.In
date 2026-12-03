import { describe, expect, it } from "vitest";
import { formatMicroPrecise, microToUsdInput, parseUsdToMicro } from "./money";

describe("parseUsdToMicro", () => {
  it("converts $ per 1M tokens to integer micro-dollars", () => {
    expect(parseUsdToMicro("0.30")).toBe(300_000);
    expect(parseUsdToMicro("1.20")).toBe(1_200_000);
    expect(parseUsdToMicro("0.006")).toBe(6_000);
    expect(parseUsdToMicro("$15")).toBe(15_000_000);
    expect(parseUsdToMicro("1,000")).toBe(1_000_000_000);
    expect(parseUsdToMicro(" .5 ")).toBe(500_000);
    expect(parseUsdToMicro("2.")).toBe(2_000_000);
    expect(parseUsdToMicro("0")).toBe(0);
  });

  it("never returns a float, even for awkward decimals", () => {
    const micro = parseUsdToMicro("0.1234567");
    expect(micro).toBe(123_457);
    expect(Number.isInteger(micro)).toBe(true);
  });

  it("rejects input that is not a non-negative number", () => {
    for (const bad of ["", "abc", "-1", "1e3", "1.2.3", "NaN", "Infinity", "$", "."]) {
      expect(parseUsdToMicro(bad)).toBeNull();
    }
  });
});

describe("microToUsdInput / formatMicroPrecise", () => {
  it("round-trips through the form field", () => {
    for (const micro of [0, 6_000, 150_000, 300_000, 1_200_000, 15_000_000]) {
      expect(parseUsdToMicro(microToUsdInput(micro))).toBe(micro);
    }
  });

  it("keeps sub-cent precision in labels", () => {
    expect(formatMicroPrecise(300_000)).toBe("$0.30");
    expect(formatMicroPrecise(6_000)).toBe("$0.006");
    expect(formatMicroPrecise(15_000_000)).toBe("$15.00");
    expect(formatMicroPrecise(0)).toBe("$0.00");
  });
});
