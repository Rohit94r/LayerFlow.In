import { Hono } from "hono";
import {
  patchPlatformModelRequestSchema,
  platformProviderIdSchema,
  updatePlatformSettingsRequestSchema,
  upsertPlatformModelRequestSchema,
  upsertPlatformProviderRequestSchema,
  type ListPlatformModelsResponse,
  type ListPlatformProvidersResponse,
  type PlatformProviderId,
} from "@layerflow/contracts";
import { requireAdminEmail } from "../../middleware/admin";
import { AppError } from "../../middleware/app-error";
import { requireAuth } from "../../middleware/auth";
import { writeAuditLog } from "../../services/audit/log";
import {
  createPlatformModel,
  deletePlatformModel,
  listPlatformModels,
  patchPlatformModel,
} from "../../services/platform/models";
import {
  deletePlatformProvider,
  listPlatformProviders,
  testPlatformProvider,
  upsertPlatformProvider,
} from "../../services/platform/providers";
import { getPlatformSettings, updatePlatformSettings } from "../../services/platform/settings";
import type { AppEnv } from "../../types";

/**
 * /api/admin/platform/* — managed-mode providers, model catalog and spend
 * settings. Admin only. Provider keys are write-only: responses carry a
 * 4-character hint, never the key.
 */
export const adminPlatformRouter = new Hono<AppEnv>();
adminPlatformRouter.use(requireAuth);
adminPlatformRouter.use(requireAdminEmail);

function providerParam(raw: string): PlatformProviderId {
  const parsed = platformProviderIdSchema.safeParse(raw);
  if (!parsed.success) throw new AppError(404, "not_found", `Unknown provider "${raw}"`);
  return parsed.data;
}

function audit(actorId: string, action: string, detail: Record<string, unknown>) {
  return writeAuditLog({ actorType: "user", actorId, action, detail });
}

// ── providers ────────────────────────────────────────────────────────────────

adminPlatformRouter.get("/providers", async (c) => {
  const response: ListPlatformProvidersResponse = { providers: await listPlatformProviders() };
  return c.json(response);
});

adminPlatformRouter.put("/providers/:provider", async (c) => {
  const provider = providerParam(c.req.param("provider"));
  const body = upsertPlatformProviderRequestSchema.parse(await c.req.json());
  const result = await upsertPlatformProvider(provider, body, c.get("userId"));
  await audit(c.get("userId"), "admin.platform.provider_updated", {
    provider,
    keyChanged: Boolean(body.apiKey),
    baseUrl: body.baseUrl,
    enabled: body.enabled,
  });
  return c.json(result);
});

adminPlatformRouter.delete("/providers/:provider", async (c) => {
  const provider = providerParam(c.req.param("provider"));
  const result = await deletePlatformProvider(provider);
  await audit(c.get("userId"), "admin.platform.provider_deleted", { provider });
  return c.json(result);
});

adminPlatformRouter.post("/providers/:provider/test", async (c) => {
  const provider = providerParam(c.req.param("provider"));
  return c.json(await testPlatformProvider(provider));
});

// Ollama: add every model the server reports as a free model, so the operator
// does not type each tag by hand. Existing rows are left as they are.
adminPlatformRouter.post("/providers/ollama/import", async (c) => {
  const test = await testPlatformProvider("ollama");
  if (!test.ok) throw new AppError(502, "ollama_unreachable", test.error ?? "Could not reach Ollama");
  const existing = new Set((await listPlatformModels()).map((m) => m.id));
  const added: string[] = [];
  for (const id of test.models ?? []) {
    if (existing.has(id)) continue;
    await createPlatformModel(
      {
        id,
        provider: "ollama",
        displayName: id,
        inputPricePerMTokMicro: 0,
        outputPricePerMTokMicro: 0,
        contextWindow: 32_768,
        // Most current Ollama coding/chat models support tools; switch it off
        // in Models for one that does not, and the gateway refuses tools for it.
        toolCalling: true,
        enabled: true,
        minPlan: "free",
      },
      c.get("userId"),
    );
    added.push(id);
  }
  await audit(c.get("userId"), "admin.platform.ollama_imported", { added });
  return c.json({ added, total: test.models?.length ?? 0 });
});

// ── models ───────────────────────────────────────────────────────────────────

adminPlatformRouter.get("/models", async (c) => {
  const response: ListPlatformModelsResponse = { models: await listPlatformModels() };
  return c.json(response);
});

adminPlatformRouter.post("/models", async (c) => {
  const body = upsertPlatformModelRequestSchema.parse(await c.req.json());
  const model = await createPlatformModel(body, c.get("userId"));
  await audit(c.get("userId"), "admin.platform.model_saved", { model: body.id });
  return c.json(model, 201);
});

// Model ids may contain "/" (e.g. "deepseek/deepseek-v4.1-flash"): callers
// URL-encode them, and Hono hands the param back decoded.
adminPlatformRouter.patch("/models/:id", async (c) => {
  const id = c.req.param("id");
  const body = patchPlatformModelRequestSchema.parse(await c.req.json());
  const model = await patchPlatformModel(id, body, c.get("userId"));
  await audit(c.get("userId"), "admin.platform.model_saved", { model: id });
  return c.json(model);
});

adminPlatformRouter.delete("/models/:id", async (c) => {
  const id = c.req.param("id");
  await deletePlatformModel(id);
  await audit(c.get("userId"), "admin.platform.model_deleted", { model: id });
  return c.body(null, 204);
});

// ── settings ─────────────────────────────────────────────────────────────────

adminPlatformRouter.get("/settings", async (c) => c.json(await getPlatformSettings()));

adminPlatformRouter.put("/settings", async (c) => {
  const body = updatePlatformSettingsRequestSchema.parse(await c.req.json());
  const settings = await updatePlatformSettings(body, c.get("userId"));
  await audit(c.get("userId"), "admin.platform.settings_updated", { ...body });
  return c.json(settings);
});
