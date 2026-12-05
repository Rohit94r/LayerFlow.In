// Queue saturation: 100 agent runs queued at once (PRODUCT-V1 §8 #7).
//
// 10 users x 2 agents each queue 100 runs inside a few seconds (so the 20/min
// per-user run limit is not what stops them; keep RATE_LIMIT_ENABLED=false or
// at least that many per minute). The mock holds every run for HOLD_MS, so the
// worker (WORKER_CONCURRENCY jobs at a time) falls behind and the queue backs
// up. While that happens a separate user keeps reading the API: the point is
// that a full queue must not make the rest of the product slow or erroring.
//
// Pass/fail:
//   - all 100 runs accepted (202) and every one reaches a terminal state
//   - none failed, none stuck queued/running when TIMEOUT_MS ends
//   - queue wait p95 < 60 s (the common SLO)
//   - API reads p95 < 300 ms WHILE the queue is saturated
//   - the queue really backed up (queued_peak >= QUEUED_MIN), else the run
//     proves nothing about saturation
//
//   RUNS=100 HOLD_MS=3000 tools/loadtest/run.sh queue-saturation
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import {
  SUMMARY_TREND_STATS,
  call,
  createAgent,
  makeSummary,
  queueRun,
  signUp,
  thresholds,
  watchRuns,
} from "./lib.js";

const RUNS = Number(__ENV.RUNS || 100);
const SAT_USERS = Number(__ENV.SAT_USERS || 10);
const AGENTS_PER_USER = Number(__ENV.AGENTS_PER_USER || 2);
const HOLD_MS = Number(__ENV.HOLD_MS || 3000);
const TIMEOUT_MS = Number(__ENV.TIMEOUT_MS || 600000);
const QUEUED_MIN = Number(__ENV.QUEUED_MIN || Math.floor(RUNS / 2));

const queuedPeak = new Trend("queued_peak");
const runsUnresolved = new Counter("runs_unresolved");
const runsFailed = new Counter("runs_failed");
const runsRejected = new Counter("runs_rejected");

export const options = {
  setupTimeout: "600s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    saturate: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "20m", exec: "saturate" },
    // The bystander. Stops itself; the saturate scenario decides how long the test runs.
    bystander: { executor: "constant-vus", vus: 1, duration: __ENV.PROBE_DURATION || "4m", exec: "bystander" },
  },
  thresholds: thresholds(
    {
      "http_req_failed{scenario:saturate}": ["rate<0.01"],
      "http_req_failed{scenario:bystander}": ["rate<0.01"],
      runs_rejected: ["count==0"],
      runs_unresolved: ["count==0"],
      runs_failed: ["count==0"],
      queued_peak: [`max>=${QUEUED_MIN}`],
    },
    { queue: true, apiReads: true },
  ),
};

export function setup() {
  const stamp = Date.now();
  const owners = [];
  for (let u = 0; u < SAT_USERS; u++) {
    const cookie = signUp(`k6-sat-${stamp}-${u}@e2e.local`);
    const agents = [];
    for (let a = 0; a < AGENTS_PER_USER; a++) agents.push(createAgent(cookie, `k6 sat agent ${u}-${a}`));
    owners.push({ cookie, agents });
  }
  return { owners, bystander: signUp(`k6-sat-reader-${stamp}@e2e.local`) };
}

export function saturate(data) {
  const trackers = new Map(); // `${cookie}/${agentId}` -> tracker
  let rejected = 0;
  const perAgent = Math.ceil(RUNS / (data.owners.length * AGENTS_PER_USER));
  let n = 0;
  for (const owner of data.owners) {
    for (const agentId of owner.agents) {
      for (let i = 0; i < perAgent && n < RUNS; i++, n++) {
        const run = queueRun(owner.cookie, agentId, { holdMs: HOLD_MS, label: "saturation" });
        if (!run) {
          rejected++;
          continue;
        }
        const key = `${owner.cookie}/${agentId}`;
        if (!trackers.has(key)) trackers.set(key, { cookie: owner.cookie, agentId, runIds: new Set() });
        trackers.get(key).runIds.add(run.id);
      }
    }
  }
  let peak = 0;
  const tally = watchRuns([...trackers.values()], {
    timeoutMs: TIMEOUT_MS,
    pollSeconds: 2,
    onTick: ({ queued }) => {
      peak = Math.max(peak, queued);
    },
  });
  queuedPeak.add(peak);
  runsRejected.add(rejected);
  runsUnresolved.add(tally.unresolved);
  runsFailed.add(tally.failed);
  console.log(`LF_RESULT queue-saturation queued=${n - rejected} rejected=${rejected} succeeded=${tally.succeeded} failed=${tally.failed} unresolved=${tally.unresolved} queuedPeak=${peak} peakActive=${tally.peakActive}`);
}

export function bystander(data) {
  for (const path of ["/api/models", "/api/projects", "/api/agents", "/api/usage/summary"]) {
    const res = call("GET", path, { headers: { Cookie: data.bystander }, tags: { kind: "api", name: path } });
    check(res, { [`${path} 200`]: (r) => r.status === 200 });
  }
  sleep(1);
}

export const handleSummary = makeSummary("queue-saturation", () => ({ runs: RUNS, holdMs: HOLD_MS, queuedMin: QUEUED_MIN }));
