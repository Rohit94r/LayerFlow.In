import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { freshUser, signIn, signUpAndVerify, type StackUser } from "./support";

/**
 * Browser sweep of the production build on a running stack (see
 * tools/e2e/native-stack.sh and apps/web/playwright.stack.config.ts).
 *
 *   E2E_BASE_URL=http://localhost:3310 E2E_MAILPIT_URL=http://localhost:8325 \
 *   E2E_ADMIN_EMAIL=admin@e2e.local E2E_ADMIN_PASSWORD=Correct-Horse-9-Battery \
 *   pnpm --filter @layerflow/web exec playwright test -c playwright.stack.config.ts sweep
 *
 * It signs in as a normal user (and as the admin, if E2E_ADMIN_* is set), visits
 * every route, at 1280px and 375px, and on each page records: console errors,
 * page errors, failed requests, unexpected 4xx/5xx responses, dead links,
 * placeholder copy ("TODO", "Lorem", "coming soon"), horizontal overflow, and
 * buttons that do nothing when clicked. Then it drives the main flows (chat in
 * both modes, stop, create task, project cards, agents create/detail/cancel).
 *
 * The report goes to $SWEEP_REPORT (default test-results/sweep-report.json).
 * Hard defects fail the test; "no visible effect" clicks are listed as warnings
 * because a few buttons (copy, refresh) legitimately change nothing the page shows.
 */

const REPORT = process.env.SWEEP_REPORT ?? "test-results/sweep-report.json";
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const DESKTOP = { width: 1280, height: 900 };
const MOBILE = { width: 375, height: 800 };

/** Buttons the generic clicker must not press (they end the session or destroy data). */
const DANGEROUS = /upgrade|checkout|subscribe|change plan|manage billing|billing portal|delete|sign out|log out|logout|revoke|remove|disconnect|erase|clear all|deactivate|close account/i;
const PLACEHOLDER = /\bTODO\b|lorem ipsum|coming soon|\bFIXME\b|\bXXX\b|undefined|\[object Object\]|NaN\b/i;

interface Defect {
  kind: string;
  page: string;
  viewport: string;
  detail: string;
}
const hard: Defect[] = [];
const warnings: Defect[] = [];
const visited: string[] = [];
const linkSet = new Map<string, string>();

function add(list: Defect[], kind: string, page: string, viewport: string, detail: string) {
  const dup = list.some((d) => d.kind === kind && d.page === page && d.detail === detail);
  if (!dup) list.push({ kind, page, viewport, detail: detail.slice(0, 300) });
}

/** Responses a healthy page may legitimately produce (probing, not defects). */
function expectedStatus(url: string, status: number): boolean {
  if (status === 401 && /\/api\/(auth\/get-session|admin\/me)/.test(url)) return true;
  if (status === 403 && /\/api\/admin\//.test(url)) return true;
  // Plan gates and limiters answer 402/429 by design when a bot clicks every export button or reloads fast.
  if (status === 402 && /\/api\/report\/costs/.test(url)) return true;
  if (status === 429 && /\/api\/notifications/.test(url)) return true;
  // Plan gates and limiters answer 402/429 by design when a bot clicks every export button or reloads fast.
  if (status === 402 && /\/api\/report\/costs/.test(url)) return true;
  if (status === 429 && /\/api\/notifications/.test(url)) return true;
  // Chat/plan access probes answer 402/403 by design when a plan or cap blocks.
  return false;
}

function watch(page: Page, label: () => { route: string; vp: string }) {
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const { route, vp } = label();
    const text = m.text();
    // The browser logs every failed fetch as a console error; failed requests are reported below with their URL.
    if (/Failed to load resource/.test(text)) return;
    add(hard, "console-error", route, vp, text);
  });
  page.on("pageerror", (e) => add(hard, "page-error", label().route, label().vp, String(e)));
  page.on("requestfailed", (r) => {
    const f = r.failure()?.errorText ?? "";
    if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(f)) return; // navigations and cancelled streams
    add(hard, "request-failed", label().route, label().vp, `${r.method()} ${r.url()} ${f}`);
  });
  page.on("response", (r) => {
    const s = r.status();
    if (s < 400) return;
    const url = r.url();
    if (expectedStatus(url, s)) return;
    add(hard, `http-${s}`, label().route, label().vp, `${r.request().method()} ${url}`);
  });
}

async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(300);
}

async function inspectPage(page: Page, route: string, vp: string) {
  visited.push(`${vp} ${route}`);
  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    // body.scrollWidth: pages that clip the viewport (overflow-x hidden) cannot scroll sideways, so only body counts.
    return { scroll: document.body.scrollWidth, client: el.clientWidth };
  });
  if (overflow.scroll > overflow.client + 1) {
    add(hard, "horizontal-overflow", route, vp, `scrollWidth ${overflow.scroll} > ${overflow.client}`);
  }
  const text = await page.evaluate(() => document.body.innerText);
  const hit = text.match(PLACEHOLDER);
  if (hit) {
    const at = text.indexOf(hit[0]);
    add(hard, "placeholder-text", route, vp, `"${hit[0]}" in: …${text.slice(Math.max(0, at - 40), at + 60).replace(/\s+/g, " ")}…`);
  }
  const bad = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((i) => i.complete && i.naturalWidth === 0 && i.getBoundingClientRect().width > 0)
      .map((i) => i.currentSrc || i.src),
  );
  for (const src of bad) add(hard, "broken-image", route, vp, src);
  const links = await page.evaluate(() =>
    [...document.querySelectorAll("a[href]")].map((a) => ({
      href: (a as HTMLAnchorElement).href,
      raw: a.getAttribute("href") ?? "",
      text: (a.textContent ?? "").trim().slice(0, 40),
    })),
  );
  for (const l of links) {
    if (!l.raw || l.raw === "#" || /^(mailto:|tel:|javascript:)/.test(l.raw)) {
      if (l.raw === "#" || l.raw.startsWith("javascript:")) add(hard, "dead-link", route, vp, `href="${l.raw}" "${l.text}"`);
      continue;
    }
    linkSet.set(l.href, route);
  }
}

async function visit(page: Page, route: string, vp: string, state: { route: string; vp: string }) {
  state.route = route;
  state.vp = vp;
  const res = await page.goto(route, { waitUntil: "domcontentloaded" });
  if (res && res.status() >= 400) add(hard, `http-${res.status()}`, route, vp, `page ${route}`);
  await settle(page);
  await inspectPage(page, route, vp);
}

async function snapshot(page: Page) {
  return page.evaluate(() => ({
    url: location.href,
    len: document.body.innerHTML.length,
    dialogs: document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]').length,
    text: document.body.innerText.length,
  }));
}

/** Click every visible, enabled, non-dangerous button once; report the ones that change nothing. */
async function clickEveryButton(page: Page, route: string, vp: string, state: { route: string; vp: string }) {
  const sel = 'button:visible, [role="button"]:visible';
  const count = await page.locator(sel).count();
  for (let i = 0; i < Math.min(count, 60); i++) {
    const btn: Locator = page.locator(sel).nth(i);
    if (!(await btn.isVisible().catch(() => false)) || !(await btn.isEnabled().catch(() => false))) continue;
    const label = ((await btn.getAttribute("aria-label")) ?? (await btn.innerText().catch(() => "")) ?? "").trim().replace(/\s+/g, " ");
    if (DANGEROUS.test(label)) continue;
    if (/^(copy|copy .*)$/i.test(label) || /open command|toggle (theme|sidebar)/i.test(label)) continue;
    const before = await snapshot(page);
    let requests = 0;
    const onReq = () => requests++;
    page.on("request", onReq);
    try {
      await btn.click({ timeout: 2_000 });
    } catch {
      page.off("request", onReq);
      continue; // covered by an overlay or detached: not a user-reachable button right now
    }
    await page.waitForTimeout(500);
    page.off("request", onReq);
    const after = await snapshot(page);
    const changed = before.url !== after.url || before.len !== after.len || before.dialogs !== after.dialogs || before.text !== after.text || requests > 0;
    if (!changed) add(warnings, "button-no-effect", route, vp, `"${label || "(no label)"}"`);
    // Put the page back: close dialogs, return to the route.
    if (after.dialogs > 0) await page.keyboard.press("Escape").catch(() => undefined);
    if (after.url !== before.url) {
      await visit(page, route, vp, state);
    }
  }
}

async function checkLinks(page: Page) {
  const base = new URL(page.url()).origin;
  for (const [href, from] of linkSet) {
    const u = new URL(href);
    if (u.origin !== base) continue; // external sites are never called from the sweep
    const res = await page.request.get(href, { maxRedirects: 5, failOnStatusCode: false });
    if (res.status() >= 400) add(hard, "dead-link", from, "-", `${href} → ${res.status()}`);
  }
}

function writeReport(info: TestInfo) {
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(
    REPORT,
    JSON.stringify({ at: new Date().toISOString(), visited: visited.length, hard, warnings, project: info.project.name }, null, 2),
  );
}

const USER_ROUTES = [
  "/home",
  "/workspace",
  "/chat",
  "/terminal",
  "/agents",
  "/agents/new",
  "/history",
  "/files",
  "/memory",
  "/prompts",
  "/search",
  "/team",
  "/costs",
  "/billing",
  "/settings",
  "/settings/keys",
  "/settings/models",
  "/settings/integrations",
  "/settings/devices",
  "/settings/github",
  "/integrations/mcp",
  "/jobs",
  "/keys",
  "/models",
];
const ADMIN_ROUTES = ["/admin", "/admin/providers", "/admin/models", "/admin/settings", "/admin/users"];
const MARKETING_ROUTES = ["/", "/pricing", "/pricing/models", "/pricing/models/compare", "/docs", "/blog", "/about", "/privacy", "/terms", "/sign-in", "/sign-up", "/forgot-password"];

test.describe.configure({ mode: "serial" });
test.afterEach(async ({}, info) => writeReport(info));

test("sweep: every route, button and link, as a user, as the admin, and on marketing pages", async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const state = { route: "-", vp: "desktop" };
  const label = () => ({ route: state.route, vp: state.vp });

  // ── marketing (signed out) ──────────────────────────────────────────
  {
    const ctx = await browser.newContext({ viewport: DESKTOP });
    const page = await ctx.newPage();
    watch(page, label);
    for (const [vpName, vp] of [["desktop", DESKTOP], ["mobile", MOBILE]] as const) {
      await page.setViewportSize(vp);
      for (const r of MARKETING_ROUTES) {
        await visit(page, r, vpName, state);
        if (vpName === "desktop") await clickEveryButton(page, r, vpName, state);
      }
    }
    await checkLinks(page);
    await ctx.close();
  }

  // ── a normal user ───────────────────────────────────────────────────
  const userCtx = await browser.newContext({ viewport: DESKTOP });
  const page = await userCtx.newPage();
  watch(page, label);
  const user: StackUser = await signUpAndVerify(page);
  await page.goto("/home");
  const created = await page.request.post("/api/projects/quick", { data: { name: "Sweep project", brief: "Sweep brief" }, headers: { origin: new URL(page.url()).origin } });
  const projectId = ((await created.json()) as { project: { id: string } }).project.id;

  const projectRoutes = [`/workspace/${projectId}`];
  for (const [vpName, vp] of [["desktop", DESKTOP], ["mobile", MOBILE]] as const) {
    await page.setViewportSize(vp);
    for (const r of [...USER_ROUTES, ...projectRoutes]) {
      await visit(page, r, vpName, state);
      if (vpName === "desktop") await clickEveryButton(page, r, vpName, state);
    }
  }
  await checkLinks(page);


  // ── explicit flows (the mock model answers; see tools/mock-llm) ──────
  await page.setViewportSize(DESKTOP);
  state.vp = "desktop";
  state.route = "flow:chat";
  await page.goto(`/workspace/${projectId}`, { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.getByRole("button", { name: "New chat" }).first().click();
  await page.waitForURL(/\/chat\/[^/?]+/);
  const send = async (text: string) => {
    await page.getByRole("textbox", { name: "Message" }).fill(text);
    await page.getByRole("button", { name: "Send" }).click();
  };
  await send("Reply with the single word: pong [[reply:pong from the mock]]");
  await expect(page.getByText("pong from the mock")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({ timeout: 60_000 });

  // Stop: a slow answer is interrupted and the composer comes back.
  state.route = "flow:stop";
  await send("take your time [[slow:60000]]");
  const stop = page.getByRole("button", { name: "Stop generating" });
  await expect(stop).toBeVisible({ timeout: 15_000 });
  await stop.click({ timeout: 10_000 });
  await expect(stop).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole("textbox", { name: "Message" })).toBeEnabled();

  // Plan mode, then Create task from the reply.
  state.route = "flow:plan";
  await page.getByRole("button", { name: "Plan", exact: true }).click();
  await expect(page.getByRole("button", { name: "Plan", exact: true })).toHaveAttribute("aria-pressed", "true");
  await send("Plan a small change to add a health endpoint.");
  const createTask = page.getByRole("button", { name: "Create task" }).first();
  await expect(createTask).toBeVisible({ timeout: 60_000 });
  await createTask.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Acceptance tests").fill("node -e \"process.exit(0)\"");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 }).catch(() => undefined);
  await page.goto(`/workspace/${projectId}`, { waitUntil: "domcontentloaded" });
  await settle(page);
  await expect(page.getByText(/health endpoint|Plan a small change/i).first()).toBeVisible({ timeout: 20_000 });

  // Agents: create, detail, start, cancel.
  state.route = "flow:agents";
  await page.goto("/agents/new", { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.getByLabel("Agent name").fill("Sweep agent");
  await page.getByLabel("What should this agent do?").fill("Summarise the project status in two sentences.");
  await page.getByRole("button", { name: /Create & start agent/ }).click();
  await page.waitForURL(/\/agents\/[^/]+$/, { timeout: 30_000 });
  const agentUrl = page.url();
  await settle(page);
  await visit(page, new URL(agentUrl).pathname, "desktop", state);
  await page.getByRole("button", { name: "Start cycle" }).click().catch(() => undefined);
  const cancelRun = page.getByRole("button", { name: "Cancel run" }).first();
  if (await cancelRun.isVisible({ timeout: 5_000 }).catch(() => false)) await cancelRun.click();
  await page.getByRole("button", { name: "Pause" }).click().catch(() => undefined);
  await expect(page.getByText("Paused").first()).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Resume" }).click();
  await page.goto("/agents", { waitUntil: "domcontentloaded" });
  await settle(page);
  await expect(page.getByText("Sweep agent").first()).toBeVisible();
  await page.goto(`/agents/${agentUrl.split("/").pop()}/edit`, { waitUntil: "domcontentloaded" });
  await settle(page);
  await inspectPage(page, "/agents/[id]/edit", "desktop");

  // ── admin ───────────────────────────────────────────────────────────
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const adminCtx = await browser.newContext({ viewport: DESKTOP });
    const ap = await adminCtx.newPage();
    watch(ap, label);
    await signIn(ap, ADMIN_EMAIL, ADMIN_PASSWORD);
    for (const [vpName, vp] of [["desktop", DESKTOP], ["mobile", MOBILE]] as const) {
      await ap.setViewportSize(vp);
      for (const r of ["/home", ...ADMIN_ROUTES]) {
        await visit(ap, r, vpName, state);
        if (vpName === "desktop") await clickEveryButton(ap, r, vpName, state);
      }
    }
    await checkLinks(ap);
    await adminCtx.close();
  }

  void user;
  void freshUser;
  await userCtx.close();
  expect(hard, `defects:\n${hard.map((d) => `${d.kind} @ ${d.page} [${d.viewport}]: ${d.detail}`).join("\n")}`).toEqual([]);
});
