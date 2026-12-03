import assert from "node:assert/strict";
import { average, median } from "./src/stats.js";

assert.equal(average([2, 4, 6]), 4);
assert.equal(average([]), 0);
assert.equal(median([10, 9, 2]), 9);
assert.equal(median([1, 3, 2, 10]), 2.5);
console.log("ok");
