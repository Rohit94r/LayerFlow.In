import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const run = (...args) => execFileSync(process.execPath, ["bin/stats.js", ...args], { encoding: "utf8" });

assert.equal(run("data/sample.csv"), "count: 5\nmean:  138.9\nmax:   310\n");
console.log("ok");
