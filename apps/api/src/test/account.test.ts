import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setBillingEnv, signWebhook } from "./helpers/dodo-mock";
import { startTestDb } from "./helpers/integration-db";
import type { TestSession } from "./auth";

/**
 * Account export and deletion (PRODUCT-V1 §5.1): GET /api/account/export
 * and DELETE /api/account. Includes the cross-tenant checks.
 */

setBillingEnv();
process.env.REDIS_URL = "redis://127.0.0.1:6399";
process.env.RESEND_API_KEY = "";

const stopDb = await startTestDb();

describe("account export and deletion", () => {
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

  async function request(s: TestSession | null, method: string, path: string, body?: unknown, workspace?: string) {
    const { createApp } = await import("../app");
    return createApp().request(path, {
      method,
      headers: {
        ...(s ? { cookie: s.cookie } : {}),
        ...(workspace ? { "x-lf-workspace": workspace } : {}),
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  /** A user with a project, a chat, a memory, an agent, usage and an API key. */
  async function seededUser(label: string) {
    const { createTestSession } = await import("./auth");
    const { db } = await import("../db/client");
    const s = await import("../db/schema");
    const session = await createTestSession({ name: `${label} User`, email: `${label}_${randomUUID().slice(0, 6)}@test.dev` });
    const ws = session.workspaceId;

    const [domain] = await db.insert(s.domains).values({ workspaceId: ws, name: "Coding", slug: `coding-${label}` }).returning();
    const [project] = await db
      .insert(s.projects)
      .values({ workspaceId: ws, domainId: domain.id, name: `${label} project`, brief: `${label} brief` })
      .returning();
    const [chat] = await db
      .insert(s.aiChatSessions)
      .values({ workspaceId: ws, userId: session.userId, projectId: project.id, title: `${label} chat` })
      .returning();
    await db.insert(s.aiChatMessages).values([
      { sessionId: chat.id, role: "user", content: `${label} question` },
      { sessionId: chat.id, role: "assistant", content: `${label} answer`, model: "deepseek-flash" },
    ]);
    await db.insert(s.memories).values({ workspaceId: ws, userId: session.userId, sourceType: "manual", title: `${label} memory`, body: "remember" });
    await db.insert(s.agents).values({ workspaceId: ws, name: `${label} agent`, systemPrompt: "watch the repo" } as typeof s.agents.$inferInsert);
    await db.insert(s.usageLedger).values({
      workspaceId: ws,
      provider: "deepseek",
      model: "deepseek-flash",
      source: "chat",
      inputTokens: 100,
      outputTokens: 50,
      costMicro: 1234,
    } as typeof s.usageLedger.$inferInsert);
    await db.insert(s.apiKeys).values({
      workspaceId: ws,
      name: `${label} key`,
      keyHash: `hash_${label}_${randomUUID()}`,
      keyPrefix: "lf_live_test",
      createdByUserId: session.userId,
    } as typeof s.apiKeys.$inferInsert);
    return { session, projectId: project.id, chatId: chat.id };
  }

  it("exports the user's own data without secrets", async () => {
    const a = await seededUser("alpha");
    const res = await request(a.session, "GET", "/api/account/export");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="layerflow-export-/);
    const data = (await res.json()) as import("../services/account/account").AccountExport;

    expect(data.format).toBe("layerflow.account-export");
    expect(data.profile).toMatchObject({ id: a.session.userId, name: "alpha User" });
    expect(data.workspaces.map((w) => w.id)).toEqual([a.session.workspaceId]);
    expect(data.projects.map((p) => p.brief)).toEqual(["alpha brief"]);
    expect(data.chatSessions).toHaveLength(1);
    expect(data.chatSessions[0].messages.map((m) => m.content)).toEqual(["alpha question", "alpha answer"]);
    expect(data.memories.map((m) => m.title)).toEqual(["alpha memory"]);
    expect(data.agents.map((g) => g.name)).toEqual(["alpha agent"]);
    expect(data.usage).toEqual([
      expect.objectContaining({ workspaceId: a.session.workspaceId, requests: 1, inputTokens: 100, outputTokens: 50, costMicro: 1234 }),
    ]);
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/hash_alpha|keyHash|password|accessToken|refreshToken|ciphertext/);
  });

  it("cross-tenant: user B never exports user A's data, even naming A's workspace", async () => {
    const a = await seededUser("acct_a");
    const b = await seededUser("acct_b");
    const res = await request(b.session, "GET", "/api/account/export", undefined, a.session.workspaceId);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(a.session.workspaceId);
    expect(text).not.toContain("acct_a");
    expect(text).toContain("acct_b project");
  });

  it("export and delete need a session", async () => {
    expect((await request(null, "GET", "/api/account/export")).status).toBe(401);
    expect((await request(null, "DELETE", "/api/account", { confirm: "x" })).status).toBe(401);
  });

  it("delete needs the typed email and a recent sign-in", async () => {
    const { db } = await import("../db/client");
    const { sessions } = await import("../db/schema/auth");
    const { eq } = await import("drizzle-orm");
    const a = await seededUser("confirm");
    const email = (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) }))!.email;

    expect((await request(a.session, "DELETE", "/api/account", {})).status).toBe(400);
    expect((await request(a.session, "DELETE", "/api/account", { confirm: "DELETE" })).status).toBe(400);

    await db.update(sessions).set({ createdAt: new Date(Date.now() - 60 * 60 * 1000) }).where(eq(sessions.userId, a.session.userId));
    const stale = await request(a.session, "DELETE", "/api/account", { confirm: email });
    expect(stale.status).toBe(403);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe("reauthentication_required");
    expect(await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) })).toBeTruthy();
  });

  it("refuses while a paid subscription is active", async () => {
    const { db } = await import("../db/client");
    const { handleWebhook } = await import("../services/billing/dodo");
    const a = await seededUser("payer");
    const ws = a.session.workspaceId;
    const active = signWebhook({
      type: "subscription.active",
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: `sub_${ws}`,
        customer: { customer_id: `cus_${ws}` },
        product_id: "pdt_test_pro",
        status: "active",
        metadata: { workspace_id: ws, plan: "pro" },
        next_billing_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      },
    });
    await handleWebhook(active.body, active.headers);
    const email = (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) }))!.email;

    const res = await request(a.session, "DELETE", "/api/account", { confirm: email });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("subscription_active");
    expect(body.error.message).toMatch(/cancel/i);
  });

  it("refuses while an owned workspace has other members", async () => {
    const { db } = await import("../db/client");
    const { workspaceMembers } = await import("../db/schema/tenancy");
    const a = await seededUser("withteam");
    const b = await seededUser("teammate");
    await db.insert(workspaceMembers).values({ workspaceId: a.session.workspaceId, userId: b.session.userId, role: "member" });
    const email = (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) }))!.email;
    const res = await request(a.session, "DELETE", "/api/account", { confirm: email.toUpperCase() });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_has_members");
  });

  it("deletes the account and its data, revokes keys and sessions, and leaves other tenants alone", async () => {
    const { db } = await import("../db/client");
    const s = await import("../db/schema");
    const { eq } = await import("drizzle-orm");
    const a = await seededUser("leaver");
    const b = await seededUser("stayer");

    // A also belongs to B's workspace and minted a key and an invite there.
    await db.insert(s.workspaceMembers).values({ workspaceId: b.session.workspaceId, userId: a.session.userId, role: "admin" });
    const [keyInB] = await db
      .insert(s.apiKeys)
      .values({
        workspaceId: b.session.workspaceId,
        name: "A's key in B",
        keyHash: `hash_${randomUUID()}`,
        keyPrefix: "lf_live_x",
        createdByUserId: a.session.userId,
      } as typeof s.apiKeys.$inferInsert)
      .returning();
    await db.insert(s.invitations).values({
      workspaceId: b.session.workspaceId,
      email: "someone@test.dev",
      token: `tok_${randomUUID()}`,
      invitedByUserId: a.session.userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await db.insert(s.memories).values({
      workspaceId: b.session.workspaceId,
      userId: a.session.userId,
      sourceType: "manual",
      title: "written by A in B",
      body: "kept",
    });

    // B cannot delete A: the route only ever acts on the caller.
    const bEmail = (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, b.session.userId) }))!.email;
    const aEmail = (await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) }))!.email;
    const wrong = await request(b.session, "DELETE", "/api/account", { confirm: aEmail }, a.session.workspaceId);
    expect(wrong.status).toBe(400);
    expect(await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) })).toBeTruthy();

    const res = await request(a.session, "DELETE", "/api/account", { confirm: aEmail });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, deletedWorkspaces: 1 });

    // A and everything A owned are gone.
    expect(await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, a.session.userId) })).toBeUndefined();
    expect(await db.query.workspaces.findFirst({ where: (w, { eq }) => eq(w.id, a.session.workspaceId) })).toBeUndefined();
    expect(await db.query.projects.findFirst({ where: (p, { eq }) => eq(p.id, a.projectId) })).toBeUndefined();
    expect(await db.query.aiChatSessions.findFirst({ where: (c, { eq }) => eq(c.id, a.chatId) })).toBeUndefined();
    expect(await db.select().from(s.sessions).where(eq(s.sessions.userId, a.session.userId))).toHaveLength(0);
    expect(await db.select().from(s.apiKeys).where(eq(s.apiKeys.workspaceId, a.session.workspaceId))).toHaveLength(0);
    // The old cookie no longer works.
    expect((await request(a.session, "GET", "/api/account/export")).status).toBe(401);

    // In B's workspace: A's key is revoked, A's invite withdrawn, A's memory kept without an author.
    const key = await db.query.apiKeys.findFirst({ where: (k, { eq }) => eq(k.id, keyInB.id) });
    expect(key?.revokedAt).toBeInstanceOf(Date);
    expect(key?.createdByUserId).toBeNull();
    expect(await db.select().from(s.invitations).where(eq(s.invitations.workspaceId, b.session.workspaceId))).toHaveLength(0);
    const kept = await db.query.memories.findFirst({ where: (m, { eq }) => eq(m.title, "written by A in B") });
    expect(kept?.userId).toBeNull();

    // B's own account and data are untouched.
    const bExport = await request(b.session, "GET", "/api/account/export");
    expect(bExport.status).toBe(200);
    const bData = (await bExport.json()) as { profile: { email: string }; projects: unknown[]; memberships: unknown[] };
    expect(bData.profile.email).toBe(bEmail);
    expect(bData.projects).toHaveLength(1);
    expect(bData.memberships).toHaveLength(1);
  });
});
