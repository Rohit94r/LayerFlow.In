// Worker restart mid-run (PRODUCT-V1 §8 #9). Driven by worker-restart.sh, which
// kills or restarts the worker container while this script watches the API.
//
// k6 cannot touch Docker, so the two halves talk through stdout and the API:
//   1. this script queues RUNS agent runs (held HOLD_MS each in the mock, so
//      some are running and the rest queued),
//   2. when >= MIN_RUNNING runs are `running` it prints  LF_PHASE running ,
//      which is the wrapper's cue to kill/restart the worker,
//   3. it polls the worker's own /health (the same one compose uses) and sees
//      it go down and come back,
//   4. it keeps polling the runs through the API until every one is terminal.
//
// Pass/fail (recovery asserted from API state, not from the container):
//   - the restart really happened (worker health seen down then up)
//   - every run ends `succeeded` or `failed`: none stuck `queued`/`running`
//   - at most WORKER_CONCURRENCY runs failed (the ones that were in flight)
//   - first run completes within RECOVERY_MS of the worker being back
//   - queue wait p95 < 120 s: the 60 s SLO plus BullMQ's lock expiry and stall
//     check (30 s each) for jobs that were mid-flight when the worker died
//   - zero cross-tenant errors, zero 5xx from the API (the API is not touched)
import http from "k6/http";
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

const RUNS = Number(__ENV.RUNS || 20);
const AGENTS = Number(__ENV.AGENTS || 5);
const HOLD_MS = Number(__ENV.HOLD_MS || 6000);
const MIN_RUNNING = Number(__ENV.MIN_RUNNING || 3);
const MAX_FAILED = Number(__ENV.WORKER_CONCURRENCY || 8);
const RECOVERY_MS = Number(__ENV.RECOVERY_MS || 120000);
const QUEUE_WAIT_RESTART_MS = Number(__ENV.QUEUE_WAIT_RESTART_MS || 120000);
const WORKER_HEALTH_URL = __ENV.WORKER_HEALTH_URL || "http://worker:9091/health";
const TIMEOUT_MS = Number(__ENV.TIMEOUT_MS || 600000);

const recoveryMs = new Trend("recovery_ms", true);
const restartsObserved = new Counter("worker_restarts_observed");
const runsUnresolved = new Counter("runs_unresolved");
const runsFailed = new Counter("runs_failed");

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    restart: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "20m" },
  },
  thresholds: thresholds({
    // Only the API call; the worker health probe is expected to fail while it is down.
    "http_req_failed{name:agent_run_queue}": ["rate<0.01"],
    worker_restarts_observed: ["count>=1"],
    runs_unresolved: ["count==0"],
    runs_failed: [`count<=${MAX_FAILED}`],
    recovery_ms: [`max<${RECOVERY_MS}`],
    queue_wait: [`p(95)<${QUEUE_WAIT_RESTART_MS}`],
  }),
};

export function setup() {
  const cookie = signUp(`k6-restart-${Date.now()}@e2e.local`);
  const agents = [];
  for (let i = 0; i < AGENTS; i++) agents.push(createAgent(cookie, `k6 restart agent ${i}`));
  return { cookie, agents };
}

export default function workerRestart(data) {
  const byAgent = new Map();
  for (let i = 0; i < RUNS; i++) {
    const agentId = data.agents[i % data.agents.length];
    const run = queueRun(data.cookie, agentId, { holdMs: HOLD_MS, label: "restart" });
    if (!run) continue;
    if (!byAgent.has(agentId)) byAgent.set(agentId, { cookie: data.cookie, agentId, runIds: new Set() });
    byAgent.get(agentId).runIds.add(run.id);
  }
  const queued = [...byAgent.values()].reduce((n, t) => n + t.runIds.size, 0);
  console.log(`LF_PHASE queued ${queued}`);

  let announced = false;
  let up = true;
  let downAt = 0;
  let upAt = 0;
  let doneAtUp = 0;
  let recovered = false;
  const tally = watchRuns([...byAgent.values()], {
    timeoutMs: TIMEOUT_MS,
    pollSeconds: 1,
    onTick: ({ running, done }) => {
      if (!announced && running >= MIN_RUNNING) {
        announced = true;
        console.log(`LF_PHASE running ${running} ${Date.now()}`);
      }
      // Not through call(): a failing health probe during the restart is expected.
      const health = http.get(WORKER_HEALTH_URL, { timeout: "2s", tags: { name: "worker_health" } });
      const isUp = health.status === 200;
      if (up && !isUp) {
        up = false;
        downAt = Date.now();
        console.log(`LF_EVENT worker_down ${downAt}`);
      } else if (!up && isUp) {
        up = true;
        upAt = Date.now();
        doneAtUp = done;
        restartsObserved.add(1);
        console.log(`LF_EVENT worker_up ${upAt} after ${upAt - downAt} ms down, ${done} runs done`);
      }
      if (upAt && !recovered && done > doneAtUp) {
        recovered = true;
        recoveryMs.add(Date.now() - upAt);
        console.log(`LF_EVENT first_run_done_after_restart ${Date.now()} (${Date.now() - upAt} ms after the worker was back)`);
      }
    },
  });
  // Nothing was left to complete after the restart (everything finished first)?
  // Then recovery cannot be measured: leave recovery_ms empty and let the
  // worker_restarts_observed / runs_* thresholds speak.
  runsUnresolved.add(tally.unresolved + (RUNS - queued));
  runsFailed.add(tally.failed);
  console.log(`LF_RESULT worker-restart queued=${queued} succeeded=${tally.succeeded} failed=${tally.failed} unresolved=${tally.unresolved} peakActive=${tally.peakActive}`);
}

export const handleSummary = makeSummary("worker-restart", () => ({ runs: RUNS, holdMs: HOLD_MS, workerHealthUrl: WORKER_HEALTH_URL }));
