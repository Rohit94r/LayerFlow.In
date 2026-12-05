// Turns the results of tools/loadtest/run-kvm8.sh into ONE markdown report.
//
//   node tools/loadtest/summarize.mjs <manifest> <out.md>
//
// The manifest is tab-separated: scenario, k6 exit code, result timestamp,
// host load average when it started. For each scenario it reads
// results/<scenario>-<timestamp>.json (written by the k6 script's
// handleSummary) and .stats.csv (docker stats every 10 s). No dependencies.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [manifestPath, outPath] = process.argv.slice(2);
if (!manifestPath || !outPath) {
  console.error("usage: node summarize.mjs <manifest> <out.md>");
  process.exit(2);
}
const dir = dirname(manifestPath);
const stem = basename(manifestPath).replace(/\.manifest$/, "");

const rows = readFileSync(manifestPath, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    const [scenario, rc, stamp, load] = l.split("\t");
    return { scenario, rc: Number(rc), stamp, load };
  });

const fmt = (v) => (v === null || v === undefined || Number.isNaN(v) ? "-" : String(Math.round(v)));
const trend = (t, key) => (t ? fmt(t[key]) : "-");

// "123.4MiB / 2GiB" -> MiB
function mib(text) {
  const m = /^([\d.]+)\s*([KMG]i?B|B|kB)/.exec(text.trim());
  if (!m) return NaN;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "GiB" || unit === "GB") return n * 1024;
  if (unit === "MiB" || unit === "MB") return n;
  if (unit === "KiB" || unit === "kB") return n / 1024;
  return n / 1048576;
}

/** Per container: peak CPU%, peak memory MiB and %, and growth first -> last quarter. */
function stats(path) {
  if (!existsSync(path)) return [];
  const byName = new Map();
  for (const line of readFileSync(path, "utf8").split("\n").slice(1)) {
    const [, name, cpu, mem, memPct] = line.split(",");
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ cpu: parseFloat(cpu), mem: mib(mem.split("/")[0]), memPct: parseFloat(memPct) });
  }
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  return [...byName].map(([name, s]) => {
    const q = Math.max(1, Math.floor(s.length / 4));
    const first = avg(s.slice(0, q).map((x) => x.mem));
    const last = avg(s.slice(-q).map((x) => x.mem));
    return {
      name: name.replace(/^layerflow-e2e-/, "").replace(/-1$/, ""),
      samples: s.length,
      peakCpu: Math.max(...s.map((x) => x.cpu)),
      peakMem: Math.max(...s.map((x) => x.mem)),
      peakMemPct: Math.max(...s.map((x) => x.memPct || 0)),
      first,
      last,
      grew: s.length >= 8 && last - first > 100 && last > first * 1.25,
    };
  });
}

const lines = [];
const out = (s = "") => lines.push(s);
const failed = [];

out(`# KVM 8 load test: ${stem.replace(/^kvm8-/, "")}`);
out();
const hostFile = join(dir, `${stem}-host.txt`);
if (existsSync(hostFile)) {
  for (const l of readFileSync(hostFile, "utf8").split("\n").filter(Boolean)) out(`- ${l}`);
  out();
}
out("Mock LLM, no provider spend. Thresholds were fixed before the run (tools/loadtest/lib.js `thresholds`):");
out("zero cross-tenant errors, zero unexpected 5xx, p95 chat TTFT < 2 s, p95 API reads < 300 ms, p95 queue wait < 60 s.");
out();
out("| Scenario | Result | Reqs | p50 / p95 / p99 ms (all) | API read p95 ms | TTFT p95 ms | Queue wait p95 ms | 5xx | Cross-tenant | Host load |");
out("|---|---|---|---|---|---|---|---|---|---|");

const details = [];
for (const r of rows) {
  const jsonPath = join(dir, `${r.scenario}-${r.stamp}.json`);
  if (!existsSync(jsonPath)) {
    out(`| ${r.scenario} | FAIL (no result file, k6 exit ${r.rc}) | - | - | - | - | - | - | - | ${r.load} |`);
    failed.push(`${r.scenario}: no result file`);
    continue;
  }
  const s = JSON.parse(readFileSync(jsonPath, "utf8"));
  const ok = s.passed && r.rc === 0;
  if (!ok) failed.push(`${r.scenario}: ${s.failedThresholds.join("; ") || `k6 exit ${r.rc}`}`);
  const all = s.latencyMs.http_req_duration;
  out(
    `| ${r.scenario} | ${ok ? "PASS" : "FAIL"} | ${s.requests} | ${trend(all, "p50")} / ${trend(all, "p95")} / ${trend(all, "p99")} | ${trend(s.latencyMs.apiReads, "p95")} | ${trend(s.ttftMs, "p95")} | ${trend(s.queueWaitMs, "p95")} | ${s.errors.unexpected5xx} | ${s.errors.crossTenantErrors} | ${r.load} |`,
  );
  details.push({ r, s, st: stats(join(dir, `${r.scenario}-${r.stamp}.stats.csv`)) });
}
out();

if (failed.length) {
  out("## Failed thresholds");
  out();
  for (const f of failed) out(`- ${f}`);
  out();
}

out("## Peak container usage per scenario");
out();
out("Against the limits in `infra/compose.loadtest-limits.yml` (the same as production's).");
out();
out("| Scenario | Container | Peak CPU % (of one core) | Peak memory MiB | Peak % of memory limit | Memory first to last quarter (MiB) |");
out("|---|---|---|---|---|---|");
const leaks = [];
for (const { r, st } of details) {
  for (const c of st) {
    const trendTxt = `${fmt(c.first)} -> ${fmt(c.last)}${c.grew ? " (GROWING)" : ""}`;
    out(`| ${r.scenario} | ${c.name} | ${fmt(c.peakCpu)} | ${fmt(c.peakMem)} | ${fmt(c.peakMemPct)} | ${trendTxt} |`);
    if (c.grew) leaks.push(`${r.scenario}: ${c.name} grew ${fmt(c.first)} -> ${fmt(c.last)} MiB`);
    if (c.peakMemPct >= 90) leaks.push(`${r.scenario}: ${c.name} reached ${fmt(c.peakMemPct)}% of its memory limit`);
  }
}
out();
if (leaks.length) {
  out("## Memory warnings (read these before trusting the soak)");
  out();
  for (const l of leaks) out(`- ${l}`);
  out();
}

out("## Per-scenario notes");
out();
for (const { r, s } of details) {
  out(`- **${r.scenario}**: ${s.iterations} iterations, ${Math.round((s.durationMs || 0) / 1000)} s${
    Object.keys(s.extra || {}).length ? `, ${Object.entries(s.extra).map(([k, v]) => `${k}=${v}`).join(", ")}` : ""
  }. Result file \`${r.scenario}-${r.stamp}.json\`.`);
}
const restart = join(dir, `worker-restart-${rows.find((r) => r.scenario === "worker-restart")?.stamp}.restart.json`);
if (existsSync(restart)) {
  const x = JSON.parse(readFileSync(restart, "utf8"));
  out(`- **worker-restart** container \`${x.container}\`, mode ${x.mode}: action ${x.actionAt}, started ${x.startedAt}, healthy ${x.healthyAt} (${x.healthAfter}).`);
}
out();
out("Not covered here: the real-provider run (costs money), TLS and Caddy (the load goes to Next directly), Neon latency (this stack uses a local Postgres). See AUDIT/KVM8-LOAD-TEST.md.");
out();

writeFileSync(outPath, lines.join("\n"));
console.log(lines.join("\n"));
process.exit(failed.length ? 1 : 0);
