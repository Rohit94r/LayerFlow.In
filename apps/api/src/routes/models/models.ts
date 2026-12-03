import { Hono } from "hono";
import type { ListModelCatalogResponse, ModelCatalogEntry } from "@layerflow/contracts";
import { getModel } from "@layerflow/model-registry";
import { requireAuth } from "../../middleware/auth";
import { listAvailableModels, type AvailableModel } from "../../services/platform/catalog";
import type { AppEnv } from "../../types";

/**
 * /api/models — the models this workspace can use right now:
 *   - on managed (platform) keys: enabled, priced models its plan includes
 *     (minPlan ≤ plan) on a configured provider, while managed AI is open;
 *   - on its own keys: every model of each provider it holds a BYOK key for.
 */
export const modelsRouter = new Hono<AppEnv>();

modelsRouter.use(requireAuth);

function toModelCatalogEntry(m: AvailableModel): ModelCatalogEntry {
  const catalog = getModel(m.id);
  return {
    id: m.id,
    provider: m.provider,
    displayName: m.displayName,
    inputPricePerMTokMicro: m.inputPricePerMTokMicro,
    outputPricePerMTokMicro: m.outputPricePerMTokMicro,
    ...(m.cachedInputPricePerMTokMicro != null
      ? { cachedInputPricePerMTokMicro: m.cachedInputPricePerMTokMicro }
      : {}),
    contextWindow: m.contextWindow,
    ...(m.maxOutputTokens != null ? { maxOutputTokens: m.maxOutputTokens } : {}),
    capabilities: {
      streaming: catalog?.capabilities.streaming ?? true,
      toolCalling: m.toolCalling,
      vision: m.vision,
      reasoning: catalog?.capabilities.reasoning ?? false,
    },
    available: true,
    isDefault: m.isDefault,
    via: m.via,
  };
}

// GET /api/models
modelsRouter.get("/", async (c) => {
  const models = await listAvailableModels(c.get("workspaceId"));
  const response: ListModelCatalogResponse = { models: models.map(toModelCatalogEntry) };
  return c.json(response);
});
