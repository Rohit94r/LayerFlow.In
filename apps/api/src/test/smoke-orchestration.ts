/**
 * Live smoke test for the orchestration control plane.
 *
 * Runs the whole multi-agent path against a real server with real Postgres:
 *   compose a graph → start it inline → poll status → read the blackboard
 *
 * Uses `inline: true` so no worker is required, and a participant with no
 * agent attached (which is skipped, not failed) so no model spend occurs.
 * What this proves is the WIRING, which is the part that can silently do
 * nothing.
 *
 * Usage:
 *   npm run dev          # in apps/api, on :8787
 *   npx tsx src/test/smoke-orchestration.ts
 */
import { randomUUID } from "node:crypto";
import { createHmac, randomBytes } from "node:crypto";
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
  const userId = `user_orch_${randomUUID().slice(0, 8)}`;
  await db.insert(users).values({
    id: userId,
    name: "Orch Smoke",
    email: `${userId}@smoke.layerflow.dev`,
    emailVerified: true,
  });
  await onboardNewUser({ id: userId, name: "Orch Smoke" });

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
  console.log(`\nDriving ${BASE}\n`);
  const cookie = await session();
  const auth = { cookie, "content-type": "application/json" };
  const api = (p: string) => fetch(`${BASE}${p}`, { headers: auth });

  // 1. Open a job.
  const jobRes = await fetch(`${BASE}/api/jobs`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "Smoke graph", objective: "Verify the wiring", budgetMicro: 5_000_000 }),
  });
  const job = ((await jobRes.json()) as { job: { id: string } }).job;
  check("job opened", jobRes.status === 201, job.id);

  // 2. Compose two independent steps (no agents → skipped, no spend).
  const stepsRes = await fetch(`${BASE}/api/jobs/${job.id}/steps`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      steps: [
        { role: "planner", permissions: [] },
        { role: "coder", permissions: [], afterPrevious: true },
      ],
    }),
  });
  const stepsBody = (await stepsRes.json()) as { steps?: number };
  check("graph composed", stepsRes.status === 201 && stepsBody.steps === 2, `${stepsBody.steps} steps`);

  // 3. Composition is once-only.
  const recompose = await fetch(`${BASE}/api/jobs/${job.id}/steps`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ steps: [{ role: "extra" }] }),
  });
  check("re-compose refused (409)", recompose.status === 409, `got ${recompose.status}`);

  // 4. Status reflects composition order.
  const statusRes = await api(`/api/jobs/${job.id}/status`);
  const status = (await statusRes.json()) as { participants: { role: string }[] };
  check(
    "status preserves composition order",
    status.participants.map((p) => p.role).join(",") === "planner,coder",
    status.participants.map((p) => p.role).join(","),
  );

  // 5. Run inline. Participants have no agent, so they skip — the run must
  //    still complete and still record the transitions.
  const startRes = await fetch(`${BASE}/api/jobs/${job.id}/start`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ inline: true }),
  });
  const startBody = (await startRes.json()) as {
    report?: { state: string; steps: { role: string; status: string }[] };
  };
  check(
    "run completes",
    startRes.status === 200 && startBody.report?.state === "completed",
    startBody.report?.state ?? startRes.status.toString(),
  );
  check(
    "both steps recorded",
    startBody.report?.steps.length === 2,
    startBody.report?.steps.map((s) => `${s.role}:${s.status}`).join(" "),
  );

  // 6. Timeline captured the run.
  const timeline = (await (await api(`/api/jobs/${job.id}`)).json()) as {
    transitions: { toState: string }[];
  };
  check("timeline recorded transitions", timeline.transitions.length >= 4, `${timeline.transitions.length} rows`);

  // 7. Auth enforced.
  const anon = await fetch(`${BASE}/api/jobs/${job.id}/status`);
  check("status requires auth", anon.status === 401, `got ${anon.status}`);

  await db.$client.end();
  console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke run crashed:", err);
  process.exit(1);
});