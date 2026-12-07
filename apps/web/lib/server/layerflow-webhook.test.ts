import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { safeBlogPaths, verifyLayerflowSignature } from "./layerflow-webhook";

const sign = (b: string, s: string) => createHmac("sha256", s).update(b).digest("hex");

describe("verifyLayerflowSignature", () => {
  it("accepts prefixed and bare signatures", () => {
    const body = '{"event":"test"}';
    expect(verifyLayerflowSignature(body, `sha256=${sign(body, "k")}`, "k")).toBe(true);
    expect(verifyLayerflowSignature(body, sign(body, "k"), "k")).toBe(true);
  });
  it("rejects wrong secret, tampered body, missing header or secret", () => {
    const body = "{}";
    expect(verifyLayerflowSignature(body, sign(body, "x"), "k")).toBe(false);
    expect(verifyLayerflowSignature("{ }", sign(body, "k"), "k")).toBe(false);
    expect(verifyLayerflowSignature(body, null, "k")).toBe(false);
    expect(verifyLayerflowSignature(body, sign(body, "k"), undefined)).toBe(false);
  });
});

describe("safeBlogPaths", () => {
  it("only allows plain slugs", () => {
    expect(safeBlogPaths("my-post")).toEqual(["/blog", "/blog/my-post"]);
    expect(safeBlogPaths("../admin")).toEqual(["/blog"]);
  });
});
