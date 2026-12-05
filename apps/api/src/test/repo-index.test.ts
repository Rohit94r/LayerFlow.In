import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * V1 repository index (PRODUCT-V1 §5.2): ingest rules, incremental skip,
 * limits, redaction, tenant and project isolation, hybrid retrieval, chat
 * injection, the toggle and the GitHub indexing job (GitHub mocked at the
 * SSRF transport). No provider keys: embeddings use the local-hash fallback.
 */

for (const key of ["OPENAI_API_KEY", "GROQ_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "KIMI_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "RESEND_API_KEY"]) {
  process.env[key] = "";
}

const dnsTable: Record<string, string> = { "api.github.com": "140.82.112.6" };
const lookup = vi.fn(async (hostname: string) => {
  const ip = dnsTable[hostname];
  if (!ip) throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
  return [{ address: ip, family: 4 }];
});
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));

const M = vi.hoisted(() => ({ enqueue: vi.fn() }));
vi.mock("../jobs/queues", async (importOriginal) => ({ ...(await importOriginal<object>()), enqueue: M.enqueue }));

const stopDb = await startTestDb();

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const TOKEN = "github_pat_11ABCDEFG0123456789_secretSECRETsecret0123456789abcdef";

interface Caller {
  cookie: string;
  key: string;
  workspaceId: string;
  userId: string;
}

const AUTH_TS = [
  "export async function authenticateUser(email: string, password: string) {",
  "  const user = await findUserByEmail(email);",
  "  return verifyPasswordHash(user.passwordHash, password);",
  "}",
].join("\n");
const BILLING_TS = [
  "export function computeInvoiceTotal(lineItems: LineItem[]) {",
  "  return lineItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);",
  "}",
].join("\n");

const file = (path: string, content: string, extra: Record<string, unknown> = {}) => ({
  path,
  sha256: `sha-${path}-${content.length}`,
  size: content.length,
  chunks: [{ idx: 0, startLine: 1, endLine: content.split("\n").length, content }],
  ...extra,
});

describe("V1 repository index", () => {
  let app: import("hono").Hono<import("../types").AppEnv>;
  let A: Caller;
  let B: Caller;

  async function call(method: string, path: string, auth: { cookie?: string; key?: string }, body?: unknown, rawBody?: string) {
    const headers: Record<string, string> = {};
    if (auth.cookie) headers.cookie = auth.cookie;
    if (auth.key) headers.authorization = `Bearer ${auth.key}`;
    if (body !== undefined || rawBody !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, { method, headers, ...(rawBody !== undefined ? { body: rawBody } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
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

  async function quickProject(caller: Caller, name: string): Promise<Json> {
    const res = await call("POST", "/api/projects/quick", { cookie: caller.cookie }, { name });
    expect(res.status).toBe(201);
    return res.json.project;
  }

  const put = (c: Caller, projectId: string, files: unknown[], extra: Record<string, unknown> = {}, who: "key" | "cookie" = "key") =>
    call("POST", `/api/projects/${projectId}/index/files`, who === "key" ? { key: c.key } : { cookie: c.cookie }, { source: "local", files, ...extra });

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

  beforeEach(() => {
    M.enqueue.mockReset().mockResolvedValue("job-test");
  });

  // ── chunker ─────────────────────────────────────────────────────────

  it("chunks about 80 lines at a time with a 10-line overlap, on line boundaries", async () => {
    const { chunkText } = await import("../services/repo-index/chunk");
    const text = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
    const chunks = chunkText(text);
    expect(chunks[0]).toMatchObject({ idx: 0, startLine: 1, endLine: 80 });
    expect(chunks[1]).toMatchObject({ idx: 1, startLine: 71, endLine: 150 });
    expect(chunks[2]).toMatchObject({ idx: 2, startLine: 141, endLine: 200 });
    expect(chunks[1]!.content.split("\n")[0]).toBe("line 71");
    // An over-long line never makes a chunk beyond 4,000 characters.
    const long = chunkText(`${"x".repeat(9_500)}\nshort`);
    expect(long.every((c) => c.content.length <= 4_000)).toBe(true);
    expect(chunkText("")).toEqual([]);
  });

  // ── ingest, manifest, status, incremental ───────────────────────────

  it("indexes files, skips unchanged sha256, re-indexes changed ones and deletes paths", async () => {
    const p = await quickProject(A, "Ingest");
    const first = await put(A, p.id, [file("src/auth.ts", AUTH_TS), file("src/billing.ts", BILLING_TS)], { revision: "abc123" });
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ accepted: 2, skipped: 0, deleted: 0, rejected: [] });

    const manifest = await call("GET", `/api/projects/${p.id}/index/manifest?source=local`, { key: A.key });
    expect(manifest.json.files).toEqual([
      { path: "src/auth.ts", sha256: `sha-src/auth.ts-${AUTH_TS.length}` },
      { path: "src/billing.ts", sha256: `sha-src/billing.ts-${BILLING_TS.length}` },
    ]);
    expect((await call("GET", `/api/projects/${p.id}/index/manifest?source=github`, { key: A.key })).json.files).toEqual([]);

    // Same hashes: skipped, nothing rewritten.
    const again = await put(A, p.id, [file("src/auth.ts", AUTH_TS), file("src/billing.ts", BILLING_TS)]);
    expect(again.json).toMatchObject({ accepted: 0, skipped: 2 });

    // One changed, one deleted.
    const changed = await put(A, p.id, [file("src/auth.ts", `${AUTH_TS}\n// v2`)], { deletePaths: ["src/billing.ts", "nope.ts"] });
    expect(changed.json).toMatchObject({ accepted: 1, skipped: 0, deleted: 1 });

    const status = await call("GET", `/api/projects/${p.id}/index/status`, { cookie: A.cookie });
    expect(status.status).toBe(200);
    expect(status.json.local).toMatchObject({ files: 1, chunks: 1, revision: "abc123" });
    expect(status.json.local.lastIndexedAt).toBeTruthy();
    expect(status.json.github).toMatchObject({ files: 0, chunks: 0, job: { state: "idle" } });
    expect(status.json.codeContextEnabled).toBe(true);
    // Embeddings ran (inline in tests, local-hash fallback).
    expect(status.json.embeddingPending).toBe(false);

    // Clear removes only that source.
    const cleared = await call("DELETE", `/api/projects/${p.id}/index?source=local`, { key: A.key });
    expect(cleared.json).toEqual({ deleted: 1 });
    expect((await call("GET", `/api/projects/${p.id}/index/status`, { cookie: A.cookie })).json.local.files).toBe(0);
  });

  it("returns a file's stored chunks for the viewer, project-scoped", async () => {
    const p = await quickProject(A, "Viewer");
    const other = await quickProject(A, "Viewer2");
    await put(A, p.id, [file("src/auth.ts", AUTH_TS, { language: "typescript" })]);
    const res = await call("GET", `/api/projects/${p.id}/index/file?path=${encodeURIComponent("src/auth.ts")}&source=local`, { cookie: A.cookie });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ path: "src/auth.ts", source: "local", language: "typescript" });
    expect(res.json.chunks[0]).toMatchObject({ idx: 0, startLine: 1, endLine: 4 });
    expect(res.json.chunks[0].content).toContain("authenticateUser");
    // Another project (same workspace), another workspace, and a missing file: all 404.
    expect((await call("GET", `/api/projects/${other.id}/index/file?path=src/auth.ts`, { cookie: A.cookie })).status).toBe(404);
    expect((await call("GET", `/api/projects/${p.id}/index/file?path=src/auth.ts`, { cookie: B.cookie })).status).toBe(404);
    expect((await call("GET", `/api/projects/${p.id}/index/file?path=src/none.ts`, { cookie: A.cookie })).status).toBe(404);
  });

  // ── per-project caps (CLI parity: 5,000 files, 50 MB per source) ────

  it("holds a project's local index to 5,000 files and 50 MB (the CLI's caps), refusing whole requests with 413", async () => {
    const { INDEX_LOCAL_MAX_BYTES, INDEX_LOCAL_MAX_FILES } = await import("@layerflow/contracts");
    expect([INDEX_LOCAL_MAX_FILES, INDEX_LOCAL_MAX_BYTES]).toEqual([5_000, 50 * 1024 * 1024]);
    const { db } = await import("../db/client");
    const { projectFiles } = await import("../db/schema/repo-index");
    const p = await quickProject(A, "Caps");

    // Fill the project to exactly 5,000 files straight in the database.
    const rows = Array.from({ length: INDEX_LOCAL_MAX_FILES }, (_, i) => ({
      projectId: p.id,
      workspaceId: A.workspaceId,
      source: "local" as const,
      path: `bulk/f${i}.ts`,
      sha256: `bulk-${i}`,
      size: 10,
      indexedAt: new Date(),
    }));
    for (let i = 0; i < rows.length; i += 1_000) await db.insert(projectFiles).values(rows.slice(i, i + 1_000));

    // One more NEW file: 413, nothing written.
    const over = await put(A, p.id, [file("src/auth.ts", AUTH_TS)]);
    expect(over.status).toBe(413);
    expect(over.json.error.code).toBe("index_cap_exceeded");
    expect(over.json.error.message).toMatch(/5,000 files/);
    expect((await call("GET", `/api/projects/${p.id}/index/status`, { cookie: A.cookie })).json.local.files).toBe(INDEX_LOCAL_MAX_FILES);

    // Replacing an existing file is not growth.
    const replace = await put(A, p.id, [{ ...file("bulk/f1.ts", "const a = 1;"), sha256: "changed" }]);
    expect(replace.status).toBe(200);
    expect(replace.json.accepted).toBe(1);
    // A delete in the same request frees the slot for a new file.
    const swap = await put(A, p.id, [file("src/auth.ts", AUTH_TS)], { deletePaths: ["bulk/f2.ts"] });
    expect(swap.status).toBe(200);
    expect(swap.json).toMatchObject({ accepted: 1, deleted: 1 });

    // Another source or another project has its own budget.
    const other = await call("POST", `/api/projects/${p.id}/index/files`, { key: A.key }, { source: "github", files: [file("src/x.ts", AUTH_TS)] });
    expect(other.status).toBe(200);
    const q = await quickProject(A, "Caps2");
    expect((await put(A, q.id, [file("src/auth.ts", AUTH_TS)])).status).toBe(200);
  });

  it("refuses a request that would pass the byte cap, and counts a changed file at its new size", async () => {
    const { indexCaps } = await import("../services/repo-index/index-store");
    const p = await quickProject(A, "ByteCap");
    const saved = { ...indexCaps.local };
    indexCaps.local.bytes = 1_000;
    try {
      const a = { ...file("a.ts", "x".repeat(600)), size: 600 };
      const b = { ...file("b.ts", "y".repeat(600)), size: 600 };
      expect((await put(A, p.id, [a])).status).toBe(200);
      const over = await put(A, p.id, [b]);
      expect(over.status).toBe(413);
      expect(over.json.error.code).toBe("index_cap_exceeded");
      expect(over.json.error.message).toMatch(/MB/);
      // Shrinking a.ts makes room: the old 600 bytes are replaced, not added to.
      const shrink = { ...file("a.ts", "z".repeat(100)), size: 100, sha256: "a-small" };
      expect((await put(A, p.id, [shrink, b])).status).toBe(200);
    } finally {
      Object.assign(indexCaps.local, saved);
    }
  });

  // ── validation: paths, secrets, redaction, limits ───────────────────

  it("rejects absolute, traversal and secret-like paths, and stores nothing for them", async () => {
    const p = await quickProject(A, "Secrets");
    const bad = [
      "/etc/passwd",
      "C:/Windows/x.ts",
      "../outside.ts",
      "a/../../b.ts",
      ".env",
      "config/.env.production",
      "certs/server.pem",
      "keys/deploy.key",
      "id_rsa",
      "home/id_rsa.pub",
      "store/cert.p12",
      "credentials.json",
      "aws/credentials",
      ".npmrc",
      ".pypirc",
      "secrets.yaml",
    ];
    const res = await put(A, p.id, [...bad.map((path) => file(path, "TOKEN=1")), file("ok.ts", "export const ok = 1;")]);
    expect(res.status).toBe(200);
    expect(res.json.accepted).toBe(1);
    expect(res.json.rejected.map((r: Json) => r.path).sort()).toEqual([...bad].sort());
    const reasons = Object.fromEntries(res.json.rejected.map((r: Json) => [r.path, r.reason]));
    expect(reasons["/etc/passwd"]).toBe("absolute_path");
    expect(reasons["../outside.ts"]).toBe("path_traversal");
    expect(reasons[".env"]).toBe("secret_path");
    const manifest = await call("GET", `/api/projects/${p.id}/index/manifest?source=local`, { key: A.key });
    expect(manifest.json.files.map((f: Json) => f.path)).toEqual(["ok.ts"]);
  });

  it("redacts credential-looking strings inside chunks before storing them", async () => {
    const p = await quickProject(A, "Redact");
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const content = [
      `const key = "${awsKey}";`,
      'const OPENAI_API_KEY = "sk-abcdefghijklmnop1234";',
      "const db = 'postgres://admin:hunter2pass@db.internal/app';",
      "const ok = computeSomething();",
    ].join("\n");
    expect((await put(A, p.id, [file("src/cfg.ts", content)])).json.accepted).toBe(1);
    const stored = await call("GET", `/api/projects/${p.id}/index/file?path=src/cfg.ts`, { key: A.key });
    const text = stored.json.chunks[0].content as string;
    expect(text).not.toContain(awsKey);
    expect(text).not.toContain("sk-abcdefghijklmnop1234");
    expect(text).not.toContain("hunter2pass");
    expect(text).toContain("[redacted]");
    expect(text).toContain("computeSomething");
  });

  it("enforces the request, file and chunk caps", async () => {
    const p = await quickProject(A, "Caps");
    // 201 files in one request.
    const many = Array.from({ length: 201 }, (_, i) => file(`f${i}.ts`, "x"));
    expect((await put(A, p.id, many)).status).toBe(413);
    // Over 2 MB.
    const huge = "a".repeat(2 * 1024 * 1024 + 10);
    const big = await call("POST", `/api/projects/${p.id}/index/files`, { key: A.key }, undefined, JSON.stringify({ source: "local", files: [file("x.ts", huge)] }));
    expect(big.status).toBe(413);
    // Exactly 200 is fine.
    expect((await put(A, p.id, many.slice(0, 200))).status).toBe(200);
    // A file over 256 KB and a chunk over 4,000 chars reject only that file.
    const mixed = await put(A, p.id, [
      { ...file("big.ts", "x"), size: 256 * 1024 + 1 },
      file("fat-chunk.ts", "y".repeat(4_001)),
      file("fine.ts", "z"),
    ]);
    expect(mixed.status).toBe(200);
    expect(mixed.json.accepted).toBe(1);
    expect(Object.fromEntries(mixed.json.rejected.map((r: Json) => [r.path, r.reason]))).toEqual({
      "big.ts": "file_too_large",
      "fat-chunk.ts": "chunk_too_large",
    });
  });

  // ── isolation ───────────────────────────────────────────────────────

  it("never reads or writes another workspace's project, nor another project through a bound key", async () => {
    const pa = await quickProject(A, "Alpha");
    const pa2 = await quickProject(A, "Alpha2");
    const pb = await quickProject(B, "Beta");
    await put(A, pa.id, [file("src/secret-plan.ts", "export const zebraMigrationPlan = 'launch the zebra migration';")]);

    // Bob (cookie and key) against Alice's project: 404 on every route, read and write.
    for (const who of [{ cookie: B.cookie }, { key: B.key }]) {
      expect((await call("GET", `/api/projects/${pa.id}/index/manifest`, who)).status).toBe(404);
      expect((await call("GET", `/api/projects/${pa.id}/index/status`, who)).status).toBe(404);
      expect((await call("GET", `/api/projects/${pa.id}/index/file?path=src/secret-plan.ts`, who)).status).toBe(404);
      expect((await call("POST", `/api/projects/${pa.id}/index/files`, who, { source: "local", files: [file("evil.ts", "x")] })).status).toBe(404);
      expect((await call("DELETE", `/api/projects/${pa.id}/index?source=local`, who)).status).toBe(404);
    }
    expect((await call("GET", `/api/projects/${pa.id}/index/manifest`, { key: A.key })).json.files).toHaveLength(1);

    // Retrieval for Bob's project never surfaces Alice's chunks, even for an exact match.
    await put(B, pb.id, [file("src/other.ts", "export const unrelated = 1;")]);
    const { searchProjectCode } = await import("../services/repo-index/search");
    expect(await searchProjectCode({ workspaceId: B.workspaceId, projectId: pb.id, query: "zebra migration plan" })).toEqual([]);
    // ...and a mismatched (workspace, project) pair returns nothing.
    expect(await searchProjectCode({ workspaceId: B.workspaceId, projectId: pa.id, query: "zebra migration plan" })).toEqual([]);
    expect((await searchProjectCode({ workspaceId: A.workspaceId, projectId: pa.id, query: "zebra migration plan" })).length).toBeGreaterThan(0);

    // A project-bound key reads and writes its own project only.
    const bound = await call("POST", "/api/keys", { cookie: A.cookie }, { name: "bound", projectId: pa2.id });
    expect(bound.status).toBe(201);
    const k = { key: bound.json.secret as string };
    expect((await call("POST", `/api/projects/${pa2.id}/index/files`, k, { source: "local", files: [file("mine.ts", "export const mine = 1;")] })).status).toBe(200);
    expect((await call("GET", `/api/projects/${pa2.id}/index/status`, k)).json.local.files).toBe(1);
    expect((await call("POST", `/api/projects/${pa.id}/index/files`, k, { source: "local", files: [file("sneaky.ts", "x")] })).status).toBe(404);
    expect((await call("GET", `/api/projects/${pa.id}/index/manifest`, k)).status).toBe(404);
    expect((await call("GET", `/api/projects/${pa.id}/index/file?path=src/secret-plan.ts`, k)).status).toBe(404);
    expect((await call("DELETE", `/api/projects/${pa.id}/index?source=local`, k)).status).toBe(404);
    expect((await call("GET", `/api/projects/${pa.id}/index/manifest`, { key: A.key })).json.files.map((f: Json) => f.path)).toEqual(["src/secret-plan.ts"]);

    // Auth is required at all.
    expect((await call("GET", `/api/projects/${pa.id}/index/status`, {})).status).toBe(401);
  });

  // ── retrieval ───────────────────────────────────────────────────────

  it("ranks the chunk that answers the question first (lexical + semantic, one hit per overlapping range)", async () => {
    const p = await quickProject(A, "Retrieval");
    await put(A, p.id, [
      file("src/auth.ts", AUTH_TS),
      file("src/billing.ts", BILLING_TS),
      file("src/ui/button.tsx", "export function PrimaryButton({ label }: { label: string }) {\n  return <button className=\"primary\">{label}</button>;\n}"),
      file("docs/notes.md", "Meeting notes about the quarterly roadmap and hiring plan."),
    ]);
    const { searchProjectCode, citationOf } = await import("../services/repo-index/search");
    const byInvoice = await searchProjectCode({ workspaceId: A.workspaceId, projectId: p.id, query: "How is the invoice total computed from line items?" });
    expect(byInvoice[0]).toMatchObject({ path: "src/billing.ts" });
    expect(citationOf(byInvoice[0]!)).toBe("src/billing.ts:1-3");
    const byAuth = await searchProjectCode({ workspaceId: A.workspaceId, projectId: p.id, query: "where do we verify the password hash when a user logs in" });
    expect(byAuth[0]).toMatchObject({ path: "src/auth.ts" });
    // No lexical overlap with anything and nothing similar: no noise injected.
    expect(await searchProjectCode({ workspaceId: A.workspaceId, projectId: p.id, query: "qqqzzz xxyyww" })).toEqual([]);

    // Hits are de-duplicated per file and capped.
    const lines = Array.from({ length: 300 }, (_, i) => `function handler${i}() { return "widget-${i}"; }`).join("\n");
    const { chunkText } = await import("../services/repo-index/chunk");
    await put(A, p.id, [{ path: "src/widgets.ts", sha256: "w1", size: lines.length, chunks: chunkText(lines) }]);
    const widgets = await searchProjectCode({ workspaceId: A.workspaceId, projectId: p.id, query: "widget handler", limit: 8 });
    expect(widgets.filter((h) => h.path === "src/widgets.ts").length).toBeLessThanOrEqual(2);
    const ranges = widgets.filter((h) => h.path === "src/widgets.ts");
    if (ranges.length === 2) expect(ranges[0]!.endLine < ranges[1]!.startLine || ranges[1]!.endLine < ranges[0]!.startLine).toBe(true);
  });

  // ── chat ────────────────────────────────────────────────────────────

  async function chatWith(c: Caller, projectId: string, message: string) {
    const created = await call("POST", "/api/chat/sessions", { cookie: c.cookie }, { projectId });
    expect(created.status).toBe(201);
    const sessionId = created.json.session.id as string;
    const { db } = await import("../db/client");
    const { aiChatMessages } = await import("../db/schema/chat");
    await db.insert(aiChatMessages).values({ sessionId, role: "user", content: message });
    return sessionId;
  }

  it("injects a 'Relevant code' block with citations into project chats and plan mode; the toggle turns it off", async () => {
    const p = await quickProject(A, "Chat");
    await put(A, p.id, [file("src/auth.ts", AUTH_TS), file("src/billing.ts", BILLING_TS)]);
    const sessionId = await chatWith(A, p.id, "Where is the invoice total computed from line items?");
    const { buildMessages } = await import("../services/chat/context");
    const { PLAN_MODE_SYSTEM_ADDITION } = await import("../services/chat/plan");
    const deps = { summarize: async () => null, retrieveMemory: async () => null };

    const system = async (systemAddition?: string) =>
      (await buildMessages({ workspaceId: A.workspaceId, sessionId, model: "gpt-4o-mini", systemAddition }, deps))
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n---\n");

    const chat = await system();
    expect(chat).toContain("Relevant code from this project's repository");
    expect(chat).toContain("[src/billing.ts:1-3]");
    expect(chat).toContain("computeInvoiceTotal");
    expect(chat).toMatch(/cite it exactly as `path:startLine-endLine`/);
    // Indentation survives context trimming (code is not whitespace-collapsed).
    expect(chat).toContain("  return lineItems.reduce");

    const plan = await system(PLAN_MODE_SYSTEM_ADDITION);
    expect(plan).toContain("PLAN MODE");
    expect(plan).toContain("[src/billing.ts:1-3]");

    // Toggle off (admin, session): chat never uses the index.
    const off = await call("PATCH", `/api/projects/${p.id}/index/settings`, { cookie: A.cookie }, { codeContextEnabled: false });
    expect(off.status).toBe(200);
    expect(off.json).toEqual({ codeContextEnabled: false });
    expect((await call("GET", `/api/projects/${p.id}/index/status`, { cookie: A.cookie })).json.codeContextEnabled).toBe(false);
    expect(await system()).not.toContain("Relevant code");
    // Keys cannot flip it; another workspace cannot either.
    expect((await call("PATCH", `/api/projects/${p.id}/index/settings`, { key: A.key }, { codeContextEnabled: true })).status).toBe(401);
    expect((await call("PATCH", `/api/projects/${p.id}/index/settings`, { cookie: B.cookie }, { codeContextEnabled: true })).status).toBe(404);

    await call("PATCH", `/api/projects/${p.id}/index/settings`, { cookie: A.cookie }, { codeContextEnabled: true });
    expect(await system()).toContain("[src/billing.ts:1-3]");
  });

  it("does not inject code into a chat without a project", async () => {
    const p = await quickProject(A, "NoProjectChat");
    await put(A, p.id, [file("src/billing.ts", BILLING_TS)]);
    const created = await call("POST", "/api/chat/sessions", { cookie: A.cookie }, {});
    const sessionId = created.json.session.id as string;
    const { db } = await import("../db/client");
    const { aiChatMessages } = await import("../db/schema/chat");
    await db.insert(aiChatMessages).values({ sessionId, role: "user", content: "invoice total line items" });
    const { buildMessages } = await import("../services/chat/context");
    const messages = await buildMessages(
      { workspaceId: A.workspaceId, sessionId, model: "gpt-4o-mini" },
      { summarize: async () => null, retrieveMemory: async () => null },
    );
    expect(messages.map((m) => m.content).join("\n")).not.toContain("Relevant code");
  });

  // ── GitHub indexing job ─────────────────────────────────────────────

  describe("GitHub indexing", () => {
    type Sent = { url: URL; method: string };
    let sent: Sent[] = [];
    let blobs: Record<string, string>;
    let tree: Array<Record<string, unknown>>;

    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

    function fakeGithub(repo = "acme/web") {
      const routes: Record<string, () => unknown> = {
        "/user": () => ({ login: "octo" }),
        "/user/repos": () => [{ full_name: repo, default_branch: "main", private: true }],
        [`/repos/${repo}`]: () => ({ full_name: repo, default_branch: "main" }),
        [`/repos/${repo}/commits`]: () => [],
        [`/repos/${repo}/issues`]: () => [],
        [`/repos/${repo}/pulls`]: () => [],
        [`/repos/${repo}/actions/runs`]: () => ({ workflow_runs: [] }),
        [`/repos/${repo}/dependabot/alerts`]: () => [],
        [`/repos/${repo}/branches/main`]: () => ({ commit: { sha: "c0ffee", commit: { tree: { sha: "treesha1" } } } }),
        [`/repos/${repo}/git/trees/treesha1`]: () => ({ tree, truncated: false }),
      };
      return async (url: URL, init: { method: string; headers: Headers }) => {
        sent.push({ url, method: init.method });
        const blob = url.pathname.match(new RegExp(`^/repos/${repo}/git/blobs/(.+)$`));
        const body = blob ? (blobs[blob[1]!] !== undefined ? { content: b64(blobs[blob[1]!]!), encoding: "base64" } : null) : routes[url.pathname]?.();
        if (body === undefined || body === null) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      };
    }

    beforeEach(async () => {
      sent = [];
      blobs = {
        s1: "export function renderInvoicePdf(order: Order) {\n  return pdfEngine.render(order);\n}",
        s2: "# Readme\nHow to deploy the zebra service.",
        s3: "SECRET=1",
        s4: "module.exports = {};",
        s5: "export const v1 = 1;",
        s6: "ignored",
      };
      tree = [
        { path: "src/invoice.ts", type: "blob", sha: "s1", size: 90 },
        { path: "README.md", type: "blob", sha: "s2", size: 40 },
        { path: ".env", type: "blob", sha: "s3", size: 8 },
        { path: "node_modules/x/index.js", type: "blob", sha: "s4", size: 20 },
        { path: "assets/logo.png", type: "blob", sha: "s5", size: 20 },
        { path: "src/huge.ts", type: "blob", sha: "s6", size: 300 * 1024 },
        { path: "src", type: "tree", sha: "t1" },
      ];
      const { ssrfTransport } = await import("../services/agents/ssrf");
      vi.spyOn(ssrfTransport, "request").mockImplementation(fakeGithub() as never);
    });

    async function connectedProject(c: Caller, name: string) {
      const saved = await call("PUT", "/api/integrations/github", { cookie: c.cookie }, { token: TOKEN, testRepo: "acme/web" });
      expect(saved.status).toBe(200);
      const p = await quickProject(c, name);
      const bound = await call("PUT", `/api/projects/${p.id}/github-repo`, { cookie: c.cookie }, { repo: "acme/web" });
      expect(bound.status).toBe(200);
      return p;
    }

    it("enqueues the job (admin session only), then indexes the tree incrementally with filters, redaction and deletes", async () => {
      const p = await quickProject(A, "GhIndexUnbound");
      // No repo bound yet.
      expect((await call("POST", `/api/projects/${p.id}/index/github`, { cookie: A.cookie })).status).toBe(409);
      const proj = await connectedProject(A, "GhIndex");

      // Keys cannot start it; another workspace gets 404.
      expect((await call("POST", `/api/projects/${proj.id}/index/github`, { key: A.key })).status).toBe(401);
      expect((await call("POST", `/api/projects/${proj.id}/index/github`, { cookie: B.cookie })).status).toBe(404);

      const queued = await call("POST", `/api/projects/${proj.id}/index/github`, { cookie: A.cookie });
      expect(queued.status).toBe(202);
      expect(queued.json.queued).toBe(true);
      expect(M.enqueue).toHaveBeenCalledWith("repo-index-github", { projectId: proj.id, workspaceId: A.workspaceId });
      const running = await call("GET", `/api/projects/${proj.id}/index/status`, { cookie: A.cookie });
      expect(running.json.github.job.state).toBe("running");
      expect(running.json.githubRepo).toBe("acme/web");
      expect(running.json.githubConnected).toBe(true);
      // A second start while running is refused.
      expect((await call("POST", `/api/projects/${proj.id}/index/github`, { cookie: A.cookie })).status).toBe(409);

      // The worker processor.
      const { processRepoIndexGithub } = await import("../jobs/processors/repo-index");
      sent = [];
      await processRepoIndexGithub({ id: "j1", data: { projectId: proj.id, workspaceId: A.workspaceId } } as never);
      expect(sent.every((r) => r.url.hostname === "api.github.com" && r.method === "GET")).toBe(true);
      const blobCalls = () => sent.filter((r) => r.url.pathname.includes("/git/blobs/")).map((r) => r.url.pathname.split("/").pop());
      // Only the eligible blob shas were fetched: no .env, node_modules, binary or oversize file.
      expect(blobCalls().sort()).toEqual(["s1", "s2"]);

      const status = await call("GET", `/api/projects/${proj.id}/index/status`, { cookie: A.cookie });
      expect(status.json.github).toMatchObject({ files: 2, revision: "c0ffee", job: { state: "idle", error: null } });
      expect(status.json.github.chunks).toBe(2);
      expect(status.json.local.files).toBe(0);
      const manifest = await call("GET", `/api/projects/${proj.id}/index/manifest?source=github`, { key: A.key });
      expect(manifest.json.files).toEqual([
        { path: "README.md", sha256: "s2" },
        { path: "src/invoice.ts", sha256: "s1" },
      ]);
      const viewed = await call("GET", `/api/projects/${proj.id}/index/file?path=src/invoice.ts&source=github`, { cookie: A.cookie });
      expect(viewed.json.chunks[0].content).toContain("renderInvoicePdf");

      // Retrieval works over the GitHub source.
      const { searchProjectCode } = await import("../services/repo-index/search");
      const hits = await searchProjectCode({ workspaceId: A.workspaceId, projectId: proj.id, query: "render the invoice pdf" });
      expect(hits[0]).toMatchObject({ path: "src/invoice.ts", source: "github" });

      // Incremental: nothing changed, no blob is fetched.
      sent = [];
      await processRepoIndexGithub({ id: "j2", data: { projectId: proj.id, workspaceId: A.workspaceId } } as never);
      expect(blobCalls()).toEqual([]);

      // One blob changed, one file left the tree.
      blobs.s7 = "export function renderInvoicePdf(order: Order) {\n  return pdfEngine.renderV2(order);\n}";
      tree = [
        { path: "src/invoice.ts", type: "blob", sha: "s7", size: 95 },
        { path: "src/new.ts", type: "blob", sha: "s5", size: 20 },
      ];
      sent = [];
      await processRepoIndexGithub({ id: "j3", data: { projectId: proj.id, workspaceId: A.workspaceId } } as never);
      expect(blobCalls().sort()).toEqual(["s5", "s7"]);
      const after = await call("GET", `/api/projects/${proj.id}/index/manifest?source=github`, { cookie: A.cookie });
      expect(after.json.files).toEqual([
        { path: "src/invoice.ts", sha256: "s7" },
        { path: "src/new.ts", sha256: "s5" },
      ]);
      // The token never reached storage or responses.
      expect(JSON.stringify(after.json)).not.toContain(TOKEN);
    });

    it("applies the 2,000-file cap and records a failure on the project", async () => {
      const proj = await connectedProject(B, "GhCaps");
      tree = Array.from({ length: 2_100 }, (_, i) => ({ path: `src/f${String(i).padStart(4, "0")}.ts`, type: "blob", sha: `b${i}`, size: 10 }));
      blobs = Object.fromEntries(tree.map((t) => [t.sha as string, `export const v${t.sha} = 1;`]));
      const { indexGithubRepo } = await import("../services/repo-index/github-index");
      const res = await indexGithubRepo({ projectId: proj.id, workspaceId: B.workspaceId });
      expect(res.accepted).toBe(2_000);
      expect((await call("GET", `/api/projects/${proj.id}/index/status`, { cookie: B.cookie })).json.github.files).toBe(2_000);

      // 20 MB cap: sizes come from the tree, so 80 blobs of 250 KB fit and the rest are not fetched.
      tree = Array.from({ length: 100 }, (_, i) => ({ path: `big/f${i}.ts`, type: "blob", sha: `c${i}`, size: 250 * 1024 }));
      blobs = Object.fromEntries(tree.map((t) => [t.sha as string, "export const big = 1;"]));
      sent = [];
      await indexGithubRepo({ projectId: proj.id, workspaceId: B.workspaceId });
      const fetched = sent.filter((r) => r.url.pathname.includes("/git/blobs/")).length;
      expect(fetched).toBe(Math.floor((20 * 1024 * 1024) / (250 * 1024)));

      // A GitHub failure is stored for the card, without the token.
      vi.restoreAllMocks();
      const { ssrfTransport } = await import("../services/agents/ssrf");
      vi.spyOn(ssrfTransport, "request").mockImplementation((async () =>
        new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "content-type": "application/json" } })) as never);
      const { processRepoIndexGithub } = await import("../jobs/processors/repo-index");
      await processRepoIndexGithub({ id: "j9", data: { projectId: proj.id, workspaceId: B.workspaceId } } as never);
      const failed = await call("GET", `/api/projects/${proj.id}/index/status`, { cookie: B.cookie });
      expect(failed.json.github.job.state).toBe("failed");
      expect(failed.json.github.job.error).toContain("rejected the token");
      expect(failed.text).not.toContain(TOKEN);
    });
  });
});
