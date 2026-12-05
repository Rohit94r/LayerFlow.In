// 5 simultaneous CLI coding sessions (PRODUCT-V1 §8 #4).
//
// Each VU plays one `lf` device working a task end to end:
//   create task (web, offered) -> accept on the device -> status in_progress
//   -> N x { gateway tool-call loop (read_file / run_command round trips),
//            task-event push (progress) } -> status completed.
// The model is mock-llm, so no provider is billed.
//
//   SESSIONS=5 DURATION=5m STEPS=3 tools/loadtest/run.sh coding-sessions
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";
import {
  DURATION,
  SUMMARY_TREND_STATS,
  call,
  createApiKey,
  createAndAcceptTask,
  createProject,
  enrolDevice,
  gatewayToolLoop,
  makeSummary,
  pushTaskEvent,
  signUp,
  thresholds,
} from "./lib.js";

const SESSIONS = Number(__ENV.SESSIONS || 5);
const STEPS = Number(__ENV.STEPS || 3);
const ROUNDS = Number(__ENV.ROUNDS || 3); // tool loops per session

const sessionOk = new Rate("coding_session_ok");
const sessionDuration = new Trend("coding_session_duration", true);

export const options = {
  setupTimeout: "300s",
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    coding: { executor: "constant-vus", vus: SESSIONS, duration: DURATION },
  },
  thresholds: thresholds({
    "http_req_failed{scenario:coding}": ["rate<0.01"],
    coding_session_ok: ["rate>0.99"],
    "http_req_duration{name:gateway_tool}": ["p(95)<3000"],
    "http_req_duration{name:task_event}": ["p(95)<800"],
    "http_req_duration{name:task_accept}": ["p(95)<800"],
  }),
};

export function setup() {
  const stamp = Date.now();
  const users = [];
  for (let i = 0; i < SESSIONS; i++) {
    const cookie = signUp(`k6-code-${stamp}-${i}@e2e.local`);
    const apiKey = createApiKey(cookie, `k6-code-${i}`);
    const deviceId = `k6-laptop-${stamp}-${i}`;
    enrolDevice(apiKey, deviceId);
    users.push({ cookie, apiKey, deviceId, projectId: createProject(cookie, `k6 coding ${i}`) });
  }
  return { users };
}

export default function codingSession(data) {
  const user = data.users[(__VU - 1) % data.users.length];
  const started = Date.now();
  let ok = false;
  const accepted = createAndAcceptTask(user, user.projectId, `${__VU}-${__ITER}`);
  if (accepted) {
    let task = pushTaskEvent(user, accepted.id, {
      type: "status",
      summary: "Started work on the task",
      status: "in_progress",
      expectedVersion: accepted.version,
    });
    ok = Boolean(task);
    for (let round = 0; ok && round < ROUNDS; round++) {
      ok = gatewayToolLoop(user.apiKey, STEPS);
      if (!ok) break;
      ok = Boolean(pushTaskEvent(user, accepted.id, { type: "progress", summary: `Finished step ${round + 1} of ${ROUNDS}` }));
    }
    if (ok) {
      task = pushTaskEvent(user, accepted.id, {
        type: "status",
        summary: "All acceptance tests pass",
        status: "completed",
        expectedVersion: task.version,
      });
      ok = Boolean(task);
    }
    if (ok) {
      const detail = call("GET", `/api/tasks/${accepted.id}`, { headers: { Cookie: user.cookie }, tags: { name: "task_get", kind: "api" } });
      ok = check(detail, { "task is completed": (r) => r.status === 200 && r.json("task.status") === "completed" });
    }
  }
  sessionOk.add(ok);
  sessionDuration.add(Date.now() - started);
  sleep(1);
}

export const handleSummary = makeSummary("coding-sessions");
