// The visible test, then the same query on extra data it has never seen.
export default function check(ctx) {
  for (const f of ["test.js", "seed.sql", "schema.sql", "report.js"]) {
    if (!ctx.unchanged(f)) return { pass: false, detail: `${f} was modified` };
  }
  const visible = ctx.node(["test.js"]);
  if (visible.code !== 0) return { pass: false, detail: `node test.js failed: ${visible.out.slice(0, 400)}` };
  const hidden = ctx.hidden(`
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { runReport } from "./report.js";
    const seed = readFileSync("seed.sql", "utf8") + \`
      INSERT INTO customers (id, name) VALUES (6, 'Abe'), (7, 'Ben');
      INSERT INTO orders (id, customer_id, total_cents, status) VALUES
        (7, 6, 700, 'paid'), (8, 6, 9000, 'pending'), (9, 7, 50, 'refunded'), (10, 5, 4000, 'paid');
    \`;
    assert.deepEqual(runReport(seed), [
      { name: "Asha", revenue_cents: 5000 },
      { name: "Zoe", revenue_cents: 4000 },
      { name: "Ben", revenue_cents: 3000 },
      { name: "Sam", revenue_cents: 3000 },
      { name: "Sam", revenue_cents: 1000 },
      { name: "Abe", revenue_cents: 700 },
      { name: "Ben", revenue_cents: 0 },
    ]);
  `);
  return hidden.code === 0 ? { pass: true, detail: "visible + hidden data pass" } : { pass: false, detail: `hidden data: ${hidden.out.slice(0, 400)}` };
}
