// Signed-in users browsing: dashboard pages (SSR) and the JSON reads they
// make. PRODUCT-V1 §8: "20 authenticated browsing users".
//
//   VUS=20 DURATION=5m
// Also probes another user's chat on every iteration: a 200 is a tenant leak.
import { check, group, sleep } from "k6";
import {
  DURATION,
  SUMMARY_TREND_STATS,
  VUS,
  call,
  createChat,
  createUsers,
  makeSummary,
  probeForeign,
  thresholds,
  userFor,
} from "./lib.js";

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    browse: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: thresholds(
    {
      // Scenario-scoped so throttled sign-ups during setup() do not count.
      "http_req_failed{scenario:browse}": ["rate<0.01"],
      "http_req_duration{kind:page}": ["p(95)<1500"],
    },
    { apiReads: true },
  ),
};

const API_READS = [
  "/api/models",
  "/api/chat?limit=20",
  "/api/projects",
  "/api/workspaces/current",
  "/api/usage/summary",
  "/api/keys",
  "/api/memory",
];
const PAGES = ["/", "/home", "/chat"];

export function setup() {
  const users = createUsers();
  for (const u of users) u.chatId = createChat(u.cookie, "k6 tenant probe target");
  return { users };
}

export default function browse(data) {
  const me = userFor(data);
  const other = data.users[__VU % data.users.length];
  group("pages", () => {
    for (const path of PAGES) {
      const res = call("GET", path, { headers: { Cookie: me.cookie }, tags: { kind: "page", name: path } });
      check(res, { [`page ${path} < 400`]: (r) => r.status < 400 });
    }
  });
  group("api", () => {
    for (const path of API_READS) {
      const res = call("GET", path, { headers: { Cookie: me.cookie }, tags: { kind: "api", name: path } });
      check(res, { [`${path} 200`]: (r) => r.status === 200 });
    }
  });
  if (other !== me) probeForeign(me.cookie, `/api/chat/${other.chatId}`);
  sleep(1);
}

export const handleSummary = makeSummary("api-reads");
