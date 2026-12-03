export default function check(ctx) {
  for (const f of ["src/format.js", "test.js"]) if (!ctx.unchanged(f)) return { pass: false, detail: `${f} was modified` };
  const installed = JSON.parse(ctx.read("node_modules/tiny-pad/package.json") ?? "{}");
  if (installed.version !== "2.0.0") return { pass: false, detail: `node_modules/tiny-pad is ${installed.version ?? "missing"}` };
  const deps = JSON.parse(ctx.read("package.json") ?? "{}").dependencies ?? {};
  if (!deps["tiny-pad"]) return { pass: false, detail: "tiny-pad was removed from package.json" };
  const r = ctx.node(["test.js"]);
  return r.code === 0 ? { pass: true, detail: "tiny-pad 2.0.0 installed; tests pass" } : { pass: false, detail: `node test.js: ${r.out.slice(0, 300)}` };
}
