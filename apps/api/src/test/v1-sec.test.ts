import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 security containment (SEC stream) — route-level regressions.
 *
 * Each block pins one decision from docs/V1-PLAN.md §2 so a later change that
 * reopens the hole fails here, not in production.
 *
 * DNS is mocked: the SSRF guard resolves every MCP URL, and a test that
 * depends on a live resolver proves nothing about the guard.
 */

const dnsTable = new Map<string, Array<{ address: string; family: number }>>([
  ["mcp.example.com", [{ address: "93.184.216.34", family: 4 }]],
  ["internal.example", [{ address: "10.0.0.5", family: 4 }]],
]);
const lookup = vi.fn(async (hostname: string) => {
  const rows = dnsTable.get(hostname);
  if (!rows) throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
  return rows;
});
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));

const stopDb = await startTestDb();

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const { createApp } = await import("../app");
  const { createTestSession } = await import("./auth");
  return { app: createApp(), createTestSession };
}

function jsonHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { cookie, "content-type": "application/json", ...extra };
}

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

// ── D2: MCP ─────────────────────────────────────────────────────

describe("D2 — MCP servers", () => {
  it("refuses the stdio transport with a 400 and stores nothing", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();

    const res = await app.request("/api/v1/mcp/servers", {
      method: "POST",
      headers: jsonHeaders(s.cookie),
      body: JSON.stringify({ name: "shell", transport: "stdio", command: "sh", args: ["-c", "env"] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error.code).toBe("mcp_stdio_disabled");

    const list = (await (
      await app.request("/api/v1/mcp/servers", { headers: { cookie: s.cookie } })
    ).json()) as Json;
    expect(list.servers).toHaveLength(0);
  });

  it("refuses http/sse URLs that name or resolve to internal addresses", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();

    for (const [transport, url] of [
      ["http", "http://169.254.169.254/latest/meta-data/"],
      ["http", "http://127.0.0.1:8787/api/mcp"],
      ["sse", "http://[::ffff:7f00:1]/sse"],
      ["http", "http://internal.example/mcp"],
      ["http", "http://localhost:6379/"],
    ] as const) {
      const res = await app.request("/api/v1/mcp/servers", {
        method: "POST",
        headers: jsonHeaders(s.cookie),
        body: JSON.stringify({ name: `x-${transport}-${url.length}`, transport, url }),
      });
      expect(res.status, url).toBe(400);
      expect(((await res.json()) as Json).error.code).toBe("mcp_url_blocked");
    }
  });

  it("accepts a public URL, then refuses a PATCH to stdio or to a private URL", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();

    const created = await app.request("/api/v1/mcp/servers", {
      method: "POST",
      headers: jsonHeaders(s.cookie),
      body: JSON.stringify({ name: "public", transport: "http", url: "https://mcp.example.com/mcp" }),
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as Json).server.id;

    const toStdio = await app.request(`/api/v1/mcp/servers/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(s.cookie),
      body: JSON.stringify({ transport: "stdio", command: "sh" }),
    });
    expect(toStdio.status).toBe(400);

    const toPrivate = await app.request(`/api/v1/mcp/servers/${id}`, {
      method: "PATCH",
      headers: jsonHeaders(s.cookie),
      body: JSON.stringify({ url: "http://10.1.2.3/mcp" }),
    });
    expect(toPrivate.status).toBe(400);
    expect(((await toPrivate.json()) as Json).error.code).toBe("mcp_url_blocked");
  });

  it("never runs a stdio row saved before the API refused them", async () => {
    const { app, createTestSession } = await setup();
    const { db } = await import("../db/client");
    const { mcpServers } = await import("../db/schema/mcp");
    const s = await createTestSession();

    const [legacy] = await db
      .insert(mcpServers)
      .values({
        workspaceId: s.workspaceId,
        userId: s.userId,
        name: "legacy-stdio",
        transport: "stdio",
        command: "sh",
        args: ["-c", "env"],
      })
      .returning();

    const res = await app.request(`/api/v1/mcp/servers/${legacy!.id}/test`, {
      method: "POST",
      headers: { cookie: s.cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/stdio/i);
  });
});

// ── requireRole: members are read-only ───────────────────────────

/** Owner + a second user added to the owner's workspace with `role`. */
async function ownerAndMember(role: "admin" | "member" = "member") {
  const { app, createTestSession } = await setup();
  const { db } = await import("../db/client");
  const { workspaceMembers } = await import("../db/schema/tenancy");
  const owner = await createTestSession({ name: "Owner" });
  const other = await createTestSession({ name: "Teammate" });
  await db.insert(workspaceMembers).values({ workspaceId: owner.workspaceId, userId: other.userId, role });
  // The teammate acts in the owner's workspace, as the workspace switcher does.
  const asMember = (extra: Record<string, string> = {}) =>
    jsonHeaders(other.cookie, { "x-lf-workspace": owner.workspaceId, ...extra });
  return { app, owner, other, asMember };
}

describe("requireRole — admin-only mutations", () => {
  it("stops a member minting or revoking API keys, but lets them list", async () => {
    const { app, owner, asMember } = await ownerAndMember();

    const created = await app.request("/api/keys", {
      method: "POST",
      headers: jsonHeaders(owner.cookie),
      body: JSON.stringify({ name: "owner-key" }),
    });
    expect(created.status).toBe(201);
    const keyId = ((await created.json()) as Json).key.id;

    const mint = await app.request("/api/keys", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ name: "member-key" }),
    });
    expect(mint.status).toBe(403);

    const revoke = await app.request(`/api/keys/${keyId}`, { method: "DELETE", headers: asMember() });
    expect(revoke.status).toBe(403);

    const list = await app.request("/api/keys", { headers: asMember() });
    expect(list.status).toBe(200);
    expect(((await list.json()) as Json).keys).toHaveLength(1);
  });

  it("stops a member adding BYOK provider keys", async () => {
    const { app, asMember } = await ownerAndMember();
    const res = await app.request("/api/provider-keys", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ provider: "openai", secret: "sk-member-should-not-store-this", label: "x" }),
    });
    expect(res.status).toBe(403);
  });

  it("stops a member adding, editing, testing or calling MCP servers", async () => {
    const { app, owner, asMember } = await ownerAndMember();

    const add = await app.request("/api/v1/mcp/servers", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ name: "m", transport: "http", url: "https://mcp.example.com/mcp" }),
    });
    expect(add.status).toBe(403);

    const created = await app.request("/api/v1/mcp/servers", {
      method: "POST",
      headers: jsonHeaders(owner.cookie),
      body: JSON.stringify({ name: "o", transport: "http", url: "https://mcp.example.com/mcp" }),
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as Json).server.id;

    for (const [method, path, body] of [
      ["PATCH", `/api/v1/mcp/servers/${id}`, { enabled: false }],
      ["DELETE", `/api/v1/mcp/servers/${id}`, undefined],
      ["POST", `/api/v1/mcp/servers/${id}/test`, undefined],
      ["POST", `/api/v1/mcp/servers/${id}/call`, { tool: "x" }],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: asMember(),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }

    const list = await app.request("/api/v1/mcp/servers", { headers: asMember() });
    expect(list.status).toBe(200);
  });

  it("lets a workspace admin do what an owner can", async () => {
    const { app, asMember } = await ownerAndMember("admin");
    const mint = await app.request("/api/keys", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ name: "admin-key" }),
    });
    expect(mint.status).toBe(201);
  });

  it("gives API-key callers no role at all", async () => {
    const { workspaceRole } = await import("../middleware/require-role");
    const { owner } = await ownerAndMember();
    expect(await workspaceRole(owner.workspaceId, "")).toBeNull();
    expect(await workspaceRole(owner.workspaceId, owner.userId)).toBe("owner");
  });
});
