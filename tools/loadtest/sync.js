// The CLI's sync protocol under load: handshake, push batches, pull from the
// client's watermark. API-key auth, like `lf`.
//
//   VUS=20 DURATION=2m BATCH=20
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE, DURATION, VUS, createUsers, params, userFor } from "./lib.js";

const BATCH = Number(__ENV.BATCH || 20);

export const options = {
  setupTimeout: "180s",
  scenarios: {
    sync: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: {
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:sync}": ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{name:sync_push}": ["p(95)<800"],
    "http_req_duration{name:sync_pull}": ["p(95)<500"],
    "http_req_duration{name:sync_handshake}": ["p(95)<500"],
  },
};

export function setup() {
  return { users: createUsers(undefined, { withApiKey: true }) };
}

let watermark = 0;
const device = `k6-device-${__VU}`;

export default function syncLoop(data) {
  const auth = { Authorization: `Bearer ${userFor(data).apiKey}` };

  if (__ITER % 10 === 0) {
    const hs = http.post(`${BASE}/api/v1/sync/handshake`, JSON.stringify({ device_id: device, last_watermark: watermark }), params(auth, { name: "sync_handshake" }));
    check(hs, { "handshake 200": (r) => r.status === 200 });
  }

  const ops = [];
  for (let i = 0; i < BATCH; i++) {
    ops.push({
      op_id: `k6-${__VU}-${__ITER}-${i}-${Date.now()}`,
      entity: i % 2 ? "message" : "session",
      entity_id: `k6-${__VU}-${Math.floor(__ITER / 5)}`,
      payload: { text: `load ${__ITER}/${i}`, role: "user", at: new Date().toISOString() },
      device_id: device,
      op_tick: __ITER * BATCH + i,
    });
  }
  const push = http.post(`${BASE}/api/v1/sync/push`, JSON.stringify({ ops }), params(auth, { name: "sync_push" }));
  check(push, {
    "push 200": (r) => r.status === 200,
    "push accepted all": (r) => r.status === 200 && (r.json("accepted") || []).length === BATCH,
  });

  const pull = http.post(`${BASE}/api/v1/sync/pull`, JSON.stringify({ since: watermark }), params(auth, { name: "sync_pull" }));
  check(pull, { "pull 200": (r) => r.status === 200 });
  if (push.status === 200 && push.json("server_watermark")) watermark = push.json("server_watermark");

  sleep(1);
}
