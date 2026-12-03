// V1 acceptance scenario (docs/V1-PLAN.md §5) against the local E2E stack.
//
//   docker compose -f infra/compose.local-e2e.yml down -v   # needs a fresh stack (admin sign-up)
//   docker compose -f infra/compose.local-e2e.yml up -d --wait
//   node tools/e2e/acceptance.mjs <lf binary for this OS> <scratch dir> <lf linux/amd64 binary>
//
// Run from the repo root. Uses Mailpit for verification links, mock-llm as the
// provider (admin adds it over https with the E2E CA), the real `lf` binary for
// the CLI steps, and a throwaway alpine container for `lf login`/`lf logout`
// (so the host's OS keyring is never touched). Exits 1 on any failed check.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const MAIL = process.env.E2E_MAILPIT_URL ?? "http://localhost:8025";
const LF = process.argv[2];
const SCRATCH = process.argv[3];
const LF_LINUX = process.argv[4];
if (!LF || !SCRATCH || !LF_LINUX) {
  console.error("usage: node tools/e2e/acceptance.mjs <lf> <scratch-dir> <lf-linux>");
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

function lf(args, cwd, env) {
  const r = spawnSync(LF, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
    input: "",
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function docker(args) {
  return execFileSync("docker", [...COMPOSE, ...args], { encoding: "utf8" });
}

// ───────────────────────────────────────────────────────────────── 1. admin
const adminEmail = "admin@e2e.local";
const admin = await signUpAndVerify(adminEmail, "E2E Admin");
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
  baseUrl: "https://mock-llm:4443/v1",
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
docker(["restart", "worker"]);
await sleep(15_000);
const runsAfter = (await user.c.req("GET", `/api/agents/${agentId}/runs`)).json?.runs ?? [];
check(7, "worker restart does not re-run it (exactly once)", runsAfter.length === 1 && runsAfter[0].status === "succeeded", `runs=${runsAfter.length}`);
const schedulers = execFileSync(
  "docker",
  [...COMPOSE, "exec", "-T", "redis", "redis-cli", "--scan", "--pattern", "*repeat*"],
  { encoding: "utf8" },
);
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
// lf login stores a key; lf logout revokes it. Run the Linux build in a
// container so the test never touches this machine's OS keyring (there is
// none in the container, so lf falls back to its config file).
const key2 = (await user.c.req("POST", "/api/keys", { name: `e2e-logout-${RUN}` })).json?.secret;
const linuxDir = dirname(LF_LINUX);
const lo = spawnSync(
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
const afterLogout = await user.c.req("GET", "/api/projects", undefined, { headers: { authorization: `Bearer ${key2}` } });
check(9, "lf logout revokes the stored key server-side", afterLogout.status === 401, `exit ${lo.status}; ${(lo.stdout + lo.stderr).trim().split(/\r?\n/).slice(-2).join(" / ")}; status ${afterLogout.status}`);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
writeFileSync(join(SCRATCH, `acceptance-${RUN}.json`), JSON.stringify({ run: RUN, results }, null, 2));
process.exit(failed.length ? 1 : 0);
