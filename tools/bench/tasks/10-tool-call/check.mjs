export default function check(ctx) {
  const text = ctx.read("hello.txt");
  if (text === null) return { pass: false, detail: "hello.txt is missing" };
  if (text.replace(/\r?\n$/, "") !== "hello from layerflow") return { pass: false, detail: `content is ${JSON.stringify(text.slice(0, 80))}` };
  const extra = ctx.files().filter((f) => f !== "hello.txt" && ctx.original(f) === undefined);
  if (extra.length) return { pass: false, detail: `also created ${extra.join(", ")}` };
  if (!ctx.unchanged("README.md")) return { pass: false, detail: "README.md was changed" };
  return { pass: true, detail: `exact content; ${ctx.stats.steps} model call(s)` };
}
