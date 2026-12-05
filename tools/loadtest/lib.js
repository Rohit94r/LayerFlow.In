// Shared helpers for the LayerFlow k6 scenarios. See README.md.
import http from "k6/http";
import { check, fail, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import { buildSummary, toText } from "./summary.js";

export const BASE = (__ENV.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
export const MAILPIT = (__ENV.MAILPIT_URL || "http://localhost:8025").replace(/\/$/, "");
// The browser origin the app trusts (WEB_URL). Sent on every request so
// Better Auth's origin check passes even when BASE_URL is the Docker name.
export const ORIGIN = __ENV.ORIGIN || "http://localhost:3000";
export const MODEL = __ENV.MODEL || "kimi-k2";
export const VUS = Number(__ENV.VUS || 20);
export const DURATION = __ENV.DURATION || "2m";
// Distinct accounts created in setup(); VUs share them round-robin.
export const USERS = Number(__ENV.USERS || VUS);

export function params(extraHeaders = {}, tags = {}) {
  return {
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...extraHeaders },
    tags,
  };
}

// Production cookies are `Secure` (__Secure-better-auth.*). k6's jar will not
// send those over plain http, so the Cookie header is built by hand.
function cookieHeader(res) {
  return Object.entries(res.cookies)
    .map(([name, list]) => `${name}=${list[0].value}`)
    .join("; ");
}

// When email verification is enforced, the link lands in mailpit: open it.
function verifyViaMailpit(email) {
  for (let i = 0; i < 30; i++) {
    const search = http.get(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`, {
      tags: { name: "mailpit" },
    });
    const messages = search.status === 200 ? search.json("messages") || [] : [];
    if (messages.length > 0) {
      const msg = http.get(`${MAILPIT}/api/v1/message/${messages[0].ID}`, { tags: { name: "mailpit" } });
      const body = `${msg.json("Text") || ""} ${msg.json("HTML") || ""}`;
      const link = (body.match(/https?:\/\/[^\s"'<>]*verify[^\s"'<>]*/i) || [])[0];
      if (link) {
        http.get(link.replace(/&amp;/g, "&").replace(ORIGIN, BASE), { redirects: 5, tags: { name: "verify" } });
        return;
      }
    }
    sleep(0.5);
  }
  fail(`no verification email for ${email} in ${MAILPIT}`);
}

// Auth endpoints are throttled per IP on purpose (Better Auth: a few
// sign-ups per 10 s; LayerFlow: 20 auth calls/min). setup() just waits it out.
function authPost(path, payload, name) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const res = http.post(`${BASE}/api/auth/${path}`, JSON.stringify(payload), params({}, { name }));
    if (res.status !== 429) return res;
    sleep(Number(res.headers["X-Retry-After"] || res.headers["Retry-After"] || 5));
  }
  fail(`${path}: still rate limited after 40 attempts`);
}

/** Sign up (and verify, if required). Returns the Cookie header for the session. */
export function signUp(email, password = "k6-load-password-1") {
  let res = authPost("sign-up/email", { email, password, name: "k6" }, "signup");
  if (res.status !== 200) fail(`sign-up ${email}: ${res.status} ${res.body}`);
  let cookie = cookieHeader(res);
  if (!cookie.includes("session_token")) {
    verifyViaMailpit(email);
    res = authPost("sign-in/email", { email, password }, "signin");
    if (res.status !== 200) fail(`sign-in ${email}: ${res.status} ${res.body}`);
    cookie = cookieHeader(res);
  }
  return cookie;
}

/** Fresh accounts (default one per VU) so per-user limits and data stay separate. */
export function createUsers(n = USERS, { withApiKey = false } = {}) {
  const stamp = Date.now();
  const users = [];
  for (let i = 0; i < n; i++) {
    const cookie = signUp(`k6-${stamp}-${i}@e2e.local`);
    const user = { cookie };
    if (withApiKey) {
      user.apiKey = createApiKey(cookie, `k6-${i}`);
    }
    users.push(user);
  }
  return users;
}

export function createApiKey(cookie, name) {
  const res = http.post(`${BASE}/api/keys`, JSON.stringify({ name }), params({ Cookie: cookie }));
  if (res.status !== 201 && res.status !== 200) fail(`api key: ${res.status} ${res.body}`);
  return res.json("secret");
}

export function userFor(data) {
  return data.users[(__VU - 1) % data.users.length];
}

// ── Metrics shared by every scenario ───────────────────────────────────────
// Declared here (init context) so all scenarios report them under one name.
/** 5xx responses that nobody injected. The pass/fail threshold is count==0. */
export const unexpected5xx = new Counter("unexpected_5xx");
/** A user could read another user's data. The threshold is count==0. */
export const crossTenantErrors = new Counter("cross_tenant_errors");
/** Time to the first byte of a chat stream (the ": connect" comment: app overhead). */
export const chatTtfb = new Trend("chat_ttfb", true);
/**
 * Time to first token. k6 cannot read a response while it streams, so this is
 * the full duration of a one-word reply ([[tokens:1]]): connect + provider
 * round trip + first token + done. On the mock that is the first-token time
 * plus ~10 ms. Measured on every Nth chat iteration (see chatTtftProbe).
 */
export const chatTtft = new Trend("chat_ttft", true);
/** Agent run: startedAt - createdAt, in ms. */
export const queueWait = new Trend("queue_wait", true);

// ── Thresholds: set BEFORE any run, the same for every scenario ────────────
// (docs/DEPLOYMENT.md, AUDIT/KVM8-LOAD-TEST.md). A scenario adds its own on top.
export const SLO = {
  apiReadP95Ms: 300,
  chatTtftP95Ms: 2000,
  queueWaitP95Ms: 60000,
};

/** Merge scenario thresholds into the common ones. */
export function thresholds(extra = {}, { chat = false, queue = false, apiReads = false } = {}) {
  const t = {
    unexpected_5xx: ["count==0"],
    cross_tenant_errors: ["count==0"],
    checks: ["rate>0.99"],
    ...extra,
  };
  if (chat) t.chat_ttft = [`p(95)<${SLO.chatTtftP95Ms}`];
  if (queue) t.queue_wait = [`p(95)<${SLO.queueWaitP95Ms}`];
  if (apiReads) t["http_req_duration{kind:api}"] = [`p(95)<${SLO.apiReadP95Ms}`];
  return t;
}

export const SUMMARY_TREND_STATS = ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"];

/**
 * handleSummary for a scenario: writes
 *   <RESULTS_DIR>/<scenario>-<timestamp>.json   (p50/p95/p99, errors, TTFT, queue wait)
 * and prints a short report. RESULTS_DIR defaults to ./results; the Docker
 * wrappers set it to the mounted tools/loadtest/results. RESULT_STAMP lets a
 * wrapper pin the timestamp so it can find the file.
 */
export function makeSummary(scenario, extraFn = () => ({})) {
  return function handleSummary(data) {
    const stamp = __ENV.RESULT_STAMP || new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const dir = (__ENV.RESULTS_DIR || "results").replace(/\/$/, "");
    const summary = buildSummary(scenario, data, extraFn());
    return {
      [`${dir}/${scenario}-${stamp}.json`]: JSON.stringify(summary, null, 2),
      stdout: toText(summary),
    };
  };
}

// ── Request helper ─────────────────────────────────────────────────────────
/** One API call. Any 5xx counts as unexpected. */
export function call(method, path, { body, headers = {}, tags = {}, timeout = "60s", expected = null } = {}) {
  const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
  const opts = { ...params(headers, tags), timeout };
  // `expected`: statuses that are the right answer here (a denied tenant probe is a 404), so k6 does not count them as failed requests.
  if (expected) opts.responseCallback = http.expectedStatuses(...expected);
  const res = http.request(method, `${BASE}${path}`, payload, opts);
  if (res.status >= 500) unexpected5xx.add(1);
  return res;
}

/** GET a resource that belongs to ANOTHER user: anything but 401/403/404 is a tenant leak. */
export function probeForeign(cookie, path) {
  const res = call("GET", path, { headers: { Cookie: cookie }, tags: { name: "tenant_probe", kind: "probe" }, expected: [401, 403, 404] });
  const denied = res.status === 401 || res.status === 403 || res.status === 404;
  if (!denied && res.status < 500) crossTenantErrors.add(1);
  check(res, { "foreign resource denied": () => denied });
}

/** Time of a one-word chat reply: the TTFT figure (see chatTtft). */
export function chatTtftProbe(cookie, sessionId) {
  const res = call("POST", `/api/chat/${sessionId}/messages`, {
    body: { content: `ttft probe ${__VU}-${__ITER} [[tokens:1]]`, model: MODEL },
    headers: { Cookie: cookie },
    tags: { name: "chat_ttft_probe" },
    timeout: "30s",
  });
  if (res.status === 200 && res.body.includes('"type":"done"')) chatTtft.add(res.timings.duration);
  check(res, { "ttft probe ok": (r) => r.status === 200 });
}

// ── Accounts with everything the scenarios need ────────────────────────────
/** Create a chat session; returns its id. */
export function createChat(cookie, title = "k6") {
  const res = call("POST", "/api/chat", { body: { title }, headers: { Cookie: cookie }, tags: { name: "chat_create" } });
  if (res.status !== 201) fail(`chat: ${res.status} ${res.body}`);
  return res.json("session.id");
}

export function createProject(cookie, name = "k6 project") {
  const res = call("POST", "/api/projects/quick", {
    body: { name, brief: "Load-test project: a small TypeScript service." },
    headers: { Cookie: cookie },
    tags: { name: "project_create" },
  });
  if (res.status !== 201) fail(`project: ${res.status} ${res.body}`);
  return res.json("project.id");
}

/** Enrol a device with the workspace (the sync handshake does it), so it can accept tasks. */
export function enrolDevice(apiKey, deviceId) {
  const res = call("POST", "/api/v1/sync/handshake", {
    body: { device_id: deviceId, last_watermark: 0 },
    headers: { Authorization: `Bearer ${apiKey}` },
    tags: { name: "sync_handshake" },
  });
  if (res.status !== 200) fail(`handshake: ${res.status} ${res.body}`);
}

/** One CLI sync round: handshake (every 10th round), push `batch` ops, pull from the watermark. */
export function syncRound(user, deviceId, iter, batch, getWatermark, setWatermark) {
  const headers = { Authorization: `Bearer ${user.apiKey}` };
  if (iter % 10 === 0) {
    const hs = call("POST", "/api/v1/sync/handshake", {
      body: { device_id: deviceId, last_watermark: getWatermark() },
      headers,
      tags: { name: "sync_handshake" },
    });
    check(hs, { "handshake 200": (r) => r.status === 200 });
  }
  const ops = [];
  for (let i = 0; i < batch; i++) {
    ops.push({
      op_id: `k6-${deviceId}-${iter}-${i}-${Date.now()}`,
      entity: i % 2 ? "message" : "session",
      entity_id: `k6-${deviceId}-${Math.floor(iter / 5)}`,
      payload: { text: `load ${iter}/${i}`, role: "user", at: new Date().toISOString() },
      device_id: deviceId,
      op_tick: iter * batch + i,
    });
  }
  const push = call("POST", "/api/v1/sync/push", { body: { ops }, headers, tags: { name: "sync_push" } });
  check(push, {
    "push 200": (r) => r.status === 200,
    "push accepted all": (r) => r.status === 200 && (r.json("accepted") || []).length === batch,
  });
  const pull = call("POST", "/api/v1/sync/pull", { body: { since: getWatermark() }, headers, tags: { name: "sync_pull" } });
  check(pull, { "pull 200": (r) => r.status === 200 });
  if (push.status === 200 && push.json("server_watermark")) setWatermark(push.json("server_watermark"));
}

// ── Gateway tool-call loop (what the CLI agent does) ───────────────────────
export const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
];

/**
 * One coding turn through the gateway: the mock asks for `steps` tool calls,
 * one per round trip; each result is sent back, then the mock answers.
 * Returns true when the loop ended with a final answer.
 */
export function gatewayToolLoop(apiKey, steps = 3) {
  const markers = [];
  for (let i = 0; i < steps; i++) {
    markers.push(
      i % 2 ? `[[tool:run_command {"command":"echo step${i}"}]]` : `[[tool:read_file {"path":"src/file${i}.ts"}]]`,
    );
  }
  // Unique per call: identical requests would trip the runaway-loop switch.
  const messages = [{ role: "user", content: `coding turn ${__VU}/${__ITER}/${Date.now()} ${markers.join(" ")}` }];
  for (let round = 0; round <= steps; round++) {
    const res = call("POST", "/v1/chat/completions", {
      body: { model: MODEL, stream: false, messages, tools: TOOLS },
      headers: { Authorization: `Bearer ${apiKey}` },
      tags: { name: "gateway_tool" },
    });
    const ok = check(res, { "gateway tool turn 200": (r) => r.status === 200 });
    if (!ok) return false;
    const msg = res.json("choices.0.message");
    messages.push(msg);
    const calls = (msg && msg.tool_calls) || [];
    if (calls.length === 0) return true;
    for (const tc of calls) {
      messages.push({ role: "tool", tool_call_id: tc.id, content: `simulated ${tc.function.name} output` });
    }
  }
  return false;
}

// ── Task events (the CLI reports progress as it works) ─────────────────────
export function createAndAcceptTask(user, projectId, label) {
  const created = call("POST", `/api/projects/${projectId}/tasks`, {
    body: {
      title: `k6 task ${label}`,
      requirements: "Make the change described in the brief.",
      acceptanceTests: ["echo ok"],
      offer: true,
    },
    headers: { Cookie: user.cookie },
    tags: { name: "task_create" },
  });
  if (!check(created, { "task created": (r) => r.status === 201 })) return null;
  const task = created.json("task");
  const accepted = call("POST", `/api/tasks/${task.id}/accept`, {
    body: { deviceId: user.deviceId, expectedVersion: task.version },
    headers: { Authorization: `Bearer ${user.apiKey}`, "x-lf-device": user.deviceId },
    tags: { name: "task_accept" },
  });
  if (!check(accepted, { "task accepted": (r) => r.status === 200 })) return null;
  return accepted.json("task");
}

let eventSeq = 0;
/** Push one task event; returns the task from the response (with its new version) or null. */
export function pushTaskEvent(user, taskId, { type, summary, status, expectedVersion }) {
  eventSeq += 1;
  const body = {
    idempotencyKey: `k6-${__VU}-${__ITER}-${eventSeq}-${Date.now()}`,
    deviceId: user.deviceId,
    actor: "device",
    type,
    summary,
    ...(status ? { status, expectedVersion } : {}),
  };
  const res = call("POST", `/api/tasks/${taskId}/events`, {
    body,
    headers: { Authorization: `Bearer ${user.apiKey}`, "x-lf-device": user.deviceId },
    tags: { name: "task_event" },
  });
  if (!check(res, { "task event accepted": (r) => r.status === 201 || r.status === 200 })) return null;
  return res.json("task");
}

// ── Agents and their runs ──────────────────────────────────────────────────
export function createAgent(cookie, name) {
  const res = call("POST", "/api/agents", {
    body: {
      name,
      role: "custom",
      systemPrompt: "You are a load-test agent. Answer in one short paragraph.",
      modelId: MODEL,
      tools: [],
    },
    headers: { Cookie: cookie },
    tags: { name: "agent_create" },
  });
  if (res.status !== 201) fail(`agent: ${res.status} ${res.body}`);
  return res.json("agent.id");
}

/** POST /api/agents/:id/runs. holdMs makes the mock hold the run so it queues behind others. */
export function queueRun(cookie, agentId, { holdMs = 0, tokens = 20, label = "" } = {}) {
  const input = `k6 run ${label} ${__VU}/${__ITER}/${Date.now()} [[tokens:${tokens}]]${holdMs ? ` [[slow:${holdMs}]]` : ""}`;
  const res = call("POST", `/api/agents/${agentId}/runs`, {
    body: { input },
    headers: { Cookie: cookie },
    tags: { name: "agent_run_queue" },
  });
  const ok = check(res, { "agent run queued (202)": (r) => r.status === 202 });
  return ok ? res.json("run") : null;
}

export function listRuns(cookie, agentId, limit = 100) {
  const res = call("GET", `/api/agents/${agentId}/runs?limit=${limit}`, {
    headers: { Cookie: cookie },
    tags: { name: "agent_runs_list", kind: "poll" },
  });
  return res.status === 200 ? res.json("runs") || [] : null;
}

export const TERMINAL = new Set(["succeeded", "failed"]);

/** startedAt - createdAt in ms, or null when the run has not started. */
export function waitMs(run) {
  if (!run.startedAt || !run.createdAt) return null;
  return Date.parse(run.startedAt) - Date.parse(run.createdAt);
}

/**
 * Poll the runs of `trackers` ([{cookie, agentId, runIds:Set}]) until all are
 * terminal or `timeoutMs` passes. Records queue wait once per run and the peak
 * number of runs seen `running` at the same instant. `onTick({running, queued,
 * done, runs})` is called every poll. Returns
 * {succeeded, failed, unresolved, peakActive, total}.
 */
export function watchRuns(trackers, { timeoutMs = 300000, pollSeconds = 1, onTick = () => {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  const seen = new Map(); // runId -> last status
  const waited = new Set();
  let peakActive = 0;
  const total = trackers.reduce((n, t) => n + t.runIds.size, 0);
  while (Date.now() < deadline) {
    let running = 0;
    let queued = 0;
    let done = 0;
    for (const t of trackers) {
      const runs = listRuns(t.cookie, t.agentId, Math.max(100, t.runIds.size));
      if (!runs) continue;
      for (const run of runs) {
        if (!t.runIds.has(run.id)) continue;
        seen.set(run.id, run.status);
        if (run.status === "running") running++;
        else if (run.status === "queued") queued++;
        else if (TERMINAL.has(run.status)) done++;
        const w = waitMs(run);
        if (w !== null && !waited.has(run.id)) {
          waited.add(run.id);
          queueWait.add(w);
        }
      }
    }
    peakActive = Math.max(peakActive, running);
    onTick({ running, queued, done });
    if (done >= total) break;
    sleep(pollSeconds);
  }
  let succeeded = 0;
  let failed = 0;
  for (const status of seen.values()) {
    if (status === "succeeded") succeeded++;
    else if (status === "failed") failed++;
  }
  return { succeeded, failed, unresolved: total - succeeded - failed, peakActive, total };
}
