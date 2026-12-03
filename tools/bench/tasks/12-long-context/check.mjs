export default function check(ctx) {
  const env = {};
  for (const line of (ctx.read(".env.example") ?? "").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "").replace(/_/g, "");
  }
  if (env.EMAIL_DIGEST_ATTEMPTS !== "3") return { pass: false, detail: "other lines were changed" };
  const wrong = [];
  if (env.BILLING_SYNC_ATTEMPTS !== "5") wrong.push(`attempts=${env.BILLING_SYNC_ATTEMPTS}`);
  if (env.BILLING_SYNC_BACKOFF_MS !== "90000") wrong.push(`backoff=${env.BILLING_SYNC_BACKOFF_MS}`);
  return wrong.length ? { pass: false, detail: `wrong: ${wrong.join(", ")} (expected 5 / 90000)` } : { pass: true, detail: "5 attempts, 90000 ms (override found)" };
}
