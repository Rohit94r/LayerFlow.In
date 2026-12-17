import type {
  AdminMeResponse,
  AdminOverviewResponse,
  AdminUser,
  CreateApiKeyResponse,
  ListAdminUsersResponse,
  ListModelCatalogResponse,
  ListPlatformModelsResponse,
  ListPlatformProvidersResponse,
  PlatformModel,
  PlatformProvider,
  PlatformSettings,
  TestPlatformProviderResponse,
} from "@layerflow/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * Admin platform API (V1 §3, contracts/admin-platform.ts), the suspension
 * guard and the entitled /api/models list.
 */

const ADMIN_EMAIL = "ops-admin@test.layerflow.dev";
const DEEPSEEK_ENV_KEY = "sk-deepseek-env-platform-key-9876";

// Pin provider keys before anything reads the env: only DeepSeek has a
// platform key (env), so entitlement results are deterministic.
process.env.ADMIN_EMAILS = ADMIN_EMAIL;
process.env.DEEPSEEK_API_KEY = DEEPSEEK_ENV_KEY;
for (const key of [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "KIMI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "NVIDIA_API_KEY",
  "OLLAMA_API_KEY",
  "OLLAMA_BASE_URL",
]) {
  process.env[key] = "";
}

const stopDb = await startTestDb();

type Session = { userId: string; workspaceId: string; cookie: string };

describe("admin platform API", () => {
  let admin: Session;
  let member: Session;

  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
    const { createTestSession } = await import("./auth");
    admin = await createTestSession({ email: ADMIN_EMAIL, name: "Ops Admin" });
    member = await createTestSession({ name: "Plain Member" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function call(session: Session | null, path: string, init: RequestInit = {}) {
    const { createApp } = await import("../app");
    return createApp().request(path, {
      ...init,
      headers: {
        ...(session ? { cookie: session.cookie } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  async function resetCaches() {
    const { invalidatePlatformSettingsCache } = await import("../services/platform/settings");
    const { invalidatePlatformProvidersCache } = await import("../services/platform/providers");
    const { invalidatePlatformModelsCache } = await import("../services/platform/models");
    invalidatePlatformSettingsCache();
    invalidatePlatformProvidersCache();
    invalidatePlatformModelsCache();
  }

  describe("access", () => {
    it("GET /api/admin/me answers any signed-in user and needs a session", async () => {
      const yes = await call(admin, "/api/admin/me");
      expect(yes.status).toBe(200);
      expect((await yes.json()) as AdminMeResponse).toEqual({ isAdmin: true });

      const no = await call(member, "/api/admin/me");
      expect(no.status).toBe(200);
      expect((await no.json()) as AdminMeResponse).toEqual({ isAdmin: false });

      expect((await call(null, "/api/admin/me")).status).toBe(401);
    });

    it("refuses non-admins on every admin route", async () => {
      for (const path of [
        "/api/admin/overview",
        "/api/admin/users",
        "/api/admin/platform/providers",
        "/api/admin/platform/models",
        "/api/admin/platform/settings",
      ]) {
        expect((await call(member, path)).status, path).toBe(403);
        expect((await call(null, path)).status, path).toBe(401);
      }
      const put = await call(member, "/api/admin/platform/settings", {
        method: "PUT",
        body: JSON.stringify({ aiPaused: true }),
      });
      expect(put.status).toBe(403);
    });
  });

  describe("providers", () => {
    it("lists the 10 slots with their key source; OpenCode Zen is not one of them", async () => {
      const res = await call(admin, "/api/admin/platform/providers");
      expect(res.status).toBe(200);
      const { providers } = (await res.json()) as ListPlatformProvidersResponse;
      expect(providers.map((p) => p.provider).sort()).toEqual(
        ["anthropic", "deepseek", "google", "groq", "kimi", "nvidia", "ollama", "openai", "openrouter", "xai"],
      );
      const deepseek = providers.find((p) => p.provider === "deepseek")!;
      expect(deepseek).toMatchObject({ source: "env", enabled: true, keyHint: "9876" });
      expect(JSON.stringify(providers)).not.toContain(DEEPSEEK_ENV_KEY);
      expect(JSON.stringify(providers)).not.toMatch(/opencode|zen/i);
      expect(providers.find((p) => p.provider === "openai")!.source).toBe("none");
    });

    it("OpenCode Zen cannot be enabled, and stored Zen rows are ignored", async () => {
      const { db } = await import("../db/client");
      const { platformModels, platformProviders } = await import("../db/schema/platform");
      const { encryptSecret } = await import("../services/crypto");
      const { resolvePlatformKey, invalidatePlatformProvidersCache } = await import("../services/platform/providers");
      const { getPlatformModel, invalidatePlatformModelsCache } = await import("../services/platform/models");
      const { MODELS, PROVIDERS, resolveProvider } = await import("@layerflow/model-registry");

      // No slot, no catalog models, no prefix routing.
      expect(PROVIDERS as readonly string[]).not.toContain("opencode");
      expect(MODELS.some((m) => (m.provider as string) === "opencode")).toBe(false);
      expect(resolveProvider("big-pickle")).toBeUndefined();

      // The admin API refuses the slot outright.
      for (const method of ["PUT", "DELETE"] as const) {
        const res = await call(admin, "/api/admin/platform/providers/opencode", {
          method,
          ...(method === "PUT" ? { body: JSON.stringify({ apiKey: "zen-key-1234567", enabled: true }) } : {}),
        });
        expect(res.status).toBe(404);
      }
      const model = await call(admin, "/api/admin/platform/models", {
        method: "POST",
        body: JSON.stringify({
          id: "big-pickle",
          provider: "opencode",
          displayName: "Big Pickle",
          inputPricePerMTokMicro: 1,
          outputPricePerMTokMicro: 1,
          cachedInputPricePerMTokMicro: null,
          contextWindow: 1000,
          maxOutputTokens: null,
          toolCalling: true,
          vision: false,
          enabled: true,
          minPlan: "free",
          isDefault: false,
        }),
      });
      expect(model.status).toBe(400);

      // Rows written before the removal are ignored, not crashed on.
      await db.insert(platformProviders).values({
        provider: "opencode",
        ciphertext: encryptSecret("zen-legacy-key-0001"),
        keyHint: "0001",
        enabled: true,
      });
      await db.insert(platformModels).values({
        id: "legacy-zen-model",
        provider: "opencode",
        displayName: "Legacy Zen",
        inputPricePerMTokMicro: 1,
        outputPricePerMTokMicro: 1,
        contextWindow: 1000,
        enabled: true,
      });
      invalidatePlatformProvidersCache();
      invalidatePlatformModelsCache();
      expect(await resolvePlatformKey("opencode")).toBeNull();
      expect(await getPlatformModel("legacy-zen-model")).toBeUndefined();
      const list = (await (await call(admin, "/api/admin/platform/providers")).json()) as ListPlatformProvidersResponse;
      expect(list.providers.some((p) => (p.provider as string) === "opencode")).toBe(false);
      const models = await call(admin, "/api/admin/platform/models");
      expect(models.status).toBe(200);
      expect(JSON.stringify(await models.json())).not.toContain("legacy-zen-model");

      const { eq } = await import("drizzle-orm");
      await db.delete(platformProviders).where(eq(platformProviders.provider, "opencode"));
      await db.delete(platformModels).where(eq(platformModels.id, "legacy-zen-model"));
      invalidatePlatformProvidersCache();
      invalidatePlatformModelsCache();
    });

    it("stores a key encrypted, never returns it, and DELETE falls back to env", async () => {
      const { db } = await import("../db/client");
      const { decryptSecret } = await import("../services/crypto");
      const { resolvePlatformKey } = await import("../services/platform/providers");
      const secret = "sk-openrouter-db-key-abcd1234";

      const put = await call(admin, "/api/admin/platform/providers/openrouter", {
        method: "PUT",
        body: JSON.stringify({ apiKey: secret, baseUrl: "https://gw.example.com/api/v1" }),
      });
      expect(put.status).toBe(200);
      const body = (await put.json()) as PlatformProvider;
      expect(body).toMatchObject({
        provider: "openrouter",
        source: "db",
        keyHint: "1234",
        enabled: true,
        baseUrl: "https://gw.example.com/api/v1",
      });
      expect(JSON.stringify(body)).not.toContain(secret);

      const row = await db.query.platformProviders.findFirst({
        where: (p, { eq }) => eq(p.provider, "openrouter"),
      });
      expect(row?.ciphertext).toBeTruthy();
      expect(row?.ciphertext).not.toContain(secret);
      expect(decryptSecret(row!.ciphertext!)).toBe(secret);
      expect(await resolvePlatformKey("openrouter")).toEqual({
        apiKey: secret,
        baseUrl: "https://gw.example.com/api/v1",
        source: "db",
      });

      // A DB key wins over env for the same slot.
      await call(admin, "/api/admin/platform/providers/deepseek", {
        method: "PUT",
        body: JSON.stringify({ apiKey: "sk-deepseek-db-key-0000" }),
      });
      expect((await resolvePlatformKey("deepseek"))?.apiKey).toBe("sk-deepseek-db-key-0000");
      const del = await call(admin, "/api/admin/platform/providers/deepseek", { method: "DELETE" });
      expect(del.status).toBe(200);
      expect(((await del.json()) as PlatformProvider).source).toBe("env");
      expect((await resolvePlatformKey("deepseek"))?.apiKey).toBe(DEEPSEEK_ENV_KEY);

      // Disabling a slot hides its key from routing.
      await call(admin, "/api/admin/platform/providers/openrouter", {
        method: "PUT",
        body: JSON.stringify({ enabled: false }),
      });
      expect(await resolvePlatformKey("openrouter")).toBeNull();
      await call(admin, "/api/admin/platform/providers/openrouter", { method: "DELETE" });
    });

    it("non-https and native base URLs are refused", async () => {
      const http = await call(admin, "/api/admin/platform/providers/openai", {
        method: "PUT",
        body: JSON.stringify({ baseUrl: "http://insecure.example.com/v1" }),
      });
      expect(http.status).toBe(400);
      const native = await call(admin, "/api/admin/platform/providers/anthropic", {
        method: "PUT",
        body: JSON.stringify({ apiKey: "sk-ant-test-key-1", baseUrl: "https://proxy.example.com" }),
      });
      expect(native.status).toBe(400);
      expect(((await native.json()) as { error: { code: string } }).error.code).toBe(
        "base_url_not_supported",
      );
      expect((await call(admin, "/api/admin/platform/providers/nope")).status).toBe(404);
    });

    it("POST test calls the provider's /models with a 10 s timeout (fetch mocked)", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-v4.1-flash" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const res = await call(admin, "/api/admin/platform/providers/deepseek/test", { method: "POST" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as TestPlatformProviderResponse;
      expect(body).toMatchObject({ ok: true, error: null, models: ["deepseek-chat", "deepseek-v4.1-flash"] });
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(String(url)).toMatch(/\/models$/);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${DEEPSEEK_ENV_KEY}`);

      fetchSpy.mockResolvedValue(new Response("unauthorized", { status: 401 }));
      const bad = (await (
        await call(admin, "/api/admin/platform/providers/deepseek/test", { method: "POST" })
      ).json()) as TestPlatformProviderResponse;
      expect(bad.ok).toBe(false);
      expect(bad.error).toBeTruthy();

      // No key at all: reported, no network call.
      fetchSpy.mockClear();
      const none = (await (
        await call(admin, "/api/admin/platform/providers/xai/test", { method: "POST" })
      ).json()) as TestPlatformProviderResponse;
      expect(none.ok).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("models", () => {
    it("lists the catalog with DeepSeek V4.1 Flash as the default", async () => {
      await resetCaches();
      const res = await call(admin, "/api/admin/platform/models");
      expect(res.status).toBe(200);
      const { models } = (await res.json()) as ListPlatformModelsResponse;
      const flash = models.find((m) => m.id === "deepseek-flash")!;
      expect(flash).toMatchObject({
        provider: "deepseek",
        origin: "catalog",
        isDefault: true,
        enabled: true,
        inputPricePerMTokMicro: 300_000,
        outputPricePerMTokMicro: 1_200_000,
        cachedInputPricePerMTokMicro: 6_000,
      });
      expect(models.filter((m) => m.isDefault)).toHaveLength(1);
      // No OpenCode Zen models exist at all.
      expect(models.some((m) => (m.provider as string) === "opencode")).toBe(false);
    });

    it("adds an admin model, overrides a catalog price, and keeps at most one default", async () => {
      const created = await call(admin, "/api/admin/platform/models", {
        method: "POST",
        body: JSON.stringify({
          id: "acme/custom-1",
          provider: "openrouter",
          displayName: "Acme Custom 1",
          inputPricePerMTokMicro: 100_000,
          outputPricePerMTokMicro: 200_000,
          contextWindow: 64_000,
          toolCalling: true,
          enabled: true,
          minPlan: "free",
          isDefault: true,
        }),
      });
      expect(created.status).toBe(201);
      expect((await created.json()) as PlatformModel).toMatchObject({
        id: "acme/custom-1",
        origin: "admin",
        isDefault: true,
        vision: false,
        cachedInputPricePerMTokMicro: null,
      });

      const patched = await call(admin, `/api/admin/platform/models/${encodeURIComponent("gpt-4o-mini")}`, {
        method: "PATCH",
        body: JSON.stringify({ inputPricePerMTokMicro: 999_000, minPlan: "pro" }),
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()) as PlatformModel).toMatchObject({
        id: "gpt-4o-mini",
        origin: "catalog",
        inputPricePerMTokMicro: 999_000,
        minPlan: "pro",
      });

      let { models } = (await (await call(admin, "/api/admin/platform/models")).json()) as ListPlatformModelsResponse;
      expect(models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["acme/custom-1"]);
      const { getDefaultModelId, resolveModelProvider } = await import("../services/platform/models");
      expect(await getDefaultModelId()).toBe("acme/custom-1");
      expect(await resolveModelProvider("acme/custom-1")).toBe("openrouter");

      // Moving the default clears the old one.
      await call(admin, `/api/admin/platform/models/deepseek-flash`, {
        method: "PATCH",
        body: JSON.stringify({ isDefault: true }),
      });
      ({ models } = (await (await call(admin, "/api/admin/platform/models")).json()) as ListPlatformModelsResponse);
      expect(models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["deepseek-flash"]);

      // DELETE removes an admin model and resets a catalog override.
      expect(
        (await call(admin, `/api/admin/platform/models/${encodeURIComponent("acme/custom-1")}`, { method: "DELETE" }))
          .status,
      ).toBe(204);
      expect(
        (await call(admin, `/api/admin/platform/models/gpt-4o-mini`, { method: "DELETE" })).status,
      ).toBe(204);
      ({ models } = (await (await call(admin, "/api/admin/platform/models")).json()) as ListPlatformModelsResponse);
      expect(models.find((m) => m.id === "acme/custom-1")).toBeUndefined();
      expect(models.find((m) => m.id === "gpt-4o-mini")?.inputPricePerMTokMicro).not.toBe(999_000);
      expect(
        (await call(admin, `/api/admin/platform/models/does-not-exist`, { method: "DELETE" })).status,
      ).toBe(404);
      expect(
        (
          await call(admin, `/api/admin/platform/models/does-not-exist`, {
            method: "PATCH",
            body: JSON.stringify({ enabled: true }),
          })
        ).status,
      ).toBe(404);
    });
  });

  describe("settings", () => {
    it("returns the suggested defaults; requireEmailVerification is env-owned and read-only", async () => {
      await resetCaches();
      const res = await call(admin, "/api/admin/platform/settings");
      expect(res.status).toBe(200);
      expect((await res.json()) as PlatformSettings).toEqual({
        globalDailyCapMicro: 20_000_000,
        globalMonthlyCapMicro: 300_000_000,
        planMonthlyCapMicro: { free: 0, pro: 4_500_000, max: 10_000_000, team: 10_000_000 },
        trialCreditMicro: 500_000,
        aiPaused: false,
        agentsPaused: false,
        freeTokensPerDay: 250_000,
        requireEmailVerification: true,
      });

      const put = await call(admin, "/api/admin/platform/settings", {
        method: "PUT",
        body: JSON.stringify({
          agentsPaused: true,
          requireEmailVerification: false,
          // A partial cap patch keeps the other plans' caps.
          planMonthlyCapMicro: { pro: 5_000_000 },
        }),
      });
      expect(put.status).toBe(200);
      const updated = (await put.json()) as PlatformSettings;
      expect(updated).toMatchObject({
        agentsPaused: true,
        aiPaused: false,
        requireEmailVerification: true,
        planMonthlyCapMicro: { free: 0, pro: 5_000_000, max: 10_000_000, team: 10_000_000 },
        globalDailyCapMicro: 20_000_000,
      });
      const { getPlatformSettings } = await import("../services/platform/settings");
      expect((await getPlatformSettings()).agentsPaused).toBe(true);

      const bad = await call(admin, "/api/admin/platform/settings", {
        method: "PUT",
        body: JSON.stringify({ globalDailyCapMicro: -1 }),
      });
      expect(bad.status).toBe(400);

      await call(admin, "/api/admin/platform/settings", {
        method: "PUT",
        body: JSON.stringify({
          agentsPaused: false,
          planMonthlyCapMicro: { free: 0, pro: 4_500_000, max: 10_000_000, team: 10_000_000 },
        }),
      });
    });
  });

  describe("users", () => {
    it("searches, pages with a cursor, and flags admins", async () => {
      const { db } = await import("../db/client");
      const { users } = await import("../db/schema/auth");
      const base = Date.now() - 1_000_000;
      await db.insert(users).values(
        Array.from({ length: 55 }, (_, i) => ({
          id: `pager_${String(i).padStart(2, "0")}`,
          name: `Pager ${i}`,
          email: `pager-${i}@paging.test`,
          emailVerified: false,
          createdAt: new Date(base + i * 1_000),
        })),
      );

      const first = (await (await call(admin, "/api/admin/users?q=paging.test")).json()) as ListAdminUsersResponse;
      expect(first.users).toHaveLength(50);
      expect(first.nextCursor).toBeTruthy();
      expect(first.users[0]!.email).toBe("pager-54@paging.test");
      const second = (await (
        await call(admin, `/api/admin/users?q=paging.test&cursor=${encodeURIComponent(first.nextCursor!)}`)
      ).json()) as ListAdminUsersResponse;
      expect(second.users).toHaveLength(5);
      expect(second.nextCursor).toBeNull();
      const ids = new Set([...first.users, ...second.users].map((u) => u.id));
      expect(ids.size).toBe(55);
      expect(second.users[0]).toMatchObject({ workspaceId: null, plan: "free", planSource: "default", isAdmin: false });

      const me = (await (await call(admin, `/api/admin/users?q=${encodeURIComponent(ADMIN_EMAIL)}`)).json()) as ListAdminUsersResponse;
      expect(me.users).toHaveLength(1);
      expect(me.users[0]).toMatchObject({
        id: admin.userId,
        isAdmin: true,
        workspaceId: admin.workspaceId,
        suspendedAt: null,
        monthSpendMicro: 0,
      });

      // LIKE wildcards in q are literal.
      const wild = (await (await call(admin, "/api/admin/users?q=%25")).json()) as ListAdminUsersResponse;
      expect(wild.users).toHaveLength(0);
      expect((await call(admin, "/api/admin/users?cursor=garbage")).status).toBe(400);
    });

    it("grants a plan with an expiry", async () => {
      const { createTestSession } = await import("./auth");
      const target = await createTestSession({ name: "Early Customer" });
      const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
      // Legacy Team is readable but can no longer be granted.
      const legacy = await call(admin, `/api/admin/users/${target.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ plan: "team", planExpiresAt: expires }),
      });
      expect(legacy.status).toBe(400);

      const res = await call(admin, `/api/admin/users/${target.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ plan: "max", planExpiresAt: expires }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()) as AdminUser).toMatchObject({
        plan: "max",
        planSource: "admin",
        planExpiresAt: expires,
        workspaceId: target.workspaceId,
      });
      const { effectivePlan } = await import("../services/platform/access");
      expect(await effectivePlan(target.workspaceId)).toBe("max");

      const past = await call(admin, `/api/admin/users/${target.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ plan: "pro", planExpiresAt: new Date(Date.now() - 1_000).toISOString() }),
      });
      expect(past.status).toBe(400);
      expect(
        (await call(admin, `/api/admin/users/nobody`, { method: "PATCH", body: JSON.stringify({ suspended: true }) }))
          .status,
      ).toBe(404);
    });

    it("suspending refuses the user's session and API keys with 403; unsuspend restores", async () => {
      const { createTestSession } = await import("./auth");
      const target = await createTestSession({ name: "To Suspend" });
      const keyRes = await call(target, "/api/keys", {
        method: "POST",
        body: JSON.stringify({ name: "suspend test" }),
      });
      const { secret } = (await keyRes.json()) as CreateApiKeyResponse;

      const self = await call(admin, `/api/admin/users/${admin.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ suspended: true }),
      });
      expect(self.status).toBe(400);

      const sus = await call(admin, `/api/admin/users/${target.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ suspended: true }),
      });
      expect(sus.status).toBe(200);
      expect(((await sus.json()) as AdminUser).suspendedAt).toBeTruthy();

      const blocked = await call(target, "/api/budgets/current");
      expect(blocked.status).toBe(403);
      expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("account_suspended");
      const keyBlocked = await call(null, "/v1/models", { headers: { authorization: `Bearer ${secret}` } });
      expect(keyBlocked.status).toBe(403);
      // Other users are unaffected.
      expect((await call(member, "/api/budgets/current")).status).toBe(200);

      const overview = (await (await call(admin, "/api/admin/overview")).json()) as AdminOverviewResponse;
      expect(overview.users.suspended).toBeGreaterThanOrEqual(1);

      await call(admin, `/api/admin/users/${target.userId}`, {
        method: "PATCH",
        body: JSON.stringify({ suspended: false }),
      });
      expect((await call(target, "/api/budgets/current")).status).toBe(200);
      const models = await call(null, "/v1/models", { headers: { authorization: `Bearer ${secret}` } });
      expect(models.status).toBe(200);
      // Exactly one model is the operator's default (the CLI starts on it).
      const listed = ((await models.json()) as { data: { id: string; default?: boolean }[] }).data;
      expect(listed.filter((m) => m.default)).toHaveLength(1);
    });
  });

  describe("overview", () => {
    it("reports counts, spend against the caps, queue, agents, providers and pauses", async () => {
      const res = await call(admin, "/api/admin/overview");
      expect(res.status).toBe(200);
      const body = (await res.json()) as AdminOverviewResponse;
      expect(body.users.total).toBeGreaterThanOrEqual(2);
      expect(body.users.verified).toBeGreaterThanOrEqual(2);
      expect(body.paying).toBe(0);
      expect(body.spend).toMatchObject({
        globalDailyCapMicro: 20_000_000,
        globalMonthlyCapMicro: 300_000_000,
      });
      expect(body.spend.todayMicro).toBeGreaterThanOrEqual(0);
      expect(Object.keys(body.queue).sort()).toEqual(["active", "delayed", "failed", "waiting"]);
      expect(body.agents).toMatchObject({ runningNow: 0 });
      expect(body.providers).toHaveLength(10);
      expect(body.providers.find((p) => p.provider === "deepseek")).toEqual({
        provider: "deepseek",
        configured: true,
        enabled: true,
      });
      expect(body).toMatchObject({ aiPaused: false, agentsPaused: false });
    });
  });

  describe("GET /api/models", () => {
    it("lists only entitled managed models plus the caller's BYOK providers", async () => {
      await resetCaches();
      // Verified free user: $0.50 trial → managed access to free-tier models on
      // configured providers (only DeepSeek has a platform key here).
      const res = await call(member, "/api/models");
      expect(res.status).toBe(200);
      const { models } = (await res.json()) as ListModelCatalogResponse;
      expect(models.length).toBeGreaterThan(0);
      expect(models.every((m) => m.available)).toBe(true);
      expect(new Set(models.map((m) => m.provider))).toEqual(new Set(["deepseek"]));
      expect(models.find((m) => m.id === "deepseek-flash")).toMatchObject({ isDefault: true, via: "platform" });

      // A BYOK OpenAI key adds every OpenAI model (own key, no plan gate).
      await call(member, "/api/provider-keys", {
        method: "POST",
        body: JSON.stringify({ provider: "openai", secret: "sk-member-own-openai-key-1" }),
      });
      const withByok = (await (await call(member, "/api/models")).json()) as ListModelCatalogResponse;
      const openai = withByok.models.filter((m) => m.provider === "openai");
      expect(openai.length).toBeGreaterThan(0);
      expect(openai.every((m) => m.via === "byok")).toBe(true);

      // Disabled models disappear from the managed list.
      await call(admin, "/api/admin/platform/models/deepseek-flash", {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      });
      const afterDisable = (await (await call(member, "/api/models")).json()) as ListModelCatalogResponse;
      expect(afterDisable.models.find((m) => m.id === "deepseek-flash")).toBeUndefined();
      await call(admin, "/api/admin/platform/models/deepseek-flash", { method: "DELETE" });

      // Paused managed AI: only BYOK models remain.
      await call(admin, "/api/admin/platform/settings", { method: "PUT", body: JSON.stringify({ aiPaused: true }) });
      const paused = (await (await call(member, "/api/models")).json()) as ListModelCatalogResponse;
      expect(paused.models.every((m) => m.via === "byok")).toBe(true);
      await call(admin, "/api/admin/platform/settings", { method: "PUT", body: JSON.stringify({ aiPaused: false }) });
    });

    it("an unverified free account (no trial) gets no managed models", async () => {
      const { db } = await import("../db/client");
      const { users } = await import("../db/schema/auth");
      const { eq } = await import("drizzle-orm");
      const { createTestSession } = await import("./auth");
      const fresh = await createTestSession({ name: "Unverified" });
      await db.update(users).set({ emailVerified: false }).where(eq(users.id, fresh.userId));
      const { models } = (await (await call(fresh, "/api/models")).json()) as ListModelCatalogResponse;
      expect(models).toEqual([]);
    });
  });
});
