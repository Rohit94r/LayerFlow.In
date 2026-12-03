import { describe, expect, it } from "vitest";
import { normalizeUserCode } from "./device-code";

describe("normalizeUserCode", () => {
  it("accepts what people type for the terminal's XXXX-XXXX code", () => {
    expect(normalizeUserCode("bcdf-ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("bcdfghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode(" BCDF GHJK ")).toBe("BCDF-GHJK");
  });

  it("leaves partial input alone so the field doesn't fight the typist", () => {
    expect(normalizeUserCode("bcd")).toBe("BCD");
  });
});
