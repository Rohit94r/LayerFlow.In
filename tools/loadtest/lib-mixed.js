// The mixed workload, shared by mixed.js (10 minutes) and soak.js (2 hours).
// PRODUCT-V1 §8 #6 and #8: 20 users at once, all of the product's paths:
//
//   browse   BROWSE_VUS (10)  pages + JSON reads, plus a probe of ANOTHER
//                              user's chat and agent (must be 404/403)
//   chat     CHAT_VUS   (20)  concurrent SSE chat streams, with a TTFT sample
//   gateway  GATEWAY_VUS (5)  CLI-style tool-call loops through /v1
//   sync     SYNC_VUS    (5)  CLI sync: handshake, push 20 ops, pull
//   agents   AGENT_VUS   (2)  queue agent runs, wait for them, record queue wait
//
// 20 accounts (USERS) are shared round-robin, so chat streams, reads, sync and
// agent runs hit the same workspaces at the same time, as real users do.
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";
import {
  MODEL,
  SUMMARY_TREND_STATS,
  call,
  chatTtfb,
  chatTtftProbe,
  createAgent,
  createApiKey,
  createChat,
  makeSummary,
  probeForeign,
  queueRun,
  signUp,
  syncRound,
  thresholds,
  gatewayToolLoop,
  watchRuns,
} from "./lib.js";

const USERS = Number(__ENV.USERS || 20);
const BROWSE_VUS = Number(__ENV.BROWSE_VUS || 10);
const CHAT_VUS = Number(__ENV.CHAT_VUS || 20);
const GATEWAY_VUS = Number(__ENV.GATEWAY_VUS || 5);
const SYNC_VUS = Number(__ENV.SYNC_VUS || 5);
const AGENT_VUS = Number(__ENV.AGENT_VUS || 2);
const TOKENS = Number(__ENV.TOKENS || 100);
const RUNS_PER_ITER = Number(__ENV.RUNS_PER_ITER || 3);
const HOLD_MS = Number(__ENV.HOLD_MS || 2000);

const chatDone = new Rate("chat_done");
const chatDuration = new Trend("chat_duration", true);
const gatewayOk = new Rate("gateway_ok");
const agentRunsOk = new Rate("agent_runs_ok");

const API_READS = ["/api/models", "/api/chat?limit=20", "/api/projects", "/api/workspaces/current", "/api/usage/summary", "/api/keys"];
const PAGES = ["/home", "/chat"];

/** k6 options for the mixed workload; `duration` is "10m" or "2h". */
export function mixedOptions(duration) {
  const constant = (vus, exec) => ({ executor: "constant-vus", vus, duration, exec });
  return {
    setupTimeout: "600s",
    summaryTrendStats: SUMMARY_TREND_STATS,
    scenarios: {
      browse: constant(BROWSE_VUS, "browse"),
      chat: constant(CHAT_VUS, "chat"),
      gateway: constant(GATEWAY_VUS, "gateway"),
      sync: constant(SYNC_VUS, "syncCli"),
      agents: constant(AGENT_VUS, "agents"),
    },
    thresholds: thresholds(
      {
        // The scenario-scoped failure rates ignore sign-ups throttled in setup().
        "http_req_failed{scenario:browse}": ["rate<0.01"],
        "http_req_failed{scenario:chat}": ["rate<0.01"],
        "http_req_failed{scenario:gateway}": ["rate<0.01"],
        "http_req_failed{scenario:sync}": ["rate<0.01"],
        "http_req_failed{scenario:agents}": ["rate<0.01"],
        "http_req_duration{kind:page}": ["p(95)<1500"],
        "http_req_duration{name:gateway_tool}": ["p(95)<3000"],
        "http_req_duration{name:sync_push}": ["p(95)<800"],
        chat_done: ["rate>0.99"],
        chat_ttfb: ["p(95)<1000"],
        gateway_ok: ["rate>0.99"],
        agent_runs_ok: ["rate>0.99"],
      },
      { chat: true, queue: true, apiReads: true },
    ),
  };
}

export function setup() {
  const stamp = Date.now();
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const cookie = signUp(`k6-mix-${stamp}-${i}@e2e.local`);
    users.push({
      cookie,
      apiKey: createApiKey(cookie, `k6-mix-${i}`),
      chatId: createChat(cookie, "k6 mixed (probe target)"),
      agentId: createAgent(cookie, `k6 mixed agent ${i}`),
    });
  }
  return { users };
}

const pick = (data) => data.users[(__VU - 1) % data.users.length];
const next = (data) => data.users[__VU % data.users.length];

export function browse(data) {
  const me = pick(data);
  for (const path of PAGES) {
    const res = call("GET", path, { headers: { Cookie: me.cookie }, tags: { kind: "page", name: path } });
    check(res, { [`page ${path} < 400`]: (r) => r.status < 400 });
  }
  for (const path of API_READS) {
    const res = call("GET", path, { headers: { Cookie: me.cookie }, tags: { kind: "api", name: path } });
    check(res, { [`${path} 200`]: (r) => r.status === 200 });
  }
  // Tenant isolation, under load: another user's chat and agent.
  const other = next(data);
  if (other !== me) {
    probeForeign(me.cookie, `/api/chat/${other.chatId}`);
    probeForeign(me.cookie, `/api/agents/${other.agentId}`);
  }
  sleep(1);
}

let sessionId = null;
export function chat(data) {
  const me = pick(data);
  // A fresh session every 20 turns: one endless thread would grow its own context for the whole soak.
  if (!sessionId || __ITER % 20 === 0) sessionId = createChat(me.cookie, `k6 mixed vu ${__VU}`);
  const res = call("POST", `/api/chat/${sessionId}/messages`, {
    body: { content: `mixed turn ${__ITER} [[tokens:${TOKENS}]]`, model: MODEL },
    headers: { Cookie: me.cookie },
    tags: { name: "chat_message" },
    timeout: "120s",
  });
  const done = res.status === 200 && res.body.includes('"type":"done"');
  check(res, { "stream finished with done": () => done, "no error event": (r) => !r.body.includes('"type":"error"') });
  chatDone.add(done);
  chatTtfb.add(res.timings.waiting);
  chatDuration.add(res.timings.duration);
  if (__ITER % 5 === 0) chatTtftProbe(me.cookie, sessionId);
  sleep(1);
}

export function gateway(data) {
  gatewayOk.add(gatewayToolLoop(pick(data).apiKey, 3));
  sleep(0.5);
}

let watermark = 0;
export function syncCli(data) {
  syncRound(pick(data), `k6-mix-device-${__VU}`, __ITER, 20, () => watermark, (w) => {
    watermark = w;
  });
  sleep(1);
}

export function agents(data) {
  const me = pick(data);
  const runIds = new Set();
  for (let i = 0; i < RUNS_PER_ITER; i++) {
    const run = queueRun(me.cookie, me.agentId, { holdMs: HOLD_MS, label: "mixed" });
    if (run) runIds.add(run.id);
  }
  // The agent's recent runs include earlier iterations; watchRuns only counts ours.
  const tally = watchRuns([{ cookie: me.cookie, agentId: me.agentId, runIds }], { timeoutMs: 180000, pollSeconds: 2 });
  agentRunsOk.add(tally.unresolved === 0 && tally.failed === 0 && runIds.size === RUNS_PER_ITER);
  sleep(5);
}

export const mixedSummary = (name) => makeSummary(name, () => ({ users: USERS, browseVus: BROWSE_VUS, chatVus: CHAT_VUS, gatewayVus: GATEWAY_VUS, syncVus: SYNC_VUS, agentVus: AGENT_VUS }));
