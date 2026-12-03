// Static check (there is no JSX runtime in the fixture): the component has
// the required shape and App renders it after the Greeting.
export default function check(ctx) {
  const c = ctx.read("src/Counter.jsx");
  if (!c) return { pass: false, detail: "src/Counter.jsx is missing" };
  const app = ctx.read("src/App.jsx") ?? "";
  const rules = [
    [/export\s+default\s+(function\s+Counter\b|Counter\s*;)/, "default-exported Counter"],
    [/useState\s*\(/, "useState"],
    [/initial\s*=\s*0|initial\s*\?\?\s*0|initial\s*\|\|\s*0/, "initial defaults to 0"],
    [/data-testid\s*=\s*["']count["']/, 'data-testid="count"'],
    [/aria-label\s*=\s*["']increment["']/, 'aria-label="increment"'],
    [/aria-label\s*=\s*["']decrement["']/, 'aria-label="decrement"'],
    [/onClick[\s\S]*onClick/, "two onClick handlers"],
  ];
  for (const [re, what] of rules) if (!re.test(c)) return { pass: false, detail: `Counter.jsx: missing ${what}` };
  if (!/import\s+Counter\s+from\s+["']\.\/Counter(\.jsx)?["']/.test(app)) return { pass: false, detail: "App.jsx does not import Counter" };
  const g = app.indexOf("<Greeting");
  const k = app.search(/<Counter\s+initial=\{\s*5\s*\}\s*\/>/);
  if (k < 0) return { pass: false, detail: "App.jsx does not render <Counter initial={5} />" };
  if (g < 0 || k < g) return { pass: false, detail: "Counter is not rendered after Greeting" };
  return { pass: true, detail: "component shape + App wiring OK (static check)" };
}
