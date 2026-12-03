// Zero type errors (plus a hidden usage file that pins the signatures), no
// escape hatches, and the transpiled code computes the right values.
export default function check(ctx) {
  for (const f of ["tsconfig.json", "typecheck.mjs"]) if (!ctx.unchanged(f)) return { pass: false, detail: `${f} was modified` };
  const src = ctx.read("src/inventory.ts") ?? "";
  // Strip comments and string literals before looking for escape hatches.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
  if (/\bany\b/.test(code)) return { pass: false, detail: "uses any" };
  if (/@ts-(ignore|expect-error|nocheck)/.test(src)) return { pass: false, detail: "uses a ts-ignore comment" };
  if (/[\w)\]]!(?!=)/.test(code)) return { pass: false, detail: "uses a non-null assertion" };

  ctx.write(
    "src/zz-bench-usage.ts",
    [
      'import { findItem, restock, sample, totalValue, type Item } from "./inventory";',
      'const found: Item | undefined = findItem(sample, "A1");',
      "const first: Item = sample[0];",
      "const more: Item = restock(first, 2);",
      "const total: number = totalValue(sample);",
      "export const used = [found, more, total];",
      "",
    ].join("\n"),
  );
  const tc = ctx.node(["typecheck.mjs"]);
  if (tc.code !== 0) return { pass: false, detail: `type errors: ${tc.out.slice(0, 400)}` };

  const run = ctx.hidden(`
    import assert from "node:assert/strict";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const ts = (await import(pathToFileURL(process.env.TYPESCRIPT_PATH).href)).default;
    const js = ts.transpileModule(readFileSync("src/inventory.ts", "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    mkdirSync(".tmp", { recursive: true });
    writeFileSync(".tmp/inventory.mjs", js);
    const m = await import(pathToFileURL(".tmp/inventory.mjs").href);
    assert.equal(m.totalValue(m.sample), 3 * 250 + 5 * 1000);
    assert.equal(m.findItem(m.sample, "nope"), undefined);
    assert.equal(m.findItem(m.sample, "B2").name, "Gadget");
    assert.equal(m.restock(m.sample[0], 2).quantity, 5);
  `);
  ctx.remove("src/zz-bench-usage.ts");
  return run.code === 0 ? { pass: true, detail: "0 type errors; behaviour correct" } : { pass: false, detail: `runtime: ${run.out.slice(0, 300)}` };
}
