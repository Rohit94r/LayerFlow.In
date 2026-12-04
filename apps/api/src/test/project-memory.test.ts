import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";
import { apiHarness, blankProviderKeys, type Caller, type Json } from "./helpers/api";

/**
 * Project-scoped memory: CRUD with projectId, retrieval scoping (a project
 * chat never sees another project's memories), and CLI memory sync ops.
 * Embeddings are the local hash model (no provider keys), so nothing leaves
 * the box.
 */

blankProviderKeys();
const stopDb = await startTestDb();

describe("project-scoped memory", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  const h = apiHarness(() => app);
  let A: Caller;
  let B: Caller;
  let p1: Json;
  let p2: Json;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createApp } = await import("../app");
    app = createApp();
    A = await h.newCaller("Alice");
    B = await h.newCaller("Bob");
    p1 = await h.quickProject(A, "Billing service");
    p2 = await h.quickProject(A, "Marketing site");
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function remember(caller: Caller, title: string, body: string, projectId?: string) {
    const res = await h.call("POST", "/api/memory", { cookie: caller.cookie }, { title, body, ...(projectId ? { projectId } : {}) });
    return res;
  }

  it("creates, lists, edits and deletes project memories; refuses foreign projects", async () => {
    const created = await remember(A, "Stripe deploy", "Deploys go through the zebrafish pipeline.", p1.id);
    expect(created.status).toBe(201);
    expect(created.json.memory.projectId).toBe(p1.id);

    // Bob cannot scope a memory to Alice's project, nor move one into it.
    expect((await remember(B, "x", "y", p1.id)).status).toBe(404);
    const bobs = await remember(B, "Bob note", "zebrafish for bob");
    expect((await h.call("PATCH", `/api/memory/${bobs.json.memory.id}`, { cookie: B.cookie }, { projectId: p1.id })).status).toBe(404);

    const listed = await h.call("GET", `/api/memory?projectId=${p1.id}`, { cookie: A.cookie });
    expect(listed.json.memories.map((m: Json) => m.id)).toEqual([created.json.memory.id]);
    expect((await h.call("GET", `/api/memory?projectId=${p1.id}`, { cookie: B.cookie })).json.memories).toEqual([]);

    const edited = await h.call("PATCH", `/api/memory/${created.json.memory.id}`, { cookie: A.cookie }, { body: "Deploys use the zebrafish pipeline v2." });
    expect(edited.status).toBe(200);
    expect(edited.json.memory.body).toContain("v2");
    expect(edited.json.memory.projectId).toBe(p1.id);

    expect((await h.call("DELETE", `/api/memory/${created.json.memory.id}`, { cookie: B.cookie })).status).toBe(404);
    expect((await h.call("DELETE", `/api/memory/${created.json.memory.id}`, { cookie: A.cookie })).status).toBe(204);
  });

  it("never retrieves another project's memories (cross-project leak test)", async () => {
    const { db } = await import("../db/client");
    const { memories, memoryEmbeddings } = await import("../db/schema/memory");
    const { eq } = await import("drizzle-orm");
    const { searchMemories } = await import("../services/memory/memory");
    const { createChatSession } = await import("../services/chat/store");
    const { scheduleMemoryEmbedding } = await import("../services/memory/embed");

    const own = (await remember(A, "Gerbil rule one", "gerbil: p1 uses Postgres 16", p1.id)).json.memory;
    const other = (await remember(A, "Gerbil rule two", "gerbil: p2 uses MongoDB", p2.id)).json.memory;
    const shared = (await remember(A, "Gerbil rule three", "gerbil: the workspace uses pnpm")).json.memory;

    // Legacy rows with no project_id: meta.projectId, and a memory the
    // extractor wrote from a p2 chat. Both belong to p2.
    const [legacyMeta] = await db
      .insert(memories)
      .values({ workspaceId: A.workspaceId, sourceType: "manual", title: "Gerbil legacy", body: "gerbil: legacy p2 note", meta: { projectId: p2.id } })
      .returning();
    const p2Chat = await createChatSession({ workspaceId: A.workspaceId, userId: A.userId, title: "p2 chat", source: "new", projectId: p2.id });
    const [extracted] = await db
      .insert(memories)
      .values({ workspaceId: A.workspaceId, sourceType: "chat", sourceId: p2Chat.id, title: "Gerbil extracted", body: "gerbil: extracted from p2 chat", meta: { extracted: true } })
      .returning();
    await db.update(memories).set({ projectId: null }).where(eq(memories.id, extracted!.id));
    await scheduleMemoryEmbedding(legacyMeta!.id, A.workspaceId);

    // Bob's memory never shows up for Alice.
    await remember(B, "Gerbil bob", "gerbil: bob's secret");

    const ids = async (projectId?: string) =>
      (await searchMemories(A.workspaceId, "gerbil", 50, { projectId })).results.map((r) => r.memory.id).sort();

    expect(await ids(p1.id)).toEqual([own.id, shared.id].sort());
    expect(await ids(p2.id)).toEqual([other.id, shared.id, legacyMeta!.id, extracted!.id].sort());
    // A chat outside any project sees the whole workspace (unchanged behaviour).
    expect(await ids()).toEqual([own.id, other.id, shared.id, legacyMeta!.id, extracted!.id].sort());

    // Semantic half on its own: vector hits are scoped the same way.
    const semantic = await searchMemories(A.workspaceId, "which database does this project use", 50, { projectId: p1.id });
    for (const hit of semantic.results) {
      expect([own.id, shared.id]).toContain(hit.memory.id);
    }

    // The route takes the same scope.
    const viaRoute = await h.call("GET", `/api/memory/search?q=gerbil&projectId=${p1.id}`, { cookie: A.cookie });
    expect(viaRoute.json.results.map((r: Json) => r.memory.id).sort()).toEqual([own.id, shared.id].sort());

    // Embedding a chat memory stamps its chat's project, on both tables.
    await scheduleMemoryEmbedding(extracted!.id, A.workspaceId);
    const stamped = await db.query.memories.findFirst({ where: eq(memories.id, extracted!.id) });
    expect(stamped!.projectId).toBe(p2.id);
    const vectors = await db.query.memoryEmbeddings.findMany({ where: eq(memoryEmbeddings.memoryId, extracted!.id) });
    expect(vectors.map((v) => v.projectId)).toEqual([p2.id]);

    // Moving a memory to workspace level makes it visible everywhere.
    await h.call("PATCH", `/api/memory/${other.id}`, { cookie: A.cookie }, { projectId: null });
    expect(await ids(p1.id)).toEqual([own.id, shared.id, other.id].sort());
    const moved = await db.query.memoryEmbeddings.findMany({ where: eq(memoryEmbeddings.memoryId, other.id) });
    expect(moved.every((v) => v.projectId === null)).toBe(true);
  });

  it("a project chat injects only its own and workspace-level memories", async () => {
    const { retrieveMemoryContext } = await import("../services/chat/context");
    await remember(A, "Ocelot p1", "ocelot: billing uses cents everywhere", p1.id);
    await remember(A, "Ocelot p2", "ocelot: marketing copy is British English", p2.id);

    const text = await retrieveMemoryContext({ workspaceId: A.workspaceId, query: "ocelot", projectId: p1.id });
    expect(text).toContain("billing uses cents");
    expect(text).not.toContain("British English");
  });

  it("materializes CLI memory ops idempotently, scoped to the op's project", async () => {
    const { db } = await import("../db/client");
    const { memories } = await import("../db/schema/memory");
    const { and, eq } = await import("drizzle-orm");
    const { cliMemoryRowId } = await import("../routes/sync/materialize");

    const first = h.op("memory", "cli_mem_1", { title: "Run tests", body: "Use pnpm test:api", project_id: p1.id });
    expect((await h.push(A, [first])).accepted).toEqual([first.op_id]);
    // Replay of the same op and a re-send with a new op id: still one row.
    await h.push(A, [first]);
    const edit = h.op("memory", "cli_mem_1", { title: "Run tests", body: "Use pnpm test:api --maxWorkers=3", project_id: p1.id });
    await h.push(A, [edit]);

    const rows = await db.query.memories.findMany({
      where: and(eq(memories.workspaceId, A.workspaceId), eq(memories.sourceType, "cli")),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(cliMemoryRowId(A.workspaceId, "cli_mem_1"));
    expect(rows[0]!.projectId).toBe(p1.id);
    expect(rows[0]!.body).toContain("--maxWorkers=3");

    // A project id from another workspace is ignored: Bob's memory is workspace-level.
    await h.push(B, [h.op("memory", "cli_mem_1", { body: "bob's", project_id: p1.id })]);
    const bobs = await db.query.memories.findFirst({ where: eq(memories.id, cliMemoryRowId(B.workspaceId, "cli_mem_1")) });
    expect(bobs!.workspaceId).toBe(B.workspaceId);
    expect(bobs!.projectId).toBeNull();

    // Deletion op removes the row; malformed ops are stored but not mirrored.
    await h.push(A, [h.op("memory", "cli_mem_1", { deleted: true }), h.op("memory", "cli_mem_2", { title: "no body" })]);
    const after = await db.query.memories.findMany({
      where: and(eq(memories.workspaceId, A.workspaceId), eq(memories.sourceType, "cli")),
    });
    expect(after).toEqual([]);
  });
});
