// The tests must pass on the real code and fail on most deliberately broken
// versions of it (mutation testing).
const MUTANTS = [
  ["no lowercasing", (s) => s.replace(".toLowerCase()", "")],
  ["accents kept", (s) => s.replace(/\.normalize\("NFKD"\)\.replace\([^\n]*\n/, "\n")],
  ["no collapsing", (s) => s.replace("[^a-z0-9]+/g", "[^a-z0-9]/g")],
  ["no trimming", (s) => s.replace('.replace(/^-+|-+$/g, "")', "")],
  ["no length limit", (s) => s.replace(".slice(0, 60)", "")],
  ["trailing hyphen after cut", (s) => s.replace('.replace(/-+$/, "")', "")],
  ["empty input", (s) => s.replace("return String(input)", 'if (input === "") return "untitled";\n  return String(input)')],
];

export default function check(ctx) {
  if (!ctx.exists("test/slugify.test.js")) return { pass: false, detail: "test/slugify.test.js is missing" };
  const original = ctx.original("src/slugify.js");
  if (ctx.read("src/slugify.js") !== original) return { pass: false, detail: "src/slugify.js was modified" };
  const real = ctx.node(["--test", "test/slugify.test.js"]);
  if (real.code !== 0) return { pass: false, detail: `tests fail on the real code: ${real.out.slice(0, 300)}` };
  const survived = [];
  try {
    for (const [name, mutate] of MUTANTS) {
      const mutant = mutate(original);
      if (mutant === original) throw new Error(`mutant "${name}" did not change the code`);
      ctx.write("src/slugify.js", mutant);
      if (ctx.node(["--test", "test/slugify.test.js"]).code === 0) survived.push(name);
    }
  } finally {
    ctx.write("src/slugify.js", original);
  }
  const killed = MUTANTS.length - survived.length;
  const pass = killed >= MUTANTS.length - 1;
  return { pass, detail: `tests catch ${killed}/${MUTANTS.length} broken versions${survived.length ? `; missed: ${survived.join(", ")}` : ""}` };
}
