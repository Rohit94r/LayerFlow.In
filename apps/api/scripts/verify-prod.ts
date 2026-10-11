/**
 * Real end-to-end check against production, over HTTPS, as a browser.
 *
 * Signs up through the actual Better Auth endpoint and uses the cookie it
 * returns. Hand-rolling a session cookie and wondering why getSession rejects
 * it is the wrong way to find out whether auth works.
 *
 *   DATABASE_URL=... BETTER_AUTH_SECRET=... npx tsx apps/api/scripts/verify-prod.ts
 */
const BASE = process.env.VERIFY_BASE ?? "https://layerflow.dev";

// Module, not a global script — see the note by `collectCookies` below.
export {};

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/** Pull every Set-Cookie out of a response, flattened. */
function collectCookies(res: Response): string[] {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(";")[0]).filter(Boolean);
}

async function main() {
  const email = `verify_${Date.now()}@layerflow.dev`;
  const password = `Verify-${Math.random().toString(36).slice(2)}!aA1`;

  console.log(`\nSigning up against ${BASE}\n`);

  // Better Auth rejects a state-changing request with no Origin. That is its
  // CSRF check working correctly — a real browser always sends one, so the
  // script has to as well or it is testing something no user will ever do.
  const origin = { origin: BASE, "content-type": "application/json" };

  const signup = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: origin,
    body: JSON.stringify({ email, password, name: "Verify User" }),
  });
  check("sign-up accepted", signup.ok, `HTTP ${signup.status} ${(await signup.text()).slice(0, 90)}`);
  if (!signup.ok) return;

  let cookie = collectCookies(signup).join("; ");
  check("sign-up returned a session cookie", cookie.length > 0, cookie.split(";")[0]?.slice(0, 44));

  const auth = { cookie, ...origin };

  const session = await fetch(`${BASE}/api/auth/get-session`, { headers: { cookie } });
  check("session resolves", session.ok, `HTTP ${session.status}`);
  // Some deployments rotate the cookie on first authenticated call.
  const rotated = collectCookies(session);
  if (rotated.length > 0) cookie = [...new Set([...cookie.split("; ").map((c) => c.split(";")[0]), ...rotated])].join("; ");
  const h = { cookie, ...origin };

  // ── the endpoints that were returning 500 ──
  for (const path of [
    "/api/models",
    "/api/provider-keys",
    "/api/chat/keys-health",
    "/api/chat?limit=10",
    "/api/jobs",
    "/api/budgets/current",
  ]) {
    const r = await fetch(`${BASE}${path}`, { headers: h });
    const body = await r.text();
    check(`GET ${path}`, r.ok, r.ok ? "" : `HTTP ${r.status} ${body.slice(0, 70)}`);
  }

  // ── and the one that creates chat ──
  const created = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ title: "Verification chat" }),
  });
  const createdBody = await created.text();
  check("POST /api/chat", created.ok, created.ok ? createdBody.slice(0, 80) : `HTTP ${created.status} ${createdBody.slice(0, 70)}`);

  // ── and the new Phase 4/5 surface ──
  const blueprints = await fetch(`${BASE}/api/blueprints`, { headers: h });
  const bp = (await blueprints.json().catch(() => null)) as { blueprints?: unknown[] } | null;
  check("GET /api/blueprints", blueprints.ok && (bp?.blueprints?.length ?? 0) > 0, `${bp?.blueprints?.length ?? 0} blueprint(s)`);

  const health = await fetch(`${BASE}/api/lf-health`);
  check("GET /api/lf-health", health.ok, (await health.text()).slice(0, 60));

  console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("verify crashed:", e);
  process.exit(1);
});