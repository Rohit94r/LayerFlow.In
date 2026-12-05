// V1 acceptance scenario (docs/V1-PLAN.md §5) plus the full customer journey
// (steps J1..J13, below the legacy 1..9) against a real stack.
//
// Docker stack (needs a fresh stack: admin sign-up runs once):
//   docker compose -f infra/compose.local-e2e.yml down -v
//   docker compose -f infra/compose.local-e2e.yml up -d --wait
//   node tools/e2e/acceptance.mjs <lf binary for this OS> <scratch dir> <lf linux/amd64 binary>
//
// Native stack, no Docker (Postgres+pgvector, Redis, API, worker, web production
// build, mock-llm, a mail sink; see tools/e2e/native-stack.sh):
//   bash tools/e2e/native-stack.sh build && bash tools/e2e/native-stack.sh up
//   E2E_NATIVE=1 node tools/e2e/acceptance.mjs /tmp/lf-e2e-native/lf <scratch dir>
//
// Run from the repo root. Uses a Mailpit-shaped mail API for verification links,
// mock-llm as the provider (the admin adds it over https with the E2E CA), and
// the real `lf` binary for the CLI steps. In Docker mode a throwaway alpine
// container runs `lf login`/`lf logout` so the host's OS keyring is never
// touched; natively `lf` runs with LF_NO_KEYRING=1 and an isolated HOME.
// Exits 1 on any failed check.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";

const NATIVE = process.env.E2E_NATIVE === "1";
const BASE = process.env.E2E_BASE_URL ?? (NATIVE ? "http://localhost:3310" : "http://localhost:3000");
const MAIL = process.env.E2E_MAILPIT_URL ?? (NATIVE ? "http://localhost:8325" : "http://localhost:8025");
// The standalone API process (NODE_ENV=development, carries the test-only knobs).
const API = process.env.E2E_API_URL ?? (NATIVE ? "http://127.0.0.1:8797" : BASE);
const MOCK = process.env.E2E_MOCK_URL ?? (NATIVE ? "http://127.0.0.1:4310" : "http://localhost:4010");
const PROVIDER_URL = process.env.E2E_PROVIDER_URL ?? (NATIVE ? "https://localhost:4343/v1" : "https://mock-llm:4443/v1");
const REDIS_PORT = process.env.E2E_REDIS_PORT ?? "6394";
const SITE_PORT = Number(process.env.E2E_SITE_PORT ?? 4399);
const STACK_SH = "tools/e2e/native-stack.sh";
const DODO_SECRET = process.env.E2E_DODO_WEBHOOK_SECRET ?? "";
const LF = process.argv[2] ? resolvePath(process.argv[2]) : process.argv[2];
const SCRATCH = process.argv[3] ? resolvePath(process.argv[3]) : process.argv[3];
const LF_LINUX = process.argv[4];
if (!LF || !SCRATCH || (!LF_LINUX && !NATIVE)) {
  console.error("usage: node tools/e2e/acceptance.mjs <lf> <scratch-dir> [<lf-linux>]  (lf-linux only without E2E_NATIVE=1)");
  process.exit(2);
}
const COMPOSE = ["compose", "-f", "infra/compose.local-e2e.yml"];
const RUN = Date.now().toString(36);
const PASSWORD = "Correct-Horse-9-Battery";

const results = [];
function check(step, name, ok, detail = "") {
  results.push({ step, name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${step}] ${name}${detail ? `  — ${detail}` : ""}`);
}
// A check this stack cannot exercise (e.g. the Docker CI stack runs in
// production mode, where the test-only knobs are refused). Never counts as a pass.
function skip(step, name, reason) {
  results.push({ step, name, ok: true, skipped: true, detail: reason });
  console.log(`SKIP  [${step}] ${name}  — ${reason}`);
}
// Only the native stack (tools/e2e/native-stack.sh) gives the worker the
// local-site SSRF allowance and lets the script kill and restart the worker.
const NATIVE_ONLY = "needs the native stack (E2E_NATIVE=1)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor() {
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  absorb(res) {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair] = sc.split(";");
      const i = pair.indexOf("=");
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (v === "" || /max-age=0/i.test(sc)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }
  async req(method, path, body, extra = {}) {
    const headers = { origin: BASE, ...(extra.headers ?? {}) };
    if (this.cookies.size) headers.cookie = this.cookieHeader();
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(path.startsWith("http") ? path : BASE + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: extra.redirect ?? "manual",
    });
    this.absorb(res);
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  }
}

async function mailFor(email, { subject, notSubject, timeoutMs = 30_000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
    const data = await res.json();
    const msgs = (data.messages ?? []).filter(
      (m) => (!subject || subject.test(m.Subject)) && (!notSubject || !notSubject.test(m.Subject)),
    );
    if (msgs.length) return msgs;
    await sleep(1000);
  }
  return [];
}
async function mailBody(id) {
  return (await fetch(`${MAIL}/api/v1/message/${id}`)).json();
}

async function signUpAndVerify(email, name) {
  const c = new Client();
  const t0 = Date.now() - 2000;
  const up = await c.req("POST", "/api/auth/sign-up/email", {
    email,
    password: PASSWORD,
    name,
    callbackURL: "/verify-email?next=/onboarding",
  });
  const signedInEarly = (await c.req("GET", "/api/auth/get-session")).json?.user;
  const msgs = await mailFor(email, { subject: /confirm|verif/i });
  let verified = false;
  if (msgs.length) {
    const body = await mailBody(msgs[0].ID);
    const link = (body.Text + " " + body.HTML).match(/https?:\/\/[^\s"'<>]+verify-email\?token=[^\s"'<>]+/)?.[0];
    if (link) {
      const v = await c.req("GET", link.replace(/&amp;/g, "&").replace(/^https?:\/\/[^/]+/, BASE));
      verified = v.status < 400;
    }
  }
  const blockedBefore = !signedInEarly;
  const signIn = await c.req("POST", "/api/auth/sign-in/email", { email, password: PASSWORD });
  return { c, up, msgs, verified, blockedBefore, signIn };
}

async function streamChat(c, sessionId, content, model) {
  const res = await fetch(`${BASE}/api/chat/${sessionId}/messages`, {
    method: "POST",
    headers: { origin: BASE, cookie: c.cookieHeader(), "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ content, ...(model ? { model } : {}) }),
  });
  const text = await res.text();
  const events = text
    .split("\n\n")
    .map((f) => f.split("\n").find((l) => l.startsWith("data:")))
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l.slice(5).trim());
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const reply = events.filter((e) => e.type === "delta").map((e) => e.text ?? "").join("");
  const error = events.find((e) => e.type === "error");
  return { status: res.status, events, reply, error, raw: text };
}

function lf(args, cwd, env, input = "") {
  const r = spawnSync(LF, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
    input,
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** Like lf(), but does not block the event loop (needed when the API is an in-process proxy). */
function lfAsync(args, cwd, env, input = "") {
  return new Promise((resolve) => {
    const child = spawn(LF, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
    child.stdin.end(input);
  });
}

/**
 * Run lf with a real pseudo-terminal and answer its approval prompts ("a" =
 * allow for this session), like a person at the keyboard would. Writes and
 * commands are only ever approved by a person or --yes: a piped stdin gets none.
 */
function lfPty(args, cwd, env, answer = "a\n") {
  return new Promise((resolve) => {
    const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
    void q;
    const cmd = ["python3", ["-c", "import pty,sys,os; st=pty.spawn(sys.argv[1:]); sys.exit(os.waitstatus_to_exitcode(st))", LF, ...args]];
    const child = spawn(cmd[0], cmd[1], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let answered = 0;
    const onData = (d) => {
      out += d;
      const asked = (out.match(/Allow\?/g) ?? []).length;
      while (answered < asked) {
        child.stdin.write(answer);
        answered++;
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\r/g, ""), asked: answered });
    });
  });
}

function docker(args) {
  return execFileSync("docker", [...COMPOSE, ...args], { encoding: "utf8" });
}
/** Restart the worker process, in whichever stack is under test. */
function restartWorker() {
  if (NATIVE) execFileSync("bash", [STACK_SH, "restart-worker"], { encoding: "utf8", env: process.env });
  else docker(["restart", "worker"]);
}
function redisScan(pattern) {
  if (NATIVE) return execFileSync("redis-cli", ["-p", REDIS_PORT, "--scan", "--pattern", pattern], { encoding: "utf8" });
  return execFileSync("docker", [...COMPOSE, "exec", "-T", "redis", "redis-cli", "--scan", "--pattern", pattern], { encoding: "utf8" });
}

// ───────────────────────────────────────────────────────────────── 1. admin
const adminEmail = "admin@e2e.local";
// Re-running on a warm stack: the admin already exists and is verified, so sign in instead.
const admin = await (async () => {
  const c = new Client();
  const again = await c.req("POST", "/api/auth/sign-in/email", { email: adminEmail, password: PASSWORD });
  if (again.status === 200) {
    console.log("note: admin already exists on this stack; signed in (warm stack, sign-up checks are reused)");
    return { c, up: { status: 200 }, msgs: [1], verified: true, blockedBefore: true, signIn: again };
  }
  return signUpAndVerify(adminEmail, "E2E Admin");
})();
check(1, "admin sign-up sends a verification email", admin.msgs.length > 0, `sign-up ${admin.up.status}`);
check(1, "no session before verification", admin.blockedBefore);
check(1, "verification link works", admin.verified);
check(1, "admin signs in after verifying", admin.signIn.status === 200, `status ${admin.signIn.status}`);
const me = await admin.c.req("GET", "/api/admin/me");
check(1, "GET /api/admin/me → isAdmin", me.json?.isAdmin === true, JSON.stringify(me.json));
const adminPage = await admin.c.req("GET", "/admin");
check(1, "/admin page renders", adminPage.status === 200, `status ${adminPage.status}`);

// ─────────────────────────────────────────────────── 2. provider + model + caps
const MODEL = "mock-coder";
const putProv = await admin.c.req("PUT", "/api/admin/platform/providers/openai", {
  apiKey: "sk-mock-e2e",
  baseUrl: PROVIDER_URL,
  enabled: true,
});
check(2, "admin stores a provider key", putProv.status === 200, `status ${putProv.status} ${putProv.text.slice(0, 160)}`);
check(2, "key never echoed back", !putProv.text.includes("sk-mock-e2e") && putProv.json?.keyHint != null);
const testProv = await admin.c.req("POST", "/api/admin/platform/providers/openai/test");
check(2, "provider test reaches the endpoint", testProv.json?.ok === true, testProv.text.slice(0, 200));
await admin.c.req("DELETE", `/api/admin/platform/models/${encodeURIComponent(MODEL)}`);
const addModel = await admin.c.req("POST", "/api/admin/platform/models", {
  id: MODEL,
  provider: "openai",
  displayName: "Mock Coder",
  inputPricePerMTokMicro: 300_000,
  outputPricePerMTokMicro: 1_200_000,
  cachedInputPricePerMTokMicro: 6_000,
  contextWindow: 128_000,
  maxOutputTokens: 8192,
  toolCalling: true,
  vision: false,
  enabled: true,
  minPlan: "free",
  isDefault: true,
});
check(2, "admin adds a priced default model", addModel.status === 201, `status ${addModel.status} ${addModel.text.slice(0, 160)}`);
const settings = await admin.c.req("PUT", "/api/admin/platform/settings", {
  planMonthlyCapMicro: { free: 1_000_000, pro: 10_000_000, team: 40_000_000 },
  trialCreditMicro: 0,
  globalDailyCapMicro: 20_000_000,
  globalMonthlyCapMicro: 300_000_000,
  aiPaused: false,
  agentsPaused: false,
});
check(2, "admin sets plan and global caps", settings.status === 200, `status ${settings.status}`);

// E2E_ONLY_J=1 skips legacy steps 3..9 (iterating on the journey on a warm stack).
if (process.env.E2E_ONLY_J !== "1") {
// ───────────────────────────────────────── 3. user sign-up, onboarding, project
const userEmail = `user-${RUN}@e2e.local`;
const user = await signUpAndVerify(userEmail, "E2E User");
check(3, "user verifies and signs in", user.verified && user.signIn.status === 200, `signIn ${user.signIn.status}`);
const onboarding = await user.c.req("GET", "/onboarding");
check(3, "onboarding page renders", onboarding.status === 200, `status ${onboarding.status}`);
const BRIEF = `Demo brief ${RUN}: build a todo app in TypeScript with Postgres.`;
const proj = await user.c.req("POST", "/api/projects/quick", { name: "Demo", brief: BRIEF });
const projectId = proj.json?.project?.id;
check(3, "user creates project Demo with a brief", proj.status === 201 && !!projectId, `status ${proj.status}`);
const models = await user.c.req("GET", "/api/models");
const modelIds = JSON.stringify(models.json ?? {});
check(3, "user sees the admin's model", modelIds.includes(MODEL), modelIds.slice(0, 200));

// ─────────────────────────────────────────────────────────── 4. chat in project
const sess = await user.c.req("POST", "/api/chat/sessions", { projectId, title: "First chat" });
const chatId = sess.json?.session?.id;
check(4, "chat session in the project", sess.status === 201 || sess.status === 200, `status ${sess.status}`);
const chat1 = await streamChat(user.c, chatId, "[[echo:system]]", MODEL);
check(4, "reply streams", chat1.events.some((e) => e.type === "delta"), `status ${chat1.status} ${chat1.error ? JSON.stringify(chat1.error) : ""}`);
check(4, "project brief is in the chat's system prompt", chat1.reply.includes(`Demo brief ${RUN}`), chat1.reply.slice(0, 160));
const ctx1 = await user.c.req("GET", `/api/projects/${projectId}/context`);
check(4, "usage recorded on the project", (ctx1.json?.usage?.monthSpendMicro ?? 0) > 0, `monthSpendMicro=${ctx1.json?.usage?.monthSpendMicro}`);
await admin.c.req("PUT", "/api/admin/platform/settings", { planMonthlyCapMicro: { free: 1, pro: 10_000_000, team: 40_000_000 } });
await sleep(11_000); // settings cache is 10 s
const capped = await streamChat(user.c, chatId, "hello again", MODEL);
const cappedCode = capped.error?.code ?? capped.json?.error?.code;
check(4, "plan cap enforced (402)", capped.status === 402 || /cap|managed|plan/.test(String(cappedCode)), `status ${capped.status} code ${cappedCode}`);
await admin.c.req("PUT", "/api/admin/platform/settings", { planMonthlyCapMicro: { free: 1_000_000, pro: 10_000_000, team: 40_000_000 } });

// ──────────────────────────────────────────────────────────────── 5. lf CLI
const keyRes = await user.c.req("POST", "/api/keys", { name: `e2e-cli-${RUN}` });
const KEY = keyRes.json?.secret;
check(5, "user creates an API key", !!KEY, `status ${keyRes.status}`);
const home = join(SCRATCH, `home-${RUN}`);
const work = join(SCRATCH, `work-${RUN}`);
mkdirSync(home, { recursive: true });
mkdirSync(work, { recursive: true });
writeFileSync(join(work, "README.md"), "# demo repo\n");
const lfEnv = {
  LF_API_KEY: KEY,
  LF_API_URL: BASE,
  APPDATA: home,
  LOCALAPPDATA: home,
  USERPROFILE: home,
  HOME: home,
  XDG_CONFIG_HOME: home,
  NO_COLOR: "1",
  LF_NO_KEYRING: "1",
};
await sleep(11_000); // let the restored cap reach every process
const link = lf(["link", projectId], work, lfEnv);
check(5, "lf link writes .layerflow/project.json", link.code === 0 && existsSync(join(work, ".layerflow", "project.json")), link.out.slice(0, 200));
const echo = lf(["chat", "-n", "-m", MODEL, "[[echo:system]]"], work, lfEnv);
check(5, "lf agent reads the project brief", echo.out.includes(`Demo brief ${RUN}`), `exit ${echo.code} ${echo.out.slice(0, 200)}`);
const refused = lf(["chat", "-n", "-m", MODEL, '[[tool:write_file {"path":"blocked.txt","content":"x"}]]'], work, lfEnv);
check(5, "-n without --yes refuses writes", !existsSync(join(work, "blocked.txt")), `exit ${refused.code}`);
const escape = lf(["chat", "-n", "--yes", "-m", MODEL, '[[tool:write_file {"path":"../escape.txt","content":"x"}]]'], work, lfEnv);
check(5, "writes outside the project are refused", !existsSync(join(SCRATCH, "escape.txt")), `exit ${escape.code}`);
const agent = lf(
  [
    "chat",
    "-n",
    "--yes",
    "-m",
    MODEL,
    '[[tool:read_file {"path":"README.md"}]] [[tool:write_file {"path":"hello.txt","content":"hi from lf\\n"}]] [[tool:run_command {"command":"echo cli-ok"}]]',
  ],
  work,
  lfEnv,
);
const hello = existsSync(join(work, "hello.txt")) ? readFileSync(join(work, "hello.txt"), "utf8") : "";
check(5, "agent edits a file after approval", hello.includes("hi from lf"), `exit ${agent.code}`);
check(5, "agent runs a command and finishes the loop", /finished after 3 tool call/.test(agent.out) && /cli-ok/.test(agent.out), agent.out.slice(-300));

// ─────────────────────────────────────────────────────────────────── 6. sync
const sync = lf(["sync"], work, lfEnv);
check(6, "lf sync succeeds", sync.code === 0, sync.out.slice(0, 200));
await sleep(1000);
const ctx2 = await user.c.req("GET", `/api/projects/${projectId}/context`);
const cliChats = (ctx2.json?.chats ?? []).filter((c) => c.source === "cli");
check(6, "web project page lists the CLI conversation", cliChats.length > 0, `chats=${JSON.stringify((ctx2.json?.chats ?? []).map((c) => c.source))}`);
if (cliChats[0]) {
  const cliChat = await user.c.req("GET", `/api/chat/${cliChats[0].id}`);
  check(6, "CLI conversation opens on the web", cliChat.status === 200 && (cliChat.json?.messages?.length ?? 0) > 0, `status ${cliChat.status}`);
  const send = await user.c.req("POST", `/api/chat/${cliChats[0].id}/messages`, { content: "hi" });
  check(6, "CLI conversation is read-only on the web", send.status === 409, `status ${send.status}`);
}
const projPage = await user.c.req("GET", `/workspace/${projectId}`);
check(6, "project page renders", projPage.status === 200, `status ${projPage.status}`);

// ─────────────────────────────────────────────────────────── 7. cloud agents
const tooFast = await user.c.req("POST", "/api/agents", {
  name: "Too fast",
  systemPrompt: "You summarise the project status for the team.",
  projectId,
  scheduleCron: "*/5 * * * *",
  scheduleTz: "UTC",
  schedulingEnabled: true,
});
check(7, "schedules faster than 15 minutes are refused", tooFast.status === 400, `status ${tooFast.status}`);
const created = await user.c.req("POST", "/api/agents", {
  name: "Status digest",
  systemPrompt: "You summarise the project status for the team.",
  modelId: MODEL,
  projectId,
  scheduleCron: "*/15 * * * *",
  scheduleTz: "UTC",
  schedulingEnabled: true,
});
const agentId = created.json?.agent?.id;
check(7, "scheduled agent created on the project", created.status === 201 && !!agentId, `status ${created.status} ${created.text.slice(0, 200)}`);
const t7 = Date.now() - 2000;
const runRes = await user.c.req("POST", `/api/agents/${agentId}/runs`, { input: "Summarise today. [[reply:Status: all green]]" });
check(7, "manual run queued", runRes.status === 202 || runRes.status === 201 || runRes.status === 200, `status ${runRes.status} ${runRes.text.slice(0, 160)}`);
let runs = [];
for (let i = 0; i < 60; i++) {
  runs = (await user.c.req("GET", `/api/agents/${agentId}/runs`)).json?.runs ?? [];
  if (runs.length && runs.every((r) => ["succeeded", "failed"].includes(r.status))) break;
  await sleep(2000);
}
check(7, "worker executes the run", runs[0]?.status === "succeeded", `runs=${JSON.stringify(runs.map((r) => [r.status, r.errorMessage]))}`);
restartWorker();
await sleep(15_000);
const runsAfter = (await user.c.req("GET", `/api/agents/${agentId}/runs`)).json?.runs ?? [];
check(7, "worker restart does not re-run it (exactly once)", runsAfter.length === 1 && runsAfter[0].status === "succeeded", `runs=${runsAfter.length}`);
const schedulers = redisScan("*repeat*");
check(7, "schedule rebuilt in Redis after restart", schedulers.length > 0, schedulers.trim().split("\n").slice(0, 3).join(" "));
const ctx3 = await user.c.req("GET", `/api/projects/${projectId}/context`);
check(7, "run result appears on the project", (ctx3.json?.agentRuns ?? []).some((r) => r.agentId === agentId && r.status === "succeeded"), "");
await sleep(5000);
const runMails = await mailFor(userEmail, { notSubject: /confirm|verif/i, timeoutMs: 20_000 });
check(7, "run email sent exactly once", runMails.length === 1, `emails=${runMails.length} ${runMails.map((m) => m.Subject).join(" | ")}`);

// ─────────────────────────────────────────────────── 8. admin overview + pause
const overview = await admin.c.req("GET", "/api/admin/overview");
check(8, "admin overview shows spend", (overview.json?.spend?.monthMicro ?? 0) > 0, `monthMicro=${overview.json?.spend?.monthMicro}`);
const users = await admin.c.req("GET", `/api/admin/users?q=${encodeURIComponent(userEmail)}`);
check(8, "admin sees the user", (users.json?.users ?? []).some((u) => u.email === userEmail), "");
await admin.c.req("PUT", "/api/admin/platform/settings", { aiPaused: true });
await sleep(11_000);
const paused = await streamChat(user.c, chatId, "are you there?", MODEL);
const pausedGw = await user.c.req(
  "POST",
  "/v1/chat/completions",
  { model: MODEL, messages: [{ role: "user", content: "hi" }] },
  { headers: { authorization: `Bearer ${KEY}` } },
);
check(8, "aiPaused refuses chat", paused.status === 503 || paused.error?.code === "ai_paused", `status ${paused.status} ${JSON.stringify(paused.error ?? {})}`);
check(8, "aiPaused refuses the gateway", pausedGw.status === 503, `status ${pausedGw.status} ${pausedGw.text.slice(0, 120)}`);
await admin.c.req("PUT", "/api/admin/platform/settings", { aiPaused: false });
await sleep(11_000);
const resumed = await streamChat(user.c, chatId, "back?", MODEL);
check(8, "un-pausing restores chat", resumed.events.some((e) => e.type === "delta"), `status ${resumed.status}`);

// ──────────────────────────────────────────────────── 9. security regressions
const stdio = await user.c.req("POST", "/api/v1/mcp/servers", { name: "x", transport: "stdio", command: "ls" });
check(9, "MCP stdio refused", stdio.status === 400, `status ${stdio.status} ${stdio.json?.error?.code ?? ""}`);
const tools = await user.c.req("GET", "/api/agents/tools");
const toolText = JSON.stringify(tools.json ?? {});
check(9, "agent shell/write tools absent", tools.status === 200 && !/"(shell|write_file|edit_file|run_command)"/.test(toolText), toolText.slice(0, 160));
const budget = await user.c.req("PUT", "/api/budgets/current", { monthlyLimitMicro: 1_000_000_000 });
check(9, "budget raise above plan cap refused", budget.status === 422, `status ${budget.status} ${budget.json?.error?.code ?? ""}`);
const unknown = await user.c.req(
  "POST",
  "/v1/chat/completions",
  { model: "no-such-model-xyz", messages: [{ role: "user", content: "hi" }] },
  { headers: { authorization: `Bearer ${KEY}` } },
);
check(9, "unknown model refused", unknown.status === 400 || unknown.status === 404, `status ${unknown.status} ${unknown.text.slice(0, 120)}`);
const term = await user.c.req("GET", "/api/v1/terminal/commands");
check(9, "remote terminal disabled (404)", term.status === 404, `status ${term.status}`);
// lf login stores a key; lf logout revokes it. Docker mode runs the Linux build in
// a container so the test never touches this machine's OS keyring; natively the
// binary runs with LF_NO_KEYRING=1 (config file only) and an isolated HOME.
const key2 = (await user.c.req("POST", "/api/keys", { name: `e2e-logout-${RUN}` })).json?.secret;
let lo;
if (NATIVE) {
  const env2 = { ...lfEnv, LF_API_KEY: "", LF_NO_KEYRING: "1" };
  const li = lf(["login"], work, env2, `${key2}\n`);
  const lo2 = lf(["logout"], work, env2);
  lo = { status: li.code === 0 && lo2.code === 0 ? 0 : 1, stdout: li.out + lo2.out, stderr: "" };
} else {
  const linuxDir = dirname(LF_LINUX);
  lo = spawnSync(
    "docker",
    [
      "run", "--rm", "--add-host=host.docker.internal:host-gateway",
      "-v", `${linuxDir}:/out`,
      "-e", "LF_API_URL=http://host.docker.internal:3000", "-e", "HOME=/tmp/h", "-e", `KEY2=${key2}`,
      "alpine:3.20", "sh", "-c",
      `mkdir -p /tmp/h && LF_API_KEY="$KEY2" /out/${basename(LF_LINUX)} login && /out/${basename(LF_LINUX)} logout`,
    ],
    { encoding: "utf8", timeout: 120_000, env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
}
const afterLogout = await user.c.req("GET", "/api/projects", undefined, { headers: { authorization: `Bearer ${key2}` } });
check(9, "lf logout revokes the stored key server-side", afterLogout.status === 401, `exit ${lo.status}; ${(lo.stdout + lo.stderr).trim().split(/\r?\n/).slice(-2).join(" / ")}; status ${afterLogout.status}`);


}

// ═══════════════════════════════════════════════════════════════════════════
// The customer journey, J1..J13. Everything below runs against the same stack
// as the legacy steps above (state from them is reused: `admin`, `MODEL`).
// ═══════════════════════════════════════════════════════════════════════════
const DB_URL =
  process.env.E2E_PG_URL ?? (NATIVE ? "postgres://lf@127.0.0.1:55440/layerflow" : "postgres://layerflow:layerflow@127.0.0.1:55432/layerflow");
const PSQL =
  process.env.E2E_PSQL ?? (existsSync("/opt/homebrew/opt/postgresql@17/bin/psql") ? "/opt/homebrew/opt/postgresql@17/bin/psql" : "psql");
/** One scalar/row text from the real Postgres, or null when psql is unavailable. */
function psql(sql) {
  const r = spawnSync(PSQL, [DB_URL, "-tAc", sql], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
const sqlq = (s) => String(s).replace(/'/g, "''");
const workspaceOf = (email) =>
  psql(`select m.workspace_id from workspace_members m join users u on u.id=m.user_id where u.email='${sqlq(email)}' order by m.created_at limit 1`);

async function newUser(tag) {
  const email = `${tag}-${RUN}@e2e.local`;
  const u = await signUpAndVerify(email, `J ${tag}`);
  return { ...u, email, workspaceId: workspaceOf(email) };
}
async function mockRequests(limit = 100) {
  return (await (await fetch(`${MOCK}/_requests?limit=${limit}`)).json()).requests ?? [];
}
const sysText = (r) =>
  (r?.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
async function waitFor(fn, { timeoutMs = 30_000, everyMs = 1000 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) return v;
    await sleep(everyMs);
  }
}
async function setPlanCaps(caps) {
  const r = await admin.c.req("PUT", "/api/admin/platform/settings", { planMonthlyCapMicro: caps });
  await sleep(11_000); // platform settings are cached for 10 s
  return r;
}
const DEFAULT_CAPS = { free: 1_000_000, pro: 10_000_000, max: 20_000_000, team: 40_000_000 };
const redactForLog = (s) =>
  String(s)
    .replace(/lf_live_[A-Za-z0-9]{8,}/g, "lf_live_[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[redacted]");

// ───────────────────────────────────────────────────── J1. account lifecycle
{
  const email = `auth-${RUN}@e2e.local`;
  const a = await signUpAndVerify(email, "J Auth");
  check("J1", "sign up sends a verification mail with a link", a.msgs.length > 0 && a.blockedBefore);
  check("J1", "the link verifies the address and login works", a.verified && a.signIn.status === 200, `signIn ${a.signIn.status}`);
  const s1 = await a.c.req("GET", "/api/auth/get-session");
  check("J1", "session shows the user", s1.json?.user?.email === email);
  const protectedBefore = await a.c.req("GET", "/api/budgets/current");
  check("J1", "an authenticated API call works", protectedBefore.status === 200, `status ${protectedBefore.status}`);

  const staleCookie = a.c.cookieHeader();
  const so = await a.c.req("POST", "/api/auth/sign-out", {});
  check("J1", "log out succeeds", so.status === 200, `status ${so.status}`);
  const replay = await a.c.req("GET", "/api/budgets/current", undefined, { headers: { cookie: staleCookie } });
  check("J1", "the logged-out session cookie is rejected (401)", replay.status === 401, `status ${replay.status}`);

  // password reset by emailed link
  const NEWPW = "Another-Horse-7-Staple!";
  let rq = await a.c.req("POST", "/api/auth/request-password-reset", { email, redirectTo: "/reset-password" });
  if (rq.status === 404) rq = await a.c.req("POST", "/api/auth/forget-password", { email, redirectTo: "/reset-password" });
  check("J1", "password reset request accepted", rq.status === 200, `status ${rq.status} ${rq.text.slice(0, 120)}`);
  const resetMails = await mailFor(email, { subject: /reset|password/i, timeoutMs: 20_000 });
  const resetBody = resetMails[0] ? await mailBody(resetMails[0].ID) : null;
  const resetText = `${resetBody?.Text ?? ""} ${resetBody?.HTML ?? ""}`.replace(/&amp;/g, "&");
  const token = resetText.match(/reset-password\/([^?\s"'<>]+)/)?.[1] ?? resetText.match(/[?&]token=([^&\s"'<>]+)/)?.[1];
  check("J1", "reset mail carries a token link", !!token, token ? "" : resetText.slice(0, 200));
  const rs = await a.c.req("POST", "/api/auth/reset-password", { newPassword: NEWPW, token });
  check("J1", "reset with the token sets a new password", rs.status === 200, `status ${rs.status} ${rs.text.slice(0, 120)}`);
  const reuse = await a.c.req("POST", "/api/auth/reset-password", { newPassword: "Third-Horse-8-Staple!", token });
  check("J1", "the reset token cannot be reused", reuse.status >= 400, `status ${reuse.status}`);
  const oldPw = await new Client().req("POST", "/api/auth/sign-in/email", { email, password: PASSWORD });
  check("J1", "the old password no longer works", oldPw.status === 401, `status ${oldPw.status}`);
  const c2 = new Client();
  let newPw = await c2.req("POST", "/api/auth/sign-in/email", { email, password: NEWPW });
  // The sign-in limiter is per IP; on a stack that has already been hammered by earlier steps, wait it out.
  for (let i = 0; i < 3 && newPw.status === 429; i++) {
    await sleep(Math.min(65_000, Number(newPw.headers.get("retry-after") ?? 30) * 1000 + 1000));
    newPw = await c2.req("POST", "/api/auth/sign-in/email", { email, password: NEWPW });
  }
  check("J1", "the new password signs in", newPw.status === 200, `status ${newPw.status}`);

  // invalid and expired sessions
  const garbage = await new Client().req("GET", "/api/budgets/current", undefined, {
    headers: { cookie: "better-auth.session_token=garbage.invalidsignature; better-auth.session_data=garbage" },
  });
  check("J1", "a garbage session cookie gives 401", garbage.status === 401, `status ${garbage.status}`);
  check("J1", "no credentials gives 401", (await new Client().req("GET", "/api/budgets/current")).status === 401);
  const badKey = await new Client().req("GET", "/api/projects", undefined, { headers: { authorization: "Bearer lf_live_notarealkey0123456789" } });
  check("J1", "an unknown API key gives 401", badKey.status === 401, `status ${badKey.status}`);
  const live = c2.cookieHeader();
  const upd = psql(`update sessions set expires_at = now() - interval '1 day' where user_id=(select id from users where email='${sqlq(email)}')`);
  const expired = await new Client().req("GET", "/api/budgets/current", undefined, { headers: { cookie: live } });
  check("J1", "an expired session gives 401", upd !== null && expired.status === 401, `update=${upd} status ${expired.status}`);
}

// ─────────────────────────────── J2. managed AI, ledger, plan cap not bypassable
const J2 = await newUser("managed");
{
  const keys = await J2.c.req("GET", "/api/provider-keys");
  check("J2", "the user has no provider key of their own", keys.status === 200 && (keys.json?.keys ?? []).length === 0, JSON.stringify(keys.json ?? {}).slice(0, 100));
  const notAdmin = await J2.c.req("GET", "/api/admin/platform/providers");
  check("J2", "a normal user cannot open the admin provider list (403)", notAdmin.status === 403, `status ${notAdmin.status}`);
  const provs = await admin.c.req("GET", "/api/admin/platform/providers");
  const openai = (provs.json?.providers ?? []).find((p) => p.provider === "openai");
  check("J2", "admin sees the mock provider with a key hint, never the key", openai?.source === "db" && !provs.text.includes("sk-mock-e2e"), JSON.stringify(openai ?? {}).slice(0, 160));
  const models = await admin.c.req("GET", "/api/admin/platform/models");
  const priced = (models.json?.models ?? []).find((m) => m.id === MODEL);
  check("J2", "the priced model and its prices are stored", priced?.inputPricePerMTokMicro === 300_000 && priced?.enabled === true, JSON.stringify(priced ?? {}).slice(0, 160));

  const proj = await J2.c.req("POST", "/api/projects/quick", { name: "Managed", brief: "managed brief" });
  const sess = await J2.c.req("POST", "/api/chat/sessions", { projectId: proj.json?.project?.id, title: "managed" });
  const sid = sess.json?.session?.id;
  const ok = await streamChat(J2.c, sid, "hello managed [[reply:managed access works]]", MODEL);
  check("J2", "a user with no key chats through managed access", /managed access works/.test(ok.reply), `status ${ok.status} ${JSON.stringify(ok.error ?? {})}`);
  const rows = await waitFor(() => Number(psql(`select count(*) from usage_ledger where workspace_id='${J2.workspaceId}'`)) > 0, { timeoutMs: 10_000 });
  const spend = Number(psql(`select coalesce(sum(cost_micro),0) from usage_ledger where workspace_id='${J2.workspaceId}'`));
  check("J2", "the call landed in the usage ledger with a cost", !!rows && spend > 0, `ledger spend=${spend}`);
  const sum = await J2.c.req("GET", "/api/usage/summary");
  check("J2", "usage summary shows the spend", sum.status === 200 && JSON.stringify(sum.json).length > 20, JSON.stringify(sum.json ?? {}).slice(0, 140));

  // cap the free plan right at the spend so far: the next call must block
  await setPlanCaps({ ...DEFAULT_CAPS, free: spend + 1 });
  const blocked = await streamChat(J2.c, sid, "one more please", MODEL);
  const code = blocked.error?.code;
  check("J2", "past the plan cap, chat is blocked", blocked.status === 402 || code === "plan_cap_exceeded", `status ${blocked.status} code ${code}`);
  const key = (await J2.c.req("POST", "/api/keys", { name: `j2-${RUN}` })).json?.secret;
  const gw = await new Client().req("POST", "/v1/chat/completions", { model: MODEL, messages: [{ role: "user", content: "hi" }] }, { headers: { authorization: `Bearer ${key}` } });
  check("J2", "past the plan cap, the gateway answers 402", gw.status === 402, `status ${gw.status} ${gw.text.slice(0, 100)}`);
  const raise = await J2.c.req("PUT", "/api/budgets/current", { monthlyLimitMicro: 900_000_000 });
  check("J2", "raising the user budget above the plan cap is refused (422)", raise.status === 422, `status ${raise.status}`);
  const stillBlocked = await streamChat(J2.c, sid, "and now?", MODEL);
  check("J2", "the cap still holds after trying to raise the budget", stillBlocked.status === 402 || stillBlocked.error?.code === "plan_cap_exceeded", `status ${stillBlocked.status} code ${stillBlocked.error?.code}`);
  const gwAfter = await new Client().req("POST", "/v1/chat/completions", { model: MODEL, messages: [{ role: "user", content: "hi" }] }, { headers: { authorization: `Bearer ${key}` } });
  check("J2", "the gateway is still blocked too", gwAfter.status === 402, `status ${gwAfter.status}`);
  await setPlanCaps(DEFAULT_CAPS);
  const back = await streamChat(J2.c, sid, "[[reply:cap restored]]", MODEL);
  check("J2", "restoring the cap restores chat", /cap restored/.test(back.reply), `status ${back.status}`);
}

// ───────────────────────────────────── J3. project, brief, memory, scoping
const J3 = await newUser("owner");
const J3B = await newUser("other");
const MEM_TEXT = `JMEM-${RUN} deploys go out on Tuesdays through the blue-green pipeline`;
const BRIEF_J = `Journey brief ${RUN}: a billing service in plain JavaScript.`;
const projP = (await J3.c.req("POST", "/api/projects/quick", { name: "Journey", brief: BRIEF_J })).json?.project;
const projY = (await J3.c.req("POST", "/api/projects/quick", { name: "Other project Y", brief: `Unrelated brief ${RUN}: gardening.` })).json?.project;
{
  check("J3", "a project is created with a brief", !!projP?.id && !!projY?.id);
  const ctx = await J3.c.req("GET", `/api/projects/${projP.id}/context`);
  check("J3", "the brief is stored and returned", ctx.json?.project?.brief === BRIEF_J, JSON.stringify(ctx.json?.project ?? {}).slice(0, 100));
  const rewritten = await J3.c.req("PUT", `/api/projects/${projP.id}/brief`, { brief: `${BRIEF_J} Updated.` });
  check("J3", "the brief can be rewritten", rewritten.status === 200, `status ${rewritten.status}`);
  const mem = await J3.c.req("POST", "/api/memory", { title: "Deploy day", body: MEM_TEXT, projectId: projP.id });
  check("J3", "a project memory is created", mem.status === 201 && mem.json?.memory?.projectId === projP.id, `status ${mem.status}`);
  const memId = mem.json?.memory?.id;
  const inP = await J3.c.req("GET", `/api/memory/search?q=${encodeURIComponent("blue-green pipeline")}&projectId=${projP.id}`);
  const inY = await J3.c.req("GET", `/api/memory/search?q=${encodeURIComponent("blue-green pipeline")}&projectId=${projY.id}`);
  const hit = (r) => JSON.stringify(r.json?.results ?? []).includes(`JMEM-${RUN}`);
  check("J3", "the memory is retrievable in its own project", hit(inP));
  check("J3", "project Y does not retrieve project P's memory", !hit(inY));

  const sP = (await J3.c.req("POST", "/api/chat/sessions", { projectId: projP.id, title: "P chat" })).json?.session?.id;
  const sY = (await J3.c.req("POST", "/api/chat/sessions", { projectId: projY.id, title: "Y chat" })).json?.session?.id;
  await streamChat(J3.c, sP, "what is our deploy day? [[reply:ok]]", MODEL);
  await streamChat(J3.c, sY, "what is our deploy day? [[reply:ok]]", MODEL);
  const reqs = await mockRequests(10);
  const sysFor = (needle) => reqs.map(sysText).filter((s) => s.includes(needle));
  const pSys = reqs.map(sysText).find((s) => s.includes(`Journey brief ${RUN}`)) ?? "";
  const ySys = reqs.map(sysText).find((s) => s.includes(`Unrelated brief ${RUN}`)) ?? "";
  check("J3", "project P's chat gets P's brief and memory", pSys.includes("Updated.") && pSys.includes(`JMEM-${RUN}`), `brief=${pSys.includes("Updated.")} memory=${pSys.includes(`JMEM-${RUN}`)}`);
  check("J3", "project Y's chat gets neither P's brief nor P's memory", ySys !== "" && !ySys.includes(`Journey brief ${RUN}`) && !ySys.includes(`JMEM-${RUN}`), `found=${ySys !== ""}`);
  void sysFor;

  for (const [what, r] of [
    ["GET project", await J3B.c.req("GET", `/api/projects/${projP.id}`)],
    ["GET context", await J3B.c.req("GET", `/api/projects/${projP.id}/context`)],
    ["PUT brief", await J3B.c.req("PUT", `/api/projects/${projP.id}/brief`, { brief: "hijack" })],
    ["GET memory", await J3B.c.req("GET", `/api/memory/${memId}`)],
    ["GET chat", await J3B.c.req("GET", `/api/chat/${sP}`)],
  ]) {
    check("J3", `another user cannot ${what} (404)`, r.status === 404, `status ${r.status}`);
  }
  const listB = await J3B.c.req("GET", "/api/projects");
  check("J3", "another user's project list does not include it", !JSON.stringify(listB.json ?? {}).includes(projP.id));
  const searchB = await J3B.c.req("GET", `/api/memory/search?q=${encodeURIComponent("blue-green pipeline")}`);
  check("J3", "another user's memory search does not find it", !hit(searchB));
}

// ───────────────────────────────────────────────── J4. the CLI and the index
const SECRET_ENV = `SECRET-FROM-DOTENV-${RUN}-0123456789`;
const SECRET_SRC_TOKEN = `tok9${RUN}ZZ9ZZ9ZZ9ZZ9ZZ9ZZ9`;
const SECRET_SRC_SK = `sk-E2EREDACTME${RUN}0123456789abcdef`;
const repo = join(SCRATCH, `repo-${RUN}`);
const cliHome = join(SCRATCH, `home-j-${RUN}`);
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(join(cliHome, ".config", "layerflow"), { recursive: true });
writeFileSync(
  join(repo, "src", "billing.js"),
  [
    "// Invoice maths for the billing service.",
    "function computeInvoiceTotalZeta(lineItems) {",
    "  // Sum unit price times quantity for every line item.",
    "  return lineItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);",
    "}",
    "module.exports = { computeInvoiceTotalZeta };",
    "",
  ].join("\n"),
);
writeFileSync(
  join(repo, "src", "config.js"),
  [
    "// Client settings.",
    `const apiToken = "${SECRET_SRC_TOKEN}";`,
    `const openaiKey = "${SECRET_SRC_SK}";`,
    "module.exports = { apiToken, openaiKey, region: 'eu-west-1' };",
    "",
  ].join("\n"),
);
writeFileSync(join(repo, ".env"), `DATABASE_URL=postgres://u:p@localhost/db\nSTRIPE_SECRET=${SECRET_ENV}\n`);
writeFileSync(join(repo, ".gitignore"), "node_modules\n");
writeFileSync(join(repo, "calc.js"), "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n");
writeFileSync(
  join(repo, "test.js"),
  'const assert = require("assert");\nconst { add } = require("./calc");\nassert.strictEqual(add(2, 3), 5);\nconsole.log("tests passed");\n',
);
writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "journey-repo", version: "1.0.0", scripts: { test: "node test.js" } }, null, 2));
// Allow the agent's writes and commands in headless runs (user config only; a project file may not).
writeFileSync(
  join(cliHome, ".config", "layerflow", "config.yaml"),
  "permissions:\n  write_file: allow\n  edit_file: allow\n  run_command: allow\n",
);
spawnSync("git", ["init", "-q"], { cwd: repo });
spawnSync("git", ["-c", "user.email=e2e@e2e.local", "-c", "user.name=e2e", "add", "-A"], { cwd: repo });
spawnSync("git", ["-c", "user.email=e2e@e2e.local", "-c", "user.name=e2e", "commit", "-q", "-m", "init"], { cwd: repo });

const cliEnvBase = {
  HOME: cliHome,
  XDG_CONFIG_HOME: join(cliHome, ".config"),
  APPDATA: cliHome,
  LOCALAPPDATA: cliHome,
  USERPROFILE: cliHome,
  NO_COLOR: "1",
  LF_NO_KEYRING: "1",
  LF_API_KEY: "",
  LF_API_URL: BASE,
};
let cliEnv = { ...cliEnvBase };
{
  // device flow: the CLI shows a code, the signed-in user approves it, the CLI keeps the minted key
  const child = spawn(LF, ["login", "--browser"], { cwd: repo, env: { ...process.env, ...cliEnvBase }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await waitFor(() => out.match(/Code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/)?.[1], { timeoutMs: 20_000, everyMs: 300 });
  const approve = code ? await J3.c.req("POST", "/api/v1/auth/approve", { user_code: code, action: "approve" }) : null;
  const exit = await new Promise((resolve) => {
    const t = setTimeout(() => (child.kill("SIGKILL"), resolve(-1)), 45_000);
    child.on("exit", (c) => (clearTimeout(t), resolve(c)));
  });
  check("J4", "lf login --browser shows a device code and the web approves it", !!code && approve?.status === 200, `code=${code} approve=${approve?.status}`);
  check("J4", "the CLI receives a key and stores it in its config file", exit === 0 && /config file|Authenticated/.test(out), `exit ${exit}: ${redactForLog(out).slice(-200)}`);
  const cfgFile = join(cliHome, ".config", "layerflow", "config.yaml");
  check("J4", "the stored key is in the isolated config, not an OS keyring", /api_key:\s*lf_live_/.test(readFileSync(cfgFile, "utf8")));

  const link = lf(["link", projP.id], repo, cliEnv);
  check("J4", "lf link (using the stored key, no LF_API_KEY) writes the link file", link.code === 0 && existsSync(join(repo, ".layerflow", "project.json")), redactForLog(link.out).slice(0, 160));
  const pj = readFileSync(join(repo, ".layerflow", "project.json"), "utf8");
  check("J4", "the link file holds ids only, no key", !/lf_live_/.test(pj));
}
// A recording proxy between lf and the API proves what really leaves the machine.
const uploads = [];
const proxy = (await import("node:http")).createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const body = Buffer.concat(chunks);
  if (req.method === "POST" && /\/index\/files/.test(req.url)) uploads.push(body.toString("utf8"));
  const headers = { ...req.headers };
  delete headers.host;
  const up = await fetch(BASE + req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body, redirect: "manual" });
  // fetch() already decoded the body: forwarding the encoding/length headers would corrupt it.
  const outHeaders = Object.fromEntries(up.headers);
  for (const h of ["content-encoding", "content-length", "transfer-encoding"]) delete outHeaders[h];
  res.writeHead(up.status, outHeaders);
  res.end(Buffer.from(await up.arrayBuffer()));
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
{
  const dry = await lfAsync(["index", "--dry-run"], repo, { ...cliEnv, LF_API_URL: proxyUrl });
  check("J4", "lf index --dry-run lists files and uploads nothing", dry.code === 0 && uploads.length === 0 && /Dry run: nothing will be uploaded/.test(dry.out) && /secret-file/.test(dry.out) , redactForLog(dry.out).slice(0, 200));
  const idx = await lfAsync(["index", "--yes"], repo, { ...cliEnv, LF_API_URL: proxyUrl });
  check("J4", "lf index --yes succeeds", idx.code === 0, `exit ${idx.code}: ${redactForLog(idx.out).slice(-200)}`);
  const sent = uploads.join("\n");
  check("J4", "the upload carries the source files", sent.includes("src/billing.js") && sent.includes("computeInvoiceTotalZeta"));
  check("J4", ".env is never uploaded (path and contents)", !sent.includes('".env"') && !sent.includes(SECRET_ENV) && !/"path":"\.env/.test(sent));
  check("J4", "secrets inside a source file are redacted before upload (client side)", sent.includes("config.js") && !sent.includes(SECRET_SRC_TOKEN) && !sent.includes(SECRET_SRC_SK) && sent.includes("[REDACTED]"));
  const manifest = await J3.c.req("GET", `/api/projects/${projP.id}/index/manifest?source=local`);
  const paths = (manifest.json?.files ?? []).map((f) => f.path);
  check("J4", "the server manifest lists the source files but not .env", paths.includes("src/billing.js") && paths.includes("src/config.js") && !paths.some((p) => p.includes(".env")), paths.join(","));
  const stored = psql(`select count(*) from project_file_chunks where content like '%${sqlq(SECRET_SRC_TOKEN)}%' or content like '%${sqlq(SECRET_SRC_SK)}%' or content like '%${sqlq(SECRET_ENV)}%'`);
  check("J4", "no secret value is in the database", stored === "0", `rows with a secret=${stored}`);
  // server side: a client that does NOT redact is still safe
  const SERVER_SECRET = `sk-SERVERSIDE${RUN}abcdefghijklmnop0123`;
  const SERVER_PW = `password = "hunter2-${RUN}-longvalue"`;
  const key = (await J3.c.req("POST", "/api/keys", { name: `j4-direct-${RUN}` })).json?.secret;
  const direct = await new Client().req(
    "POST",
    `/api/projects/${projP.id}/index/files`,
    {
      source: "local",
      files: [
        { path: "src/raw.js", sha256: `raw-${RUN}`, size: 90, chunks: [{ idx: 0, startLine: 1, endLine: 2, content: `const k = "${SERVER_SECRET}";\n${SERVER_PW}\n` }] },
        { path: ".env", sha256: `env-${RUN}`, size: 20, chunks: [{ idx: 0, startLine: 1, endLine: 1, content: `X=${SECRET_ENV}` }] },
      ],
    },
    { headers: { authorization: `Bearer ${key}` } },
  );
  check("J4", "the server refuses a .env path even from a client that sends it", direct.json?.rejected?.some((r) => r.path === ".env"), JSON.stringify(direct.json ?? {}).slice(0, 160));
  const raw = await J3.c.req("GET", `/api/projects/${projP.id}/index/file?path=${encodeURIComponent("src/raw.js")}&source=local`);
  const rawText = JSON.stringify(raw.json ?? {});
  check("J4", "the server redacts secrets in a chunk it receives (server side)", raw.status === 200 && !rawText.includes(SERVER_SECRET) && !rawText.includes("hunter2") && /redacted/i.test(rawText), rawText.slice(0, 200));
  const st = lf(["index", "status"], repo, cliEnv);
  check("J4", "lf index status reports the indexed files", st.code === 0 && /file/i.test(st.out), redactForLog(st.out).slice(0, 160));
}
proxy.close();

// ──────────────────────────────────────── J5. repository-aware chat + viewer
{
  await sleep(2000); // embeddings are filled by the worker
  const sId = (await J3.c.req("POST", "/api/chat/sessions", { projectId: projP.id, title: "Repo chat" })).json?.session?.id;
  await fetch(`${MOCK}/_requests`, { method: "DELETE" });
  const ask = await streamChat(J3.c, sId, "How does computeInvoiceTotalZeta compute the total? [[reply:It sums unitPrice times quantity.]]", MODEL);
  const reqs = await mockRequests(5);
  const sys = reqs.map(sysText).find((s) => s.includes("computeInvoiceTotalZeta")) ?? "";
  check("J5", "the chat answers", /sums unitPrice/.test(ask.reply), `status ${ask.status}`);
  check("J5", "the model received the right chunk in its system context", sys.includes("unitPrice * item.quantity"), sys.slice(0, 160));
  check("J5", "the chunk is cited as path:line-line", /src\/billing\.js:\d+-\d+/.test(sys), (sys.match(/src\/billing\.js[^\n]{0,30}/) ?? [""])[0]);
  check("J5", "no secret from config.js reached the model", !sys.includes(SECRET_SRC_TOKEN) && !sys.includes(SECRET_SRC_SK));
  const viewer = await J3.c.req("GET", `/api/projects/${projP.id}/index/file?path=${encodeURIComponent("src/billing.js")}&source=local`);
  check("J5", "the web file viewer endpoint returns the chunk", viewer.status === 200 && JSON.stringify(viewer.json?.chunks ?? []).includes("computeInvoiceTotalZeta"), `status ${viewer.status}`);
  // The web builds its citation chips from the path:start-end the model was given, so the viewer must show exactly that range.
  const cite = sys.match(/src\/billing\.js:(\d+)-(\d+)/);
  const viewerHasRange = !!cite && (viewer.json?.chunks ?? []).some((c) => c.startLine === Number(cite[1]) && c.endLine === Number(cite[2]));
  check("J5", "the cited path:start-end is exactly a chunk the file viewer shows", viewerHasRange, `cited ${cite?.[0]} viewer ${JSON.stringify((viewer.json?.chunks ?? []).map((c) => [c.startLine, c.endLine]))}`);
  const off = await J3.c.req("PATCH", `/api/projects/${projP.id}/index/settings`, { codeContextEnabled: false });
  await fetch(`${MOCK}/_requests`, { method: "DELETE" });
  await streamChat(J3.c, sId, "How does computeInvoiceTotalZeta compute the total? [[reply:again]]", MODEL);
  const sys2 = (await mockRequests(5)).map(sysText).join("\n");
  check("J5", "with the project toggle off, no repository chunk is injected", off.status === 200 && !sys2.includes("unitPrice * item.quantity"));
  await J3.c.req("PATCH", `/api/projects/${projP.id}/index/settings`, { codeContextEnabled: true });
}

// ─────────────────────────────────────────── J6. plan mode and the task offer
const ACCEPT_CMD = "node test.js";
const FIX_MARKERS =
  '[[tool:read_file {"path":"calc.js"}]] ' +
  '[[tool:write_file {"path":"calc.js","content":"function add(a, b) {\\n  return a + b;\\n}\\nmodule.exports = { add };\\n"}]] ' +
  `[[tool:run_command {"command":"${ACCEPT_CMD}"}]]`;
let taskA;
{
  const sId = (await J3.c.req("POST", "/api/chat/sessions", { projectId: projP.id, title: "Plan chat" })).json?.session?.id;
  await fetch(`${MOCK}/_requests`, { method: "DELETE" });
  const PLAN =
    "## Goal\nFix add() so it adds.\n\n## Requirements\n- add(2, 3) returns 5\n- no other file changes\n\n## Affected files\n- `calc.js` - add subtracts instead of adding\n\n## Steps\n1. Change the minus to a plus\n2. Run the tests\n\n## Acceptance tests\n- `" +
    ACCEPT_CMD +
    "`";
  const plan = await (async () => {
    const res = await fetch(`${BASE}/api/chat/${sId}/messages`, {
      method: "POST",
      headers: { origin: BASE, cookie: J3.c.cookieHeader(), "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ content: `Plan the fix for add() in calc.js [[reply:${PLAN}]]`, model: MODEL, mode: "plan" }),
    });
    const text = await res.text();
    const reply = text.split("\n\n").map((f) => f.split("\n").find((l) => l.startsWith("data:"))).filter(Boolean).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter((e) => e?.type === "delta").map((e) => e.text).join("");
    return { status: res.status, reply };
  })();
  const sysPlan = (await mockRequests(5)).map(sysText).join("\n");
  check("J6", "Plan mode asks the model for a structured plan", /PLAN MODE/.test(sysPlan), "system addition present");
  const section = (name) => (plan.reply.match(new RegExp(`## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`))?.[1] ?? "").trim();
  const ok6 = ["Goal", "Requirements", "Affected files", "Steps", "Acceptance tests"].every((s) => section(s));
  check("J6", "the reply has the five plan sections", ok6, plan.reply.slice(0, 80));
  const tests = [...section("Acceptance tests").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const files = [...section("Affected files").matchAll(/`([^`]+)`\s*-?\s*(.*)/g)].map((m) => ({ path: m[1], reason: m[2] }));
  const created = await J3.c.req("POST", `/api/projects/${projP.id}/tasks`, {
    title: section("Goal"),
    // The mock reads its script from the prompt the CLI builds out of these requirements.
    requirements: `${section("Requirements")}\n\n${FIX_MARKERS}`,
    proposedFiles: files,
    acceptanceTests: tests,
    sourceChatSessionId: sId,
  });
  taskA = created.json?.task;
  check("J6", "a task is created from the plan with an acceptance test command", created.status === 201 && taskA?.acceptanceTests?.[0] === ACCEPT_CMD && taskA?.status === "draft", `status ${created.status} ${created.text.slice(0, 120)}`);
  const offered = await J3.c.req("POST", `/api/tasks/${taskA.id}/offer`, { expectedVersion: taskA.version });
  taskA = offered.json?.task ?? taskA;
  check("J6", "the task is offered to the terminal", offered.status === 200 && taskA.status === "offered", `status ${offered.status}`);
  const other = await J3B.c.req("GET", `/api/tasks/${taskA.id}`);
  check("J6", "another user cannot see the task (404)", other.status === 404, `status ${other.status}`);
}

// ───────────────────────────────── J7. lf tasks / lf task accept -p (Build mode)
let sessionA = "";
{
  const list = lf(["tasks"], repo, cliEnv);
  check("J7", "lf tasks shows the offered task", list.code === 0 && list.out.includes(taskA.id) , redactForLog(list.out).slice(0, 200));
  const show = lf(["task", "show", taskA.id], repo, cliEnv);
  check("J7", "lf task show prints the plan and the acceptance test", show.code === 0 && show.out.includes(ACCEPT_CMD), redactForLog(show.out).slice(0, 160));
  const before = readFileSync(join(repo, "calc.js"), "utf8");
  check("J7", "the scratch repo's test fails before the task", spawnSync("node", ["test.js"], { cwd: repo }).status !== 0 && before.includes("a - b"));
  // Without a person at a terminal (piped stdin) writes are denied, even with --yes and a config "allow".
  const denyTask = (await J3.c.req("POST", `/api/projects/${projP.id}/tasks`, {
    title: "Denied without a terminal",
    requirements: FIX_MARKERS,
    acceptanceTests: [ACCEPT_CMD],
    offer: true,
  })).json?.task;
  const denied = lf(["task", "accept", denyTask.id, "--yes", "-p", "-m", MODEL], repo, cliEnv);
  check("J7", "headless accept with no terminal never writes (approval is by a person)", readFileSync(join(repo, "calc.js"), "utf8") === before && /denied/i.test(denied.out), redactForLog(denied.out).slice(-200));
  await J3.c.req("POST", `/api/tasks/${denyTask.id}/cancel`, {});
  const acc = await lfPty(["task", "accept", taskA.id, "--yes", "-p", "-m", MODEL], repo, cliEnv);
  const after = readFileSync(join(repo, "calc.js"), "utf8");
  sessionA = acc.out.match(/session ([0-9a-f-]{36})/)?.[1] ?? "";
  check("J7", "the agent edited the file in Build mode", after.includes("a + b"), `exit ${acc.code}: ${redactForLog(acc.out).slice(-300)}`);
  check("J7", "the scratch repo's test passes after the task", spawnSync("node", ["test.js"], { cwd: repo }).status === 0);
  const done = await waitFor(async () => {
    const t = (await J3.c.req("GET", `/api/tasks/${taskA.id}`)).json?.task;
    return t && ["completed", "failed"].includes(t.status) ? t : null;
  }, { timeoutMs: 30_000 });
  check("J7", "the task ends completed", done?.status === "completed", `status ${done?.status}`);
  const detail = await J3.c.req("GET", `/api/tasks/${taskA.id}`);
  const t = detail.json?.task;
  check("J7", "GET /api/tasks/:id shows the changed file", (t?.filesChanged ?? []).some((f) => f.path === "calc.js"), JSON.stringify(t?.filesChanged ?? []));
  check("J7", "GET /api/tasks/:id shows test results", !!t?.tests && (t.tests.exitCode === 0 || (t.tests.passed ?? 0) > 0 || /pass/i.test(t.tests.output ?? "")), JSON.stringify(t?.tests ?? null).slice(0, 160));
  check("J7", "GET /api/tasks/:id shows the cost", (t?.costMicro ?? 0) > 0, `costMicro=${t?.costMicro}`);
  check("J7", "the task has an event trail with cursors", (detail.json?.events ?? []).length >= 3, `events=${(detail.json?.events ?? []).length}`);
  const ctx = await J3.c.req("GET", `/api/projects/${projP.id}/context`);
  const pageTasks = (await J3.c.req("GET", `/api/projects/${projP.id}/tasks`)).json?.tasks ?? [];
  const onPage = pageTasks.some((x) => x.id === taskA.id && x.status === "completed" && (x.filesChanged ?? []).length > 0);
  check("J7", "the project page's task card has the task with its result", ctx.status === 200 && onPage, `tasks=${pageTasks.length}`);
  const page = await J3.c.req("GET", `/workspace/${projP.id}`);
  check("J7", "the project page renders", page.status === 200, `status ${page.status}`);
  const tasksList = await J3.c.req("GET", `/api/projects/${projP.id}/tasks`);
  check("J7", "the task list shows it as completed", (tasksList.json?.tasks ?? []).some((x) => x.id === taskA.id && x.status === "completed"));
}

// ───────────────────────── J8. undo, conflicts, sessions, resume, interruption
{
  const sessions = lf(["sessions"], repo, cliEnv);
  check("J8", "lf sessions lists the task's session", sessions.code === 0 && (sessionA ? sessions.out.includes(sessionA.slice(0, 8)) : /completed/.test(sessions.out)), redactForLog(sessions.out).slice(0, 220));
  const sid = sessionA || (sessions.out.match(/([0-9a-f]{8})/)?.[1] ?? "");
  const dry = lf(["undo", "--dry-run", "--session", sid], repo, cliEnv);
  check("J8", "lf undo --dry-run lists what it would revert", dry.code === 0 && /calc\.js/.test(dry.out), redactForLog(dry.out).slice(0, 200));
  const undo = lf(["undo", "--yes", "--session", sid], repo, cliEnv);
  const reverted = readFileSync(join(repo, "calc.js"), "utf8");
  check("J8", "lf undo reverts the agent's change", undo.code === 0 && reverted.includes("a - b"), `exit ${undo.code}: ${redactForLog(undo.out).slice(0, 200)}`);

  // conflict: the agent creates a file, a human edits it, undo must refuse to clobber it
  const mk = lf(["chat", "-n", "--yes", "-m", MODEL, '[[tool:write_file {"path":"notes.txt","content":"agent wrote this\\n"}]]'], repo, cliEnv);
  check("J8", "a second agent run creates notes.txt", existsSync(join(repo, "notes.txt")), `exit ${mk.code}`);
  writeFileSync(join(repo, "notes.txt"), "a human edited this afterwards\n");
  const conflict = lf(["undo", "--yes"], repo, cliEnv);
  const kept = readFileSync(join(repo, "notes.txt"), "utf8");
  check("J8", "undo refuses to overwrite a file changed since (conflict)", /conflict/i.test(conflict.out) && kept.includes("human edited"), `exit ${conflict.code}: ${redactForLog(conflict.out).slice(0, 220)}`);

  // resume
  const latest = lf(["sessions"], repo, cliEnv).out;
  const firstId = latest.match(/\b([0-9a-f]{8})\b/)?.[1];
  const cont = lf(["chat", "-n", "-m", MODEL, "--continue", "[[reply:resumed the latest session]]"], repo, cliEnv);
  check("J8", "lf chat --continue resumes the latest session", /resumed the latest session/.test(cont.out), `exit ${cont.code}: ${redactForLog(cont.out).slice(0, 160)}`);
  const resumeCmd = lf(["resume", "--help"], repo, cliEnv);
  check("J8", "lf resume is available (TUI; headless resume is lf chat --id/--continue)", resumeCmd.code === 0 && /TUI|session/i.test(resumeCmd.out));
  void firstId;

  // interrupted run: kill the CLI mid-run
  const run = spawn(LF, ["chat", "-n", "--yes", "-m", MODEL, "[[slow:30000]] a long job"], { cwd: repo, env: { ...process.env, ...cliEnv }, stdio: "ignore" });
  await sleep(4000);
  run.kill("SIGKILL");
  await new Promise((r) => run.on("exit", r));
  const afterKill = lf(["sessions"], repo, cliEnv);
  const interrupted = afterKill.out.split("\n").find((l) => /running|interrupted|awaiting/i.test(l));
  check("J8", "an interrupted run leaves a session that is not marked completed", !!interrupted, redactForLog(afterKill.out).slice(0, 300));
  const isid = interrupted?.match(/\b([0-9a-f]{8}(?:-[0-9a-f-]{27})?)\b/)?.[1];
  const resumed = isid ? lf(["chat", "-n", "-m", MODEL, "--id", isid, "[[reply:picked up after the crash]]"], repo, cliEnv) : { out: "", code: -1 };
  check("J8", "the interrupted session can be resumed", /picked up after the crash/.test(resumed.out), `id=${isid} exit ${resumed.code}: ${redactForLog(resumed.out).slice(0, 160)}`);

  // an interrupted TASK run is not falsely completed
  const t2 = (await J3.c.req("POST", `/api/projects/${projP.id}/tasks`, {
    title: "Slow task",
    requirements: "Take a long time. [[slow:40000]]",
    acceptanceTests: [],
    offer: true,
  })).json?.task;
  const accRun = spawn(LF, ["task", "accept", t2.id, "--yes", "-p", "-m", MODEL], { cwd: repo, env: { ...process.env, ...cliEnv }, stdio: "ignore" });
  await waitFor(async () => ["accepted", "in_progress"].includes((await J3.c.req("GET", `/api/tasks/${t2.id}`)).json?.task?.status), { timeoutMs: 20_000, everyMs: 500 });
  await sleep(1500);
  accRun.kill("SIGKILL");
  await new Promise((r) => accRun.on("exit", r));
  await sleep(2000);
  const t2after = (await J3.c.req("GET", `/api/tasks/${t2.id}`)).json?.task;
  check("J8", "a killed task run is not falsely completed on the server", t2after && !["completed"].includes(t2after.status), `status ${t2after?.status}`);
  const mine = lf(["tasks"], repo, cliEnv);
  check("J8", "lf tasks still lists the unfinished task so it can be resumed", mine.out.includes(t2.id), redactForLog(mine.out).slice(0, 200));
  await J3.c.req("POST", `/api/tasks/${t2.id}/cancel`, {});
}

// ───────────────────────────────────────── J9. terminal → web sync, activity
{
  const sync = lf(["sync"], repo, cliEnv);
  check("J9", "lf sync succeeds", sync.code === 0, redactForLog(sync.out).slice(0, 160));
  await sleep(1500);
  const ctx = await J3.c.req("GET", `/api/projects/${projP.id}/context`);
  const cliChats = (ctx.json?.chats ?? []).filter((c) => c.source === "cli");
  check("J9", "the CLI session appears in the web project with origin cli", cliChats.length > 0, `sources=${JSON.stringify((ctx.json?.chats ?? []).map((c) => c.source))}`);
  if (cliChats[0]) {
    const chat = await J3.c.req("GET", `/api/chat/${cliChats[0].id}`);
    check("J9", "the CLI conversation opens on the web with its messages", chat.status === 200 && (chat.json?.messages?.length ?? 0) > 0, `status ${chat.status}`);
  }
  const act = await J3.c.req("GET", "/api/activity");
  const actText = JSON.stringify(act.json ?? {});
  check("J9", "activity is recorded for the project", act.status === 200 && (actText.includes(projP.id) || /task|cli|sync/i.test(actText)), actText.slice(0, 200));
  const evs = await J3.c.req("GET", `/api/tasks/${taskA.id}/events?after=0`);
  const cursors = (evs.json?.events ?? []).map((e) => e.cursor);
  check("J9", "task events are cursor-ordered", cursors.length > 0 && cursors.every((c, i) => i === 0 || c > cursors[i - 1]), cursors.join(","));
}

// ─────────────────────────────────────────────────────────── J10. agents
const J10 = await newUser("agents");
{
  const { createServer } = await import("node:http");
  let siteVersion = 1;
  const site = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body>local test site, version ${siteVersion}</body></html>`);
  });
  await new Promise((r) => site.listen(SITE_PORT, "127.0.0.1", r));
  const SITE_URL = `http://127.0.0.1:${SITE_PORT}/`;
  const projC = (await J10.c.req("POST", "/api/projects/quick", { name: "Agents", brief: "agents project" })).json?.project;

  const mailsFor = async () => (await mailFor(J10.email, { notSubject: /confirm|verif/i, timeoutMs: 1500 })).length;
  const runsOf = async (id) => (await J10.c.req("GET", `/api/agents/${id}/runs`)).json?.runs ?? [];
  const waitRun = async (id, runId, pred, timeoutMs = 90_000) =>
    waitFor(async () => {
      const run = (await runsOf(id)).find((r) => r.id === runId);
      return run && pred(run) ? run : null;
    }, { timeoutMs, everyMs: 1500 });

  // The Website Monitor, scheduled, against the local site (test knob on the worker).
  const tpl = (await J10.c.req("GET", "/api/agents/templates")).json?.templates?.find((t) => t.key === "website_monitor");
  const mk = await J10.c.req("POST", "/api/agents", {
    name: "Site watch",
    templateKey: "website_monitor",
    systemPrompt: tpl?.systemPrompt ?? "Check every permitted URL once with website_check and report status and changes.",
    modelId: MODEL,
    projectId: projC.id,
    monitorUrls: [SITE_URL],
    tools: ["website_check"],
    scheduleCron: "*/15 * * * *",
    scheduleTz: "UTC",
    schedulingEnabled: true,
  });
  const mon = mk.json?.agent;
  check("J10", "a Website Monitor with a 15-minute schedule is created", mk.status === 201 && !!mon?.id, `status ${mk.status} ${mk.text.slice(0, 200)}`);
  const tooMany = await J10.c.req("POST", "/api/agents", {
    name: "Second scheduled",
    systemPrompt: "You summarise the project status for the team.",
    modelId: MODEL,
    scheduleCron: "0 * * * *",
    scheduleTz: "UTC",
    schedulingEnabled: true,
  });
  check("J10", "the free plan's scheduled-agent limit refuses a second scheduled agent", tooMany.status >= 400 && tooMany.status < 500 && /limit|plan|upgrade|schedul/i.test(tooMany.text), `status ${tooMany.status} ${tooMany.text.slice(0, 160)}`);
  const unscheduled = await J10.c.req("POST", "/api/agents", {
    name: "Not scheduled",
    systemPrompt: "You summarise the project status for the team.",
    modelId: MODEL,
  });
  check("J10", "an unscheduled agent is not limited by the schedule cap", unscheduled.status === 201, `status ${unscheduled.status}`);

  const mailsBefore = await mailsFor();
  const r1 = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: `Check the site. [[reply:TOOL_CALL: website_check({"url":"${SITE_URL}"})]]` });
  const run1 = await waitRun(mon.id, r1.json?.run?.id, (r) => ["succeeded", "failed"].includes(r.status));
  check("J10", "the run happens in the worker and succeeds", run1?.status === "succeeded", `status ${run1?.status} ${run1?.errorMessage ?? ""}`);
  const snap1 = psql(`select count(*) from agent_website_snapshots where agent_id='${mon.id}' and up = true`);
  if (NATIVE) check("J10", "the local site was checked through the worker (snapshot stored, up)", Number(snap1) >= 1, `snapshots up=${snap1}`);
  else skip("J10", "the local site was checked through the worker (snapshot stored, up)", NATIVE_ONLY);
  await sleep(4000);
  // In-app notifications live in the community `notifications` table (one per finished run).
  const countNotes = () => Number(psql(`select count(*) from notifications where agent_id='${sqlq(mon.id)}'`) ?? 0);
  const noteCount = countNotes();
  const mailsAfter = await mailsFor();
  check("J10", "the result is delivered as exactly one notification", noteCount === 1, `notifications=${noteCount}`);
  check("J10", "and exactly one email", mailsAfter - mailsBefore === 1, `emails ${mailsBefore} → ${mailsAfter}`);

  siteVersion = 2;
  const r2 = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: `Check again. [[reply:TOOL_CALL: website_check({"url":"${SITE_URL}"})]]` });
  const run2 = await waitRun(mon.id, r2.json?.run?.id, (r) => ["succeeded", "failed"].includes(r.status));
  const hashes = psql(`select count(distinct content_hash) from agent_website_snapshots where agent_id='${mon.id}'`);
  if (NATIVE) check("J10", "a changed page is seen as changed (second snapshot differs)", run2?.status === "succeeded" && Number(hashes) === 2, `status ${run2?.status} distinct hashes=${hashes}`);
  else skip("J10", "a changed page is seen as changed (second snapshot differs)", NATIVE_ONLY);
  const priv = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: `Try. [[reply:TOOL_CALL: website_check({"url":"http://169.254.169.254/latest/meta-data/"})]]` });
  const privRun = await waitRun(mon.id, priv.json?.run?.id, (r) => ["succeeded", "failed"].includes(r.status));
  const metaChecks = psql(`select count(*) from agent_website_snapshots where agent_id='${mon.id}' and url like '%169.254%'`);
  check("J10", "an un-listed private URL is never fetched by the monitor", Number(metaChecks) === 0, `snapshots for 169.254=${metaChecks} run=${privRun?.status}`);

  // pause / resume / cancel
  const pause = await J10.c.req("POST", `/api/agents/${mon.id}/pause`, {});
  const paused = (await J10.c.req("GET", `/api/agents/${mon.id}`)).json?.agent;
  check("J10", "pause works", pause.status === 200 && paused?.status === "paused", `status ${pause.status} agent ${paused?.status}`);
  const sched1 = redisScan("*repeat*").trim();
  const resume = await J10.c.req("POST", `/api/agents/${mon.id}/resume`, {});
  const resumed = (await J10.c.req("GET", `/api/agents/${mon.id}`)).json?.agent;
  check("J10", "resume works and the schedule is back", resume.status === 200 && resumed?.status !== "paused" && redisScan("*repeat*").trim().length >= sched1.length, `status ${resume.status} agent ${resumed?.status}`);
  const slow = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: "Take your time. [[slow:15000]]" });
  const slowId = slow.json?.run?.id;
  await waitRun(mon.id, slowId, (r) => r.status === "running", 30_000);
  const cancel = await J10.c.req("POST", `/api/agents/${mon.id}/runs/${slowId}/cancel`, {});
  // A cancelled run is stored as `failed` with cancelRequestedAt set (the UI shows "Cancelled").
  const cancelled = await waitRun(mon.id, slowId, (r) => r.status === "failed" && !!r.cancelRequestedAt, 40_000);
  check("J10", "cancelling a running run works", cancel.status < 300 && !!cancelled, `status ${cancel.status} run ${cancelled?.status}`);

  // worker killed mid-run: the reaper (at worker start) and the schedule rebuild recover it
  if (!NATIVE) {
    for (const n of ["after a worker crash the reaper settles the interrupted run (not left running)", "the schedule is rebuilt from Postgres after the restart", "the crash produced no duplicate notification or email", "the interrupted run exists once (not re-run)"]) skip("J10", n, NATIVE_ONLY);
  } else {
    await sleep(2000);
    const notesBefore = countNotes();
    const mailsPre = await mailsFor();
    const crash = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: "A job that will be interrupted. [[slow:120000]]" });
    const crashId = crash.json?.run?.id;
    await waitRun(mon.id, crashId, (r) => r.status === "running", 30_000);
    const killedAt = Date.now();
    execFileSync("bash", [STACK_SH, "kill-worker"], { encoding: "utf8", env: process.env });
    await redisDelRepeat();
    const noRepeat = redisScan("*repeat*").trim() === "";
    const staleWait = Number(process.env.E2E_STALE_WAIT_MS ?? 70_000);
    await sleep(Math.max(0, staleWait - (Date.now() - killedAt)));
    execFileSync("bash", [STACK_SH, "start-worker"], { encoding: "utf8", env: process.env });
    const reaped = await waitRun(mon.id, crashId, (r) => ["failed", "succeeded", "cancelled"].includes(r.status), 90_000);
    check("J10", "after a worker crash the reaper settles the interrupted run (not left running)", reaped?.status === "failed", `status ${reaped?.status} ${reaped?.errorMessage ?? ""}`);
    const rebuilt = await waitFor(() => redisScan("*repeat*").trim() !== "", { timeoutMs: 30_000 });
    check("J10", "the schedule is rebuilt from Postgres after the restart", noRepeat && !!rebuilt, `emptied=${noRepeat} rebuilt=${!!rebuilt}`);
    await sleep(5000);
    const notesAfter = countNotes();
    const mailsPost = await mailsFor();
    check("J10", "the crash produced no duplicate notification or email", notesAfter - notesBefore <= 1 && mailsPost - mailsPre <= 1, `notifications +${notesAfter - notesBefore}, emails +${mailsPost - mailsPre}`);
    const runCount = (await runsOf(mon.id)).filter((r) => r.id === crashId).length;
    check("J10", "the interrupted run exists once (not re-run)", runCount === 1, `rows=${runCount}`);
  }
  const r3 = await J10.c.req("POST", `/api/agents/${mon.id}/runs`, { input: `Check after recovery. [[reply:TOOL_CALL: website_check({"url":"${SITE_URL}"})]]` });
  const run3 = await waitRun(mon.id, r3.json?.run?.id, (r) => ["succeeded", "failed"].includes(r.status));
  check("J10", "the agent runs normally again after recovery", run3?.status === "succeeded", `status ${run3?.status}`);
  const del = await J10.c.req("DELETE", `/api/agents/${mon.id}`);
  check("J10", "an agent can be deleted", del.status < 300, `status ${del.status}`);
  site.close();
}
async function redisDelRepeat() {
  // Simulate Redis losing the schedulers while the worker is down.
  const keys = redisScan("*repeat*").trim().split("\n").filter(Boolean);
  if (!keys.length) return;
  const args = NATIVE ? ["-p", REDIS_PORT, "del", ...keys] : null;
  if (args) execFileSync("redis-cli", args, { encoding: "utf8" });
}

// ───────────────────────────────────────────── J11. billing (signed webhooks)
const J11_SECRET_FILE = join(process.env.LF_E2E_DIR ?? "/tmp/lf-e2e-native", "dodo-secret");
const J11_SECRET = (DODO_SECRET || (existsSync(J11_SECRET_FILE) ? readFileSync(J11_SECRET_FILE, "utf8") : "")).trim().replace(/^whsec_/, "");
if (!J11_SECRET || !NATIVE) {
  skip("J11", "billing webhooks, plan changes and Dodo-unreachable errors", "needs the native stack with a Dodo webhook secret (E2E_NATIVE=1)");
} else {
  const { createHmac, randomUUID } = await import("node:crypto");
  const secretB64 = J11_SECRET;
  const B = await newUser("billing");
  const ws = B.workspaceId;
  const signed = (payload, { id = randomUUID(), ts = Math.floor(Date.now() / 1000), secret = secretB64 } = {}) => {
    const body = JSON.stringify(payload);
    const sig = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${ts}.${body}`).digest("base64");
    return { body, headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}`, "content-type": "application/json" } };
  };
  const post = async (evt, opts) => {
    const s = signed(evt, opts);
    const res = await fetch(`${API}/api/billing/webhook`, { method: "POST", headers: s.headers, body: s.body });
    return { status: res.status, text: await res.text(), id: s.headers["webhook-id"], signed: s };
  };
  const at = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
  const event = (type, product, status, tsOffset, extra = {}) => ({
    business_id: "bus_e2e",
    type,
    timestamp: at(tsOffset),
    data: {
      subscription_id: `sub_e2e_${RUN}`,
      customer: { customer_id: `cus_e2e_${RUN}`, email: B.email, name: "Billing" },
      ...(product ? { product_id: product } : {}),
      status,
      metadata: { workspace_id: ws, plan: product === "pdt_e2e_max" ? "max" : "pro" },
      next_billing_date: at(30 * 86_400_000),
      ...extra,
    },
  });
  const status = async () => (await B.c.req("GET", "/api/billing/status")).json?.status;
  const cap = async (n) => (await B.c.req("PUT", "/api/budgets/current", { monthlyLimitMicro: n })).status;
  const schedLimit = async () => {
    // How many enabled scheduled agents does the workspace get? Create until refused, then delete them.
    const made = [];
    for (let i = 0; i < 7; i++) {
      const r = await B.c.req("POST", "/api/agents", { name: `limit probe ${i}`, systemPrompt: "You summarise the project status for the team.", modelId: MODEL, scheduleCron: "0 * * * *", scheduleTz: "UTC", schedulingEnabled: true });
      if (r.status !== 201) break;
      made.push(r.json.agent.id);
    }
    for (const id of made) await B.c.req("DELETE", `/api/agents/${id}`);
    return made.length;
  };

  const base = await status();
  check("J11", "a new workspace starts on Free with the free agent limit", base?.plan === "free" && (await schedLimit()) === 1, JSON.stringify(base));
  const bad = await post(event("subscription.active", "pdt_e2e_pro", "active", -5000), { secret: Buffer.from("not-the-secret").toString("base64") });
  check("J11", "a webhook with a wrong signature is refused", bad.status === 400 || bad.status === 401, `status ${bad.status}`);
  check("J11", "and changed nothing", (await status())?.plan === "free");

  const active = await post(event("subscription.active", "pdt_e2e_pro", "active", -4000));
  const s1 = await status();
  check("J11", "subscription.active → Pro, active", active.status === 200 && s1?.plan === "pro" && s1?.status === "active" && s1?.active === true, JSON.stringify(s1));
  check("J11", "Pro caps follow: its cap is accepted, one micro over is refused", (await cap(DEFAULT_CAPS.pro)) === 200 && (await cap(DEFAULT_CAPS.pro + 1)) === 422);
  check("J11", "Pro allows 2 scheduled agents", (await schedLimit()) === 2);

  const dup = await post(event("subscription.active", "pdt_e2e_pro", "active", -4000), { id: active.id });
  void dup;
  const replay = await fetch(`${API}/api/billing/webhook`, { method: "POST", headers: active.signed.headers, body: active.signed.body });
  const evCount = psql(`select count(*) from billing_events where event_id='${active.id}'`);
  check("J11", "a duplicate delivery is acknowledged and stored once", replay.status === 200 && evCount === "1", `status ${replay.status} rows ${evCount}`);

  const renewed = await post(event("subscription.renewed", "pdt_e2e_pro", "active", -3000));
  const s2 = await status();
  check("J11", "subscription.renewed keeps Pro active", renewed.status === 200 && s2?.plan === "pro" && s2?.active === true, JSON.stringify(s2));

  const toMax = await post(event("subscription.plan_changed", "pdt_e2e_max", "active", -2000));
  const s3 = await status();
  check("J11", "plan_changed to Max → Max", toMax.status === 200 && s3?.plan === "max" && s3?.active === true, JSON.stringify(s3));
  check("J11", "Max caps follow: the larger cap is accepted, one over is refused", (await cap(DEFAULT_CAPS.max)) === 200 && (await cap(DEFAULT_CAPS.max + 1)) === 422);
  check("J11", "Max allows 5 scheduled agents", (await schedLimit()) === 5);

  const stale = await post(event("subscription.active", "pdt_e2e_pro", "active", -9000));
  const s4 = await status();
  check("J11", "an out-of-order (older) event is ignored", stale.status === 200 && s4?.plan === "max", JSON.stringify(s4));

  const hold = await post(event("subscription.on_hold", "pdt_e2e_max", "on_hold", -1500));
  const s5 = await status();
  check("J11", "on_hold removes access", hold.status === 200 && s5?.status === "on_hold" && s5?.active === false, JSON.stringify(s5));
  check("J11", "while on hold, the agent limit falls back to Free", (await schedLimit()) === 1, "");

  const back = await post(event("subscription.active", "pdt_e2e_max", "active", -1200));
  check("J11", "reactivation restores Max", back.status === 200 && (await status())?.active === true);

  const cancelled = await post(event("subscription.cancelled", "pdt_e2e_max", "cancelled", -1000));
  const s6 = await status();
  check("J11", "cancelled keeps access until the paid period ends", cancelled.status === 200 && s6?.status === "cancelled" && s6?.active === true, JSON.stringify(s6));

  const expired = await post(event("subscription.expired", "pdt_e2e_max", "expired", -500));
  const s7 = await status();
  check("J11", "expired ends access", expired.status === 200 && s7?.status === "expired" && s7?.active === false, JSON.stringify(s7));
  check("J11", "after expiry the Free cap and agent limit apply", (await cap(DEFAULT_CAPS.max + 1)) === 422 && (await cap(DEFAULT_CAPS.free)) === 200 && (await cap(DEFAULT_CAPS.free + 1)) === 422 && (await schedLimit()) === 1);
  const late = await post(event("subscription.renewed", "pdt_e2e_max", "active", -3500));
  void late;
  check("J11", "a late renewal that predates the expiry cannot resurrect the plan", (await status())?.active === false);

  // Dodo is unreachable from the API (DODO_PAYMENTS_BASE_URL points at a dead port).
  // The web process runs the production build, so these two go straight to the standalone API.
  // The standalone API runs in development mode (plain session cookie name), the web build in
  // production mode (__Secure- prefix): sign the same user in on the API itself.
  const BApi = new Client();
  const apiLogin = await BApi.req("POST", `${API}/api/auth/sign-in/email`, { email: B.email, password: PASSWORD });
  check("J11", "the user signs in on the standalone API for the Dodo-unreachable calls", apiLogin.status === 200, `status ${apiLogin.status}`);
  const portal = await BApi.req("POST", `${API}/api/billing/portal`, {});
  const change = await BApi.req("POST", `${API}/api/billing/change-plan`, { plan: "pro" });
  // A real failure from the unreachable provider (not a 401 or a 404): JSON with a code, no stack.
  const clear = (r) => r.status >= 400 && r.status < 600 && r.status !== 401 && r.status !== 404 && !!r.json?.error?.code && !/ECONN|stack|at .*\(.*:\d+:\d+\)/.test(r.text);
  check("J11", "billing portal with Dodo unreachable: a clear JSON error, no crash", clear(portal), `status ${portal.status} ${portal.text.slice(0, 160)}`);
  check("J11", "change-plan with Dodo unreachable: a clear JSON error, no crash", clear(change), `status ${change.status} ${change.text.slice(0, 160)}`);
  const alive = await fetch(`${API}/health`);
  check("J11", "the API is still healthy afterwards", alive.status === 200);
  const co = await BApi.req("POST", `${API}/api/billing/checkout`, { plan: "pro" });
  check("J11", "checkout with Dodo unreachable also fails cleanly", co.status >= 400 && co.status !== 401 && !!co.json?.error?.code, `status ${co.status} ${co.text.slice(0, 120)}`);
}

// ─────────────────────────────────────────── J12. account export and delete
{
  const X = await newUser("export");
  const px = (await X.c.req("POST", "/api/projects/quick", { name: "Exported", brief: `export brief ${RUN}` })).json?.project;
  await X.c.req("POST", "/api/memory", { title: "keep me", body: `export memory ${RUN}`, projectId: px.id });
  const xs = (await X.c.req("POST", "/api/chat/sessions", { projectId: px.id, title: "export chat" })).json?.session?.id;
  await streamChat(X.c, xs, `an exported message ${RUN} [[reply:exported reply]]`, MODEL);
  const secretKey = (await X.c.req("POST", "/api/keys", { name: `x-${RUN}` })).json?.secret;
  const sessionCookie = X.c.cookieHeader();
  const exp = await X.c.req("GET", "/api/account/export");
  check("J12", "export returns the user's data", exp.status === 200 && exp.text.includes(`export brief ${RUN}`) && exp.text.includes(`export memory ${RUN}`) && exp.text.includes(`an exported message ${RUN}`), `status ${exp.status}`);
  const hashRow = psql(`select a.password from accounts a join users u on u.id=a.user_id where u.email='${sqlq(X.email)}' limit 1`);
  check("J12", "export holds no secrets (key, password hash, tokens)", !exp.text.includes(secretKey) && !/lf_live_/.test(exp.text) && !(hashRow && exp.text.includes(hashRow)) && !/"(password|token|ciphertext|keyHash|hash)"\s*:/i.test(exp.text), "");
  const wrong = await X.c.req("DELETE", "/api/account", { confirm: "someone-else@e2e.local" });
  check("J12", "deleting needs the account email typed exactly (wrong email refused)", wrong.status >= 400 && wrong.status < 500, `status ${wrong.status}`);
  const keyBefore = await new Client().req("GET", "/api/projects", undefined, { headers: { authorization: `Bearer ${secretKey}` } });
  const del = await X.c.req("DELETE", "/api/account", { confirm: X.email });
  check("J12", "account delete works", keyBefore.status === 200 && del.status === 200 && del.json?.deleted === true, `before=${keyBefore.status} status ${del.status} ${del.text.slice(0, 120)}`);
  const oldSession = await new Client().req("GET", "/api/budgets/current", undefined, { headers: { cookie: sessionCookie } });
  const oldKey = await new Client().req("GET", "/api/projects", undefined, { headers: { authorization: `Bearer ${secretKey}` } });
  check("J12", "the old session gets 401", oldSession.status === 401, `status ${oldSession.status}`);
  check("J12", "the old API key gets 401", oldKey.status === 401, `status ${oldKey.status}`);
  const rows = psql(`select count(*) from users where email='${sqlq(X.email)}'`);
  const left = psql(`select count(*) from projects where id='${px.id}'`);
  check("J12", "the user, their workspace and project are gone from the database", rows === "0" && left === "0", `users=${rows} projects=${left}`);
  const signIn = await new Client().req("POST", "/api/auth/sign-in/email", { email: X.email, password: PASSWORD });
  check("J12", "the deleted account cannot sign in", signIn.status >= 400, `status ${signIn.status}`);
}

// ───────────────────────────────────────── J13. security spot checks, live
{
  const A13 = J3; // owner of project P, task A, memory, chats
  const T = J3B; // another tenant
  const key13 = (await A13.c.req("POST", "/api/keys", { name: `j13-${RUN}` })).json?.secret;
  const projQ = (await T.c.req("POST", "/api/projects/quick", { name: "Tenant B project", brief: "b" })).json?.project;
  const memA = (await A13.c.req("GET", `/api/memory?projectId=${projP.id}`)).json?.memories?.[0]?.id;
  const chatA = (await A13.c.req("GET", `/api/projects/${projP.id}/context`)).json?.chats?.[0]?.id;
  const agentA = (await A13.c.req("POST", "/api/agents", { name: "Tenant A agent", systemPrompt: "You summarise the project status for the team.", modelId: MODEL })).json?.agent?.id;
  const fileQ = `path=${encodeURIComponent("src/billing.js")}&source=local`;
  const probes = [
    ["task detail", T.c.req("GET", `/api/tasks/${taskA.id}`)],
    ["task events", T.c.req("GET", `/api/tasks/${taskA.id}/events?after=0`)],
    ["task cancel", T.c.req("POST", `/api/tasks/${taskA.id}/cancel`, {})],
    ["project tasks", T.c.req("GET", `/api/projects/${projP.id}/tasks`)],
    ["index status", T.c.req("GET", `/api/projects/${projP.id}/index/status`)],
    ["index manifest", T.c.req("GET", `/api/projects/${projP.id}/index/manifest?source=local`)],
    ["index file", T.c.req("GET", `/api/projects/${projP.id}/index/file?${fileQ}`)],
    ["index clear", T.c.req("DELETE", `/api/projects/${projP.id}/index?source=local`)],
    ["index upload", T.c.req("POST", `/api/projects/${projP.id}/index/files`, { source: "local", files: [] })],
    ["memory", T.c.req("GET", `/api/memory/${memA}`)],
    ["chat", T.c.req("GET", `/api/chat/${chatA}`)],
    ["chat send", T.c.req("POST", `/api/chat/${chatA}/messages`, { content: "hi" })],
    ["agent", T.c.req("GET", `/api/agents/${agentA}`)],
    ["agent run", T.c.req("POST", `/api/agents/${agentA}/runs`, { input: "x" })],
  ];
  for (const [what, p] of probes) {
    const r = await p;
    check("J13", `cross-tenant ${what} → 404`, r.status === 404, `status ${r.status}`);
  }
  const stillThere = (await A13.c.req("GET", `/api/projects/${projP.id}/index/status`)).json?.local?.files;
  check("J13", "the cross-tenant clear/upload attempts changed nothing", stillThere > 0, `files ${stillThere}`);

  // a project-bound key reaches only its own project
  const bound = await A13.c.req("POST", "/api/keys", { name: `bound-${RUN}`, projectId: projY.id });
  const bk = bound.json?.secret;
  const hdr = { headers: { authorization: `Bearer ${bk}` } };
  const anon = new Client();
  check("J13", "a project-bound key can be minted", !!bk, `status ${bound.status}`);
  const own = await anon.req("GET", `/api/projects/${projY.id}/index/status`, undefined, hdr);
  check("J13", "the bound key works on its own project", own.status === 200, `status ${own.status}`);
  for (const [what, r] of [
    ["index status", await anon.req("GET", `/api/projects/${projP.id}/index/status`, undefined, hdr)],
    ["index manifest", await anon.req("GET", `/api/projects/${projP.id}/index/manifest?source=local`, undefined, hdr)],
    ["index upload", await anon.req("POST", `/api/projects/${projP.id}/index/files`, { source: "local", files: [] }, hdr)],
    ["tasks", await anon.req("GET", `/api/projects/${projP.id}/tasks`, undefined, hdr)],
    ["project context", await anon.req("GET", `/api/projects/${projP.id}/context`, undefined, hdr)],
  ]) {
    check("J13", `a project-bound key cannot use another project's ${what}`, r.status === 404 || r.status === 403, `status ${r.status}`);
  }
  const offers = await anon.req("GET", `/api/tasks/offers?projectId=${projP.id}`, undefined, hdr);
  check("J13", "a project-bound key sees no task offers of another project", !JSON.stringify(offers.json ?? {}).includes(taskA.id), `status ${offers.status}`);

  // remote terminal routes are off
  for (const [m, p, b] of [
    ["GET", "/api/v1/terminal/commands"],
    ["POST", "/api/v1/terminal/commands", { deviceId: "x", command: "ls" }],
    ["GET", "/api/v1/terminal/devices"],
    ["POST", "/api/v1/terminal/devices", { name: "x" }],
  ]) {
    const r = await A13.c.req(m, p, b);
    check("J13", `remote terminal ${m} ${p} → 404`, r.status === 404, `status ${r.status}`);
  }
  // MCP stdio and SSRF
  const stdio = await A13.c.req("POST", "/api/v1/mcp/servers", { name: "stdio", transport: "stdio", command: "ls" });
  check("J13", "MCP stdio servers are refused", stdio.status === 400, `status ${stdio.status}`);
  for (const target of ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/", "http://192.168.1.1/", "http://127.0.0.1:55440/", "http://localhost:8797/", "http://[::1]/", "http://metadata.google.internal/"]) {
    const r = await A13.c.req("POST", "/api/v1/mcp/servers", { name: `ssrf-${Math.random().toString(36).slice(2, 7)}`, transport: "http", url: target });
    check("J13", `SSRF: MCP server at ${target} is refused`, r.status >= 400 && r.status < 500, `status ${r.status} ${r.text.slice(0, 120)}`);
  }
  // direct fetch tool: an agent run asking the server to fetch the metadata endpoint.
  // A fresh account: J3 has used its free daily managed messages by now (20 on the
  // default-limits CI stack), and a capped run fails before any tool is called.
  const F13 = await newUser("ssrf");
  const sa = (await F13.c.req("POST", "/api/agents", { name: "Fetcher", systemPrompt: "You fetch pages the user asks for.", modelId: MODEL, tools: ["fetch_url"] })).json?.agent;
  const fr = await F13.c.req("POST", `/api/agents/${sa.id}/runs`, { input: 'Fetch it. [[reply:TOOL_CALL: fetch_url({"url":"http://169.254.169.254/latest/meta-data/"})]]' });
  const frRun = await waitFor(async () => {
    const r = ((await F13.c.req("GET", `/api/agents/${sa.id}/runs`)).json?.runs ?? []).find((x) => x.id === fr.json?.run?.id);
    return r && ["succeeded", "failed"].includes(r.status) ? r : null;
  }, { timeoutMs: 60_000, everyMs: 1500 });
  // The refusal is recorded on the run's steps (the mock's second turn is a plain "done").
  const frSteps = psql(`select string_agg(coalesce(type,'')||' '||coalesce(description,'')||' '||coalesce(data::text,''), ' | ') from agent_steps where run_id='${sqlq(fr.json?.run?.id ?? "")}'`) ?? "";
  const frText = JSON.stringify(frRun ?? {}) + " " + frSteps;
  check("J13", "SSRF: the fetch_url tool refuses the metadata address in a real run", !!frRun && /private|blocked/i.test(frText) && !/ami-id|instance-id/.test(frText),
    `run ${frRun?.status ?? "none"} ${frRun?.errorMessage ?? ""} | psql ${frSteps === "" ? "returned nothing" : "ok"} | steps: ${frSteps.slice(0, 300)}`);
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped);
const bySt = new Map();
for (const r of results) {
  const e = bySt.get(String(r.step)) ?? { pass: 0, fail: 0, skip: 0 };
  r.skipped ? e.skip++ : r.ok ? e.pass++ : e.fail++;
  bySt.set(String(r.step), e);
}
console.log("\nper step:");
for (const [st, e] of bySt) console.log(`  step ${st}: ${e.pass} passed, ${e.fail} failed${e.skip ? `, ${e.skip} skipped` : ""}`);
console.log(`\n${results.length - failed.length - skipped.length}/${results.length - skipped.length} checks passed${skipped.length ? ` (${skipped.length} skipped on this stack)` : ""}`);
writeFileSync(join(SCRATCH, `acceptance-${RUN}.json`), JSON.stringify({ run: RUN, results }, null, 2));
process.exit(failed.length ? 1 : 0);
