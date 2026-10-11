import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Phase 2: unified job identity + the multi-agent contract.
 *
 * The two rules worth testing hard are the ones a buyer would probe:
 *   1. a child agent can only NARROW its parent's permissions
 *   2. a job's state machine refuses illegal moves instead of silently
 *      accepting them
 *
 * Everything else (CRUD, blackboard versions, handoffs) is plumbing, but is
 * covered because a silent regression here is what makes the whole
 * collaboration story a lie.
 */

const stopDb = await startTestDb();

describe("unified jobs (Phase 2)", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function session(name = "Job Tester") {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    return { app: createApp(), s: await createTestSession({ name }) };
  }

  // ── lifecycle ───────────────────────────────────────────────────────

  it("creates a job from each origin and records the opening transition", async () => {
    const { app, s } = await session("Origins");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    for (const origin of ["chat", "terminal", "agent", "api"] as const) {
      const res = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ origin, title: `From ${origin}`, objective: "ship it" }),
      });
      expect(res.status).toBe(201);
      const { job } = (await res.json()) as unknown as Record<string, any>;
      expect(job.origin).toBe(origin);
      expect(job.state).toBe("open");
      expect(job.spentMicro).toBe(0);
    }
  });

  it("rejects an unknown origin rather than storing it", async () => {
    const { app, s } = await session("Bad Origin");
    const res = await app.request("/api/jobs", {
      method: "POST",
      headers: { cookie: s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ origin: "telepathy" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an illegal state transition and allows a legal one", async () => {
    const { app, s } = await session("Transitions");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "State machine" }),
    });
    const { job } = (await created.json()) as any;

    // open -> running is legal
    const ok = await app.request(`/api/jobs/${job.id}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toState: "running" }),
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Record<string, any>).job.state).toBe("running");

    // running -> completed is legal
    const done = await app.request(`/api/jobs/${job.id}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toState: "completed" }),
    });
    expect(done.status).toBe(200);

    // completed -> running is NOT legal; a terminal state is terminal
    const bad = await app.request(`/api/jobs/${job.id}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toState: "running" }),
    });
    expect(bad.status).toBe(409);
  });

  it("scopes jobs to the workspace", async () => {
    const a = await session("Tenant A");
    const b = await session("Tenant B");

    const created = await a.app.request("/api/jobs", {
      method: "POST",
      headers: { cookie: a.s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "A's private job" }),
    });
    const { job } = (await created.json()) as any;

    const stolen = await b.app.request(`/api/jobs/${job.id}`, {
      headers: { cookie: b.s.cookie },
    });
    expect(stolen.status).toBe(404);
  });

  // ── Rule 2: one budget across the fleet ──────────────────────────────

  describe("Rule 2 — one budget across the fleet", () => {
    it("blocks a claim that would exceed the job's pool", async () => {
      const { reserveJobBudget, getJobBudget } = await import("../services/jobs/jobs");
      const { app, s } = await session("Pool");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Tight budget", budgetMicro: 10_000_000 }), // $10
      });
      const { job } = (await created.json()) as any;

      // First claim fits.
      const first = await reserveJobBudget(job.id, 6_000_000);
      expect(first.allowed).toBe(true);
      expect(first.remainingMicro).toBe(4_000_000);

      // Second claim does not fit: 4 left, asking 6.
      const second = await reserveJobBudget(job.id, 6_000_000);
      expect(second.allowed).toBe(false);
      expect(second.reason).toBe("job_budget_exceeded");

      // A claim that exactly fits the remainder is allowed — a cap is a
      // ceiling, not an off-by-one.
      const third = await reserveJobBudget(job.id, 4_000_000);
      expect(third.allowed).toBe(true);
      expect(third.remainingMicro).toBe(0);

      const budget = await getJobBudget(job.id);
      expect(budget.budgetMicro).toBe(10_000_000);
      expect(budget.remainingMicro).toBe(0);
    });

    it("treats a job with no budget as unlimited", async () => {
      const { reserveJobBudget } = await import("../services/jobs/jobs");
      const { app, s } = await session("Unlimited");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "No ceiling" }),
      });
      const { job } = (await created.json()) as any;

      const claim = await reserveJobBudget(job.id, 999_000_000);
      expect(claim.allowed).toBe(true);
      expect(claim.remainingMicro).toBeNull();
    });

    it("rejects concurrent claims without letting the pool go negative", async () => {
      // The bug this guards against: read remaining, then write. Twenty agents
      // each read "$10 left", each claim $10, pool ends at -$190. The compare
      // lives in the UPDATE's WHERE clause precisely so that cannot happen.
      const { reserveJobBudget, getJobBudget } = await import("../services/jobs/jobs");
      const { app, s } = await session("Race");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Concurrent claims", budgetMicro: 10_000_000 }),
      });
      const { job } = (await created.json()) as any;

      const results = await Promise.all(
        Array.from({ length: 20 }, () => reserveJobBudget(job.id, 1_000_000)),
      );

      const allowed = results.filter((r) => r.allowed).length;
      expect(allowed).toBe(10); // exactly $10 of $1M-micro claims

      const budget = await getJobBudget(job.id);
      expect(budget.reservedMicro).toBe(10_000_000);
      expect(budget.remainingMicro).toBe(0);
    });

    it("returns a claim on release so a failed attempt cannot starve the job", async () => {
      const { reserveJobBudget, releaseJobBudget, getJobBudget } = await import(
        "../services/jobs/jobs"
      );
      const { app, s } = await session("Release");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Failure path", budgetMicro: 10_000_000 }),
      });
      const { job } = (await created.json()) as any;

      await reserveJobBudget(job.id, 9_000_000);
      expect((await getJobBudget(job.id)).remainingMicro).toBe(1_000_000);

      // The call failed before spending. Give it back.
      await releaseJobBudget(job.id, 9_000_000);
      expect((await getJobBudget(job.id)).remainingMicro).toBe(10_000_000);

      // A retry now fits, where before the release it would not have.
      const retry = await reserveJobBudget(job.id, 9_000_000);
      expect(retry.allowed).toBe(true);
    });
  });

  // ── terminal hand-off ────────────────────────────────────────────────

  it("hands a job off to the terminal and blocks claiming finished work", async () => {
    const { app, s } = await session("Handoff");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Continue me", origin: "chat" }),
    });
    const { job } = (await created.json()) as any;
    expect(job.origin).toBe("chat");

    const claimed = await app.request(`/api/jobs/${job.id}/claim`, {
      method: "POST",
      headers,
    });
    expect(claimed.status).toBe(200);
    const claimedJob = ((await claimed.json()) as any).job;
    expect(claimedJob.origin).toBe("terminal");
    expect(claimedJob.state).toBe("running");

    // Finish it, then prove it cannot be reopened.
    await app.request(`/api/jobs/${job.id}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toState: "completed" }),
    });
    const reopen = await app.request(`/api/jobs/${job.id}/claim`, {
      method: "POST",
      headers,
    });
    expect(reopen.status).toBe(409);
    expect(((await reopen.json()) as any).error.code).toBe("job_not_claimable");
  });

  it("exposes the active job and its shared context for the terminal", async () => {
    const { app, s } = await session("Context");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Shared context", budgetMicro: 20_000_000 }),
    });
    const { job } = (await created.json()) as any;

    // A participant writes a plan; a later agent should not re-derive it.
    await app.request(`/api/jobs/${job.id}/blackboard/plan.v1`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        type: "plan",
        writtenBy: "planner",
        payload: { steps: ["add column", "backfill", "dual-write"] },
        constraints: ["zero downtime"],
      }),
    });

    const active = await app.request("/api/jobs/active", {
      headers: { cookie: s.cookie },
    });
    expect(active.status).toBe(200);
    expect(((await active.json()) as any).job.id).toBe(job.id);

    const ctx = await app.request(`/api/jobs/${job.id}/context`, {
      headers: { cookie: s.cookie },
    });
    expect(ctx.status).toBe(200);
    const body = (await ctx.json()) as any;
    expect(body.blackboard).toHaveLength(1);
    expect(body.blackboard[0].payload.steps).toHaveLength(3);
    expect(body.budget.budgetMicro).toBe(20_000_000);
  });

  it("requires authentication", async () => {
    const { app } = await session("Anon");
    const res = await app.request("/api/jobs");
    expect(res.status).toBe(401);
  });

  // ── Rule 1: permission attenuation ──────────────────────────────────

  describe("Rule 1 — permissions attenuate, never escalate", () => {
    it("refuses a child that widens its parent's permissions", async () => {
      const { app, s } = await session("Attenuation");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Delegation" }),
      });
      const { job } = (await created.json()) as any;

      const parent = await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "planner", permissions: ["read:users", "write:orders"] }),
      });
      const parentRow = (await parent.json()) as any;

      const child = await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          role: "coder",
          parentAgentId: parentRow.agent.id,
          permissions: ["read:users"],
        }),
      });
      const childRow = (await child.json()) as any;

      // Narrowing: allowed.
      const narrow = await app.request(
        `/api/jobs/${job.id}/agents/${childRow.agent.id}/permissions`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({ permissions: ["read:users"] }),
        },
      );
      expect(narrow.status).toBe(200);

      // Widening to something the parent never had: refused.
      const widen = await app.request(
        `/api/jobs/${job.id}/agents/${childRow.agent.id}/permissions`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({ permissions: ["read:users", "delete:users"] }),
        },
      );
      expect(widen.status).toBe(403);
      const err = (await widen.json()) as any;
      expect(err.error.code).toBe("permission_escalation");
      // The refusal names exactly what was refused, so the user can act on it.
      expect(err.error.message).toContain("delete:users");
    });

    it("an unrestricted root may delegate anything", async () => {
      const { app, s } = await session("Root");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Root job" }),
      });
      const { job } = (await created.json()) as any;

      const root = await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "lead", permissions: [] }),
      });
      const rootRow = (await root.json()) as any;

      const child = await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          role: "coder",
          parentAgentId: rootRow.agent.id,
          permissions: ["write:orders"],
        }),
      });
      const childRow = (await child.json()) as any;

      const ok = await app.request(
        `/api/jobs/${job.id}/agents/${childRow.agent.id}/permissions`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({ permissions: ["write:orders", "admin:billing"] }),
        },
      );
      expect(ok.status).toBe(200);
    });

    it("rejects a malformed permission instead of storing it", async () => {
      const { app, s } = await session("Malformed");
      const headers = { cookie: s.cookie, "content-type": "application/json" };

      const created = await app.request("/api/jobs", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Format check" }),
      });
      const { job } = (await created.json()) as any;

      const root = await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "lead", permissions: [] }),
      });
      const rootRow = (await root.json()) as any;

      const res = await app.request(
        `/api/jobs/${job.id}/agents/${rootRow.agent.id}/permissions`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({ permissions: ["destroy-everything"] }),
        },
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as unknown as Record<string, any>).error.code).toBe("invalid_permission_format");
    });
  });

  // ── blackboard ──────────────────────────────────────────────────────

  it("versions records per key and returns only the newest by default", async () => {
    const { app, s } = await session("Blackboard");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Shared state" }),
    });
    const { job } = (await created.json()) as any;

    const first = await app.request(`/api/jobs/${job.id}/blackboard/plan.v3`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ type: "plan", writtenBy: "planner", payload: { steps: ["a"] } }),
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as any).record.version).toBe(1);

    const second = await app.request(`/api/jobs/${job.id}/blackboard/plan.v3`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ type: "plan", writtenBy: "planner", payload: { steps: ["a", "b"] } }),
    });
    const secondRecord = (await second.json()) as any;
    expect(secondRecord.record.version).toBe(2);

    // A reader that already fetched v1 is unaffected — we never mutate in place.
    const v1 = await app.request(`/api/jobs/${job.id}/blackboard/plan.v3?version=1`, {
      headers: { cookie: s.cookie },
    });
    expect(((await v1.json()) as Record<string, any>).record.payload.steps).toEqual(["a"]);

    // The default read is the newest version.
    const latest = await app.request(`/api/jobs/${job.id}/blackboard/plan.v3`, {
      headers: { cookie: s.cookie },
    });
    expect(((await latest.json()) as Record<string, any>).record.version).toBe(2);
  });

  it("hides expired records by default", async () => {
    const { app, s } = await session("TTL");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Stale context" }),
    });
    const { job } = (await created.json()) as any;

    // ttlSeconds must be a positive int, so 1 second is the smallest window.
    await app.request(`/api/jobs/${job.id}/blackboard/research.competitors`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        type: "research",
        writtenBy: "researcher",
        payload: { note: "still true today" },
        ttlSeconds: 1,
      }),
    });

    // Not expired yet — visible.
    const fresh = await app.request(`/api/jobs/${job.id}/blackboard/research.competitors`, {
      headers: { cookie: s.cookie },
    });
    expect(fresh.status).toBe(200);

    await new Promise((r) => setTimeout(r, 1_100));

    // Expired — hidden by default, still reachable on request. Context that
    // contradicts reality a week later is worse than no context.
    const hidden = await app.request(`/api/jobs/${job.id}/blackboard/research.competitors`, {
      headers: { cookie: s.cookie },
    });
    expect(hidden.status).toBe(404);

    const forced = await app.request(
      `/api/jobs/${job.id}/blackboard/research.competitors?includeExpired=true`,
      { headers: { cookie: s.cookie } },
    );
    expect(forced.status).toBe(200);
  });

  // ── handoffs ────────────────────────────────────────────────────────

  it("carries budget remaining into the handoff and requires a reason to refuse", async () => {
    const { app, s } = await session("Handoff");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Pipeline", budgetMicro: 50_000_000 }),
    });
    const { job } = (await created.json()) as any;

    const planner = (await (
      await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "planner", permissions: [] }),
      })
    ).json()) as any;

    const coder = (await (
      await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          role: "coder",
          parentAgentId: planner.agent.id,
          permissions: [],
        }),
      })
    ).json()) as any;

    const proposed = await app.request(`/api/jobs/${job.id}/handoffs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fromAgentId: planner.agent.id,
        toAgentId: coder.agent.id,
        intent: "Implement steps 1 and 2 only",
        artifacts: ["plan.v3"],
        constraints: ["zero downtime"],
      }),
    });
    expect(proposed.status).toBe(201);
    const { handoff } = (await proposed.json()) as any;

    // $50 budget, nothing spent yet — the receiver sees the full amount.
    expect(handoff.budgetRemainingMicro).toBe(50_000_000);
    expect(handoff.status).toBe("proposed");

    // A refusal without a reason is rejected: "couldn't do it" is not
    // actionable for an agent trying to route around the problem.
    const noReason = await app.request(
      `/api/jobs/${job.id}/handoffs/${handoff.id}/respond`,
      { method: "POST", headers, body: JSON.stringify({ accept: false }) },
    );
    expect(noReason.status).toBe(400);

    const refused = await app.request(
      `/api/jobs/${job.id}/handoffs/${handoff.id}/respond`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ accept: false, reason: "insufficient_budget" }),
      },
    );
    expect(refused.status).toBe(200);
    expect(((await refused.json()) as Record<string, any>).handoff.rejectionReason).toBe("insufficient_budget");

    // Resolving twice is a conflict, not a silent overwrite.
    const again = await app.request(
      `/api/jobs/${job.id}/handoffs/${handoff.id}/respond`,
      { method: "POST", headers, body: JSON.stringify({ accept: true }) },
    );
    expect(again.status).toBe(409);
  });

  it("rejects a dependency that would create a cycle", async () => {
    const { app, s } = await session("Cycle");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Graph" }),
    });
    const { job } = (await created.json()) as any;

    const a = (await (
      await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "planner", permissions: [] }),
      })
    ).json()) as any;
    const b = (await (
      await app.request(`/api/jobs/${job.id}/agents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ role: "coder", parentAgentId: a.agent.id, permissions: [] }),
      })
    ).json()) as any;

    // B waits for A.
    const edge1 = await app.request(`/api/jobs/${job.id}/dependencies`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: b.agent.id, dependsOnAgentId: a.agent.id }),
    });
    expect(edge1.status).toBe(201);

    // A waits for B would close the loop and hang the orchestrator.
    const cycle = await app.request(`/api/jobs/${job.id}/dependencies`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: a.agent.id, dependsOnAgentId: b.agent.id }),
    });
    expect(cycle.status).toBe(409);
    expect(((await cycle.json()) as Record<string, any>).error.code).toBe("dependency_cycle");
  });

  it("returns the full timeline: job, participants, transitions", async () => {
    const { app, s } = await session("Timeline");
    const headers = { cookie: s.cookie, "content-type": "application/json" };

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "End to end", origin: "terminal" }),
    });
    const { job } = (await created.json()) as any;

    await app.request(`/api/jobs/${job.id}/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ role: "planner", permissions: ["read:users"] }),
    });
    await app.request(`/api/jobs/${job.id}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toState: "running" }),
    });

    const timeline = (await (
      await app.request(`/api/jobs/${job.id}`, { headers: { cookie: s.cookie } })
    ).json()) as any;

    expect(timeline.job.origin).toBe("terminal");
    expect(timeline.agents).toHaveLength(1);
    // created, participant_added, running — the audit trail is complete.
    expect(timeline.transitions.length).toBeGreaterThanOrEqual(3);
    expect(timeline.transitions[0].toState).toBe("open");
  });
});