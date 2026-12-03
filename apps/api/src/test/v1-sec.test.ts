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
