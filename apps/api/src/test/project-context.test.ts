import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 shared project context (CTX stream): quick-create, brief, the context
 * endpoint, project chats (+ injection), CLI sync materialization, API-key
 * reads on chat/jobs — and tenant isolation for every one of them.
 *
 * No provider keys are configured, so no test can reach a paid LLM.
 */

for (const key of [
  "OPENAI_API_KEY",
  "GROQ_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "KIMI_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENCODE_API_KEY",
  "RESEND_API_KEY",
]) {
  process.env[key] = "";
}

const stopDb = await startTestDb();

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Caller {
  cookie: string;
  key: string;
  workspaceId: string;
  userId: string;
}

describe("V1 project context", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  let A: Caller;
  let B: Caller;

  async function call(
    method: string,
    path: string,
    auth: { cookie?: string; key?: string },
    body?: unknown,
  ): Promise<{ status: number; json: Json; text: string }> {
    const headers: Record<string, string> = {};
    if (auth.cookie) headers.cookie = auth.cookie;
    if (auth.key) headers.authorization = `Bearer ${auth.key}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }

  async function newCaller(name: string): Promise<Caller> {
    const { createTestSession } = await import("./auth");
    const session = await createTestSession({ name });
    const res = await call("POST", "/api/keys", { cookie: session.cookie }, { name: `${name}-cli` });
    expect(res.status).toBe(201);
    return { cookie: session.cookie, key: res.json.secret, workspaceId: session.workspaceId, userId: session.userId };
  }

  async function quickProject(caller: Caller, name: string, brief?: string): Promise<Json> {
    const res = await call("POST", "/api/projects/quick", { cookie: caller.cookie }, { name, brief });
    expect(res.status).toBe(201);
    return res.json.project;
  }

  let opSeq = 0;
  function op(entity: string, entityId: string, payload: Record<string, unknown>, opId?: string) {
    opSeq += 1;
    return {
      op_id: opId ?? `op_test_${opSeq}_${Math.random().toString(36).slice(2, 10)}`,
      entity,
      entity_id: entityId,
      payload,
      device_id: "dev_test",
      op_tick: opSeq,
    };
  }

  async function push(caller: Caller, ops: unknown[]) {
    const res = await call("POST", "/api/v1/sync/push", { key: caller.key }, { ops });
    expect(res.status).toBe(200);
    return res.json as { accepted: string[]; rejected: Array<{ op_id: string; reason: string }> };
  }

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await newCaller("Alice");
    B = await newCaller("Bob");
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  // ── projects ────────────────────────────────────────────────────────

  it("quick-creates projects in an on-demand General domain, by session or lf_live_ key", async () => {
    const first = await call("POST", "/api/projects/quick", { cookie: A.cookie }, { name: "Demo", brief: "Ship V1" });
    expect(first.status).toBe(201);
    expect(first.json.project.brief).toBe("Ship V1");
    expect(first.json.project.workspaceId).toBe(A.workspaceId);

    const viaKey = await call("POST", "/api/projects/quick", { key: A.key }, { name: "From the CLI" });
    expect(viaKey.status).toBe(201);
    expect(viaKey.json.project.brief).toBeNull();
    // One General domain per workspace, reused.
    expect(viaKey.json.project.domainId).toBe(first.json.project.domainId);

    const domains = await call("GET", "/api/domains", { cookie: A.cookie });
    expect(domains.json.domains.filter((d: Json) => d.slug === "general")).toHaveLength(1);

    // Listing works with the key (`lf link`) and never shows another workspace.
    const listA = await call("GET", "/api/projects", { key: A.key });
    expect(listA.status).toBe(200);
    const namesA = listA.json.projects.map((p: Json) => p.name);
    expect(namesA).toEqual(expect.arrayContaining(["Demo", "From the CLI"]));
    const listB = await call("GET", "/api/projects", { key: B.key });
    expect(listB.json.projects.map((p: Json) => p.id)).not.toContain(first.json.project.id);

    // B's General domain is B's own.
    const bProject = await quickProject(B, "Bob's");
    expect(bProject.domainId).not.toBe(first.json.project.domainId);

    // Domain-picking create, edits and deletes stay session-only.
    const keyCreate = await call("POST", "/api/projects", { key: A.key }, { domainId: first.json.project.domainId, name: "x" });
    expect(keyCreate.status).toBe(401);
    const keyDelete = await call("DELETE", `/api/projects/${first.json.project.id}`, { key: A.key });
    expect(keyDelete.status).toBe(401);

    const badKey = await call("GET", "/api/projects", { key: "lf_live_not_a_real_key" });
    expect(badKey.status).toBe(401);
    const anonymous = await call("GET", "/api/projects", {});
    expect(anonymous.status).toBe(401);
  });

  it("updates the brief; another workspace can neither read nor write it", async () => {
    const project = await quickProject(A, "Brief test", "v1");

    const viaKey = await call("PUT", `/api/projects/${project.id}/brief`, { key: A.key }, { brief: "Use Postgres" });
    expect(viaKey.status).toBe(200);
    expect(viaKey.json.project.brief).toBe("Use Postgres");

    const byB = await call("PUT", `/api/projects/${project.id}/brief`, { cookie: B.cookie }, { brief: "pwned" });
    expect(byB.status).toBe(404);
    const byBKey = await call("PUT", `/api/projects/${project.id}/brief`, { key: B.key }, { brief: "pwned" });
    expect(byBKey.status).toBe(404);

    const ctx = await call("GET", `/api/projects/${project.id}/context`, { cookie: A.cookie });
    expect(ctx.json.project.brief).toBe("Use Postgres");

    const cleared = await call("PUT", `/api/projects/${project.id}/brief`, { cookie: A.cookie }, { brief: "   " });
    expect(cleared.json.project.brief).toBeNull();
  });

  it("builds the full project context, scoped to the project and the workspace", async () => {
    const { projectContextResponseSchema } = await import("@layerflow/contracts");
    const { db } = await import("../db/client");
    const { memories } = await import("../db/schema/memory");
    const { agents, agentRuns } = await import("../db/schema/agents");
    const { usageLedger } = await import("../db/schema/cost");
    const { jobs } = await import("../db/schema/jobs");
    const { insertChatMessage } = await import("../services/chat/store");

    const project = await quickProject(A, "Context project", "The brief comes first.");
    const other = await quickProject(A, "Other project");

    // Chats: one web chat in the project, one web chat outside it, one CLI chat.
    const web = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { title: "Web plan", projectId: project.id });
    expect(web.status).toBe(201);
    await insertChatMessage({ sessionId: web.json.session.id, role: "user", content: "How do we deploy?" });
    const unrelated = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { title: "Unrelated" });
    const otherChat = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { title: "Other", projectId: other.id });
    await push(A, [
      op("session", "cli_ctx_1", { title: "Terminal refactor", project_id: project.id, created_at: Date.now(), updated_at: Date.now() }),
      op("message", "cli_ctx_1_m1", { session_id: "cli_ctx_1", role: "user", content: "Refactor auth", created_at: Date.now() }),
    ]);

    // Memories: tagged, extracted from a project chat, workspace-wide, and noise.
    await db.insert(memories).values([
      { workspaceId: A.workspaceId, sourceType: "manual", title: "Tagged", body: "Deploy on the KVM 8", meta: { projectId: project.id } },
      { workspaceId: A.workspaceId, sourceType: "chat", sourceId: web.json.session.id, title: "From chat", body: "Use Caddy" },
      { workspaceId: A.workspaceId, sourceType: "manual", title: "Pref", body: "Prefers TypeScript" },
      { workspaceId: A.workspaceId, sourceType: "manual", title: "Elsewhere", body: "Other project fact", meta: { projectId: other.id } },
      { workspaceId: A.workspaceId, sourceType: "chat", sourceId: otherChat.json.session.id, title: "Other chat", body: "Other chat fact" },
      { workspaceId: A.workspaceId, sourceType: "file", title: "chunk", body: "file chunk" },
      { workspaceId: B.workspaceId, sourceType: "manual", title: "Bob", body: "Bob secret", meta: { projectId: project.id } },
    ]);

    // Agents + runs.
    const [agent] = await db
      .insert(agents)
      .values({ workspaceId: A.workspaceId, name: "Lead finder", systemPrompt: "find", projectId: project.id, scheduleCron: "0 * * * *" })
      .returning();
    const [loose] = await db
      .insert(agents)
      .values({ workspaceId: A.workspaceId, name: "Loose agent", systemPrompt: "x" })
      .returning();
    // ai_agent_runs.job_id is a real FK since 0037, so the run's job must exist.
    await db.insert(jobs).values({ id: "job_ctx_run", workspaceId: A.workspaceId, title: "Lead run", origin: "agent" });
    const [run] = await db
      .insert(agentRuns)
      .values({
        agentId: agent.id,
        workspaceId: A.workspaceId,
        projectId: project.id,
        input: "go",
        output: "Found 3 leads",
        status: "succeeded",
        costMicro: 1234,
        jobId: "job_ctx_run",
        completedAt: new Date(),
      })
      .returning();
    await db.insert(agentRuns).values({ agentId: loose.id, workspaceId: A.workspaceId, input: "x", output: "not ours" });

    // Spend: project-tagged + project chat job + project run job count once each.
    const lastMonth = new Date();
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1, 1);
    const ledger = (workspaceId: string, costMicro: number, extra: Record<string, unknown> = {}) => ({
      workspaceId,
      provider: "openai",
      model: "gpt-4o-mini",
      source: "test",
      costMicro,
      ...extra,
    });
    await db.insert(usageLedger).values([
      ledger(A.workspaceId, 1000, { projectId: project.id }),
      ledger(A.workspaceId, 2000, { jobId: web.json.session.jobId }),
      ledger(A.workspaceId, 300, { jobId: run.jobId }),
      ledger(A.workspaceId, 40, { projectId: project.id, jobId: web.json.session.jobId }),
      ledger(A.workspaceId, 5000, { projectId: project.id, createdAt: lastMonth }),
      ledger(A.workspaceId, 7000, { jobId: unrelated.json.session.jobId }),
      ledger(B.workspaceId, 9999, { projectId: project.id }),
    ]);

    const res = await call("GET", `/api/projects/${project.id}/context`, { key: A.key });
    expect(res.status).toBe(200);
    const ctx = projectContextResponseSchema.parse(res.json);

    expect(ctx.project.id).toBe(project.id);
    expect(ctx.project.brief).toBe("The brief comes first.");

    const memoryText = ctx.memories.map((m) => m.content);
    expect(memoryText).toEqual(expect.arrayContaining(["Tagged: Deploy on the KVM 8", "From chat: Use Caddy", "Pref: Prefers TypeScript"]));
    expect(memoryText.join("\n")).not.toMatch(/Other project fact|Other chat fact|file chunk|Bob secret/);
    // Project memories outrank the workspace-wide top-up.
    expect(memoryText.indexOf("Pref: Prefers TypeScript")).toBeGreaterThan(memoryText.indexOf("Tagged: Deploy on the KVM 8"));

    const chatTitles = ctx.chats.map((c) => `${c.title}:${c.source}`);
    expect(chatTitles).toEqual(expect.arrayContaining(["Web plan:web", "Terminal refactor:cli"]));
    expect(chatTitles.join()).not.toMatch(/Unrelated|Other/);
    expect(ctx.chats.find((c) => c.title === "Web plan")?.messageCount).toBe(1);

    expect(ctx.agentRuns).toHaveLength(1);
    expect(ctx.agentRuns[0]).toMatchObject({ id: run.id, agentName: "Lead finder", summary: "Found 3 leads", costMicro: 1234 });
    expect(ctx.agents).toEqual([{ id: agent.id, name: "Lead finder", status: "active", scheduleCron: "0 * * * *" }]);

    expect(ctx.usage.monthSpendMicro).toBe(1000 + 2000 + 300 + 40);

    // The brief leads the text; everything else follows.
    expect(ctx.contextText.startsWith("# Project: Context project")).toBe(true);
    const briefAt = ctx.contextText.indexOf("The brief comes first.");
    expect(briefAt).toBeGreaterThan(0);
    expect(briefAt).toBeLessThan(ctx.contextText.indexOf("## Memory"));
    expect(ctx.contextText).toContain("Found 3 leads");
    expect(ctx.contextText).toContain("Terminal refactor");
    expect(ctx.contextText).toContain("How do we deploy?");
    expect(ctx.contextText).not.toContain("Bob secret");

    // Workspace B: a 404, by key and by session.
    expect((await call("GET", `/api/projects/${project.id}/context`, { key: B.key })).status).toBe(404);
    expect((await call("GET", `/api/projects/${project.id}/context`, { cookie: B.cookie })).status).toBe(404);
    expect((await call("GET", `/api/projects/${project.id}`, { key: B.key })).status).toBe(404);

    const { buildProjectContextText } = await import("../services/context/project-context");
    expect(await buildProjectContextText(B.workspaceId, project.id)).toBe("");
    expect(await buildProjectContextText(A.workspaceId, project.id)).toBe(ctx.contextText);
  });

  it("caps contextText near 24k characters and keeps the brief first", async () => {
    const { renderContextText, CONTEXT_TEXT_MAX_CHARS } = await import("../services/context/project-context");
    const text = renderContextText({
      name: "Big",
      description: null,
      brief: `BRIEF-START ${"b".repeat(19_000)}`,
      memories: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, content: "m".repeat(5_000), createdAt: new Date().toISOString() })),
      runs: Array.from({ length: 10 }, (_, i) => ({
        id: `r${i}`,
        agentId: "a",
        agentName: "Agent",
        status: "succeeded",
        summary: "s".repeat(500),
        costMicro: 0,
        finishedAt: null,
      })),
      chats: Array.from({ length: 20 }, (_, i) => ({
        id: `c${i}`,
        title: "t".repeat(300),
        source: "web" as const,
        messageCount: 1,
        updatedAt: new Date().toISOString(),
        lastAsk: "q".repeat(1_000),
      })),
    });
    expect(text.length).toBeLessThanOrEqual(CONTEXT_TEXT_MAX_CHARS);
    expect(text.indexOf("BRIEF-START")).toBeLessThan(200);
    expect(text).toContain("## Memory");
    expect(text).not.toContain("m".repeat(401));
  });

  // ── chat ────────────────────────────────────────────────────────────

  it("attaches chats to projects and lists them by project, isolated per workspace", async () => {
    const project = await quickProject(A, "Chat project");

    const created = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { projectId: project.id });
    expect(created.status).toBe(201);
    expect(created.json.session).toMatchObject({ projectId: project.id, origin: "web" });
    const legacyRoute = await call("POST", "/api/chat", { cookie: A.cookie }, { title: "Legacy route", projectId: project.id });
    expect(legacyRoute.status).toBe(201);
    await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { title: "No project" });

    // B cannot attach a chat to A's project.
    const byB = await call("POST", "/api/chat/sessions", { cookie: B.cookie }, { projectId: project.id });
    expect(byB.status).toBe(404);
    const unknown = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { projectId: "proj_missing" });
    expect(unknown.status).toBe(404);
    const withRescue = await call(
      "POST",
      "/api/chat/sessions",
      { cookie: A.cookie },
      { projectId: project.id, rescueReportId: "rr_x" },
    );
    // A rescue import may now land in a project chat; an unknown report is a 404.
    expect(withRescue.status).toBe(404);
    // Creating spends nothing but is a write: session only.
    expect((await call("POST", "/api/chat/sessions", { key: A.key }, { projectId: project.id })).status).toBe(401);

    const listed = await call("GET", `/api/chat/sessions?projectId=${project.id}`, { key: A.key });
    expect(listed.status).toBe(200);
    const ids = listed.json.sessions.map((s: Json) => s.id).sort();
    expect(ids).toEqual([created.json.session.id, legacyRoute.json.session.id].sort());
    const legacyList = await call("GET", `/api/chat?projectId=${project.id}`, { cookie: A.cookie });
    expect(legacyList.json.sessions).toHaveLength(2);

    const listedByB = await call("GET", `/api/chat/sessions?projectId=${project.id}`, { key: B.key });
    expect(listedByB.status).toBe(200);
    expect(listedByB.json.sessions).toEqual([]);

    // Reads by key; B gets 404 for A's chat on every read path.
    expect((await call("GET", `/api/chat/${created.json.session.id}`, { key: A.key })).status).toBe(200);
    expect((await call("GET", `/api/chat/sessions/${created.json.session.id}`, { key: A.key })).status).toBe(200);
    expect((await call("GET", `/api/chat/${created.json.session.id}`, { key: B.key })).status).toBe(404);
    expect((await call("GET", `/api/chat/sessions/${created.json.session.id}`, { cookie: B.cookie })).status).toBe(404);
    // Writes stay session-only.
    expect((await call("PATCH", `/api/chat/${created.json.session.id}`, { key: A.key }, { title: "x" })).status).toBe(401);
  });

  it("injects the project context into a project chat turn", async () => {
    const { db } = await import("../db/client");
    const { aiChatSessions } = await import("../db/schema/chat");
    const { eq } = await import("drizzle-orm");
    const { buildMessages } = await import("../services/chat/context");
    const { refreshSessionProjectContext } = await import("../services/chat/store");

    const project = await quickProject(A, "Injected", "Always answer in haiku.");
    const created = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { projectId: project.id });
    const sessionId = created.json.session.id as string;

    // No provider is configured: the turn ends with no_provider, after the
    // route has refreshed the project context.
    const turn = await call("POST", `/api/chat/${sessionId}/messages`, { cookie: A.cookie }, { content: "hello" });
    expect(turn.status).toBe(200);
    expect(turn.text).toContain("no_provider");

    const row = await db.query.aiChatSessions.findFirst({ where: eq(aiChatSessions.id, sessionId) });
    expect((row!.context as Json).projectContext).toContain("Always answer in haiku.");

    const messages = await buildMessages(
      { workspaceId: A.workspaceId, sessionId, model: "gpt-4o-mini" },
      { summarize: async () => null, retrieveMemory: async () => null },
    );
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(system).toContain("Always answer in haiku.");
    expect(messages.at(-1)?.role).not.toBe("system");

    // A chat without a project carries no project block; detaching removes it.
    await db.update(aiChatSessions).set({ projectId: null }).where(eq(aiChatSessions.id, sessionId));
    const detached = await db.query.aiChatSessions.findFirst({ where: eq(aiChatSessions.id, sessionId) });
    await refreshSessionProjectContext(detached!);
    const after = await db.query.aiChatSessions.findFirst({ where: eq(aiChatSessions.id, sessionId) });
    expect((after!.context as Json).projectContext).toBeUndefined();
  });

  // ── sync ────────────────────────────────────────────────────────────

  it("materializes CLI session and message ops into chat tables, idempotently", async () => {
    const { getChatSessionResponseSchema } = await import("@layerflow/contracts");
    const { db } = await import("../db/client");
    const { aiChatMessages, aiChatSessions } = await import("../db/schema/chat");
    const { and, eq } = await import("drizzle-orm");

    const project = await quickProject(A, "Synced");
    const createdSec = 1_790_000_000; // seconds
    const ops = [
      op("session", "cli_s1", { title: "Fix the build", model: "deepseek-chat", project_id: project.id, created_at: createdSec, updated_at: createdSec * 1000 + 5_000 }),
      op("message", "cli_m1", { session_id: "cli_s1", role: "user", content: "Why is CI red?", created_at: createdSec * 1000 + 1_000 }),
      op("message", "cli_m2", { session_id: "cli_s1", role: "tool", content: "npm ERR! missing script", created_at: createdSec * 1000 + 2_000 }),
      op("message", "cli_m3", { session_id: "cli_s1", role: "assistant", content: "Add the test script.", model: "deepseek-chat", created_at: createdSec * 1000 + 3_000 }),
    ];
    const first = await push(A, ops);
    expect(first.accepted).toHaveLength(4);
    expect(first.rejected).toEqual([]);

    const sessionsFor = (workspaceId: string, externalId: string) =>
      db.query.aiChatSessions.findMany({
        where: and(eq(aiChatSessions.workspaceId, workspaceId), eq(aiChatSessions.externalId, externalId)),
      });
    const [session] = await sessionsFor(A.workspaceId, "cli_s1");
    expect(session).toMatchObject({ origin: "cli", title: "Fix the build", projectId: project.id, defaultModel: "deepseek-chat" });
    expect(session.createdAt.getTime()).toBe(createdSec * 1000);
    expect(session.lastMessageAt?.getTime()).toBe(createdSec * 1000 + 3_000);

    // Replaying the same ops is a no-op.
    const replay = await push(A, ops);
    expect(replay.accepted).toHaveLength(4);
    expect(await sessionsFor(A.workspaceId, "cli_s1")).toHaveLength(1);
    const countMessages = async () =>
      (await db.query.aiChatMessages.findMany({ where: eq(aiChatMessages.sessionId, session.id) })).length;
    expect(await countMessages()).toBe(3);

    // A new op for the same CLI message updates that row instead of adding one.
    await push(A, [op("message", "cli_m3", { session_id: "cli_s1", role: "assistant", content: "Add a test script to package.json.", created_at: createdSec * 1000 + 3_000 })]);
    expect(await countMessages()).toBe(3);

    // The web opens the CLI chat (tool turns included) — and cannot reply into it.
    const opened = await call("GET", `/api/chat/${session.id}`, { cookie: A.cookie });
    expect(opened.status).toBe(200);
    const parsed = getChatSessionResponseSchema.parse(opened.json);
    expect(parsed.session).toMatchObject({ origin: "cli", projectId: project.id });
    // Tool output is reported as an assistant turn flagged `tool: true`.
    expect(parsed.messages.map((m) => [m.role, m.tool ?? false])).toEqual([
      ["user", false],
      ["assistant", true],
      ["assistant", false],
    ]);
    expect(parsed.messages[2].content).toBe("Add a test script to package.json.");
    const reply = await call("POST", `/api/chat/${session.id}/messages`, { cookie: A.cookie }, { content: "hi" });
    expect(reply.status).toBe(409);

    const byProject = await call("GET", `/api/chat/sessions?projectId=${project.id}`, { key: A.key });
    expect(byProject.json.sessions.map((s: Json) => s.id)).toContain(session.id);

    // A message before its session opens a placeholder the session op fills in.
    await push(A, [op("message", "cli_m9", { session_id: "cli_s2", role: "user", content: "early", created_at: Date.now() })]);
    const [placeholder] = await sessionsFor(A.workspaceId, "cli_s2");
    expect(placeholder.title).toBe("CLI session");
    await push(A, [op("session", "cli_s2", { title: "Late title", created_at: Date.now() - 60_000, updated_at: Date.now() })]);
    const filled = await sessionsFor(A.workspaceId, "cli_s2");
    expect(filled).toHaveLength(1);
    expect(filled[0].title).toBe("Late title");
    expect(filled[0].id).toBe(placeholder.id);

    // Malformed payloads are stored but not mirrored.
    const bad = await push(A, [op("message", "cli_bad", { session_id: "cli_s1", role: "wizard", content: "x" })]);
    expect(bad.accepted).toHaveLength(1);
    expect(await countMessages()).toBe(3);
  });

  it("keeps synced chats inside the pushing workspace", async () => {
    const { db } = await import("../db/client");
    const { aiChatSessions } = await import("../db/schema/chat");
    const { eq } = await import("drizzle-orm");

    const aProject = await quickProject(A, "A only");
    const aOps = [
      op("session", "cli_shared", { title: "Alice terminal", project_id: aProject.id, created_at: Date.now(), updated_at: Date.now() }),
    ];
    await push(A, aOps);

    // Same CLI ids from B, pointing at A's project: B gets its own row, no project.
    const bRes = await push(B, [
      op("session", "cli_shared", { title: "Bob terminal", project_id: aProject.id, created_at: Date.now(), updated_at: Date.now() }),
      op("message", "cli_shared_m", { session_id: "cli_shared", role: "user", content: "bob says", project_id: aProject.id, created_at: Date.now() }),
    ]);
    expect(bRes.rejected).toEqual([]);

    const rows = await db.query.aiChatSessions.findMany({ where: eq(aiChatSessions.externalId, "cli_shared") });
    const aRow = rows.find((r) => r.workspaceId === A.workspaceId)!;
    const bRow = rows.find((r) => r.workspaceId === B.workspaceId)!;
    expect(aRow).toMatchObject({ title: "Alice terminal", projectId: aProject.id });
    expect(bRow).toMatchObject({ title: "Bob terminal", projectId: null });

    // A's project context never shows B's chat.
    const ctx = await call("GET", `/api/projects/${aProject.id}/context`, { key: A.key });
    expect(ctx.json.chats.map((c: Json) => c.id)).toEqual([aRow.id]);

    // B cannot hijack an op id A already used, and cannot pull A's ops.
    const hijack = await push(B, [{ ...aOps[0], payload: { title: "overwritten" } }]);
    expect(hijack.accepted).toEqual([]);
    expect(hijack.rejected[0]).toMatchObject({ op_id: aOps[0].op_id, reason: "op_id already in use" });
    const pulled = await call("POST", "/api/v1/sync/pull", { key: B.key }, { since: 0 });
    expect(pulled.json.ops.map((o: Json) => o.op_id)).not.toContain(aOps[0].op_id);
    expect((await db.query.aiChatSessions.findFirst({ where: eq(aiChatSessions.id, aRow.id) }))!.title).toBe("Alice terminal");

    // B's key cannot open A's synced chat.
    expect((await call("GET", `/api/chat/${aRow.id}`, { key: B.key })).status).toBe(404);
  });

  it("pulls from the client's watermark and pages the handshake backlog", async () => {
    const C = await newCaller("Carol");
    const ops = Array.from({ length: 501 }, (_, i) => op("memory", `mem_${i}`, { title: `m${i}` }));
    for (let i = 0; i < ops.length; i += 200) await push(C, ops.slice(i, i + 200));

    const hs = await call("POST", "/api/v1/sync/handshake", { key: C.key }, { device_id: "dev_2", last_watermark: 0 });
    expect(hs.status).toBe(200);
    expect(hs.json.ops).toHaveLength(500);
    expect(hs.json.has_more).toBe(true);
    expect(hs.json.server_watermark).toBe(hs.json.ops[499].sequence);

    // Continue from the client's watermark — not the server head.
    const rest = await call("POST", "/api/v1/sync/pull", { key: C.key }, { since: hs.json.server_watermark });
    expect(rest.json.ops).toHaveLength(1);
    expect(rest.json.ops[0].op_id).toBe(ops[500].op_id);
    expect(rest.json.has_more).toBe(false);
    expect(rest.json.watermark).toBe(rest.json.ops[0].sequence);

    const empty = await call("POST", "/api/v1/sync/pull", { key: C.key }, { since: rest.json.watermark });
    expect(empty.json.ops).toEqual([]);
    expect(empty.json.watermark).toBe(rest.json.watermark);

    // A handshake from a mid-point returns exactly the backlog after it.
    const mid = hs.json.ops[449].sequence;
    const hs2 = await call("POST", "/api/v1/sync/handshake", { key: C.key }, { device_id: "dev_2", last_watermark: mid });
    expect(hs2.json.ops.map((o: Json) => o.op_id)).toEqual(ops.slice(450).map((o) => o.op_id));
    expect(hs2.json.has_more).toBe(false);
    expect(hs2.json.server_watermark).toBe(rest.json.watermark);
  });

  // ── jobs ────────────────────────────────────────────────────────────

  it("serves job reads to lf_live_ keys; job writes stay session-only", async () => {
    const chat = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, { title: "Has a job" });
    const jobId = chat.json.session.jobId as string;

    expect((await call("GET", "/api/jobs", { key: A.key })).status).toBe(200);
    expect((await call("GET", "/api/jobs/active", { key: A.key })).status).toBe(200);
    expect((await call("GET", `/api/jobs/${jobId}`, { key: A.key })).status).toBe(200);
    expect((await call("GET", `/api/jobs/${jobId}/context`, { key: A.key })).status).toBe(200);
    expect((await call("GET", `/api/jobs/${jobId}/blackboard`, { key: A.key })).status).toBe(200);
    // Session reads still work.
    expect((await call("GET", `/api/jobs/${jobId}`, { cookie: A.cookie })).status).toBe(200);

    // Another workspace's key never sees the job.
    expect((await call("GET", `/api/jobs/${jobId}`, { key: B.key })).status).toBe(404);
    const listB = await call("GET", "/api/jobs", { key: B.key });
    expect(listB.json.jobs.map((j: Json) => j.id)).not.toContain(jobId);

    expect((await call("POST", "/api/jobs", { key: A.key }, { title: "x" })).status).toBe(401);
    expect((await call("POST", `/api/jobs/${jobId}/claim`, { key: A.key }, {})).status).toBe(401);
  });
});
