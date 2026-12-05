import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { apiHarness, blankProviderKeys, type Caller, type Json } from "./helpers/api";

/**
 * Found by the live-stack journey (tools/e2e/acceptance.mjs, J13): a key bound
 * to one project (`lf link`) could still read another project's context and
 * brief, list every project and read its chats, because only the index and
 * task routes checked the binding.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("a project-bound API key stays inside its project", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  const h = apiHarness(() => app);
  let A: Caller;
  let mine: Json;
  let other: Json;
  let bound: string;
  let otherChat: Json;
  let myChat: Json;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await h.newCaller("Alice");
    mine = await h.quickProject(A, "Mine");
    other = await h.quickProject(A, "Other");
    const created = await h.call("POST", "/api/keys", { cookie: A.cookie }, { name: "bound", projectId: mine.id });
    expect(created.status).toBe(201);
    bound = created.json.secret as string;
    myChat = (await h.call("POST", "/api/chat", { cookie: A.cookie }, { projectId: mine.id })).json.session;
    otherChat = (await h.call("POST", "/api/chat", { cookie: A.cookie }, { projectId: other.id })).json.session;
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  it("reads and writes its own project", async () => {
    expect((await h.call("GET", `/api/projects/${mine.id}`, { key: bound })).status).toBe(200);
    expect((await h.call("GET", `/api/projects/${mine.id}/context`, { key: bound })).status).toBe(200);
    expect((await h.call("PUT", `/api/projects/${mine.id}/brief`, { key: bound }, { brief: "ok" })).status).toBe(200);
  });

  it("gets 404 for another project's record, context and brief, and cannot write it", async () => {
    expect((await h.call("GET", `/api/projects/${other.id}`, { key: bound })).status).toBe(404);
    expect((await h.call("GET", `/api/projects/${other.id}/context`, { key: bound })).status).toBe(404);
    expect((await h.call("PUT", `/api/projects/${other.id}/brief`, { key: bound }, { brief: "pwned" })).status).toBe(404);
    const brief = (await h.call("GET", `/api/projects/${other.id}`, { cookie: A.cookie })).json.project.brief;
    expect(brief ?? "").not.toBe("pwned");
  });

  it("lists only its project, and cannot create projects", async () => {
    const list = await h.call("GET", "/api/projects", { key: bound });
    expect(list.json.projects.map((p: Json) => p.id)).toEqual([mine.id]);
    expect((await h.call("POST", "/api/projects/quick", { key: bound }, { name: "Sneaky" })).status).toBe(403);
    // The unbound key still sees both.
    const all = await h.call("GET", "/api/projects", { key: A.key });
    expect(all.json.projects.map((p: Json) => p.id)).toEqual(expect.arrayContaining([mine.id, other.id]));
  });

  it("sees only its project's chats", async () => {
    const list = await h.call("GET", "/api/chat", { key: bound });
    const ids = list.json.sessions.map((s: Json) => s.id);
    expect(ids).toContain(myChat.id);
    expect(ids).not.toContain(otherChat.id);
    expect((await h.call("GET", `/api/chat?projectId=${other.id}`, { key: bound })).json.sessions).toEqual([]);
    expect((await h.call("GET", `/api/chat/${otherChat.id}`, { key: bound })).status).toBe(404);
    expect((await h.call("GET", `/api/chat/${myChat.id}`, { key: bound })).status).toBe(200);
    expect((await h.call("GET", `/api/chat/${otherChat.id}`, { key: A.key })).status).toBe(200);
  });
});
