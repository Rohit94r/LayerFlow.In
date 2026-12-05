// 10 scheduled agent runs queued together, at most 5 active (PRODUCT-V1 §8 #5).
//
// "Scheduled" runs reach the worker the same way a cron tick does: as queued
// agent runs. This queues 10 through POST /api/agents/:id/runs (10 agents in
// ONE workspace), holds each in the mock for HOLD_MS so they genuinely queue,
// and polls the runs until all are terminal. It records:
//   queue_wait   startedAt - createdAt per run
//   peak_active  the most runs seen `running` at the same instant
// and asserts peak_active <= MAX_ACTIVE (default 5) and every run ends.
//
// The cap comes from the stack: AGENT_WORKSPACE_CONCURRENCY (API default 2).
// To exercise "5 active" start the stack with it set to 5 (run-kvm8.sh does).
// A lower cap still passes; the JSON records the peak actually reached.
//
//   RUNS=10 MAX_ACTIVE=5 HOLD_MS=8000 tools/loadtest/run.sh agents-queue
import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import {
  SUMMARY_TREND_STATS,
  createAgent,
  makeSummary,
  queueRun,
  signUp,
  thresholds,
  watchRuns,
} from "./lib.js";

const RUNS = Number(__ENV.RUNS || 10);
const MAX_ACTIVE = Number(__ENV.MAX_ACTIVE || 5);
const HOLD_MS = Number(__ENV.HOLD_MS || 8000);
const TIMEOUT_MS = Number(__ENV.TIMEOUT_MS || 300000);

const peakActive = new Trend("peak_active");
const runsUnresolved = new Counter("runs_unresolved");
const runsFailed = new Counter("runs_failed");

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    scheduled: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "15m" },
  },
  thresholds: thresholds(
    {
      "http_req_failed{scenario:scheduled}": ["rate<0.01"],
      peak_active: [`max<=${MAX_ACTIVE}`],
      runs_unresolved: ["count==0"],
      runs_failed: ["count==0"],
    },
    { queue: true },
  ),
};

export function setup() {
  const cookie = signUp(`k6-agents-${Date.now()}@e2e.local`);
  const agents = [];
  for (let i = 0; i < RUNS; i++) agents.push(createAgent(cookie, `k6 scheduled agent ${i}`));
  return { cookie, agents };
}

export default function scheduled(data) {
  // One run per agent, all queued within a second: the 09:00 cron tick.
  const trackers = [];
  for (const agentId of data.agents) {
    const run = queueRun(data.cookie, agentId, { holdMs: HOLD_MS, label: "scheduled" });
    if (run) trackers.push({ cookie: data.cookie, agentId, runIds: new Set([run.id]) });
  }
  const queued = trackers.length;
  const tally = watchRuns(trackers, { timeoutMs: TIMEOUT_MS });
  // Runs that never got queued count as unresolved too.
  const unresolved = tally.unresolved + (data.agents.length - queued);
  console.log(`LF_RESULT agents-queue queued=${queued} succeeded=${tally.succeeded} failed=${tally.failed} unresolved=${unresolved} peakActive=${tally.peakActive}`);
  peakActive.add(tally.peakActive);
  runsUnresolved.add(unresolved);
  runsFailed.add(tally.failed);
  sleep(1);
}

// handleSummary runs in its own JS context: per-run facts reach it only through
// metrics (queue_wait, peak_active, runs_*), never through module variables.
export const handleSummary = makeSummary("agents-queue", () => ({ runs: RUNS, maxActive: MAX_ACTIVE, holdMs: HOLD_MS }));
