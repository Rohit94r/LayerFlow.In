import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 agent configuration: schedules (D8), the cloud tool allowlist (D1) and
 * the project link. Schedulers go to the real Redis test queue; `enqueue` is
 * mocked so no agent job is left behind in it.
 */

const M = vi.hoisted(() => ({ enqueue: vi.fn() }));
vi.mock("../jobs/queues", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueue: M.enqueue,
}));

const stopDb = await startTestDb();

describe("V1 agent configuration", () => {
  const schedulerIds = new Set<string>();

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    const { closeQueues, getQueue } = await import("../jobs/queues");
    for (const id of schedulerIds) await getQueue().removeJobScheduler(id).catch(() => undefined);
    await closeQueues();
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  beforeEach(() => {
    M.enqueue.mockReset().mockResolvedValue("job-test");
  });

  async function session(name: string) {
    const { createTestSession } = await import("./auth");
    const { createApp } = await import("../app");
    const s = await createTestSession({ name });
    const app = createApp();
    const headers = { cookie: s.cookie, "content-type": "application/json" };
    const post = (path: string, body: unknown) =>
      app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const patch = (path: string, body: unknown) =>
      app.request(path, { method: "PATCH", headers, body: JSON.stringify(body) });
    const get = (path: string) => app.request(path, { headers });
    const del = (path: string) => app.request(path, { method: "DELETE", headers });
    return { s, app, post, patch, get, del };
  }

  /** The agent's scheduler, or undefined. (BullMQ answers a missing id with a bare `{ key }`.) */
  async function scheduler(agentId: string) {
    const { getQueue } = await import("../jobs/queues");
    const { agentSchedulerId } = await import("../jobs/agent-schedules");
    schedulerIds.add(agentSchedulerId(agentId));
    const found = await getQueue().getJobScheduler(agentSchedulerId(agentId));
    return found?.pattern ? found : undefined;
  }

  async function project(workspaceId: string, slug: string) {
    const { db } = await import("../db/client");
    const { domains, projects } = await import("../db/schema/workspace");
    const [domain] = await db.insert(domains).values({ workspaceId, name: slug, slug }).returning();
    const [row] = await db.insert(projects).values({ workspaceId, domainId: domain.id, name: slug }).returning();
    return row;
  }

  // ── Schedules ────────────────────────────────────────────────────────

  it("validates cron and zone the way the scheduler runs them", async () => {
    const { checkAgentSchedule } = await import("../jobs/agent-schedules");
    expect(checkAgentSchedule("*/15 * * * *")).toBeNull();
    expect(checkAgentSchedule("0 9 * * 1-5", "Europe/Berlin")).toBeNull();
    expect(checkAgentSchedule("0 */15 * * * *")).toBeNull();
    expect(checkAgentSchedule("*/10 * * * *")?.code).toBe("cron_too_frequent");
    // Irregular gaps count too: :00 and :05 are five minutes apart.
    expect(checkAgentSchedule("0,5 * * * *")?.code).toBe("cron_too_frequent");
    expect(checkAgentSchedule("*/30 * * * * *")?.code).toBe("cron_too_frequent");
    expect(checkAgentSchedule("every hour")?.code).toBe("invalid_cron");
    expect(checkAgentSchedule("61 * * * *")?.code).toBe("invalid_cron");
    expect(checkAgentSchedule("0 * * * *", "Mars/Olympus_Mons")?.code).toBe("invalid_timezone");
    expect(checkAgentSchedule("0 * * * *", "+05:30")?.code).toBe("invalid_timezone");
  });

  it("refuses a bad schedule at create time without leaving an agent behind", async () => {
    const { post, get } = await session("BadCron");
    const base = { name: "Scheduled", role: "custom", systemPrompt: "You are a test agent.", schedulingEnabled: true };

    const fast = await post("/api/agents", { ...base, scheduleCron: "*/5 * * * *" });
    expect(fast.status).toBe(400);
    expect(((await fast.json()) as any).error.code).toBe("cron_too_frequent");

    const zone = await post("/api/agents", { ...base, scheduleCron: "0 * * * *", scheduleTz: "Nowhere/City" });
    expect(zone.status).toBe(400);
    expect(((await zone.json()) as any).error.code).toBe("invalid_timezone");

    const list = (await (await get("/api/agents")).json()) as any;
    expect(list.agents).toHaveLength(0);
  });

  it("keeps the scheduler in step with the agent: create, reschedule, pause, resume", async () => {
    const { post } = await session("ScheduleSync");
    const created = await post("/api/agents", {
      name: "Hourly",
      role: "custom",
      systemPrompt: "You are a test agent.",
      scheduleCron: "*/15 * * * *",
      scheduleTz: "Europe/Berlin",
      schedulingEnabled: true,
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as any).agent.id;

    const first = await scheduler(id);
    expect(first?.pattern).toBe("*/15 * * * *");
    expect(first?.tz).toBe("Europe/Berlin");
    expect(first?.template?.opts).toMatchObject({ removeOnComplete: { count: 1_000 }, removeOnFail: { count: 5_000 } });

    const tooFast = await post(`/api/agents/${id}/schedule`, { cron: "* * * * *", timezone: "UTC" });
    expect(tooFast.status).toBe(400);
    expect(((await tooFast.json()) as any).error.code).toBe("cron_too_frequent");

    const moved = await post(`/api/agents/${id}/schedule`, { cron: "0 9 * * *", timezone: "UTC" });
    expect(moved.status).toBe(200);
    expect((await scheduler(id))?.pattern).toBe("0 9 * * *");

    expect((await post(`/api/agents/${id}/pause`, {})).status).toBe(200);
    expect(await scheduler(id)).toBeFalsy();
    expect((await post(`/api/agents/${id}/resume`, {})).status).toBe(200);
    expect((await scheduler(id))?.pattern).toBe("0 9 * * *");

    const off = await post(`/api/agents/${id}/schedule`, { cron: "0 9 * * *", timezone: "UTC", enabled: false });
    expect(off.status).toBe(200);
    expect(await scheduler(id)).toBeFalsy();
  });

  it("rebuilds schedulers from Postgres: restores missing ones, removes orphans, disables refused ones", async () => {
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const { agents } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const { getQueue } = await import("../jobs/queues");
    const { rebuildAgentSchedules } = await import("../jobs/agent-schedules");
    const s = await createTestSession({ name: "Rebuild" });

    // Rows written as if Redis had been flushed (or by an older release).
    const [kept] = await db
      .insert(agents)
      .values({ workspaceId: s.workspaceId, name: "Kept", systemPrompt: "You are a test agent.", scheduleCron: "0 * * * *", schedulingEnabled: true })
      .returning();
    const [refused] = await db
      .insert(agents)
      .values({ workspaceId: s.workspaceId, name: "Refused", systemPrompt: "You are a test agent.", scheduleCron: "* * * * *", schedulingEnabled: true })
      .returning();
    const orphanId = `agent:agt_orphan_${Math.random().toString(36).slice(2, 10)}`;
    schedulerIds.add(orphanId);
    await getQueue().upsertJobScheduler(orphanId, { pattern: "0 * * * *" }, { name: "agent-scheduled", data: {} });
    expect(await scheduler(kept.id)).toBeFalsy();

    const result = await rebuildAgentSchedules();

    expect(result.upserted).toBeGreaterThanOrEqual(1);
    expect(result.disabled).toBeGreaterThanOrEqual(1);
    expect((await scheduler(kept.id))?.pattern).toBe("0 * * * *");
    expect((await getQueue().getJobScheduler(orphanId))?.pattern).toBeFalsy();
    expect(await scheduler(refused.id)).toBeFalsy();
    const refusedRow = await db.query.agents.findFirst({ where: eq(agents.id, refused.id) });
    expect(refusedRow?.schedulingEnabled).toBe(false);
  });

  it("deleting an agent removes its scheduler, its waiting jobs and its approvals", async () => {
    const { post, del, s } = await session("DeleteCleanup");
    const { db } = await import("../db/client");
    const { agentApprovals } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");
    const { getQueue } = await import("../jobs/queues");
    const { queueAgentRun } = await import("../services/agents/agents");
    const { getJob } = await import("../services/jobs/jobs");

    const created = await post("/api/agents", {
      name: "Doomed",
      role: "custom",
      systemPrompt: "You are a test agent.",
      scheduleCron: "0 * * * *",
      schedulingEnabled: true,
    });
    const id = ((await created.json()) as any).agent.id;
    expect(await scheduler(id)).toBeTruthy();

    const run = await queueAgentRun({ workspaceId: s.workspaceId, userId: s.userId, agentId: id, content: "x" });
    const pending = await getQueue().add(
      "agent",
      { agentRunId: run.id, agentId: id, workspaceId: s.workspaceId },
      { delay: 10 * 60_000 },
    );
    await db.insert(agentApprovals).values({
      agentId: id,
      workspaceId: s.workspaceId,
      runId: run.id,
      targetType: "application",
      title: "Apply?",
    });

    expect((await del(`/api/agents/${id}`)).status).toBe(200);

    expect(await scheduler(id)).toBeFalsy();
    expect(await getQueue().getJob(pending.id!)).toBeFalsy();
    expect(await db.query.agentApprovals.findMany({ where: eq(agentApprovals.agentId, id) })).toHaveLength(0);
    expect((await getJob(s.workspaceId, run.jobId!)).state).toBe("failed");
  });

  // ── D1: network and read-only tools only ─────────────────────────────

  it("strips shell and file tools from a created or updated agent and denies their permissions", async () => {
    const { post, patch } = await session("D1Create");
    const { db } = await import("../db/client");
    const { agentPermissions } = await import("../db/schema/agents");
    const { eq } = await import("drizzle-orm");

    const created = await post("/api/agents", {
      name: "Greedy",
      role: "implement",
      systemPrompt: "You are a test agent.",
      tools: ["shell", "fetch_url", "write_file", "read_file", "edit_file", "search"],
      permissions: [
        { key: "shell", label: "Shell", mode: "allow_always" },
        { key: "write_file", label: "Write files", mode: "allow_always" },
        { key: "fetch_url", label: "Fetch", mode: "allow_always" },
      ],
    });
    expect(created.status).toBe(201);
    const agent = ((await created.json()) as any).agent;
    expect(agent.tools).toEqual(["fetch_url"]);

    const perms = await db.query.agentPermissions.findMany({ where: eq(agentPermissions.agentId, agent.id) });
    const mode = Object.fromEntries(perms.map((p) => [p.key, p.mode]));
    expect(mode).toEqual({ shell: "deny", write_file: "deny", fetch_url: "allow_always" });

    const updated = await patch(`/api/agents/${agent.id}`, { tools: ["edit_file", "audit_page"] });
    expect(((await updated.json()) as any).agent.tools).toEqual(["audit_page"]);
  });

  it("offers no shell or file tools in templates, role defaults or the builder", async () => {
    const { listAgentTemplates } = await import("../services/agents/agents");
    const { SERVER_AGENT_TOOLS, defaultSpecForRole } = await import("../services/agents/spec");
    const builder = await import("../services/agents/builder");
    const { createTestSession } = await import("./auth");
    const allowed = (key: string) => SERVER_AGENT_TOOLS.includes(key);

    for (const template of await listAgentTemplates()) {
      expect(template.tools.every(allowed)).toBe(true);
      expect(template.permissions.filter((p) => p.mode !== "deny").every((p) => allowed(p.key))).toBe(true);
    }
    for (const role of ["implement", "review", "test", "custom", "research"] as const) {
      const spec = defaultSpecForRole(role, "ws", "n");
      expect(spec.tools.enabledTools.every(allowed)).toBe(true);
      expect(Object.keys(spec.tools.permissions).every(allowed)).toBe(true);
    }

    const s = await createTestSession({ name: "D1Builder" });
    const session = await builder.createBuilderSession(s.workspaceId, s.userId);
    await builder.updateBuilderGoal(session.id, "Write code and run the tests");
    await builder.generateAgentDraft(session.id, s.workspaceId);
    const picked = await builder.selectTools(session.id, s.workspaceId, ["shell", "write_file", "fetch_url"]);
    expect((picked!.draft as any).tools).toEqual(["fetch_url"]);
    await builder.selectModel(session.id, s.workspaceId, (picked!.draft as any).model);
    const permitted = await builder.definePermissions(session.id, s.workspaceId, {
      shell: "allow_always",
      fetch_url: "allow_always",
    });
    expect((permitted!.draft as any).permissions).toEqual({ shell: "deny", fetch_url: "allow_always" });
    await builder.setLimits(session.id, s.workspaceId, 10, 60_000);
    const saved = await builder.saveAgentFromBuilder(session.id, s.workspaceId);
    expect(saved!.agent.tools.every(allowed)).toBe(true);
  });

  it("lists agents with their run usage", async () => {
    const { post, get, s } = await session("Usage");
    const { queueAgentRun } = await import("../services/agents/agents");
    const created = await post("/api/agents", { name: "Counted", role: "custom", systemPrompt: "You are a test agent." });
    const id = ((await created.json()) as any).agent.id;
    await queueAgentRun({ workspaceId: s.workspaceId, userId: s.userId, agentId: id, content: "x" });

    const list = (await (await get("/api/agents")).json()) as any;
    expect(list.agents[0]).toMatchObject({ id, runCount: 1, lastRunStatus: "queued" });
  });

  // ── Project link ─────────────────────────────────────────────────────

  it("links an agent to a project in its own workspace only, and filters by it", async () => {
    const mine = await session("ProjectMine");
    const theirs = await session("ProjectTheirs");
    const own = await project(mine.s.workspaceId, "site");
    const foreign = await project(theirs.s.workspaceId, "secret");

    const linked = await mine.post("/api/agents", { name: "Linked", role: "custom", systemPrompt: "You are a test agent.", projectId: own.id });
    expect(linked.status).toBe(201);
    const linkedAgent = ((await linked.json()) as any).agent;
    expect(linkedAgent.projectId).toBe(own.id);
    await mine.post("/api/agents", { name: "Loose", role: "custom", systemPrompt: "You are a test agent." });

    const leak = await mine.post("/api/agents", { name: "Leak", role: "custom", systemPrompt: "You are a test agent.", projectId: foreign.id });
    expect(leak.status).toBe(404);
    expect(((await leak.json()) as any).error.code).toBe("project_not_found");

    const moved = await mine.patch(`/api/agents/${linkedAgent.id}`, { projectId: foreign.id });
    expect(moved.status).toBe(404);

    const filtered = (await (await mine.get(`/api/agents?projectId=${own.id}`)).json()) as any;
    expect(filtered.agents.map((a: any) => a.name)).toEqual(["Linked"]);
    const all = (await (await mine.get("/api/agents")).json()) as any;
    expect(all.agents).toHaveLength(2);

    const unlinked = await mine.patch(`/api/agents/${linkedAgent.id}`, { projectId: null });
    expect(((await unlinked.json()) as any).agent.projectId).toBeNull();
  });
});
