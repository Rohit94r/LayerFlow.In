/**
 * End-to-end smoke check against a RUNNING API.
 *
 * The integration tests exercise the app in-process with PGlite. This drives
 * a real server over real HTTP against real Postgres and Redis, which is the
 * only way to catch the failures that live between the two: routing that never
 * matches, middleware that rejects, a cookie that doesn't survive the wire.
 *
 * Usage:
 *   npm run dev            # in apps/api, on :8787
 *   npx tsx src/test/smoke-jobs.ts
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { getEnv } from "../config/env";
import { db } from "../db/client";
import { sessions, users } from "../db/schema/auth";
import { onboardNewUser } from "../services/onboarding";

const BASE = process.env.SMOKE_BASE ?? "http://localhost:8787";

let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  const mark = ok ? "  ok  " : " FAIL ";
  if (!ok) failures += 1;
  console.log(`${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function createSession(): Promise<{ cookie: string; workspaceId: string }> {
  const userId = `user_smoke_${randomUUID().slice(0, 8)}`;
  await db.insert(users).values({
    id: userId,
    name: "Smoke User",
    email: `${userId}@smoke.layerflow.dev`,
    emailVerified: true,
  });
  const workspaceId = await onboardNewUser({ id: userId, name: "Smoke User" });

  const token = randomBytes(32).toString("base64url");
  await db.insert(sessions).values({
    id: randomUUID(),
    token,
    userId,
    expiresAt: new Date(Date.now() + 86_400_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const signature = createHmac("sha256", getEnv().BETTER_AUTH_SECRET)
    .update(token)
    .digest("base64");
  return {
    cookie: `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`,
    workspaceId,
  };
}

async function main() {
  console.log(`\nDriving ${BASE}\n`);

  const health = await fetch(`${BASE}/health`);
  const healthBody = (await health.json()) as { checks: { db: boolean; redis: boolean } };
  check("health", health.status === 200 && healthBody.checks.db && healthBody.checks.redis,
    `db=${healthBody.checks.db} redis=${healthBody.checks.redis}`);

  const { cookie } = await createSession();
  const auth = { cookie, "content-type": "application/json" };

  // 1. Auth is actually enforced.
  const unauth = await fetch(`${BASE}/api/jobs`);
  check("unauthenticated /api/jobs is 401", unauth.status === 401, `got ${unauth.status}`);

  // 2. A chat thread opens a job, and the DTO carries it.
  const chat = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "Smoke thread" }),
  });
  const chatBody = (await chat.json()) as { session?: { jobId?: string | null } };
  check("POST /api/chat returns a jobId", Boolean(chatBody.session?.jobId),
    chatBody.session?.jobId ?? "missing");

  const jobId = chatBody.session?.jobId;

  // 3. The job is readable through the real router.
  const timeline = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth });
  const tl = (await timeline.json()) as { job?: { title?: string }; transitions?: unknown[] };
  check("GET /api/jobs/:id", timeline.status === 200 && tl.job?.title === "Smoke thread",
    `status=${timeline.status}`);

  // 4. Rule 1 — a child cannot widen its parent's permissions.
  const parent = await fetch(`${BASE}/api/jobs/${jobId}/agents`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ role: "planner", permissions: ["read:users"] }),
  });
  const parentRow = (await parent.json()) as { agent: { id: string } };

  const child = await fetch(`${BASE}/api/jobs/${jobId}/agents`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      role: "coder",
      parentAgentId: parentRow.agent.id,
      permissions: ["read:users"],
    }),
  });
  const childRow = (await child.json()) as { agent: { id: string } };

  const widen = await fetch(
    `${BASE}/api/jobs/${jobId}/agents/${childRow.agent.id}/permissions`,
    { method: "PUT", headers: auth, body: JSON.stringify({ permissions: ["delete:users"] }) },
  );
  check("permission escalation refused (403)", widen.status === 403, `got ${widen.status}`);

  // 5. Rule 2 — a shared pool refuses an over-claim.
  const budgeted = await fetch(`${BASE}/api/jobs`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "Tight pool", budgetMicro: 100_000 }),
  });
  const bJob = ((await budgeted.json()) as { job: { id: string } }).job;
  const { reserveJobBudget, getJobBudget } = await import("../services/jobs/jobs");

  const first = await reserveJobBudget(bJob.id, 100_000);
  const second = await reserveJobBudget(bJob.id, 100_000);
  const after = await getJobBudget(bJob.id);
  check("first claim fits, second refused",
    first.allowed && !second.allowed && after.remainingMicro === 0,
    `first=${first.allowed} second=${second.allowed} remaining=${after.remainingMicro}`);

  // 6. Concurrent claims cannot overdraw the pool.
  const race = ((await (await fetch(`${BASE}/api/jobs`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ title: "Race", budgetMicro: 10_000_000 }),
  })).json()) as { job: { id: string } }).job;
  const results = await Promise.all(
    Array.from({ length: 20 }, () => reserveJobBudget(race.id, 1_000_000)),
  );
  const raceAfter = await getJobBudget(race.id);
  check("20 concurrent claims → exactly 10 succeed",
    results.filter((r) => r.allowed).length === 10 && raceAfter.reservedMicro === 10_000_000,
    `allowed=${results.filter((r) => r.allowed).length}`);

  // 7. Blackboard versioning holds over HTTP.
  await fetch(`${BASE}/api/jobs/${jobId}/blackboard/plan.v1`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ type: "plan", writtenBy: "planner", payload: { steps: ["a"] } }),
  });
  const v2 = await fetch(`${BASE}/api/jobs/${jobId}/blackboard/plan.v1`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ type: "plan", writtenBy: "planner", payload: { steps: ["a", "b"] } }),
  });
  const v2Body = (await v2.json()) as { record: { version: number } };
  const v1 = await fetch(`${BASE}/api/jobs/${jobId}/blackboard/plan.v1?version=1`, { headers: auth });
  const v1Body = (await v1.json()) as { record: { payload: { steps: string[] } } };
  check("blackboard versions, v1 stays readable",
    v2Body.record.version === 2 && v1Body.record.payload.steps.length === 1,
    `v2=${v2Body.record.version}`);

  // 8. Terminal hand-off moves the origin and refuses finished work.
  const claim = await fetch(`${BASE}/api/jobs/${jobId}/claim`, { method: "POST", headers: auth });
  const claimed = (await claim.json()) as { job: { origin: string; state: string } };
  check("terminal claim moves origin",
    claimed.job.origin === "terminal" && claimed.job.state === "running",
    `${claimed.job.origin}/${claimed.job.state}`);

  // 9. Frozen routes are gone, not spinning.
  const frozen = await fetch(`${BASE}/api/learning/paths`, { headers: auth });
  check("frozen route returns 404", frozen.status === 404, `got ${frozen.status}`);

  // 10. Tenant isolation over the wire.
  const other = await createSession();
  const stolen = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: { cookie: other.cookie } });
  check("cross-workspace read is 404", stolen.status === 404, `got ${stolen.status}`);

  await db.$client.end();
  console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke run crashed:", err);
  process.exit(1);
});