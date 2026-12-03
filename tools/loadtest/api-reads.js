// Signed-in users browsing: dashboard pages (SSR) and the JSON reads they
// make. overall.md §8.4 #1.
//
//   VUS=20 DURATION=5m
import http from "k6/http";
import { check, group, sleep } from "k6";
import { BASE, DURATION, VUS, createUsers, params, userFor } from "./lib.js";

export const options = {
  setupTimeout: "180s",
  scenarios: {
    browse: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: {
    // Scenario-scoped so throttled sign-ups during setup() do not count.
    "http_req_failed{scenario:browse}": ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{kind:api}": ["p(95)<500"],
    "http_req_duration{kind:page}": ["p(95)<1500"],
  },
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
  return { users: createUsers() };
}

export default function browse(data) {
  const auth = { Cookie: userFor(data).cookie };
  group("pages", () => {
    for (const path of PAGES) {
      const res = http.get(`${BASE}${path}`, params(auth, { kind: "page", name: path }));
      check(res, { [`page ${path} < 400`]: (r) => r.status < 400 });
    }
  });
  group("api", () => {
    for (const path of API_READS) {
      const res = http.get(`${BASE}${path}`, params(auth, { kind: "api", name: path }));
      check(res, { [`${path} 200`]: (r) => r.status === 200 });
    }
  });
  sleep(1);
}
