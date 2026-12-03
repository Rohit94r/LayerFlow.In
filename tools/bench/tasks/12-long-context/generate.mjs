// A ~4,000-line job registry. The answer needs three far-apart places: the
// job definition, the BACKOFF table at the top and an override at the bottom.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const WORDS = ["alpha", "beta", "gamma", "delta", "ember", "flint", "grove", "harbor", "iris", "juniper", "kepler", "lumen"];

export default function generate(dir) {
  const out = [];
  out.push("// Job registry. Do not edit by hand.");
  out.push("export const BACKOFF = { fast: 5_000, normal: 15_000, slow: 45_000, glacial: 300_000 };");
  out.push("");
  out.push("export const JOBS = {};");
  out.push("");
  let n = 0;
  const job = (name, attempts, backoff, extra = []) => {
    out.push(`// ${name}: generated job #${n++}`);
    out.push(`JOBS["${name}"] = {`);
    out.push(`  queue: "${n % 3 === 0 ? "slow" : "default"}",`);
    out.push(`  retry: { attempts: ${attempts}, backoffMs: BACKOFF.${backoff} },`);
    out.push(`  timeoutMs: ${(n % 7) * 10_000 + 30_000},`);
    for (const e of extra) out.push(`  ${e}`);
    out.push("  handler: async (payload) => {");
    for (let i = 0; i < 20; i++) out.push(`    payload.step${i} = "${WORDS[(n + i) % WORDS.length]}-${i}";`);
    out.push("    return payload;");
    out.push("  },");
    out.push("};");
    out.push("");
  };
  for (let i = 0; i < 70; i++) job(`${WORDS[i % WORDS.length]}-${Math.floor(i / WORDS.length)}-sync`, (i % 4) + 1, ["fast", "normal", "slow"][i % 3]);
  job("billing-sync-legacy", 2, "fast", ['deprecated: true, // replaced by "billing-sync"']);
  for (let i = 70; i < 100; i++) job(`${WORDS[i % WORDS.length]}-${Math.floor(i / WORDS.length)}-report`, (i % 5) + 1, "normal");
  job("billing-sync", 5, "slow", ["// Retries are expensive: each attempt re-reads the ledger."]);
  for (let i = 100; i < 140; i++) job(`${WORDS[i % WORDS.length]}-${Math.floor(i / WORDS.length)}-cleanup`, 1, "glacial");
  out.push("// Per-environment overrides, merged over JOBS by resolveJob.");
  out.push("export const OVERRIDES = {");
  out.push('  "email-digest": { retry: { attempts: 3 } },');
  out.push('  "billing-sync-legacy": { retry: { backoffMs: 1_000 } },');
  out.push('  // Ledger API rate limits since 2026-09: slow down billing-sync retries.');
  out.push('  "billing-sync": { retry: { backoffMs: 90_000 } },');
  out.push("};");
  out.push("");
  out.push("export function resolveJob(name) {");
  out.push("  const base = JOBS[name];");
  out.push("  if (!base) throw new Error(`unknown job ${name}`);");
  out.push("  const o = OVERRIDES[name] ?? {};");
  out.push("  return { ...base, ...o, retry: { ...base.retry, ...(o.retry ?? {}) } };");
  out.push("}");
  out.push("");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "jobs.js"), out.join("\n"));
}
