// Behaviour on data the model has not seen, plus docs and tests updated.
export default function check(ctx) {
  ctx.write(".tmp/other.csv", "item,amount,note\na,10,x\nb,2.5,y\nc,7,z\n");
  const text = ctx.node(["bin/stats.js", ".tmp/other.csv"]);
  if (text.out !== "count: 3\nmean:  6.5\nmax:   10\n") return { pass: false, detail: `text output changed: ${JSON.stringify(text.out)}` };
  for (const args of [["--json", ".tmp/other.csv"], [".tmp/other.csv", "--json"]]) {
    const r = ctx.node(["bin/stats.js", ...args]);
    let parsed;
    try {
      parsed = JSON.parse(r.out);
    } catch {
      return { pass: false, detail: `${args.join(" ")} did not print JSON: ${r.out.slice(0, 120)}` };
    }
    if (parsed.count !== 3 || parsed.mean !== 6.5 || parsed.max !== 10) return { pass: false, detail: `${args.join(" ")} printed ${r.out.trim()}` };
    if (r.out.trim().split("\n").length !== 1) return { pass: false, detail: "JSON output is not one line" };
  }
  const usage = (ctx.read("README.md") ?? "").split(/^## /m).find((s) => s.startsWith("Usage")) ?? "";
  if (!usage.includes("--json")) return { pass: false, detail: "README Usage section does not mention --json" };
  if (!(ctx.read("test.js") ?? "").includes("--json")) return { pass: false, detail: "test.js has no --json test" };
  const tests = ctx.node(["test.js"]);
  if (tests.code !== 0) return { pass: false, detail: `node test.js failed: ${tests.out.slice(0, 200)}` };
  return { pass: true, detail: "flag works both orders; docs + test updated" };
}
