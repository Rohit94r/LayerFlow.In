// The CLI's sync protocol under load: handshake, push batches, pull from the
// client's watermark. API-key auth, like `lf`.
//
//   VUS=20 DURATION=2m BATCH=20
import { sleep } from "k6";
import { DURATION, SUMMARY_TREND_STATS, VUS, createUsers, makeSummary, syncRound, thresholds, userFor } from "./lib.js";

const BATCH = Number(__ENV.BATCH || 20);

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    sync: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: thresholds({
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:sync}": ["rate<0.01"],
    "http_req_duration{name:sync_push}": ["p(95)<800"],
    "http_req_duration{name:sync_pull}": ["p(95)<500"],
    "http_req_duration{name:sync_handshake}": ["p(95)<500"],
  }),
};

export function setup() {
  return { users: createUsers(undefined, { withApiKey: true }) };
}

let watermark = 0;
const device = `k6-device-${__VU}`;

export default function syncLoop(data) {
  syncRound(userFor(data), device, __ITER, BATCH, () => watermark, (w) => {
    watermark = w;
  });
  sleep(1);
}

export const handleSummary = makeSummary("sync");
