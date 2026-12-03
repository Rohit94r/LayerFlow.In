#!/usr/bin/env node
// LayerFlow coding-agent benchmark: 15 small tasks, each a fixture repo + a
// prompt + an automated check. See README.md.
//
//   node tools/bench/run.mjs                       # dry run: list tasks, spend nothing
//   node tools/bench/run.mjs --self-test           # verify every check with mock-llm (free)
//   node tools/bench/run.mjs --mock                # full run against mock-llm (free)
//   BENCH_API_KEY=... node tools/bench/run.mjs --base-url https://api.deepseek.com/v1 \
//     --model deepseek-chat --price-in 0.30 --price-out 1.20 --max-usd 5 --yes
//
// Real endpoints need BOTH an API key in the environment AND --yes.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runAgent, runShell, sandboxEnv } from "./agent.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(HERE, "tasks");

const HELP = `Usage: node tools/bench/run.mjs [options]

Modes (default: dry run, nothing is called):
  --self-test             Check every task with mock-llm: the untouched fixture must
                          fail its check and the reference solution must pass. Free.
  --mock                  Run the whole benchmark against an in-process mock-llm that
                          replays the reference solutions. Free; shows the report format.
  --base-url URL --model ID --yes
                          Run against a real OpenAI-compatible endpoint. Needs the key
                          in $BENCH_API_KEY (or --api-key-env NAME). Costs money.

Options:
  --tasks a,b             Only these task ids (e.g. 01-bug-fix,07-unit-tests)
  --max-steps N           Model calls per task (default 25)
  --max-usd N             Stop the run once estimated spend passes N (default 5)
  --max-tokens N          Stop the run once total tokens pass N (default 3000000)
  --price-in N            USD per 1M input tokens (for cost and --max-usd)
  --price-out N           USD per 1M output tokens
  --price-cached N        USD per 1M cached input tokens (default: --price-in)
  --temperature N         Sent to the model if given
  --max-tokens-per-call N max_tokens per request (default 8192)
  --replay-solutions      Append the mock-llm solution markers to the prompts. Only for
                          endpoints backed by mock-llm (e.g. the E2E stack's /v1 gateway),
                          to test the tool-call path end to end.
  --keep                  Keep every task directory (default: keep failures only)
  --out DIR               Results directory (default tools/bench/results)
  --label TEXT            Added to the results file name
`;

const { values: opt } = parseArgs({
  options: {
    "self-test": { type: "boolean", default: false },
    "replay-solutions": { type: "boolean", default: false },
    mock: { type: "boolean", default: false },
    "base-url": { type: "string" },
    model: { type: "string" },
    yes: { type: "boolean", default: false },
    "api-key-env": { type: "string", default: "BENCH_API_KEY" },
    tasks: { type: "string" },
    "max-steps": { type: "string", default: "25" },
    "max-usd": { type: "string", default: "5" },
    "max-tokens": { type: "string", default: "3000000" },
    "price-in": { type: "string" },
    "price-out": { type: "string" },
    "price-cached": { type: "string" },
    temperature: { type: "string" },
    "max-tokens-per-call": { type: "string", default: "8192" },
    keep: { type: "boolean", default: false },
    out: { type: "string", default: path.join(HERE, "results") },
    label: { type: "string", default: "" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}

// ------------------------------------------------------------------ tasks

function loadTasks() {
  const only = opt.tasks ? new Set(opt.tasks.split(",").map((s) => s.trim())) : null;
  return readdirSync(TASKS_DIR)
    .filter((id) => statSync(path.join(TASKS_DIR, id)).isDirectory())
    .filter((id) => !only || only.has(id))
    .sort()
    .map((id) => {
      const dir = path.join(TASKS_DIR, id);
      const meta = JSON.parse(readFileSync(path.join(dir, "task.json"), "utf8"));
      return { id, dir, ...meta };
    });
}

function walkFiles(root, rel = "") {
  const out = [];
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(path.join(root, r)).isDirectory()) out.push(...walkFiles(root, r));
    else out.push(r);
  }
  return out;
}

const require = createRequire(import.meta.url);
function typescriptPath() {
  try {
    return require.resolve("typescript");
  } catch {
    return null;
  }
}

/** A reason the task cannot run here, or null. */
function missingRequirement(task) {
  for (const req of task.requires ?? []) {
    if (req === "typescript" && !typescriptPath()) return "typescript is not installed (run pnpm install)";
    if (req === "node:sqlite") {
      const r = spawnSync(process.execPath, ["-e", "require('node:sqlite')"], { env: { ...process.env, NODE_NO_WARNINGS: "1" } });
      if (r.status !== 0) return "node:sqlite needs Node 22.13 or newer";
    }
  }
  return null;
}

/** Copy the fixture into a fresh directory and remember the original files. */
async function prepare(task, workRoot) {
  const dir = path.join(workRoot, task.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(path.join(task.dir, "fixture"), dir, { recursive: true });
  const gen = path.join(task.dir, "generate.mjs");
  if (existsSync(gen)) await (await import(pathToFileURL(gen).href)).default(dir);
  const original = new Map();
  for (const f of walkFiles(dir)) original.set(f, readFileSync(path.join(dir, f), "utf8"));
  return { dir, original };
}

function checkContext(task, dir, original, stats) {
  const tsPath = typescriptPath();
  const extraEnv = tsPath ? { TYPESCRIPT_PATH: tsPath } : {};
  const full = (rel) => path.join(dir, rel);
  const ctx = {
    dir,
    stats,
    typescriptPath: tsPath,
    exists: (rel) => existsSync(full(rel)),
    read: (rel) => (existsSync(full(rel)) ? readFileSync(full(rel), "utf8") : null),
    write: (rel, content) => {
      mkdirSync(path.dirname(full(rel)), { recursive: true });
      writeFileSync(full(rel), content);
    },
    remove: (rel) => rmSync(full(rel), { force: true }),
    unchanged: (rel) => ctx.read(rel) === original.get(rel),
    original: (rel) => original.get(rel),
    files: () => walkFiles(dir).filter((f) => !f.startsWith(".tmp/")),
    /** Run node with args in the task dir; returns { code, out }. */
    node: (args) => {
      const r = spawnSync(process.execPath, args, { cwd: dir, env: sandboxEnv(dir, extraEnv), encoding: "utf8", timeout: 60_000 });
      return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    },
    /** Write a hidden check script into the task dir, run it, delete it. */
    hidden: (code) => {
      const name = ".bench-check.mjs";
      writeFileSync(full(name), code);
      try {
        return ctx.node([name]);
      } finally {
        rmSync(full(name), { force: true });
      }
    },
    shell: (command) => runShell(dir, command, extraEnv),
  };
  return { ctx, extraEnv };
}

async function runCheck(task, ctx) {
  const check = (await import(pathToFileURL(path.join(task.dir, "check.mjs")).href)).default;
  try {
    const r = await check(ctx);
    return { pass: Boolean(r.pass), detail: r.detail ?? "" };
  } catch (err) {
    return { pass: false, detail: `check crashed: ${err.message}` };
  }
}

/** Mock mode: the reference solution, as mock-llm tool markers. */
function solutionMarkers(task) {
  const calls = [];
  const solDir = path.join(task.dir, "solution");
  if (existsSync(solDir)) {
    for (const f of walkFiles(solDir)) {
      calls.push({ tool: "write_file", args: { path: f, content: readFileSync(path.join(solDir, f), "utf8") } });
    }
  }
  const extra = path.join(task.dir, "solution.json");
  if (existsSync(extra)) calls.push(...JSON.parse(readFileSync(extra, "utf8")));
  return calls.map((c) => `[[tool:${c.tool} ${JSON.stringify(c.args)}]]`).join("\n");
}

// ----------------------------------------------------------------- budget

class BudgetExceeded extends Error {}

const FREE_BUDGET = { usd: 0, tokens: 0, cost: () => 0, charge: () => {} };

function makeBudget() {
  const priceIn = Number(opt["price-in"] ?? 0);
  const priceOut = Number(opt["price-out"] ?? 0);
  const priceCached = Number(opt["price-cached"] ?? priceIn);
  const maxUsd = Number(opt["max-usd"]);
  const maxTokens = Number(opt["max-tokens"]);
  const b = {
    usd: 0,
    tokens: 0,
    cost(usage) {
      const pin = usage.prompt_tokens ?? 0;
      const cached = Math.min(usage.prompt_tokens_details?.cached_tokens ?? 0, pin);
      return ((pin - cached) * priceIn + cached * priceCached + (usage.completion_tokens ?? 0) * priceOut) / 1e6;
    },
    charge(usage, cost) {
      b.usd += cost;
      b.tokens += (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
      if (b.usd > maxUsd) throw new BudgetExceeded(`spend cap reached ($${b.usd.toFixed(2)} > $${maxUsd})`);
      if (b.tokens > maxTokens) throw new BudgetExceeded(`token cap reached (${b.tokens} > ${maxTokens})`);
    },
  };
  return b;
}

// ------------------------------------------------------------------- mock

async function startMock() {
  const { start } = await import(pathToFileURL(path.join(HERE, "..", "mock-llm", "server.mjs")).href);
  const mock = start({ port: 0, tlsPort: 0, certDir: "", apiKey: "", models: ["mock-coder"], delayMs: 0, embedDim: 8, quiet: true });
  if (!mock.httpServer.listening) await new Promise((r) => mock.httpServer.once("listening", r));
  return { baseUrl: `http://127.0.0.1:${mock.httpServer.address().port}/v1`, stop: mock.stop };
}

// -------------------------------------------------------------- reporting

function fmtTools(t) {
  return Object.entries(t)
    .map(([k, v]) => `${k.replace("_file", "").replace("run_command", "cmd").replace("list_files", "ls")}:${v}`)
    .join(" ");
}

function printTable(rows) {
  const head = ["task", "category", "result", "steps", "tools", "tok in/out", "cost $", "sec"];
  const data = rows.map((r) => [
    r.id,
    r.category,
    r.status,
    String(r.steps ?? ""),
    fmtTools(r.toolCalls ?? {}),
    r.tokensIn !== undefined ? `${r.tokensIn}/${r.tokensOut}` : "",
    r.costUsd !== undefined ? r.costUsd.toFixed(4) : "",
    r.seconds !== undefined ? r.seconds.toFixed(1) : "",
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...data.map((d) => d[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(w[i])).join("  ");
  console.log(line(head));
  console.log(w.map((n) => "-".repeat(n)).join("  "));
  for (const d of data) console.log(line(d));
}

// ------------------------------------------------------------------- main

async function selfTest(tasks) {
  const mock = await startMock();
  const workRoot = path.join(os.tmpdir(), `lf-bench-selftest-${Date.now()}`);
  let bad = 0;
  try {
    for (const task of tasks) {
      const missing = missingRequirement(task);
      if (missing) {
        console.log(`SKIP  ${task.id}: ${missing}`);
        continue;
      }
      // 1. The untouched fixture must fail the check.
      let { dir, original } = await prepare(task, workRoot);
      const before = await runCheck(task, checkContext(task, dir, original, { toolCalls: {} }).ctx);
      // 2. The reference solution, applied through the real agent loop, must pass.
      ({ dir, original } = await prepare(task, workRoot));
      const turns = [...task.turns];
      turns[turns.length - 1] += `\n\n${solutionMarkers(task)}`;
      const { extraEnv } = checkContext(task, dir, original, {});
      const target = { baseUrl: mock.baseUrl, model: "mock-coder" };
      const { stats } = await runAgent({ dir, turns, target, maxSteps: 50, budget: FREE_BUDGET, extraEnv });
      const after = await runCheck(task, checkContext(task, dir, original, stats).ctx);
      const ok = !before.pass && after.pass;
      if (!ok) bad++;
      console.log(
        `${ok ? "OK  " : "FAIL"}  ${task.id}: fixture ${before.pass ? "PASSES (should fail)" : "fails"}; ` +
          `solution ${after.pass ? "passes" : `FAILS: ${after.detail}`}`,
      );
      if (ok) rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await mock.stop();
  }
  console.log(bad ? `\n${bad} task(s) failed the self-test (dirs under ${workRoot})` : `\nself-test passed`);
  if (!bad) rmSync(workRoot, { recursive: true, force: true });
  return bad ? 1 : 0;
}

function dryRun(tasks, why) {
  console.log("Dry run: no model is called.\n");
  for (const t of tasks) console.log(`  ${t.id.padEnd(24)} ${t.category.padEnd(18)} ${t.title}`);
  console.log(`\n${tasks.length} tasks. ${why}`);
  console.log(`Caps: --max-steps ${opt["max-steps"]} per task, --max-usd ${opt["max-usd"]}, --max-tokens ${opt["max-tokens"]}.`);
  console.log("Free checks: --self-test or --mock. See tools/bench/README.md.");
  return 0;
}

async function benchmark(tasks, mode) {
  let target;
  let mock;
  if (mode === "mock") {
    mock = await startMock();
    target = { baseUrl: mock.baseUrl, model: "mock-coder" };
  } else {
    target = {
      baseUrl: opt["base-url"].replace(/\/$/, ""),
      model: opt.model,
      apiKey: process.env[opt["api-key-env"]],
      temperature: opt.temperature !== undefined ? Number(opt.temperature) : undefined,
      maxTokens: Number(opt["max-tokens-per-call"]),
    };
  }
  const budget = mode === "mock" ? FREE_BUDGET : makeBudget();
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${target.model.replace(/[^\w.-]+/g, "_")}${opt.label ? `-${opt.label}` : ""}`;
  const workRoot = path.join(os.tmpdir(), "lf-bench", runId);
  const outDir = path.resolve(opt.out);
  mkdirSync(path.join(outDir, runId), { recursive: true });
  const startedAt = new Date();
  const rows = [];
  let stopReason = null;

  try {
    for (const task of tasks) {
      const row = { id: task.id, title: task.title, category: task.category };
      rows.push(row);
      if (stopReason) {
        row.status = "not-run";
        row.detail = stopReason;
        continue;
      }
      const missing = missingRequirement(task);
      if (missing) {
        row.status = "skipped";
        row.detail = missing;
        continue;
      }
      console.log(`... ${task.id}`);
      const { dir, original } = await prepare(task, workRoot);
      const turns = [...task.turns];
      if (mode === "mock" || opt["replay-solutions"]) turns[turns.length - 1] += `\n\n${solutionMarkers(task)}`;
      const { extraEnv } = checkContext(task, dir, original, {});
      const t0 = Date.now();
      let stats = { steps: 0, toolCalls: {}, tokensIn: 0, tokensOut: 0, costUsd: 0 };
      let messages = [];
      try {
        ({ stats, messages } = await runAgent({ dir, turns, target, maxSteps: Number(task.maxSteps ?? opt["max-steps"]), budget, extraEnv }));
        const result = await runCheck(task, checkContext(task, dir, original, stats).ctx);
        row.status = result.pass ? "pass" : "fail";
        row.detail = result.detail + (stats.finished ? "" : " (ran out of steps)");
      } catch (err) {
        row.status = "error";
        row.detail = err.message;
        if (err.stats) ({ stats, messages } = err);
        if (err instanceof BudgetExceeded) stopReason = err.message;
      }
      Object.assign(row, {
        steps: stats.steps,
        toolCalls: stats.toolCalls,
        tokensIn: stats.tokensIn,
        tokensOut: stats.tokensOut,
        cachedIn: stats.cachedIn ?? 0,
        costUsd: stats.costUsd,
        seconds: (Date.now() - t0) / 1000,
      });
      row.transcript = path.join(runId, `${task.id}.json`);
      writeFileSync(path.join(outDir, row.transcript), JSON.stringify({ task: task.id, turns, messages }, null, 2));
      if (row.status === "pass" && !opt.keep) rmSync(dir, { recursive: true, force: true });
      else row.workdir = dir;
    }
  } finally {
    await mock?.stop();
  }

  const ran = rows.filter((r) => ["pass", "fail", "error"].includes(r.status));
  const sum = (k) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  const report = {
    version: 1,
    runId,
    mode,
    model: target.model,
    endpoint: target.baseUrl,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    settings: {
      maxSteps: Number(opt["max-steps"]),
      maxUsd: Number(opt["max-usd"]),
      maxTokens: Number(opt["max-tokens"]),
      priceIn: opt["price-in"] ? Number(opt["price-in"]) : null,
      priceOut: opt["price-out"] ? Number(opt["price-out"]) : null,
      priceCached: opt["price-cached"] ? Number(opt["price-cached"]) : null,
      temperature: target.temperature ?? null,
    },
    summary: {
      total: rows.length,
      passed: rows.filter((r) => r.status === "pass").length,
      failed: rows.filter((r) => r.status === "fail").length,
      errored: rows.filter((r) => r.status === "error").length,
      skipped: rows.filter((r) => r.status === "skipped" || r.status === "not-run").length,
      passRate: ran.length ? rows.filter((r) => r.status === "pass").length / ran.length : 0,
      tokensIn: sum("tokensIn"),
      tokensOut: sum("tokensOut"),
      cachedIn: sum("cachedIn"),
      costUsd: Number(sum("costUsd").toFixed(6)),
      seconds: Number(sum("seconds").toFixed(1)),
      stopReason,
    },
    tasks: rows,
  };
  const file = path.join(outDir, `${runId}.json`);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

  console.log("");
  printTable(rows);
  const s = report.summary;
  console.log(
    `\n${target.model}: ${s.passed}/${ran.length} passed (${(s.passRate * 100).toFixed(0)}%), ` +
      `${s.tokensIn} in / ${s.tokensOut} out tokens, ` +
      `${opt["price-in"] || mode === "mock" ? `$${s.costUsd.toFixed(4)}` : "cost unknown (no --price-in/--price-out)"}, ${s.seconds}s`,
  );
  for (const r of rows.filter((x) => x.status !== "pass")) console.log(`  ${r.id}: ${r.status}: ${r.detail}${r.workdir ? ` [${r.workdir}]` : ""}`);
  if (stopReason) console.log(`Stopped early: ${stopReason}`);
  console.log(`Results: ${file}`);
  return 0;
}

async function main() {
  const tasks = loadTasks();
  if (tasks.length === 0) {
    console.error("no tasks matched");
    return 2;
  }
  if (opt["self-test"]) return selfTest(tasks);
  if (opt.mock) return benchmark(tasks, "mock");
  if (!opt["base-url"] || !opt.model) return dryRun(tasks, "Pass --base-url and --model to target a real endpoint.");
  if (!process.env[opt["api-key-env"]]) {
    console.error(`Refusing to run: set the API key in $${opt["api-key-env"]} (it is never read from a flag).`);
    return 2;
  }
  if (!opt.yes) {
    return dryRun(
      tasks,
      `Target: ${opt.model} at ${opt["base-url"]}. This spends real money (capped at $${opt["max-usd"]}` +
        `${opt["price-in"] ? "" : " — but no --price-in/--price-out given, so only the token cap applies"}). Add --yes to run.`,
    );
  }
  if (!opt["price-in"] || !opt["price-out"]) {
    console.warn(`warning: no --price-in/--price-out, so --max-usd cannot be enforced; --max-tokens ${opt["max-tokens"]} still is.`);
  }
  return benchmark(tasks, "live");
}

process.exitCode = await main();
