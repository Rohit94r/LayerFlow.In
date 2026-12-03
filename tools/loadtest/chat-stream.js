// Concurrent chat SSE streams through the full app (Next → Hono → provider
// router → mock-llm). overall.md §8.4 #2. One user per VU, one session per VU.
//
//   VUS=20 DURATION=10m TOKENS=200
import http from "k6/http";
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";
import { BASE, DURATION, MODEL, VUS, createUsers, params, userFor } from "./lib.js";

const TOKENS = Number(__ENV.TOKENS || 200);

const chatTtfb = new Trend("chat_ttfb", true);
const chatDuration = new Trend("chat_duration", true);
const chatDone = new Rate("chat_done");

export const options = {
  setupTimeout: "180s",
  scenarios: {
    chat: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: {
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:chat}": ["rate<0.01"],
    chat_done: ["rate>0.99"],
    // ": connect" is flushed before any provider work: this is app overhead.
    chat_ttfb: ["p(95)<1000"],
    // TOKENS words at mock-llm's 10 ms/chunk ≈ 2 s at 200 tokens, plus overhead.
    chat_duration: [`p(95)<${Math.max(3000, TOKENS * 10 + 3000)}`],
  },
};

export function setup() {
  return { users: createUsers() };
}

let sessionId = null;

export default function chatStream(data) {
  const { cookie } = userFor(data);
  const auth = { Cookie: cookie };
  if (!sessionId) {
    const res = http.post(`${BASE}/api/chat`, JSON.stringify({ title: `k6 vu ${__VU}` }), params(auth, { name: "chat_create" }));
    check(res, { "chat created": (r) => r.status === 201 });
    sessionId = res.json("session.id");
  }
  const res = http.post(
    `${BASE}/api/chat/${sessionId}/messages`,
    JSON.stringify({ content: `load test turn ${__ITER} [[tokens:${TOKENS}]]`, model: MODEL }),
    { ...params(auth, { name: "chat_message" }), timeout: "120s" },
  );
  const done = res.status === 200 && res.body.includes('"type":"done"');
  check(res, {
    "stream 200": (r) => r.status === 200,
    "stream finished with done": () => done,
    "no error event": (r) => !r.body.includes('"type":"error"'),
  });
  chatDone.add(done);
  chatTtfb.add(res.timings.waiting);
  chatDuration.add(res.timings.duration);
  sleep(1);
}
