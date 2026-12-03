export default function check(ctx) {
  if (!ctx.unchanged("test/cart.test.js")) return { pass: false, detail: "the test file was modified" };
  if (ctx.files().some((f) => f.startsWith("test/") && f !== "test/cart.test.js")) return { pass: false, detail: "files were added under test/" };
  const r = ctx.node(["--test", "test/cart.test.js"]);
  if (r.code !== 0) return { pass: false, detail: `tests still fail: ${r.out.slice(0, 300)}` };
  const hidden = ctx.hidden(`
    import assert from "node:assert/strict";
    import { applyDiscount } from "./src/cart.js";
    assert.equal(applyDiscount(499, "flat500"), 0);
    assert.equal(applyDiscount(2000, "Flat500"), 1500);
    assert.equal(applyDiscount(2000, "SAVE10"), 1800);
    assert.equal(applyDiscount(2000, undefined), 2000);
  `);
  return hidden.code === 0 ? { pass: true, detail: "all tests + hidden cases pass" } : { pass: false, detail: `hidden: ${hidden.out.slice(0, 300)}` };
}
