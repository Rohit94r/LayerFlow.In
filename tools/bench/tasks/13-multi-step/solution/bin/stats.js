#!/usr/bin/env node
// Summary statistics for the `amount` column of a CSV file.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const file = args.find((a) => a !== "--json");
if (!file) {
  console.error("usage: stats [--json] <file.csv>");
  process.exit(2);
}

const [header, ...rows] = readFileSync(file, "utf8").trim().split("\n");
const col = header.split(",").indexOf("amount");
const amounts = rows.map((r) => Number(r.split(",")[col]));
const count = amounts.length;
const mean = count ? Math.round((amounts.reduce((a, b) => a + b, 0) / count) * 100) / 100 : 0;
const max = count ? Math.max(...amounts) : 0;

if (json) {
  console.log(JSON.stringify({ count, mean, max }));
} else {
  console.log(`count: ${count}`);
  console.log(`mean:  ${mean}`);
  console.log(`max:   ${max}`);
}
