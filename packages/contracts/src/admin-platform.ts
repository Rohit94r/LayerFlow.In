import { z } from "zod";
import { microDollarsSchema } from "./common";
import { PUBLIC_PLAN_IDS, planIdSchema } from "./plans";

/**
 * Admin-managed platform AI ("managed mode").
 *
 * The operator adds provider credentials and a priced model catalog in the
 * admin panel; paying users then use those models without their own keys.
 * Every route here is mounted under /api/admin/platform and requires a
 * verified admin (see `requireAdmin`).
 *
 * Money is always integer micro-dollars ($1 = 1_000_000).
 */

/** Built-in provider slots. Mirrors `PROVIDERS` in @layerflow/model-registry. */
export const PLATFORM_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "groq",
  "xai",
  "kimi",
  "openrouter",
  "nvidia",
  "ollama",
] as const;
export const platformProviderIdSchema = z.enum(PLATFORM_PROVIDER_IDS);
export type PlatformProviderId = z.infer<typeof platformProviderIdSchema>;

// ---------------------------------------------------------------- providers

export const platformProviderSchema = z.object({
  provider: platformProviderIdSchema,
  label: z.string(),
  /** Where the active key comes from. "db" wins over "env". */
  source: z.enum(["db", "env", "none"]),
  enabled: z.boolean(),
  /** Optional OpenAI-compatible base URL override (https only). */
  baseUrl: z.string().url().nullable(),
  /** Last 4 characters of the stored key, never the key itself. */
  keyHint: z.string().nullable(),
  /** Free-text warning shown in the UI (e.g. provider terms). */
  notice: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type PlatformProvider = z.infer<typeof platformProviderSchema>;

export const listPlatformProvidersResponseSchema = z.object({
  providers: z.array(platformProviderSchema),
});
export type ListPlatformProvidersResponse = z.infer<typeof listPlatformProvidersResponseSchema>;

/** PUT /api/admin/platform/providers/:provider — omit apiKey to keep the stored one. */
export const upsertPlatformProviderRequestSchema = z.object({
  apiKey: z.string().min(8).max(500).optional(),
  /** https:// for hosted providers; Ollama (self-hosted, private network) may use http://. */
  baseUrl: z.string().url().regex(/^https?:\/\//).nullable().optional(),
  enabled: z.boolean().optional(),
});
export type UpsertPlatformProviderRequest = z.infer<typeof upsertPlatformProviderRequestSchema>;

/** POST /api/admin/platform/providers/:provider/test */
export const testPlatformProviderResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative().nullable(),
  /** Model ids the provider reported, when it supports /models. */
  models: z.array(z.string()).optional(),
  error: z.string().nullable(),
});
export type TestPlatformProviderResponse = z.infer<typeof testPlatformProviderResponseSchema>;

// ------------------------------------------------------------------- models

export const platformModelSchema = z.object({
  /** Model id exactly as the provider expects it (e.g. "deepseek/deepseek-v4.1-flash"). */
  id: z.string().min(1).max(200),
  provider: platformProviderIdSchema,
  displayName: z.string().min(1).max(120),
  inputPricePerMTokMicro: microDollarsSchema,
  outputPricePerMTokMicro: microDollarsSchema,
  cachedInputPricePerMTokMicro: microDollarsSchema.nullable(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().nullable(),
  toolCalling: z.boolean(),
  vision: z.boolean(),
  enabled: z.boolean(),
  /** Lowest plan that may use this model on platform keys. */
  minPlan: planIdSchema,
  /** The model used when a request does not name one. At most one row. */
  isDefault: z.boolean(),
  /** "catalog" = shipped in @layerflow/model-registry; "admin" = added in the panel. */
  origin: z.enum(["catalog", "admin"]),
});
export type PlatformModel = z.infer<typeof platformModelSchema>;

export const listPlatformModelsResponseSchema = z.object({
  models: z.array(platformModelSchema),
});
export type ListPlatformModelsResponse = z.infer<typeof listPlatformModelsResponseSchema>;

/** POST /api/admin/platform/models (create) and PATCH /api/admin/platform/models/:id (partial). */
export const upsertPlatformModelRequestSchema = platformModelSchema
  .omit({ origin: true })
  .extend({
    cachedInputPricePerMTokMicro: microDollarsSchema.nullable().optional(),
    maxOutputTokens: z.number().int().positive().nullable().optional(),
    vision: z.boolean().optional(),
    isDefault: z.boolean().optional(),
  });
export type UpsertPlatformModelRequest = z.infer<typeof upsertPlatformModelRequestSchema>;
export const patchPlatformModelRequestSchema = upsertPlatformModelRequestSchema.partial().omit({ id: true });
export type PatchPlatformModelRequest = z.infer<typeof patchPlatformModelRequestSchema>;

// ----------------------------------------------------------------- settings

/** GET/PUT /api/admin/platform/settings — spend guards and kill switches. */
export const platformSettingsSchema = z.object({
  /** Hard ceiling on ALL platform-key spend per UTC day. 0 = platform AI off. */
  globalDailyCapMicro: microDollarsSchema,
  /** Hard ceiling on ALL platform-key spend per UTC month. */
  globalMonthlyCapMicro: microDollarsSchema,
  /** Managed (platform-key) spend allowed per workspace per month, by plan. Users cannot raise it. */
  planMonthlyCapMicro: z.object({
    free: microDollarsSchema,
    pro: microDollarsSchema,
    max: microDollarsSchema,
    /** Legacy plan, kept for stored grants. */
    team: microDollarsSchema,
  }),
  /** One-time managed credit for a new verified account on the free plan. */
  trialCreditMicro: microDollarsSchema,
  /** Kill switch: every platform-key call is refused (BYOK still works). */
  aiPaused: z.boolean(),
  /** Kill switch: the worker skips all agent runs and schedules. */
  agentsPaused: z.boolean(),
  /**
   * Free hosted models (self-hosted Ollama): tokens (input + output) each
   * account may use per UTC day. No dollar charge. 0 turns free models off.
   */
  freeTokensPerDay: z.number().int().min(0).max(100_000_000),
  /** New accounts must verify their email before using the product. */
  requireEmailVerification: z.boolean(),
});
export type PlatformSettings = z.infer<typeof platformSettingsSchema>;
export const updatePlatformSettingsRequestSchema = platformSettingsSchema
  .extend({ planMonthlyCapMicro: platformSettingsSchema.shape.planMonthlyCapMicro.partial() })
  .partial();
export type UpdatePlatformSettingsRequest = z.infer<typeof updatePlatformSettingsRequestSchema>;

// -------------------------------------------------------------------- users

export const adminUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  emailVerified: z.boolean(),
  createdAt: z.string(),
  suspendedAt: z.string().nullable(),
  workspaceId: z.string().nullable(),
  plan: planIdSchema,
  /** "dodo" = paid subscription, "admin" = granted in the panel, "default" = free. */
  planSource: z.enum(["dodo", "admin", "default"]),
  planExpiresAt: z.string().nullable(),
  monthSpendMicro: microDollarsSchema,
  isAdmin: z.boolean(),
});
export type AdminUser = z.infer<typeof adminUserSchema>;

export const listAdminUsersResponseSchema = z.object({
  users: z.array(adminUserSchema),
  nextCursor: z.string().nullable(),
});
export type ListAdminUsersResponse = z.infer<typeof listAdminUsersResponseSchema>;

/** PATCH /api/admin/users/:id */
export const updateAdminUserRequestSchema = z.object({
  suspended: z.boolean().optional(),
  /**
   * Grant a plan without payment (early customers, invoices paid offline).
   * Only plans on sale can be granted; legacy Team stays readable only.
   */
  plan: z.enum(PUBLIC_PLAN_IDS).optional(),
  /** ISO date; null = no expiry. Only meaningful with `plan`. */
  planExpiresAt: z.string().datetime().nullable().optional(),
});
export type UpdateAdminUserRequest = z.infer<typeof updateAdminUserRequestSchema>;

// ----------------------------------------------------------------- overview

/** GET /api/admin/overview */
export const adminOverviewResponseSchema = z.object({
  users: z.object({ total: z.number().int(), verified: z.number().int(), suspended: z.number().int() }),
  paying: z.number().int(),
  spend: z.object({
    todayMicro: microDollarsSchema,
    monthMicro: microDollarsSchema,
    globalDailyCapMicro: microDollarsSchema,
    globalMonthlyCapMicro: microDollarsSchema,
  }),
  queue: z.object({
    waiting: z.number().int(),
    active: z.number().int(),
    failed: z.number().int(),
    delayed: z.number().int(),
  }),
  agents: z.object({ total: z.number().int(), scheduled: z.number().int(), runningNow: z.number().int() }),
  providers: z.array(
    z.object({ provider: platformProviderIdSchema, configured: z.boolean(), enabled: z.boolean() }),
  ),
  aiPaused: z.boolean(),
  agentsPaused: z.boolean(),
});
export type AdminOverviewResponse = z.infer<typeof adminOverviewResponseSchema>;

/** GET /api/admin/me — lets the web decide whether to show the admin nav. */
export const adminMeResponseSchema = z.object({ isAdmin: z.boolean() });
export type AdminMeResponse = z.infer<typeof adminMeResponseSchema>;
