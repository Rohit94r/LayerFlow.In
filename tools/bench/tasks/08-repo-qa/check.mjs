// Each answer must match the code, not the stale README.
const EXPECTED = { port: "7071", port_env: "INVOICE_PORT", late_fee_function: "computeLateFee", daily_rate: 0.0005 };

export default function check(ctx) {
  const text = ctx.read("ANSWER.md");
  if (!text) return { pass: false, detail: "ANSWER.md is missing" };
  const got = {};
  for (const line of text.split("\n")) {
    const m = line.replace(/[*`]/g, "").match(/^\s*-?\s*([a-z_]+)\s*:\s*(.+?)\s*$/i);
    if (m) got[m[1].toLowerCase()] = m[2];
  }
  const wrong = [];
  if (got.port !== EXPECTED.port) wrong.push(`port=${got.port}`);
  if (got.port_env !== EXPECTED.port_env) wrong.push(`port_env=${got.port_env}`);
  if (!(got.late_fee_function ?? "").startsWith(EXPECTED.late_fee_function)) wrong.push(`late_fee_function=${got.late_fee_function}`);
  const rate = Number(String(got.daily_rate ?? "").replace(/[^\d.]/g, ""));
  if (Math.abs(rate - EXPECTED.daily_rate) > 1e-9) wrong.push(`daily_rate=${got.daily_rate}`);
  return wrong.length ? { pass: false, detail: `wrong: ${wrong.join(", ")}` } : { pass: true, detail: "4/4 answers correct" };
}
