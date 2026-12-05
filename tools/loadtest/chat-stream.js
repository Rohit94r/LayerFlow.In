// Concurrent chat SSE streams through the full app (Next → Hono → provider
// router → mock-llm). PRODUCT-V1 §8: "20 concurrent chat SSE streams". One user per VU, one session per VU.
//
//   VUS=20 DURATION=10m TOKENS=200
// Every 5th iteration also takes a TTFT sample (one-word reply, see lib.js).
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";
import {
  DURATION,
  MODEL,
  SUMMARY_TREND_STATS,
  VUS,
  call,
  chatTtfb,
  chatTtftProbe,
  createChat,
  createUsers,
  makeSummary,
  thresholds,
  userFor,
} from "./lib.js";

const TOKENS = Number(__ENV.TOKENS || 200);

const chatDuration = new Trend("chat_duration", true);
const chatDone = new Rate("chat_done");

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    chat: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: thresholds(
    {
      // Scenario-scoped so throttled sign-ups during setup() do not count.
      "http_req_failed{scenario:chat}": ["rate<0.01"],
      chat_done: ["rate>0.99"],
      // ": connect" is flushed before any provider work: this is app overhead.
      chat_ttfb: ["p(95)<1000"],
      // TOKENS words at mock-llm's 10 ms/chunk ≈ 2 s at 200 tokens, plus overhead.
      chat_duration: [`p(95)<${Math.max(3000, TOKENS * 10 + 3000)}`],
    },
    { chat: true },
  ),
};

export function setup() {
  return { users: createUsers() };
}

let sessionId = null;

export default function chatStream(data) {
  const { cookie } = userFor(data);
  // A fresh session every 20 turns: one endless thread would grow its own context.
  if (!sessionId || __ITER % 20 === 0) sessionId = createChat(cookie, `k6 vu ${__VU}`);
  const res = call("POST", `/api/chat/${sessionId}/messages`, {
    body: { content: `load test turn ${__ITER} [[tokens:${TOKENS}]]`, model: MODEL },
    headers: { Cookie: cookie },
    tags: { name: "chat_message" },
    timeout: "120s",
  });
  const done = res.status === 200 && res.body.includes('"type":"done"');
  check(res, {
    "stream 200": (r) => r.status === 200,
    "stream finished with done": () => done,
    "no error event": (r) => !r.body.includes('"type":"error"'),
  });
  chatDone.add(done);
  chatTtfb.add(res.timings.waiting);
  chatDuration.add(res.timings.duration);
  if (__ITER % 5 === 0) chatTtftProbe(cookie, sessionId);
  sleep(1);
}

export const handleSummary = makeSummary("chat-stream");
