// A burst of OpenAI-compatible calls on /v1/chat/completions with API keys —
// the path the CLI agent uses. overall.md §8.4 #4.
//
//   VUS=20 ITERATIONS=200 STREAM=1
import http from "k6/http";
import { check } from "k6";
import { BASE, MODEL, VUS, createUsers, params, userFor } from "./lib.js";

const STREAM = __ENV.STREAM === "1";

export const options = {
  setupTimeout: "180s",
  scenarios: {
    burst: {
      executor: "shared-iterations",
      vus: VUS,
      iterations: Number(__ENV.ITERATIONS || 200),
      maxDuration: "5m",
    },
  },
  thresholds: {
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:burst}": ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{name:gateway}": ["p(95)<3000"],
  },
};

export function setup() {
  return { users: createUsers(undefined, { withApiKey: true }) };
}

export default function burst(data) {
  const auth = { Authorization: `Bearer ${userFor(data).apiKey}` };
  const res = http.post(
    `${BASE}/v1/chat/completions`,
    JSON.stringify({
      model: MODEL,
      stream: STREAM,
      // Unique per call: identical requests would trip the runaway-loop switch.
      messages: [{ role: "user", content: `burst ${__VU}/${__ITER} [[tokens:50]]` }],
    }),
    { ...params(auth, { name: "gateway" }), timeout: "60s" },
  );
  check(res, {
    "gateway 200": (r) => r.status === 200,
    "has usage": (r) => STREAM ? r.body.includes('"usage"') : Boolean(r.status === 200 && r.json("usage.total_tokens")),
  });
}
