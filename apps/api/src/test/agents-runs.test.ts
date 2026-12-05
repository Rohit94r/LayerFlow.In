import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 agent runs (D8, D1, kill switch, project link, jobs reliability, email).
 *
 * The model, the email sender, the PDF renderer and the queue's `enqueue` are
 * mocked: no provider is called, nothing is mailed, and no agent job lands in
 * the shared Redis queue. Everything else is real, on a fresh PGlite.
 */

const M = vi.hoisted(() => ({
  executeRun: vi.fn(),
  sendEmail: vi.fn(),
  renderPdf: vi.fn(),
  enqueue: vi.fn(),
  projectContext: vi.fn(),
}));

vi.mock("../services/runs/execute", () => ({ executeRun: M.executeRun }));
vi.mock("../services/email/agent-summary", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendAgentRunSummaryEmail: M.sendEmail,
}));
vi.mock("../services/agents/render", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  renderResultPdf: M.renderPdf,
}));
vi.mock("../jobs/queues", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueue: M.enqueue,
}));
vi.mock("../services/agents/project-context-hook", () => ({
  getProjectContextText: M.projectContext,
}));

const stopDb = await startTestDb();

function modelReply(output: string, status: "succeeded" | "failed" = "succeeded") {
  return {
    run: {
      id: `run_fake_${Math.random().toString(36).slice(2, 8)}`,
      status,
      output: status === "succeeded" ? output : null,
      errorMessage: status === "succeeded" ? null : "provider exploded",
      provider: "openai",
      model: "gpt-4o-mini",
      inputTokens: 10,
      outputTokens: 5,
      costMicro: 100,
    },
    streamed: false,
  };
}

describe("V1 agent runs", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    const { closeQueues } = await import("../jobs/queues");
    await closeQueues();
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  beforeEach(() => {
    M.executeRun.mockReset();
    M.sendEmail.mockReset().mockResolvedValue(undefined);
    M.renderPdf.mockReset().mockResolvedValue(Buffer.from("%PDF-1.4"));
    M.enqueue.mockReset().mockResolvedValue("job-test");
    M.projectContext.mockReset().mockResolvedValue("");
  });

  afterEach(() => {
    delete process.env.AGENTS_PAUSED;
  });

  async function setup(name: string, agent: Record<string, unknown> = {}) {
    const { createTestSession } = await import("./auth");
    const { createAgent } = await import("../services/agents/agents");
    const s = await createTestSession({ name });
    const created = await createAgent(s.workspaceId, {
      userId: s.userId,
      name,
      role: "custom",
      systemPrompt: "You are a test agent.",
      modelId: "gpt-4o-mini",
      ...agent,
    });
    return { s, agent: created };
  }

  async function queue(s: { workspaceId: string; userId: string }, agentId: string, content = "Do the thing.") {
    const { queueAgentRun } = await import("../services/agents/agents");
    const run = await queueAgentRun({ workspaceId: s.workspaceId, userId: s.userId, agentId, content });
    return {
      run,
      payload: { agentRunId: run.id, agentId, workspaceId: s.workspaceId, userId: s.userId },
    };
  }

  async function loadRun(id: string) {
    const { db } = await import("../db/client");
    const { agentRuns } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const row = await db.query.agentRuns.findFirst({ where: eq(agentRuns.id, id) });
    return row!;
  }

  async function stepsOf(runId: string) {
    const { db } = await import("../db/client");
    const { agentSteps } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    return db.query.agentSteps.findMany({ where: eq(agentSteps.runId, runId) });
  }

  // ── D8: worker-only, atomic claim, cap ───────────────────────────────

  it("two concurrent claims of one run yield exactly one running run", async () => {
    const { claimAgentRun } = await import("../jobs/processors/agent");
    const { s, agent } = await setup("Claim");
    const { run } = await queue(s, agent.id);

    const results = await Promise.all([
      claimAgentRun(run.id, s.workspaceId, 5),
      claimAgentRun(run.id, s.workspaceId, 5),
    ]);

    expect(results.filter((r) => r.kind === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r.kind === "gone")).toHaveLength(1);
    const row = await loadRun(run.id);
    expect(row.status).toBe("running");
    expect(row.heartbeatAt).toBeTruthy();
  });

  it("holds the per-workspace cap under concurrent claims, and a run over it waits instead of failing", async () => {
    const { claimAgentRun, runAgent, BUSY_REQUEUE_DELAY_MS } = await import("../jobs/processors/agent");
    const { s, agent } = await setup("Cap");
    const runs = await Promise.all([1, 2, 3, 4].map(() => queue(s, agent.id)));

    const results = await Promise.all(runs.map(({ run }) => claimAgentRun(run.id, s.workspaceId, 2)));
    expect(results.filter((r) => r.kind === "claimed")).toHaveLength(2);
    expect(results.filter((r) => r.kind === "busy")).toHaveLength(2);

    // Through the processor with the default cap (2): re-queued with a delay.
    const waiting = runs.find((_, i) => results[i].kind === "busy")!;
    M.enqueue.mockClear();
    await runAgent(waiting.payload);
    expect(M.enqueue).toHaveBeenCalledWith("agent", waiting.payload, { delay: BUSY_REQUEUE_DELAY_MS });
    expect((await loadRun(waiting.run.id)).status).toBe("queued");
    expect(M.executeRun).not.toHaveBeenCalled();
  });

  it("the API never runs an agent in-process: a queued run stays queued with no worker", async () => {
    const { s, agent } = await setup("NoFallback");
    const { run } = await queue(s, agent.id);
    expect(M.enqueue).toHaveBeenCalledWith("agent", expect.objectContaining({ agentRunId: run.id }), { jobId: `agentrun_${run.id}` });

    await new Promise((resolve) => setTimeout(resolve, 1_700));

    expect((await loadRun(run.id)).status).toBe("queued");
    expect(M.executeRun).not.toHaveBeenCalled();
  });

  it("answers 503 and fails the run when the queue is down", async () => {
    const { createApp } = await import("../app");
    const { getJob } = await import("../services/jobs/jobs");
    const { s, agent } = await setup("QueueDown");
    M.enqueue.mockRejectedValueOnce(new Error("redis down"));

    const res = await createApp().request(`/api/agents/${agent.id}/runs`, {
      method: "POST",
      headers: { cookie: s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "Go" }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("queue_unavailable");

    const { listAgentRuns } = await import("../services/agents/agents");
    const [run] = await listAgentRuns(s.workspaceId, agent.id);
    expect(run.status).toBe("failed");
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("failed");
  });

  it("refuses a jobId from another workspace", async () => {
    const { createJob } = await import("../services/jobs/jobs");
    const { queueAgentRun } = await import("../services/agents/agents");
    const { s, agent } = await setup("JobTenant");
    const other = await setup("JobTenantOther");
    const foreign = await createJob(other.s.workspaceId, other.s.userId, { origin: "chat" });

    await expect(
      queueAgentRun({ workspaceId: s.workspaceId, userId: s.userId, agentId: agent.id, content: "x", jobId: foreign.id }),
    ).rejects.toMatchObject({ status: 404 });
  });

  // ── Kill switch ──────────────────────────────────────────────────────

  it("kill switch: manual runs get 503, queued runs fail without retrying, schedules skip", async () => {
    const { createApp } = await import("../app");
    const { runAgent } = await import("../jobs/processors/agent");
    const { processAgentScheduled } = await import("../jobs/processors/agent-scheduled");
    const { listAgentRuns } = await import("../services/agents/agents");
    const { AGENTS_PAUSED_MESSAGE } = await import("../jobs/platform-flags");
    const { s, agent } = await setup("Paused");
    const { run, payload } = await queue(s, agent.id);

    process.env.AGENTS_PAUSED = "true";

    const res = await createApp().request(`/api/agents/${agent.id}/runs`, {
      method: "POST",
      headers: { cookie: s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "Go" }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("agents_paused");

    await expect(runAgent(payload)).resolves.toBeUndefined();
    const row = await loadRun(run.id);
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe(AGENTS_PAUSED_MESSAGE);
    expect(M.executeRun).not.toHaveBeenCalled();

    const before = (await listAgentRuns(s.workspaceId, agent.id)).length;
    await processAgentScheduled({ data: { agentId: agent.id, workspaceId: s.workspaceId } } as never);
    expect((await listAgentRuns(s.workspaceId, agent.id)).length).toBe(before);
  });

  it("admin agentsPaused setting pauses the worker; a suspended owner's runs are skipped", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { AGENTS_PAUSED_MESSAGE, OWNER_SUSPENDED_MESSAGE } = await import("../jobs/platform-flags");
    const { updatePlatformSettings } = await import("../services/platform/settings");
    const { invalidateSuspendedUsersCache } = await import("../services/platform/suspension");
    const { users } = await import("../db/schema/auth");
    const { db } = await import("../db/client");
    const { eq } = await import("drizzle-orm");

    const paused = await setup("AdminPaused");
    const p = await queue(paused.s, paused.agent.id);
    await updatePlatformSettings({ agentsPaused: true }, null);
    try {
      await runAgent(p.payload);
      const row = await loadRun(p.run.id);
      expect(row.status).toBe("failed");
      expect(row.errorMessage).toBe(AGENTS_PAUSED_MESSAGE);
    } finally {
      await updatePlatformSettings({ agentsPaused: false }, null);
    }

    const susp = await setup("OwnerSuspended");
    const q = await queue(susp.s, susp.agent.id);
    await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, susp.s.userId));
    invalidateSuspendedUsersCache();
    try {
      await runAgent(q.payload);
      const row = await loadRun(q.run.id);
      expect(row.status).toBe("failed");
      expect(row.errorMessage).toBe(OWNER_SUSPENDED_MESSAGE);
      expect(M.executeRun).not.toHaveBeenCalled();
    } finally {
      await db.update(users).set({ suspendedAt: null }).where(eq(users.id, susp.s.userId));
      invalidateSuspendedUsersCache();
    }
  });

  it("a scheduled fire queues one run with no user (storm guard on repeat)", async () => {
    const { processAgentScheduled } = await import("../jobs/processors/agent-scheduled");
    const { listAgentRuns } = await import("../services/agents/agents");
    const { s, agent } = await setup("ScheduledFire");

    await processAgentScheduled({ data: { agentId: agent.id, workspaceId: s.workspaceId } } as never);
    // Storm guard: a second fire while one is queued does nothing.
    await processAgentScheduled({ data: { agentId: agent.id, workspaceId: s.workspaceId } } as never);

    const runs = await listAgentRuns(s.workspaceId, agent.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("queued");
    expect(M.enqueue).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ agentRunId: runs[0].id, userId: undefined }),
      { jobId: `agentrun_${runs[0].id}` },
    );
  });

  // ── Processor ────────────────────────────────────────────────────────

  it("a run succeeds, completes its job, skips the exact cache, records latency and emails once", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { getJob } = await import("../services/jobs/jobs");
    const { db } = await import("../db/client");
    const { agentRuns } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const { s, agent } = await setup("Success");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockResolvedValueOnce(modelReply("All done."));
    await runAgent(payload);

    const row = await loadRun(run.id);
    expect(row.status).toBe("succeeded");
    expect(row.output).toBe("All done.");
    expect(typeof row.runLatencyMs).toBe("number");
    expect(row.emailSentAt).toBeTruthy();
    expect(M.executeRun).toHaveBeenCalledWith(expect.objectContaining({ skipCache: true }));
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("completed");
    expect(M.sendEmail).toHaveBeenCalledTimes(1);

    // A redelivered job for the same run must not mail the result twice.
    await db.update(agentRuns).set({ status: "queued" }).where(eq(agentRuns.id, run.id));
    M.executeRun.mockResolvedValueOnce(modelReply("All done again."));
    await runAgent(payload);
    expect((await loadRun(run.id)).status).toBe("succeeded");
    expect(M.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("notes a missing PDF in the email instead of failing or retrying", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { s, agent } = await setup("NoPdf");
    const { run, payload } = await queue(s, agent.id);
    M.renderPdf.mockRejectedValueOnce(new Error("pdf_no_browser"));
    M.executeRun.mockResolvedValueOnce(modelReply("Result body."));

    await runAgent(payload);

    expect((await loadRun(run.id)).status).toBe("succeeded");
    expect(M.renderPdf).toHaveBeenCalledTimes(1);
    expect(M.sendEmail).toHaveBeenCalledTimes(1);
    const email = M.sendEmail.mock.calls[0][0];
    expect(email.attachment).toBeNull();
    expect(email.summary).toContain("No PDF attached");
  });

  it("refuses a tool outside the cloud allowlist, whatever the agent's permissions say", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { s, agent } = await setup("D1Refusal", {
      tools: ["shell"],
      permissions: [{ key: "shell", label: "Shell", mode: "allow_always" }],
    });
    const { run, payload } = await queue(s, agent.id);

    M.executeRun
      .mockResolvedValueOnce(modelReply('TOOL_CALL: shell({"command": "cat /etc/passwd"})'))
      .mockResolvedValueOnce(modelReply("Finished without it."));
    await runAgent(payload);

    const steps = await stepsOf(run.id);
    const denied = steps.find((st) => st.type === "tool.denied");
    expect(denied?.data).toMatchObject({ tool: "shell" });
    expect(steps.some((st) => st.type === "tool.call")).toBe(false);
    const secondCall = M.executeRun.mock.calls[1][0];
    expect(secondCall.messages.some((m: any) => m.role === "tool" && /not available to cloud agents/.test(m.content))).toBe(true);
    expect((await loadRun(run.id)).status).toBe("succeeded");
  });

  it("cancelling a running run stops it at the next step, without running the tool or emailing", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { cancelAgentRun, RUN_CANCELLED_MESSAGE } = await import("../services/agents/agents");
    const { getJob } = await import("../services/jobs/jobs");
    const { s, agent } = await setup("CancelMid");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockImplementationOnce(async () => {
      // The user presses Cancel while the model call is in flight.
      const flagged = await cancelAgentRun(s.workspaceId, agent.id, run.id);
      expect(flagged.status).toBe("running");
      expect(flagged.cancelRequestedAt).toBeTruthy();
      return modelReply('TOOL_CALL: fetch_url({"url": "http://127.0.0.1:1/"})');
    });
    await runAgent(payload);

    const row = await loadRun(run.id);
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe(RUN_CANCELLED_MESSAGE);
    expect(M.executeRun).toHaveBeenCalledTimes(1);
    const steps = await stepsOf(run.id);
    expect(steps.some((st) => st.type === "tool.call")).toBe(false);
    expect(steps.some((st) => st.type === "agent.cancelled")).toBe(true);
    expect(M.sendEmail).not.toHaveBeenCalled();
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("failed");
  });

  it("a cancel pressed during the final model call (no tool) is not reported as a success", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { cancelAgentRun, RUN_CANCELLED_MESSAGE } = await import("../services/agents/agents");
    const { s, agent } = await setup("CancelFinal");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockImplementationOnce(async () => {
      await cancelAgentRun(s.workspaceId, agent.id, run.id);
      return modelReply("All done, nothing to call.");
    });
    await runAgent(payload);

    const row = await loadRun(run.id);
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe(RUN_CANCELLED_MESSAGE);
    expect(M.sendEmail).not.toHaveBeenCalled();
  });

  it("cancel route: queued and waiting runs stop now, finished is 409, unknown is 404", async () => {
    const { createApp } = await import("../app");
    const { runAgent } = await import("../jobs/processors/agent");
    const { db } = await import("../db/client");
    const { agentClarifications, agentRuns } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const app = createApp();
    const { s, agent } = await setup("CancelRoute");
    const headers = { cookie: s.cookie };
    const cancel = (runId: string) =>
      app.request(`/api/agents/${agent.id}/runs/${runId}/cancel`, { method: "POST", headers });

    const queued = await queue(s, agent.id);
    const res = await cancel(queued.run.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.run.status).toBe("failed");
    expect(body.run.cancelRequestedAt).toBeTruthy();
    // The worker that later picks the job up finds nothing to claim.
    await runAgent(queued.payload);
    expect(M.executeRun).not.toHaveBeenCalled();

    const waiting = await queue(s, agent.id);
    await db.update(agentRuns).set({ status: "waiting_input" }).where(eq(agentRuns.id, waiting.run.id));
    await db.insert(agentClarifications).values({
      workspaceId: s.workspaceId,
      agentId: agent.id,
      runId: waiting.run.id,
      reason: "Need a budget",
    });
    expect((await cancel(waiting.run.id)).status).toBe(200);
    const clarification = await db.query.agentClarifications.findFirst({
      where: eq(agentClarifications.runId, waiting.run.id),
    });
    expect(clarification?.status).toBe("cancelled");

    expect((await cancel(queued.run.id)).status).toBe(409);
    expect((await cancel("arun_does_not_exist")).status).toBe(404);
  });

  it("injects the project's context into the system prompt when the run has a project", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { db } = await import("../db/client");
    const { domains, projects } = await import("../db/schema/workspace");
    const { createTestSession } = await import("./auth");
    const { createAgent } = await import("../services/agents/agents");
    const s = await createTestSession({ name: "ProjectRun" });
    const [domain] = await db.insert(domains).values({ workspaceId: s.workspaceId, name: "Web", slug: "web-run" }).returning();
    const [project] = await db
      .insert(projects)
      .values({ workspaceId: s.workspaceId, domainId: domain.id, name: "Site" })
      .returning();
    const agent = await createAgent(s.workspaceId, {
      userId: s.userId,
      name: "ProjectAgent",
      role: "custom",
      systemPrompt: "Base prompt.",
      modelId: "gpt-4o-mini",
      projectId: project.id,
    });
    const { run, payload } = await queue(s, agent.id);
    expect(run.projectId).toBe(project.id);

    M.projectContext.mockResolvedValue("PROJECT FACTS: ships on Fridays");
    M.executeRun.mockResolvedValueOnce(modelReply("ok"));
    await runAgent(payload);

    expect(M.projectContext).toHaveBeenCalledWith(s.workspaceId, project.id);
    const system = M.executeRun.mock.calls[0][0].messages[0];
    expect(system.role).toBe("system");
    expect(system.content).toContain("Base prompt.");
    expect(system.content).toContain("PROJECT FACTS: ships on Fridays");
  });

  it("a template agent whose model call fails is marked failed, not left running", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { getJob } = await import("../services/jobs/jobs");
    const { s, agent } = await setup("TemplateFail", { templateKey: "job_finder", role: "job_apply" });
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockResolvedValueOnce(modelReply("", "failed"));
    await expect(runAgent(payload)).rejects.toThrow("provider exploded");

    const row = await loadRun(run.id);
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe("provider exploded");
    expect(M.executeRun).toHaveBeenCalledWith(expect.objectContaining({ skipCache: true }));
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("failed");
  });

  it("trimming the conversation keeps the system prompt and the goal", async () => {
    const { trimHistory } = await import("../jobs/processors/agent");
    const history = [
      { role: "system" as const, content: "system" },
      { role: "user" as const, content: "THE GOAL" },
      ...Array.from({ length: 23 }, (_, i) => ({ role: "assistant" as const, content: `turn ${i}` })),
    ];
    trimHistory(history);
    expect(history).toHaveLength(15);
    expect(history[0].content).toBe("system");
    expect(history[1].content).toBe("THE GOAL");
    expect(history[14].content).toBe("turn 22");
  });

  // ── Scheduler hardening ──────────────────────────────────────────────

  async function notificationsFor(agentId: string) {
    const { db } = await import("../db/client");
    const { notifications } = await import("../db/schema/community");
    const { eq } = await import("drizzle-orm");
    return db.select().from(notifications).where(eq(notifications.agentId, agentId));
  }

  function fire(agentId: string, workspaceId: string, millis: number) {
    return {
      id: `repeat:agent:${agentId}:${millis}`,
      opts: { prevMillis: millis },
      timestamp: millis + 5,
      data: { agentId, workspaceId },
    } as never;
  }

  it("one scheduled fire delivered twice creates one run; the next fire creates another", async () => {
    const { processAgentScheduled, scheduledFireTime } = await import("../jobs/processors/agent-scheduled");
    const { listAgentRuns } = await import("../services/agents/agents");
    const { db } = await import("../db/client");
    const { agentRuns } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const { s, agent } = await setup("FireDedupe");
    const at = Date.UTC(2026, 11, 5, 9, 0, 0);

    await processAgentScheduled(fire(agent.id, s.workspaceId, at));
    const [first] = await listAgentRuns(s.workspaceId, agent.id);
    expect(first.occurrenceKey).toBe(`${agent.id}:${at}`);
    // The first run finishes, so the storm guard no longer covers a redelivery.
    await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, first.id));

    await processAgentScheduled(fire(agent.id, s.workspaceId, at));
    expect(await listAgentRuns(s.workspaceId, agent.id)).toHaveLength(1);

    // Two deliveries racing each other still give one run.
    const { queueAgentRun } = await import("../services/agents/agents");
    const raced = await Promise.allSettled([
      queueAgentRun({ workspaceId: s.workspaceId, agentId: agent.id, content: "x", occurrenceKey: `${agent.id}:${at + 1}` }),
      queueAgentRun({ workspaceId: s.workspaceId, agentId: agent.id, content: "x", occurrenceKey: `${agent.id}:${at + 1}` }),
    ]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raced.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "duplicate_occurrence" } });
    await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.agentId, agent.id));

    await processAgentScheduled(fire(agent.id, s.workspaceId, at + 3_600_000));
    expect(await listAgentRuns(s.workspaceId, agent.id)).toHaveLength(3);

    // The fire time comes from prevMillis, else the job id, else the timestamp.
    expect(scheduledFireTime({ id: "repeat:agent:x:1764925200000", opts: {}, timestamp: 1 } as never)).toBe(1764925200000);
    expect(scheduledFireTime({ id: "manual", opts: {}, timestamp: 42 } as never)).toBe(42);
  });

  it("creates exactly one in-app notification per run, however often the finish path runs", async () => {
    const { runAgent, notifyRunFinished } = await import("../jobs/processors/agent");
    const { s, agent } = await setup("NotifyOnce");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockResolvedValueOnce(modelReply("Done."));
    await runAgent(payload);
    expect((await loadRun(run.id)).notifiedAt).toBeTruthy();

    // A second finish of the same run (redelivery, a racing path) adds nothing.
    const again = { runId: run.id, agentId: agent.id, agentName: agent.name, workspaceId: s.workspaceId, userId: s.userId };
    await Promise.all([
      notifyRunFinished({ ...again, status: "agent_run_completed" }),
      notifyRunFinished({ ...again, status: "agent_run_failed" }),
    ]);
    expect(await notificationsFor(agent.id)).toHaveLength(1);
  });

  it("a transient failure is retried once, without notifying or emailing until the retry finishes", async () => {
    const { runAgent, RUN_RETRY_DELAY_MS, agentRunJobId } = await import("../jobs/processors/agent");
    const { getJob } = await import("../services/jobs/jobs");
    const { s, agent } = await setup("RetryOk");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun.mockRejectedValueOnce(Object.assign(new Error("Upstream 503 Service Unavailable"), { status: 503 }));
    M.enqueue.mockClear();
    await runAgent(payload);

    let row = await loadRun(run.id);
    expect(row.status).toBe("queued");
    expect(row.attempt).toBe(2);
    expect(M.enqueue).toHaveBeenCalledWith("agent", payload, { delay: RUN_RETRY_DELAY_MS, jobId: agentRunJobId(run.id, 2) });
    expect(agentRunJobId(run.id, 2)).not.toContain(":");
    expect(M.sendEmail).not.toHaveBeenCalled();
    expect(await notificationsFor(agent.id)).toHaveLength(0);
    expect((await stepsOf(run.id)).some((st) => st.type === "agent.retry_scheduled")).toBe(true);

    M.executeRun.mockResolvedValueOnce(modelReply("Recovered."));
    await runAgent(payload);
    row = await loadRun(run.id);
    expect(row.status).toBe("succeeded");
    expect(row.deadLetteredAt).toBeNull();
    expect(M.sendEmail).toHaveBeenCalledTimes(1);
    expect(await notificationsFor(agent.id)).toHaveLength(1);
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("completed");
  });

  it("a run that fails again after its retry is dead-lettered with the reason, and notifies once", async () => {
    const { runAgent } = await import("../jobs/processors/agent");
    const { getJob } = await import("../services/jobs/jobs");
    const { s, agent } = await setup("RetryDead");
    const { run, payload } = await queue(s, agent.id);

    M.executeRun
      .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
      .mockRejectedValueOnce(Object.assign(new Error("Too Many Requests"), { status: 429 }));
    await runAgent(payload);
    expect((await loadRun(run.id)).status).toBe("queued");
    await expect(runAgent(payload)).rejects.toThrow("Too Many Requests");

    const row = await loadRun(run.id);
    expect(row.status).toBe("failed");
    expect(row.attempt).toBe(2);
    expect(row.deadLetteredAt).toBeTruthy();
    expect(row.errorMessage).toBe("Failed after 2 attempts: Too Many Requests");
    expect(M.executeRun).toHaveBeenCalledTimes(2);
    expect(M.sendEmail).toHaveBeenCalledTimes(1);
    expect(await notificationsFor(agent.id)).toHaveLength(1);
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("failed");
  });

  it("a permanent failure is not retried", async () => {
    const { isTransientRunError } = await import("../jobs/processors/agent");
    const { AppError } = await import("../middleware/app-error");
    expect(isTransientRunError(new Error("provider exploded"))).toBe(false);
    expect(isTransientRunError(Object.assign(new Error("bad"), { status: 400 }))).toBe(false);
    expect(isTransientRunError(new AppError(503, "agents_paused", "Agents are paused"))).toBe(false);
    expect(isTransientRunError(new AppError(503, "queue_unavailable", "down"))).toBe(true);
    expect(isTransientRunError(new Error("request timed out"))).toBe(true);
    expect(isTransientRunError("429")).toBe(false);
  });

  // ── Reaper ───────────────────────────────────────────────────────────

  it("the reaper fails runs whose heartbeat stopped, and stranded participants, but not live runs", async () => {
    const { claimAgentRun } = await import("../jobs/processors/agent");
    const { reapStaleRuns, STALE_RUN_MESSAGE } = await import("../jobs/processors/agent-reaper");
    const { addJobAgent, createJob, getJob, setJobAgentStatus, transitionJob } = await import("../services/jobs/jobs");
    const { db } = await import("../db/client");
    const { agentRuns } = await import("../db/schema/agents");
    const { eq, sql } = await import("drizzle-orm");
    const { s, agent } = await setup("Reaper");

    const stale = await queue(s, agent.id);
    const live = await queue(s, agent.id);
    await claimAgentRun(stale.run.id, s.workspaceId, 5);
    await claimAgentRun(live.run.id, s.workspaceId, 5);
    await db
      .update(agentRuns)
      .set({ heartbeatAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(agentRuns.id, stale.run.id));

    // An orchestrated participant left `running` by a dead worker.
    const job = await createJob(s.workspaceId, s.userId, { origin: "agent" });
    const participant = await addJobAgent(s.workspaceId, job.id, { role: "planner" });
    await transitionJob(s.workspaceId, job.id, "running", "test");
    await setJobAgentStatus(s.workspaceId, job.id, participant.id, "running");
    await db.execute(sql`update job_agents set updated_at = now() - interval '1 hour' where id = ${participant.id}`);

    const result = await reapStaleRuns();
    expect(result.runs).toBeGreaterThanOrEqual(1);
    expect(result.participants).toBeGreaterThanOrEqual(1);

    const reaped = await loadRun(stale.run.id);
    expect(reaped.status).toBe("failed");
    expect(reaped.errorMessage).toBe(STALE_RUN_MESSAGE);
    expect((await loadRun(live.run.id)).status).toBe("running");
    expect((await getJob(s.workspaceId, stale.run.jobId!)).state).toBe("failed");
    expect((await getJob(s.workspaceId, job.id)).state).toBe("failed");
  });

  // ── Orchestration ────────────────────────────────────────────────────

  it("an orchestrated job is marked completed when its last participant finishes", async () => {
    const { addJobAgent, createJob, getJob } = await import("../services/jobs/jobs");
    const { orchestrate } = await import("../services/jobs/orchestrator");
    const { agentRunner } = await import("../services/jobs/agent-adapter");
    const { s, agent } = await setup("OrchestrateDone");
    const job = await createJob(s.workspaceId, s.userId, { origin: "agent", objective: "Ship it" });
    await addJobAgent(s.workspaceId, job.id, { role: "planner", agentId: agent.id });
    await addJobAgent(s.workspaceId, job.id, { role: "coder", agentId: agent.id });

    const report = await orchestrate(s.workspaceId, job.id, {
      run: agentRunner({ workspaceId: s.workspaceId, live: false }),
    });

    expect(report.state).toBe("completed");
    expect((await getJob(s.workspaceId, job.id)).state).toBe("completed");
  });
});
