// A burst of OpenAI-compatible calls on /v1/chat/completions with API keys —
// the path the CLI agent uses. PRODUCT-V1 §8: "20 gateway burst requests".
//
//   VUS=20 ITERATIONS=200 STREAM=1
import { check } from "k6";
import { MODEL, SUMMARY_TREND_STATS, VUS, call, createUsers, makeSummary, thresholds, userFor } from "./lib.js";

const STREAM = __ENV.STREAM === "1";

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    burst: {
      executor: "shared-iterations",
      vus: VUS,
      iterations: Number(__ENV.ITERATIONS || 200),
      maxDuration: "5m",
    },
  },
  thresholds: thresholds({
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:burst}": ["rate<0.01"],
    "http_req_duration{name:gateway}": ["p(95)<3000"],
  }),
};

export function setup() {
  return { users: createUsers(undefined, { withApiKey: true }) };
}

export default function burst(data) {
  const res = call("POST", "/v1/chat/completions", {
    body: {
      model: MODEL,
      stream: STREAM,
      // Unique per call: identical requests would trip the runaway-loop switch.
      messages: [{ role: "user", content: `burst ${__VU}/${__ITER} [[tokens:50]]` }],
    },
    headers: { Authorization: `Bearer ${userFor(data).apiKey}` },
    tags: { name: "gateway" },
  });
  check(res, {
    "gateway 200": (r) => r.status === 200,
    "has usage": (r) => (STREAM ? r.body.includes('"usage"') : Boolean(r.status === 200 && r.json("usage.total_tokens"))),
  });
}

export const handleSummary = makeSummary("gateway-burst");
