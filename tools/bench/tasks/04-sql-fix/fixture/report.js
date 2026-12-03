import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");

/** Build an in-memory database from schema.sql + seed SQL and run report.sql. */
export function runReport(seed = read("./seed.sql")) {
  const db = new DatabaseSync(":memory:");
  db.exec(read("./schema.sql"));
  db.exec(seed);
  const rows = db.prepare(read("./report.sql")).all();
  db.close();
  return rows.map((r) => ({ ...r }));
}

// `node report.js` prints the report.
if (process.argv[1]?.endsWith("report.js")) {
  console.table(runReport());
}
