import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { apiHarness, blankProviderKeys, type Caller, type Json } from "./helpers/api";

/**
 * Project-centred activity: project chats, rescue imports into a project,
 * tasks and CLI sync sessions land on GET /api/activity?projectId=, scoped by
 * workspace.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("project activity", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  const h = apiHarness(() => app);
  let A: Caller;
  let B: Caller;
  let project: Json;
  let other: Json;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await h.newCaller("Alice");
    B = await h.newCaller("Bob");
    project = await h.quickProject(A, "Activity project");
    other = await h.quickProject(A, "Quiet project");
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  const feed = async (caller: Caller, projectId: string) =>
    (await h.call("GET", `/api/activity?projectId=${projectId}`, { cookie: caller.cookie })).json.events as Json[];

  it("records chats, rescue imports, tasks and CLI sessions per project", async () => {
    const { db } = await import("../db/client");
    const { rescueReports } = await import("../db/schema/rescue");

    expect((await h.call("POST", "/api/chat/sessions", { cookie: A.cookie }, { projectId: project.id })).status).toBe(201);

    // Rescue import straight into a project chat (used to be a 400).
    const [report] = await db
      .insert(rescueReports)
      .values({
        workspaceId: A.workspaceId,
        sourceTool: "chatgpt",
        status: "completed",
        summary: "Migrating auth",
        context: { goal: "Move auth to sessions", nextAction: "Write the migration" },
        improvedPrompt: "Continue the auth migration",
      })
      .returning();
    const imported = await h.call("POST", "/api/chat/sessions", { cookie: A.cookie }, { projectId: project.id, rescueReportId: report!.id });
    expect(imported.status).toBe(201);
    expect(imported.json.session).toMatchObject({ projectId: project.id, source: "rescue" });

    // The rescue summary and the project block are both in the request.
    const { buildMessages } = await import("../services/chat/context");
    const { refreshSessionProjectContext } = await import("../services/chat/store");
    const { aiChatSessions } = await import("../db/schema/chat");
    const { eq } = await import("drizzle-orm");
    const row = await db.query.aiChatSessions.findFirst({ where: eq(aiChatSessions.id, imported.json.session.id) });
    await refreshSessionProjectContext(row!);
    const messages = await buildMessages(
      { workspaceId: A.workspaceId, sessionId: row!.id, model: "gpt-4o-mini" },
      { summarize: async () => null, retrieveMemory: async () => null },
    );
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(system).toContain("Move auth to sessions");
    expect(system).toContain("# Project: Activity project");

    const task = await h.call("POST", `/api/projects/${project.id}/tasks`, { cookie: A.cookie }, { title: "Ship it", offer: true });
    expect(task.status).toBe(201);

    // A CLI session pushed twice (and its message) is announced once.
    const session = h.op("session", "cli_sess_1", { title: "Fix flaky test", project_id: project.id, created_at: Date.now() });
    await h.push(A, [session, h.op("message", "cli_msg_1", { session_id: "cli_sess_1", role: "user", content: "hi", created_at: Date.now() })]);
    await h.push(A, [h.op("session", "cli_sess_1", { title: "Fix flaky test (renamed)", project_id: project.id })]);

    // The terminal page lists CLI sessions only.
    const cliChats = (await h.call("GET", "/api/chat?origin=cli", { cookie: A.cookie })).json.sessions as Json[];
    expect(cliChats.map((s) => s.title)).toEqual(["Fix flaky test (renamed)"]);
    const webChats = (await h.call("GET", "/api/chat?origin=web", { cookie: A.cookie })).json.sessions as Json[];
    expect(webChats.length).toBeGreaterThan(0);
    expect(webChats.every((s) => s.origin !== "cli")).toBe(true);

    const events = await feed(A, project.id);
    const types = events.map((e) => e.type);
    expect(types).toContain("chat.created");
    expect(types).toContain("chat.imported");
    expect(types).toContain("task.created");
    expect(types.filter((t) => t === "cli.session")).toHaveLength(1);
    expect(events.every((e) => e.projectId === project.id || e.meta?.projectId === project.id)).toBe(true);

    // Other project and other workspace see none of it.
    expect((await feed(A, other.id)).map((e) => e.type)).not.toContain("chat.created");
    expect(await feed(B, project.id)).toEqual([]);
  });
});
