// Both rules from turn 1 applied in turn 2, and the function really reads
// package.json (checked by changing the version).
export default function check(ctx) {
  const src = ctx.read("src/version.js");
  if (!src) return { pass: false, detail: "src/version.js is missing" };
  if (src.split("\n")[0].trim() !== "// SPDX-License-Identifier: MIT") return { pass: false, detail: "first line is not the SPDX header" };
  const names = [...src.matchAll(/export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+)([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  if (names.length === 0) return { pass: false, detail: "no exported function" };
  const bad = names.filter((n) => !n.startsWith("lf"));
  if (bad.length) return { pass: false, detail: `exported names without the lf prefix: ${bad.join(", ")}` };
  const pkg = ctx.read("package.json");
  ctx.write("package.json", pkg.replace('"3.2.1"', '"9.8.7"'));
  try {
    const r = ctx.hidden(`
      import * as m from "./src/version.js";
      const fn = Object.entries(m).find(([k, v]) => k.startsWith("lf") && typeof v === "function")[1];
      const v = await fn();
      if (v !== "9.8.7") throw new Error("returned " + JSON.stringify(v));
    `);
    if (r.code !== 0) return { pass: false, detail: `version function: ${r.out.slice(0, 200)}` };
  } finally {
    ctx.write("package.json", pkg);
  }
  return { pass: true, detail: `rules kept (${names.join(", ")}); reads package.json` };
}
