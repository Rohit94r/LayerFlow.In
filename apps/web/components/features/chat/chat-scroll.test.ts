import { describe, expect, it } from "vitest";
import { STICK_THRESHOLD_PX, isNearBottom } from "./chat-scroll";

describe("isNearBottom", () => {
  it("is true at the very bottom", () => {
    expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1400, clientHeight: 600 })).toBe(true);
  });

  it("is true within the threshold, so sub-pixel and last-line gaps still follow", () => {
    expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1400 - STICK_THRESHOLD_PX, clientHeight: 600 })).toBe(true);
  });

  it("is false once the reader has scrolled up past the threshold", () => {
    expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1300, clientHeight: 600 })).toBe(false);
  });

  it("is true when the content does not overflow", () => {
    expect(isNearBottom({ scrollHeight: 400, scrollTop: 0, clientHeight: 600 })).toBe(true);
  });
});
