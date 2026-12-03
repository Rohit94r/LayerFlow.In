import assert from "node:assert/strict";
import { formatRow } from "./src/format.js";

assert.equal(formatRow("coffee", 120), "coffee      .....120");
assert.equal(formatRow("tea", 45), "tea         ......45");
console.log("ok");
