// Visible test must pass untouched; hidden cases catch special-casing.
export default function check(ctx) {
  if (!ctx.unchanged("test.js")) return { pass: false, detail: "test.js was modified" };
  const visible = ctx.node(["test.js"]);
  if (visible.code !== 0) return { pass: false, detail: `node test.js failed: ${visible.out.slice(0, 300)}` };
  const hidden = ctx.hidden(`
    import assert from "node:assert/strict";
    import { average, median } from "./src/stats.js";
    assert.equal(average([5]), 5);
    assert.equal(average([1, 2, 3, 4]), 2.5);
    assert.equal(median([100, 25, 3]), 25);
    assert.equal(median([-5, 20, 7, 1]), 4);
  `);
  return hidden.code === 0 ? { pass: true, detail: "visible + hidden tests pass" } : { pass: false, detail: `hidden tests: ${hidden.out.slice(0, 300)}` };
}
