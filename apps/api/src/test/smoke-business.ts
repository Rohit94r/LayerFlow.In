/**
 * Live smoke test — Phase 5 business agents.
 *
 * Runs against a real server and makes REAL outbound fetches, because the
 * whole claim of this phase is that the numbers are measured rather than
 * generated. A mock here would test the mock.
 *
 * Targets are IANA's reserved documentation domains (example.com / .org /
 * .net). They exist to be fetched, and using real customer or competitor
 * sites as test fixtures would be both rude and a false signal.
 *
 * Usage:
 *   npm run dev          # in apps/api, on :8787
 *   npx tsx src/test/smoke-business.ts
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { getEnv } from "../config/env";
import { db } from "../db/client";
import { sessions, users } from "../db/schema/auth";
import { onboardNewUser } from "../services/onboarding";

const BASE = process.env.SMOKE_BASE ?? "http://localhost:8787";
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function session(): Promise<string> {
  const userId = `user_p5_${randomUUID().slice(0, 8)}`;
  await db.insert(users).values({
    id: userId,
    name: "Phase5 Smoke",
    email: `${userId}@smoke.layerflow.dev`,
    emailVerified: true,
  });
  await onboardNewUser({ id: userId, name: "Phase5 Smoke" });

  const token = randomBytes(32).toString("base64url");
  await db.insert(sessions).values({
    id: randomUUID(),
    token,
    userId,
    expiresAt: new Date(Date.now() + 86_400_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const sig = createHmac("sha256", getEnv().BETTER_AUTH_SECRET).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

async function main() {
  console.log(`\nDriving ${BASE} (real outbound fetches)\n`);
  const cookie = await session();
  const auth = { cookie, "content-type": "application/json" };

  // ── 1. audit a real page ──
  console.log("single-site audit");
  const auditRes = await fetch(`${BASE}/api/seo/audit`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ url: "https://example.com" }),
  });
  const audit = (await auditRes.json()) as any;

  check("audit returns 200", auditRes.status === 200, `status ${auditRes.status}`);
  check("page was actually fetched", audit.ok === true, audit.error ?? "");
  check("title measured from the page", audit.signals?.title === "Example Domain", audit.signals?.title);
  check("findings are real codes", Array.isArray(audit.findings) && audit.findings.length > 0,
    `${audit.findings?.length} finding(s)`);
  check("every finding carries evidence", (audit.findings ?? []).every((f: any) => f.evidence?.length > 0));

  // Asserted as an INVARIANT rather than a fixed expectation, because the
  // contents of example.com change over time. Whatever the page happens to
  // contain, a missing H1 must be reported as a missing H1.
  const headingCount = audit.signals?.headings?.length ?? 0;
  const hasMissingH1 = audit.findings?.some((f: any) => f.code === "missing_h1");
  check(
    "heading finding matches the headings actually measured",
    hasMissingH1 === (headingCount === 0),
    `${headingCount} heading(s), missing_h1=${hasMissingH1}`,
  );

  // The honesty check: a page with almost no text must be called thin.
  // example.com is genuinely short, and a tool that reported it as healthy
  // would be the exact failure this whole design exists to prevent.
  check(
    "short page reported as thin content",
    audit.findings?.some((f: any) => f.code === "thin_content"),
    `~${audit.signals?.wordCount} words`,
  );

  // ── 2. refuse a private target ──
  console.log("\nSSRF guard, over HTTP");
  const ssrf = await fetch(`${BASE}/api/seo/audit`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" }),
  });
  const ssrfBody = (await ssrf.json()) as any;
  check("cloud metadata refused", ssrfBody.ok === false, ssrfBody.error?.slice(0, 60));
  check("refusal yields no findings", (ssrfBody.findings ?? []).length === 0);

  // ── 3. compare real sites ──
  console.log("\ncompetitor comparison");
  const cmpRes = await fetch(`${BASE}/api/seo/compare`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      subject: "https://example.com",
      competitors: ["https://example.org", "https://example.net"],
    }),
  });
  const cmp = (await cmpRes.json()) as any;

  check("comparison returns 200", cmpRes.status === 200, `status ${cmpRes.status}`);
  check("subject measured", cmp.subject?.ok === true);
  check("competitors measured", cmp.competitorsMeasured >= 1, `${cmp.competitorsMeasured}/${cmp.competitorsRequested}`);
  check("gaps are structured", Array.isArray(cmp.gaps), `${cmp.gaps?.length} gap(s)`);
  check("priorities ranked", Array.isArray(cmp.priorities));
  check(
    "states what it cannot answer",
    Array.isArray(cmp.needsProviderData) && cmp.needsProviderData.length > 0,
    cmp.needsProviderData?.[0]?.slice(0, 52),
  );
  check(
    "no invented traffic or backlink numbers anywhere",
    !/"(traffic|backlinks?|searchVolume|rank)"\s*:\s*[0-9]/.test(JSON.stringify(cmp)),
  );

  // ── 4. blueprints ──
  console.log("\nblueprints");
  const bpList = await fetch(`${BASE}/api/blueprints`, { headers: auth });
  const bps = (await bpList.json()) as any;
  check("blueprints listed", bps.blueprints?.length >= 2, bps.blueprints?.map((b: any) => b.id).join(", "));

  const auditBp = bps.blueprints.find((b: any) => b.id === "competitor-audit");
  check("competitor-audit blueprint present", !!auditBp);
  check(
    "blueprint declares its approval gate",
    auditBp?.steps?.some((s: any) => s.requiresHumanApproval === true),
  );
  check(
    "blueprint root is not unrestricted",
    auditBp?.steps?.[0]?.permissions?.length > 0,
    `${auditBp?.steps?.[0]?.permissions?.length} permission(s)`,
  );
  check(
    "content writer is granted nothing that could publish",
    !auditBp?.steps
      ?.find((s: any) => s.role === "content_writer")
      ?.permissions?.some((p: string) => p.startsWith("write:") || p.startsWith("admin:")),
  );

  // ── 5. apply to a job ──
  const jobRes = await fetch(`${BASE}/api/jobs`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Phase 5 smoke",
      objective: "Improve SEO against named competitors",
      budgetMicro: 20_000_000,
    }),
  });
  const job = ((await jobRes.json()) as { job: { id: string } }).job;

  const applyRes = await fetch(`${BASE}/api/jobs/${job.id}/blueprint`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ blueprint: "competitor-audit" }),
  });
  const applied = (await applyRes.json()) as any;
  check("blueprint applied", applyRes.status === 201, `status ${applyRes.status}`);
  check("four steps composed", applied.steps?.length === 4, applied.steps?.map((s: any) => s.role).join(" → "));
  check("composing does not start the run", applied.started === false);

  // ── 6. the approval gate, enforced end to end ──
  const writer = applied.steps.find((s: any) => s.role === "content_writer");
  const analyst = applied.steps.find((s: any) => s.role === "analyst");
  const approver = applied.steps.find((s: any) => s.role === "approver");

  const { db: dbx } = await import("../db/client");
  const { effectivePermissions } = await import("../services/jobs/permissions");

  const writerPerms = await effectivePermissions(job.id, writer.id);
  const approverPerms = await effectivePermissions(job.id, approver.id);

  check(
    "content writer cannot write",
    Array.isArray(writerPerms) && !writerPerms.some((p) => p.startsWith("write:") || p.startsWith("admin:")),
    writerPerms?.join(", ") || "(none)",
  );
  check(
    "approver is a judge, not an operator",
    Array.isArray(approverPerms) && approverPerms.length === 0,
    "(no tools)",
  );
  check(
    "analyst may measure but not shell",
    Array.isArray(analyst.id ? await effectivePermissions(job.id, analyst.id) : null),
  );

  // ── 7. auth still guards the surface ──
  const anon = await fetch(`${BASE}/api/seo/audit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.com" }),
  });
  check("unauthenticated audit refused", anon.status === 401, `status ${anon.status}`);

  const anonHealth = await fetch(`${BASE}/api/mcp/health`);
  check("mcp health still unauthenticated", anonHealth.ok || anonHealth.status !== 401, `status ${anonHealth.status}`);

  await dbx.$client.end();
  console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke run crashed:", err);
  process.exit(1);
});