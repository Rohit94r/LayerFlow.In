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

// ── D3: remote terminal ─────────────────────────────────────────

/** Flip REMOTE_TERMINAL_ENABLED for one block; getEnv() caches the parse. */
async function setRemoteTerminal(on: boolean) {
  const { __resetEnvForTests } = await import("../config/env");
  process.env.REMOTE_TERMINAL_ENABLED = on ? "true" : "false";
  __resetEnvForTests();
}

/** Mint an API key as `headers`' user and return a device-side header set. */
async function deviceHeaders(
  app: Awaited<ReturnType<typeof setup>>["app"],
  headers: Record<string, string>,
  deviceId: string,
) {
  const res = await app.request("/api/keys", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `device-${deviceId}` }),
  });
  expect(res.status).toBe(201);
  const { secret } = (await res.json()) as Json;
  return {
    authorization: `Bearer ${secret}`,
    "x-lf-device": deviceId,
    "content-type": "application/json",
  };
}

async function poll(app: Awaited<ReturnType<typeof setup>>["app"], device: Record<string, string>) {
  return app.request("/api/v1/terminal/commands/poll", {
    method: "POST",
    headers: device,
    body: JSON.stringify({ device_id: device["x-lf-device"] }),
  });
}

describe("D3 — remote terminal is off by default", () => {
  beforeAll(() => setRemoteTerminal(false));

  it("answers 404 on every dashboard→device route and on the daemon routes", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();
    const device = await deviceHeaders(app, jsonHeaders(s.cookie), "laptop");

    for (const [method, path, headers, body] of [
      ["POST", "/api/v1/terminal/commands", jsonHeaders(s.cookie), { command: "ls", device_id: "laptop" }],
      ["GET", "/api/v1/terminal/commands", jsonHeaders(s.cookie), undefined],
      ["POST", "/api/v1/terminal/commands/cmd_x/cancel", jsonHeaders(s.cookie), undefined],
      ["POST", "/api/v1/terminal/patches/tpatch_x/apply", jsonHeaders(s.cookie), { deviceId: "laptop" }],
      ["GET", "/api/v1/terminal/files?device_id=laptop", jsonHeaders(s.cookie), undefined],
      ["POST", "/api/v1/terminal/read-files", jsonHeaders(s.cookie), { paths: ["a"], deviceId: "laptop" }],
      ["POST", "/api/v1/terminal/commands/poll", device, { device_id: "laptop" }],
      ["POST", "/api/v1/terminal/commands/cmd_x/result", device, { finished: true }],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("D3 — remote terminal when enabled", () => {
  beforeAll(() => setRemoteTerminal(true));
  afterAll(() => setRemoteTerminal(false));

  it("refuses API keys on the dashboard routes, even alongside a session", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();
    const device = await deviceHeaders(app, jsonHeaders(s.cookie), "laptop");

    const res = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: { ...jsonHeaders(s.cookie), authorization: device.authorization },
      body: JSON.stringify({ command: "ls", device_id: "laptop" }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as Json).error.code).toBe("session_required");

    const keyOnly = await app.request("/api/v1/terminal/commands", { headers: device });
    expect(keyOnly.status).toBe(403);

    // And the daemon routes take only a key, never a session.
    const sessionPoll = await app.request("/api/v1/terminal/commands/poll", {
      method: "POST",
      headers: jsonHeaders(s.cookie),
      body: JSON.stringify({ device_id: "laptop" }),
    });
    expect(sessionPoll.status).toBe(401);
  });

  it("requires an explicit device the caller owns", async () => {
    const { app, owner, asMember } = await ownerAndMember("admin");
    const ownerDevice = await deviceHeaders(app, jsonHeaders(owner.cookie), "owner-box");
    expect((await poll(app, ownerDevice)).status).toBe(200); // registers owner-box to the owner

    const noDevice = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: jsonHeaders(owner.cookie),
      body: JSON.stringify({ command: "ls" }),
    });
    expect(noDevice.status).toBe(400);

    const unknown = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: jsonHeaders(owner.cookie),
      body: JSON.stringify({ command: "ls", device_id: "never-seen" }),
    });
    expect(unknown.status).toBe(404);

    // A workspace admin still cannot drive a teammate's machine.
    const teammate = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ command: "cat ~/.ssh/id_rsa", device_id: "owner-box" }),
    });
    expect(teammate.status).toBe(404);
    expect(((await teammate.json()) as Json).error.code).toBe("device_not_found");
  });

  it("stops a read-only member from sending commands", async () => {
    const { app, asMember } = await ownerAndMember("member");
    const res = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: asMember(),
      body: JSON.stringify({ command: "ls", device_id: "anything" }),
    });
    expect(res.status).toBe(403);
  });

  it("marks commands for confirmation with a 10-minute expiry, and hands them only to the owner's device", async () => {
    const { app, owner, asMember } = await ownerAndMember("admin");
    const ownerDevice = await deviceHeaders(app, jsonHeaders(owner.cookie), "owner-box");
    const teammateKey = await deviceHeaders(app, asMember(), "owner-box");
    expect((await poll(app, ownerDevice)).status).toBe(200);

    const created = await app.request("/api/v1/terminal/commands", {
      method: "POST",
      headers: jsonHeaders(owner.cookie),
      body: JSON.stringify({ command: "git status", device_id: "owner-box" }),
    });
    expect(created.status).toBe(201);
    const cmd = ((await created.json()) as Json).command;
    expect(cmd.requires_confirmation).toBe(true);
    expect(Date.parse(cmd.expires_at) - Date.parse(cmd.created_at)).toBe(10 * 60_000);

    // The teammate's key cannot claim the owner's device id.
    const hijack = await poll(app, teammateKey);
    expect(hijack.status).toBe(403);
    expect(((await hijack.json()) as Json).error.code).toBe("device_not_yours");

    // Nor can it report a result for the owner's command.
    const forged = await app.request(`/api/v1/terminal/commands/${cmd.id}/result`, {
      method: "POST",
      headers: teammateKey,
      body: JSON.stringify({ finished: true, exit_code: 0, output: "fake" }),
    });
    expect(forged.status).toBe(403);

    const claimed = ((await (await poll(app, ownerDevice)).json()) as Json).command;
    expect(claimed.id).toBe(cmd.id);
    expect(claimed.requires_confirmation).toBe(true);

    // The device's user says no.
    const declined = await app.request(`/api/v1/terminal/commands/${cmd.id}/result`, {
      method: "POST",
      headers: ownerDevice,
      body: JSON.stringify({ declined: true, error: "declined at the device" }),
    });
    expect(declined.status).toBe(200);
    const after = ((await declined.json()) as Json).command;
    expect(after.status).toBe("cancelled");
    expect(after.error_message).toMatch(/declined/i);
  });

  it("expires commands nobody claimed within 10 minutes", async () => {
    const { app, createTestSession } = await setup();
    const { db } = await import("../db/client");
    const { deviceCommands } = await import("../db/schema/terminal");
    const s = await createTestSession();
    const device = await deviceHeaders(app, jsonHeaders(s.cookie), "laptop");
    expect((await poll(app, device)).status).toBe(200);

    const [stale] = await db
      .insert(deviceCommands)
      .values({
        workspaceId: s.workspaceId,
        userId: s.userId,
        deviceId: "laptop",
        command: "rm -rf build",
        status: "pending",
        createdAt: new Date(Date.now() - 11 * 60_000),
      })
      .returning();

    const res = await poll(app, device);
    expect(((await res.json()) as Json).command).toBeNull();

    const row = await db.query.deviceCommands.findFirst({
      where: (t, { eq }) => eq(t.id, stale!.id),
    });
    expect(row?.status).toBe("cancelled");
    expect(row?.errorMessage).toMatch(/expired/i);
  });

  it("refuses a device key minted before ownership was recorded", async () => {
    const { app, createTestSession } = await setup();
    const { createWorkspaceApiKey } = await import("../services/keys/api-keys");
    const s = await createTestSession();
    const { secret } = await createWorkspaceApiKey(s.workspaceId, { name: "legacy" });

    const res = await poll(app, {
      authorization: `Bearer ${secret}`,
      "x-lf-device": "old-box",
      "content-type": "application/json",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as Json).error.code).toBe("key_has_no_owner");
  });
});

// ── D6: email verification, password reset, admin ───────────────

describe("D6 — email verification and password reset", () => {
  const sent: Array<{ to: string[]; subject: string; text?: string }> = [];

  beforeAll(async () => {
    const { getEnv } = await import("../config/env");
    const { setEmailFetch } = await import("../services/email/resend");
    // A Resend key makes sendEmail call the (stubbed) HTTP transport, which
    // captures every message the auth flow sends.
    (getEnv() as unknown as Record<string, unknown>).RESEND_API_KEY = "re_test_key";
    setEmailFetch((async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    }) as typeof fetch);
  });

  afterAll(async () => {
    const { getEnv } = await import("../config/env");
    const { resetEmailFetch } = await import("../services/email/resend");
    (getEnv() as unknown as Record<string, unknown>).RESEND_API_KEY = undefined;
    resetEmailFetch();
  });

  const authHeaders = { "content-type": "application/json", "x-forwarded-for": "203.0.113.60" };
  const linkIn = (subject: RegExp, to: string) => {
    const mail = [...sent].reverse().find((m) => subject.test(m.subject) && m.to.includes(to));
    const url = mail?.text?.match(/https?:\/\/\S+/)?.[0];
    if (!url) throw new Error(`no ${subject} email for ${to}`);
    return new URL(url);
  };

  it("withholds a session until the email is verified, then signs in", async () => {
    const { app } = await setup();
    const email = `verify-${Date.now()}@example.com`;

    const signUp = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, password: "correct-horse-1", name: "New" }),
    });
    expect(signUp.status).toBe(200);
    expect(signUp.headers.get("set-cookie") ?? "").not.toMatch(/session_token=[^;]+/);

    const early = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, password: "correct-horse-1" }),
    });
    expect(early.status).toBe(403);

    const verify = linkIn(/confirm your email/i, email);
    expect(verify.pathname).toBe("/api/auth/verify-email");
    const verified = await app.request(verify.pathname + verify.search);
    expect(verified.status).toBeLessThan(400);

    const { db } = await import("../db/client");
    const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.email, email) });
    expect(user?.emailVerified).toBe(true);

    const signIn = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, password: "correct-horse-1" }),
    });
    expect(signIn.status).toBe(200);
  });

  it("resets a password through an emailed one-time link", async () => {
    const { app } = await setup();
    const { db } = await import("../db/client");
    const { users } = await import("../db/schema/auth");
    const { eq } = await import("drizzle-orm");
    const email = `reset-${Date.now()}@example.com`;
    await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, password: "old-password-1", name: "Reset" }),
    });
    await db.update(users).set({ emailVerified: true }).where(eq(users.email, email));

    const ask = await app.request("/api/auth/request-password-reset", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, redirectTo: "/reset-password" }),
    });
    expect(ask.status).toBe(200);
    const link = linkIn(/reset your layerflow password/i, email);
    const token = link.pathname.split("/").pop()!;

    const reset = await app.request("/api/auth/reset-password", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ token, newPassword: "new-password-2" }),
    });
    expect(reset.status).toBe(200);

    const signIn = (password: string) =>
      app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ email, password }),
      });
    expect((await signIn("old-password-1")).status).toBe(401);
    expect((await signIn("new-password-2")).status).toBe(200);

    // One-time: the same token does not work twice.
    const again = await app.request("/api/auth/reset-password", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ token, newPassword: "third-password-3" }),
    });
    expect(again.status).toBe(400);
  });
});

describe("D6 — platform admin needs a verified, allowlisted email", () => {
  async function setAdminEmails(value: string | undefined) {
    const { getEnv } = await import("../config/env");
    (getEnv() as unknown as Record<string, unknown>).ADMIN_EMAILS = value;
  }
  afterAll(() => setAdminEmails(undefined));

  it("has no built-in admin when ADMIN_EMAILS is unset", async () => {
    const { getAdminEmails, isAdminUser } = await import("../config/admin");
    await setAdminEmails(undefined);
    expect(getAdminEmails()).toEqual([]);
    expect(isAdminUser({ email: "rjdhav67@gmail.com", emailVerified: true })).toBe(false);
  });

  it("lets a verified allowlisted user into /api/admin/security, and nobody else", async () => {
    const { app, createTestSession } = await setup();
    const { db } = await import("../db/client");
    const { users } = await import("../db/schema/auth");
    const { eq } = await import("drizzle-orm");
    const boss = await createTestSession({ email: "Boss@Example.com" });
    const other = await createTestSession();
    const audit = (cookie: string) => app.request("/api/admin/security/audit", { headers: { cookie } });

    await setAdminEmails(undefined);
    expect((await audit(boss.cookie)).status).toBe(403);

    await setAdminEmails("boss@example.com");
    expect((await audit(boss.cookie)).status).toBe(200);
    expect((await audit(other.cookie)).status).toBe(403);

    // Same address, unverified: someone signed up with the admin's email.
    await db.update(users).set({ emailVerified: false }).where(eq(users.id, boss.userId));
    expect((await audit(boss.cookie)).status).toBe(403);
  });
});

// ── D9: AutoSubmit and the personal-Gmail path are gone ──────────

describe("D9 — AutoSubmit removed", () => {
  it("has no AutoSubmit route, schema export or Gmail sender", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();
    for (const path of ["/api/autosubmit/profile", "/api/autosubmit/history"]) {
      expect((await app.request(path, { headers: { cookie: s.cookie } })).status).toBe(404);
    }

    const schema = await import("../db/schema");
    expect(schema).not.toHaveProperty("formSubmissions");
    expect(schema).not.toHaveProperty("userProfiles");

    // The personal-Gmail module is gone; run summaries use the shared transport.
    const { existsSync } = await import("node:fs");
    expect(existsSync(new URL("../services/email/gmail.ts", import.meta.url))).toBe(false);
    const email = await import("../services/email/agent-summary");
    expect(email).toHaveProperty("sendAgentRunSummaryEmail");
  });
});

// ── Device-code login, waitlist, WebSocket ───────────────────────

/** POST `path` up to `max` times; true once any answer is 429. */
async function hitsRateLimit(
  app: Awaited<ReturnType<typeof setup>>["app"],
  path: string,
  body: () => Record<string, string>,
  headers: () => Record<string, string>,
  max: number,
) {
  for (let i = 0; i < max; i++) {
    const res = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers() },
      body: JSON.stringify(body()),
    });
    if (res.status === 429) return true;
  }
  return false;
}

describe("device-code login", () => {
  it("rate-limits code creation and token polling per client IP, ignoring spoofed X-Forwarded-For", async () => {
    const { app } = await setup();
    let n = 0;
    // The left-most hop changes every request, as a spoofer would make it;
    // the right-most (added by our proxy) stays the same.
    const spoofed = (real: string) => () => ({ "x-forwarded-for": `10.9.${n++ % 250}.1, ${real}` });

    // 10/min: a minute boundary splits 25 requests into two windows, and
    // both still exceed 10.
    expect(await hitsRateLimit(app, "/api/v1/auth/device", () => ({}), spoofed("198.51.100.20"), 25)).toBe(true);
    expect(
      await hitsRateLimit(app, "/api/v1/auth/token", () => ({ device_code: "nope" }), spoofed("198.51.100.21"), 125),
    ).toBe(true);
  });

  it("lists only the caller's own devices, without scanning Redis", async () => {
    const { app, createTestSession } = await setup();
    const { redis } = await import("../redis/client");
    const keys = vi.spyOn(redis, "keys");
    const alice = await createTestSession();
    const bob = await createTestSession();

    const code = (await (
      await app.request("/api/v1/auth/device", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.22" },
        body: "{}",
      })
    ).json()) as Json;
    expect(code.verification_uri).toBe("http://localhost:3000/settings/devices");

    const approve = await app.request("/api/v1/auth/approve", {
      method: "POST",
      headers: jsonHeaders(alice.cookie),
      body: JSON.stringify({ device_code: code.device_code, action: "approve" }),
    });
    expect(approve.status).toBe(200);

    const mine = (await (await app.request("/api/v1/auth/devices", { headers: { cookie: alice.cookie } })).json()) as Json;
    expect(mine.devices).toEqual([expect.objectContaining({ user_code: code.user_code, status: "approved" })]);

    const theirs = (await (await app.request("/api/v1/auth/devices", { headers: { cookie: bob.cookie } })).json()) as Json;
    expect(theirs.devices).toEqual([]);

    expect(keys).not.toHaveBeenCalled();
    keys.mockRestore();
  });

  it("the browser approves by the code the terminal shows, once; the key can revoke itself", async () => {
    const { app, createTestSession } = await setup();
    const alice = await createTestSession();

    const code = (await (
      await app.request("/api/v1/auth/device", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.23" },
        body: "{}",
      })
    ).json()) as Json;
    expect(code.user_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(code.verification_uri_complete).toBe(`http://localhost:3000/settings/devices?code=${code.user_code}`);

    // Unknown code → 404; people type codes in lower case without the dash.
    const wrong = await app.request("/api/v1/auth/approve", {
      method: "POST",
      headers: jsonHeaders(alice.cookie),
      body: JSON.stringify({ user_code: "BBBB-BBBB", action: "approve" }),
    });
    expect(wrong.status).toBe(404);
    const typed = String(code.user_code).replace("-", "").toLowerCase();
    const ok = await app.request("/api/v1/auth/approve", {
      method: "POST",
      headers: jsonHeaders(alice.cookie),
      body: JSON.stringify({ user_code: typed, action: "approve" }),
    });
    expect(ok.status).toBe(200);

    // A second decision on the same code cannot mint a second key.
    const again = await app.request("/api/v1/auth/approve", {
      method: "POST",
      headers: jsonHeaders(alice.cookie),
      body: JSON.stringify({ user_code: code.user_code, action: "approve" }),
    });
    expect(again.status).toBe(409);

    const token = (await (
      await app.request("/api/v1/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.23" },
        body: JSON.stringify({ device_code: code.device_code }),
      })
    ).json()) as Json;
    expect(String(token.access_token)).toMatch(/^lf_live_/);
    const bearer = { authorization: `Bearer ${token.access_token}` };
    expect((await app.request("/api/projects", { headers: bearer })).status).toBe(200);

    // lf logout: the key revokes itself and stops working.
    expect((await app.request("/api/v1/auth/revoke", { method: "POST", headers: bearer })).status).toBe(200);
    expect((await app.request("/api/projects", { headers: bearer })).status).toBe(401);
    expect((await app.request("/api/v1/auth/revoke", { method: "POST", headers: bearer })).status).toBe(401);
  });
});

describe("waitlist", () => {
  it("lets only a platform admin delete a signup", async () => {
    const { app, createTestSession } = await setup();
    const { getEnv } = await import("../config/env");
    const env = getEnv() as unknown as Record<string, unknown>;
    const admin = await createTestSession({ email: "ops@example.com" });
    const someone = await createTestSession();
    const lead = { email: "lead@example.com" };
    const ip = { "x-forwarded-for": "198.51.100.30" };

    expect(
      (await app.request("/api/waitlist", { method: "POST", headers: { "content-type": "application/json", ...ip }, body: JSON.stringify(lead) })).status,
    ).toBe(201);

    const del = (headers: Record<string, string>) =>
      app.request("/api/waitlist", {
        method: "DELETE",
        headers: { "content-type": "application/json", ...ip, ...headers },
        body: JSON.stringify(lead),
      });
    expect((await del({})).status).toBe(401);
    expect((await del({ cookie: someone.cookie })).status).toBe(403);

    env.ADMIN_EMAILS = "ops@example.com";
    try {
      expect((await del({ cookie: admin.cookie })).status).toBe(200);
    } finally {
      env.ADMIN_EMAILS = undefined;
    }
  });

  it("rate-limits by the right-most X-Forwarded-For entry", async () => {
    const { app } = await setup();
    let n = 0;
    const spoofed = () => ({ "x-forwarded-for": `10.8.${n++ % 250}.1, 198.51.100.31` });
    expect(
      await hitsRateLimit(app, "/api/waitlist", () => ({ email: `l${n}@example.com` }), spoofed, 25),
    ).toBe(true);
  });
});

describe("WebSocket route", () => {
  it("refuses an upgrade from another site's origin", async () => {
    const { app, createTestSession } = await setup();
    const s = await createTestSession();
    const upgrade = (origin: string) =>
      app.request("/api/ws", {
        headers: {
          cookie: s.cookie,
          origin,
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
    expect((await upgrade("https://evil.example")).status).toBe(403);
    // The web app itself gets past the check. (This Hono route cannot build a
    // 101 Response under Node; real upgrades go through setupWsServer.)
    expect((await upgrade("http://localhost:3000")).status).not.toBe(403);
  });
});
