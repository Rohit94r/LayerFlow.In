import {
  DEFAULT_MODEL_ID,
  MODELS,
  PROVIDERS,
  getModel,
  resolveProvider,
  type ModelInfo,
  type Provider,
} from "@layerflow/model-registry";
import {
  planIncludes,
  type PatchPlatformModelRequest,
  type PlanId,
  type PlatformModel,
  type UpsertPlatformModelRequest,
} from "@layerflow/contracts";
import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { platformModels } from "../../db/schema/platform";
import { AppError } from "../../middleware/app-error";

/**
 * The managed model catalog: the shipped registry merged with admin rows.
 *
 * Catalog defaults when the admin has not touched a model:
 *   - enabled, except models priced at $0 (unpriced models can never be
 *     billed, so they are never served on platform keys);
 *   - minPlan "free" for cheap models, "max" (premium models are a Max
 *     feature, PRODUCT-V1 §5.5) when input > $1/M or output > $5/M;
 *   - DeepSeek V4.1 Flash (DEFAULT_MODEL_ID) is the default until an admin
 *     marks another model.
 * An admin row for a catalog id overrides it; any other id is an admin model
 * (e.g. an OpenRouter id) routed through the row's provider.
 */

const PREMIUM_INPUT_MICRO = 1_000_000;

function isKnownProvider(provider: string): provider is Provider {
  return (PROVIDERS as readonly string[]).includes(provider);
}
const PREMIUM_OUTPUT_MICRO = 5_000_000;

/** True when `plan` may use a model whose lowest plan is `minPlan` (legacy Team ranks with Max). */
export function planAllows(plan: PlanId, minPlan: PlanId): boolean {
  return planIncludes(plan, minPlan);
}

/** A model with no price can never be metered, so platform keys refuse it. */
export function isPriced(m: Pick<PlatformModel, "inputPricePerMTokMicro" | "outputPricePerMTokMicro">): boolean {
  return m.inputPricePerMTokMicro > 0 || m.outputPricePerMTokMicro > 0;
}

function catalogDefaults(m: ModelInfo): PlatformModel {
  const premium =
    m.inputPricePerMTokMicro > PREMIUM_INPUT_MICRO || m.outputPricePerMTokMicro > PREMIUM_OUTPUT_MICRO;
  return {
    id: m.id,
    provider: m.provider,
    displayName: m.displayName,
    inputPricePerMTokMicro: m.inputPricePerMTokMicro,
    outputPricePerMTokMicro: m.outputPricePerMTokMicro,
    cachedInputPricePerMTokMicro: m.cachedInputPricePerMTokMicro ?? null,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens ?? null,
    toolCalling: m.capabilities.toolCalling,
    vision: m.capabilities.vision,
    enabled: isPriced(m),
    minPlan: premium ? "max" : "free",
    isDefault: false,
    origin: "catalog",
  };
}

type Row = typeof platformModels.$inferSelect;

function fromRow(row: Row): PlatformModel {
  return {
    id: row.id,
    provider: row.provider as Provider,
    displayName: row.displayName,
    inputPricePerMTokMicro: row.inputPricePerMTokMicro,
    outputPricePerMTokMicro: row.outputPricePerMTokMicro,
    cachedInputPricePerMTokMicro: row.cachedInputPricePerMTokMicro ?? null,
    contextWindow: row.contextWindow,
    maxOutputTokens: row.maxOutputTokens ?? null,
    toolCalling: row.toolCalling,
    vision: row.vision,
    enabled: row.enabled,
    minPlan: row.minPlan,
    isDefault: row.isDefault,
    origin: getModel(row.id) ? "catalog" : "admin",
  };
}

const CACHE_TTL_MS = 10_000;
let cache: { at: number; models: PlatformModel[]; byId: Map<string, PlatformModel> } | null = null;

export function invalidatePlatformModelsCache(): void {
  cache = null;
}

async function load(): Promise<{ models: PlatformModel[]; byId: Map<string, PlatformModel> }> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache;
  // A row for a provider that no longer exists (the removed OpenCode Zen
  // slot) is ignored, so it can never be listed, routed or billed.
  const rows = new Map(
    (await db.select().from(platformModels))
      .filter((r) => isKnownProvider(r.provider))
      .map((r) => [r.id, r]),
  );
  const models: PlatformModel[] = MODELS.map((m) => {
    const row = rows.get(m.id);
    return row ? fromRow(row) : catalogDefaults(m);
  });
  for (const row of rows.values()) if (!getModel(row.id)) models.push(fromRow(row));
  // No admin default → the shipped default (D10).
  if (!models.some((m) => m.isDefault)) {
    const fallback = models.find((m) => m.id === DEFAULT_MODEL_ID);
    if (fallback) fallback.isDefault = true;
  }
  cache = { at: Date.now(), models, byId: new Map(models.map((m) => [m.id, m])) };
  return cache;
}

/** Every catalog + admin model with its effective settings. */
export async function listPlatformModels(): Promise<PlatformModel[]> {
  return (await load()).models;
}

/** Effective settings for one model id, or undefined when it is unknown. */
export async function getPlatformModel(id: string): Promise<PlatformModel | undefined> {
  return (await load()).byId.get(id);
}

/** The model to use when a request names none: the admin default, else DeepSeek V4.1 Flash. */
export async function getDefaultModelId(): Promise<string> {
  const def = (await load()).models.find((m) => m.isDefault && m.enabled);
  return def?.id ?? DEFAULT_MODEL_ID;
}

/**
 * Provider for a model id: an admin row wins (admin-added ids route through the
 * row's provider), then the catalog and the registry's prefix rules.
 */
export async function resolveModelProvider(id: string): Promise<Provider | undefined> {
  const m = await getPlatformModel(id);
  return m?.provider ?? resolveProvider(id);
}

/**
 * Cost of a call at the effective price, rounded up so we never under-charge.
 * Undefined when the model has no price (unknown id, or priced at $0).
 */
export async function computeModelCostMicro(
  id: string,
  inputTokens: number,
  outputTokens: number,
): Promise<number | undefined> {
  const m = await getPlatformModel(id);
  if (!m || !isPriced(m)) return undefined;
  return Math.ceil(
    (Math.max(0, inputTokens) * m.inputPricePerMTokMicro +
      Math.max(0, outputTokens) * m.outputPricePerMTokMicro) /
      1_000_000,
  );
}

function toValues(id: string, m: Omit<PlatformModel, "id" | "origin">, updatedBy: string | null) {
  return {
    id,
    provider: m.provider,
    displayName: m.displayName,
    inputPricePerMTokMicro: m.inputPricePerMTokMicro,
    outputPricePerMTokMicro: m.outputPricePerMTokMicro,
    cachedInputPricePerMTokMicro: m.cachedInputPricePerMTokMicro,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    toolCalling: m.toolCalling,
    vision: m.vision,
    enabled: m.enabled,
    minPlan: m.minPlan,
    isDefault: m.isDefault,
    updatedAt: new Date(),
    updatedBy,
  };
}

async function write(id: string, m: Omit<PlatformModel, "id" | "origin">, updatedBy: string | null) {
  const values = toValues(id, m, updatedBy);
  const { id: _id, ...set } = values;
  await db.transaction(async (tx) => {
    // At most one default: clear the old one in the same transaction.
    if (m.isDefault) {
      await tx.update(platformModels).set({ isDefault: false }).where(eq(platformModels.isDefault, true));
    }
    await tx.insert(platformModels).values(values).onConflictDoUpdate({ target: platformModels.id, set });
  });
  invalidatePlatformModelsCache();
  return (await getPlatformModel(id))!;
}

/** POST: add a model (or replace the admin row for an existing id). */
export async function createPlatformModel(
  body: UpsertPlatformModelRequest,
  updatedBy: string | null,
): Promise<PlatformModel> {
  return write(
    body.id,
    {
      ...body,
      cachedInputPricePerMTokMicro: body.cachedInputPricePerMTokMicro ?? null,
      maxOutputTokens: body.maxOutputTokens ?? null,
      vision: body.vision ?? false,
      isDefault: body.isDefault ?? false,
    },
    updatedBy,
  );
}

/** PATCH: partial change to a catalog or admin model. */
export async function patchPlatformModel(
  id: string,
  patch: PatchPlatformModelRequest,
  updatedBy: string | null,
): Promise<PlatformModel> {
  const current = await getPlatformModel(id);
  if (!current) throw new AppError(404, "not_found", `Unknown model "${id}"`);
  const { id: _id, origin: _origin, ...rest } = current;
  return write(id, { ...rest, ...patch }, updatedBy);
}

/** DELETE: remove an admin model, or reset a catalog model to its shipped defaults. */
export async function deletePlatformModel(id: string): Promise<void> {
  const deleted = await db.delete(platformModels).where(eq(platformModels.id, id)).returning();
  if (deleted.length === 0 && !getModel(id)) {
    throw new AppError(404, "not_found", `Unknown model "${id}"`);
  }
  invalidatePlatformModelsCache();
}
