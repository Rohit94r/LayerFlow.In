/**
 * Does the product actually work for a signed-in user?
 *
 * Everything here goes through the public URL, signs up for real, and
 * exercises the product rather than the plumbing. Unit tests say a function
 * returns the right value; this says a person can use the thing.
 *
 * Complements scripts/verify-prod.ts, which checks endpoints respond. This
 * checks they do something.
 *
 *   npx tsx scripts/smoke-product.ts
 */
const BASE = process.env.SMOKE_BASE ?? "https://layerflow.dev";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const email = `smoke_${Date.now()}@layerflow.dev`;
  const password = `Smoke-${Math.random().toString(36).slice(2)}!aA1`;
  const origin = { origin: BASE, "content-type": "application/json" };

  // ── sign up ──
  const signup = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: origin,
    body: JSON.stringify({ email, password, name: "Smoke User" }),
  });
  if (!signup.ok) {
    console.log(`  FAIL  sign-up — HTTP ${signup.status}`);
    process.exit(1);
  }
  const cookie = (signup.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0])
    .join("; ");
  const h = { cookie, ...origin };

  const b = async <T>(path: string, init: RequestInit = {}): Promise<{ r: Response; j: T }> => {
    const r = await fetch(`${BASE}${path}`, { ...init, headers: { ...h, ...(init.headers ?? {}) } });
    return { r, j: (await r.json().catch(() => null)) as T };
  };

  check("signed up", true, email);

  // ── create and read a chat ──
  const { r: cr, j: created } = await b<any>("/api/chat", {
    method: "POST",
    body: JSON.stringify({ title: "Smoke chat" }),
  });
  const chatId = created?.session?.id ?? created?.chat?.id ?? created?.id;
  check("chat created", cr.ok && !!chatId, chatId ? `id ${chatId}` : `HTTP ${cr.status}`);

  const { r: lr, j: list } = await b<any>("/api/chat?limit=10");
  const sessions = Array.isArray(list) ? list : (list?.sessions ?? []);
  check("chat listed", lr.ok && sessions.length > 0, `${sessions.length} session(s)`);

  // ── send a message without a provider key configured ──
  // The point is NOT that a model replies. It is that the request is handled
  // and the session survives. A missing key must be a clean error, not a 500.
  const { r: mr } = await b<any>(`/api/chat/${chatId}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: "hello" }),
  });
  check(
    "message endpoint responds without 500",
    mr.status !== 500,
    mr.ok ? "accepted" : `HTTP ${mr.status} (expected without a provider key)`,
  );

  // ── jobs: create one and read the timeline ──
  const { r: jr, j: job } = await b<any>("/api/jobs", {
    method: "POST",
    body: JSON.stringify({ title: "Smoke job", budgetMicro: 1_000_000 }),
  });
  const jobId = job?.job?.id ?? job?.id;
  check("job created", jr.ok && !!jobId, jobId ? `id ${jobId}` : `HTTP ${jr.status}`);

  if (jobId) {
    const { r: tr, j: tl } = await b<any>(`/api/jobs/${jobId}`);
    check("job timeline loads", tr.ok && tl?.job?.id === jobId, tr.ok ? `state ${tl?.job?.state}` : `HTTP ${tr.status}`);
    // The timeline now carries the blackboard and approvals in one request.
    check("timeline includes blackboard + approvals", Array.isArray(tl?.blackboard) && Array.isArray(tl?.approvals));
  }

  // ── approvals: create a gated pipeline and confirm it holds ──
  if (jobId) {
    const { r: br, j: applied } = await b<any>(`/api/jobs/${jobId}/blueprint`, {
      method: "POST",
      body: JSON.stringify({ blueprint: "competitor-audit" }),
    });
    const steps = applied?.steps ?? [];
    check("blueprint composes", br.ok && steps.length === 4, steps.map((s: any) => s.role).join(" → "));
    check(
      "blueprint declares the approval gate",
      steps.some((s: any) => s.requiresHumanApproval === true),
    );
    check(
      "content writer cannot write",
      !steps
        .find((s: any) => s.role === "content_writer")
        ?.permissions?.some((p: string) => p.startsWith("write:") || p.startsWith("admin:")),
    );
  }

  // ── blueprints list ──
  const { r: bl, j: bps } = await b<any>("/api/blueprints");
  check("blueprints listed", bl.ok && (bps?.blueprints?.length ?? 0) >= 2, `${bps?.blueprints?.length} available`);

  // ── the SEO measurement surface (real outbound fetch) ──
  const { r: ar, j: audit } = await b<any>("/api/seo/audit", {
    method: "POST",
    body: JSON.stringify({ url: "https://example.com" }),
  });
  check("seo audit returns measured signals", ar.ok && audit?.ok === true, audit?.signals?.title ? `title "${String(audit.signals.title).slice(0, 30)}"` : `HTTP ${ar.status}`);

  // ── tenant isolation: a different user must not see the job ──
  const other = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: origin,
    body: JSON.stringify({ email: `other_${Date.now()}@layerflow.dev`, password, name: "Other" }),
  });
  const otherCookie = (other.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const leak = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: { cookie: otherCookie } });
  check("job is tenant-isolated", !leak.ok, `HTTP ${leak.status}`);

  console.log(`\n${failures === 0 ? "PRODUCT WORKS END TO END" : `${failures} CHECK(S) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("smoke crashed:", e);
  process.exit(1);
});

// Keep this file a module. scripts/smoke.ts declares a same-named helper, and
// without this both files share one global scope and tsc rejects the duplicate.
export {};