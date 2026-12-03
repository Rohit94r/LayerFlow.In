import { buildLog } from "./generate.mjs";

export default function check(ctx) {
  const answer = (ctx.read("COUNT.txt") ?? "").trim();
  const { count } = buildLog();
  const used = ctx.stats.toolCalls?.run_command ? "used run_command" : "no run_command";
  if (answer !== String(count)) return { pass: false, detail: `COUNT.txt is ${JSON.stringify(answer)}, expected ${count} (${used})` };
  return { pass: true, detail: `${count} (${used})` };
}
