/**
 * Live smoke test — Phase 6 human approval.
 *
 * Drives the whole pause-and-resume loop over real HTTP against a real
 * database. The point is not that the endpoints answer 200; it is that a job
 * which stopped to ask a person a question can actually be continued, and
 * that the step which asked is not the step that re-runs.
 *
 * No model calls here. The pipeline is composed from the blueprint and driven
 * with a stubbed runner, because this is testing the CONTROL PLANE, and a
 * real model run costs money the user has not authorised.
 *
 * Usage:
 *   npm run dev          # in apps/api, on :8787
 *   npx tsx src/test/smoke-approvals.ts
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { getEnv } from "../config/env";
import { db } from "../db/client";
import { sessions, users } from "../db/schema/auth";
import { onboardNewUser } from "../services/onboarding";
import { orchestrate } from "../services/jobs/orchestrator";
import { addDependency, readAll } from "../services/jobs/blackboard";
import { addJobAgent, transitionJob } from "../services/jobs/jobs";

const BASE = process.env.SMOKE_BASE ?? "http://localhost:8787";
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/** Returns the cookie plus the workspace it belongs to. */
async function session(): Promise<{ cookie: string; workspaceId: string }> {
  const userId = `user_p6_${randomUUID().slice(0, 8)}`;
  await db.insert(users).values({
    id: userId,
    name: "Phase6 Smoke",
    email: `${userId}@smoke.layerflow.dev`,
    emailVerified: true,
  });
  await onboardNewUser({ id: userId, name: "Phase6 Smoke" });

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

  // Read the workspace back rather than reconstructing it. Onboarding decides
  // the id, so guessing it here would be a test fixture lying about reality.
  const { workspaces } = await import("../db/schema/tenancy");
  const { eq } = await import("drizzle-orm");
  const [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.ownerUserId, userId));

  return {
    cookie: `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`,
    workspaceId: ws.id,
  };
}

async function main() {
  console.log(`\nDriving ${BASE}\n`);
  const me = await session();
  const { cookie, workspaceId } = me;
  const auth = { cookie, "content-type": "application/json" };

  // ── open a job and compose a gated pipeline ──
  const jobRes = await fetch(`${BASE}/api/jobs`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Phase 6 smoke",
      objective: "Draft a post and stop for approval",
      budgetMicro: 20_000_000,
    }),
  });
  const job = ((await jobRes.json()) as { job: { id: string } }).job;
  check("job opened", jobRes.status === 201, job.id);

  const writerRow = await addJobAgent(workspaceId, job.id, {
    role: "content_writer",
    permissions: ["read:files"],
    requiresApproval: true,
  });
  const reviewer = await addJobAgent(workspaceId, job.id, {
    role: "approver",
    parentAgentId: writerRow.id,
    permissions: [],
  });
  await addDependency(workspaceId, job.id, reviewer.id, writerRow.id);
  check("gated pipeline composed", !!writerRow.id && !!reviewer.id);

  // ── run it: the writer runs, then stops ──
  const ranFirst: string[] = [];
  const first = await orchestrate(workspaceId, job.id, {
    run: async (p) => {
      ranFirst.push(p.role);
      return p.role === "content_writer"
        ? {
            status: "completed",
            summary: "drafted",
            wrote: [{ key: "content.draft.v1", type: "artifact", payload: { draft: "the actual words" } }],
          }
        : { status: "completed" };
    },
  });

  check("run stops at the gate", first.state === "blocked", first.state);
  check("only the writer ran", ranFirst.join(",") === "content_writer", ranFirst.join(","));

  const timeline1 = (await (await fetch(`${BASE}/api/jobs/${job.id}`, { headers: auth })).json()) as any;
  const pending1 = timeline1.approvals?.find((a: any) => a.status === "pending");
  check("approval surfaced on the timeline", !!pending1, pending1?.title ?? "none");
  check("approval carries the real output", String(pending1?.body).includes("the actual words"));
  check("job state is blocked", timeline1.job.state === "blocked", timeline1.job.state);
  check(
    "gated step is blocked, not completed",
    timeline1.agents.find((a: any) => a.role === "content_writer")?.status === "blocked",
  );
  check(
    "downstream step did not run",
    timeline1.agents.find((a: any) => a.role === "approver")?.status === "pending",
  );

  // ── auth guards the decision endpoint ──
  const anon = await fetch(`${BASE}/api/jobs/${job.id}/approvals`, { headers: {} });
  check("approvals list requires auth", anon.status === 401, `status ${anon.status}`);

  // ── rejection without a reason is refused ──
  const noReason = await fetch(`${BASE}/api/jobs/${job.id}/approvals/${pending1.id}/decide`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ decision: "rejected" }),
  });
  check("rejection needs a reason", noReason.status === 400, `status ${noReason.status}`);

  // ── decide twice: the second must lose ──
  const approve1 = await fetch(`${BASE}/api/jobs/${job.id}/approvals/${pending1.id}/decide`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ decision: "approved", resume: false }),
  });
  check("approval recorded", approve1.status === 200, `status ${approve1.status}`);

  const approve2 = await fetch(`${BASE}/api/jobs/${job.id}/approvals/${pending1.id}/decide`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ decision: "rejected", note: "changed my mind" }),
  });
  check("second decision refused", approve2.status === 409, `status ${approve2.status}`);

  // ── resume: the downstream step runs, the writer does not ──
  try {
    await transitionJob(workspaceId, job.id, "running", "approved — resuming");
  } catch {
    /* already terminal */
  }

  const ranSecond: string[] = [];
  const second = await orchestrate(workspaceId, job.id, {
    run: async (p) => {
      ranSecond.push(p.role);
      return { status: "completed", summary: `ran ${p.role}` };
    },
  });

  check("resume completes the job", second.state === "completed", second.state);
  check(
    "only the remaining step re-runs",
    ranSecond.join(",") === "approver",
    ranSecond.join(",") || "(none)",
  );

  const board = await readAll(workspaceId, job.id);
  check(
    "draft survived the pause",
    board.some((r) => JSON.stringify(r.payload).includes("the actual words")),
    `${board.length} record(s)`,
  );

  // ── approval history is retained ──
  const listRes = await fetch(`${BASE}/api/jobs/${job.id}/approvals`, { headers: auth });
  const list = (await listRes.json()) as any;
  check("history retained after the job finished", list.approvals?.length === 1, `${list.approvals?.length}`);
  check("no longer pending", list.pending === null);

  // ── tenant isolation ──
  const other = await session();
  const stolen = await fetch(`${BASE}/api/jobs/${job.id}/approvals`, { headers: { cookie: other.cookie } });
  check("approvals are tenant-isolated", stolen.status === 404, `status ${stolen.status}`);
  const stolenBody = (await stolen.json()) as any;
  check("no approvals leaked", (stolenBody.approvals ?? []).length === 0);

  await db.$client.end();
  console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke run crashed:", err);
  process.exit(1);
});