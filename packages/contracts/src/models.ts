import { z } from "zod";

/**
 * Model catalog contracts.
 * The registry @layerflow/model-registry plus admin overrides/additions is the
 * catalog; GET /api/models returns only the models the caller can use now:
 * enabled, entitled managed models and the models of its own (BYOK) keys.
 * Uses Catalog* prefix to avoid collision with gateway's OpenAI-compatible model list.
 */

export const modelCatalogCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  toolCalling: z.boolean(),
  vision: z.boolean(),
  reasoning: z.boolean(),
});

export type ModelCatalogCapabilities = z.infer<typeof modelCatalogCapabilitiesSchema>;

export const modelCatalogEntrySchema = z.object({
  id: z.string(),
  provider: z.string(),
  displayName: z.string(),
  inputPricePerMTokMicro: z.number().int().nonnegative(),
  outputPricePerMTokMicro: z.number().int().nonnegative(),
  cachedInputPricePerMTokMicro: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().nonnegative(),
  maxOutputTokens: z.number().int().nonnegative().optional(),
  capabilities: modelCatalogCapabilitiesSchema,
  /** Whether this model is available for the current workspace. */
  available: z.boolean(),
  /** The operator's default model (used when a request names none). */
  isDefault: z.boolean().optional(),
  /** How the workspace reaches it: its own key, or LayerFlow's managed key. */
  /** "free" = a free hosted model, limited by the daily free-token allowance. */
  via: z.enum(["byok", "platform", "free"]).optional(),
});

export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

export const listModelCatalogResponseSchema = z.object({
  models: z.array(modelCatalogEntrySchema),
});

export type ListModelCatalogResponse = z.infer<typeof listModelCatalogResponseSchema>;