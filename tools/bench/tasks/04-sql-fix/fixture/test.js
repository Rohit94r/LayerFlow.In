import assert from "node:assert/strict";
import { runReport } from "./report.js";

assert.deepEqual(runReport(), [
  { name: "Asha", revenue_cents: 5000 },
  { name: "Ben", revenue_cents: 3000 },
  { name: "Sam", revenue_cents: 3000 },
  { name: "Sam", revenue_cents: 1000 },
  { name: "Zoe", revenue_cents: 0 },
]);
console.log("ok");
