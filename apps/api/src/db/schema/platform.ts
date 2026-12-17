import { boolean, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { PlanId } from "@layerflow/contracts";
import { microDollars } from "./_helpers";

/**
 * Admin-managed platform AI (migration 0038). Every table here is operator
 * config, not tenant data: no workspace_id, only reachable through
 * /api/admin/platform/* and the services in services/platform.
 */

/** Provider credentials for "managed mode". The key is AES-256-GCM under the KEK. */
export const platformProviders = pgTable("platform_providers", {
  provider: text("provider").primaryKey(),
  /** encryptSecret() output. Null = no stored key; the env key (if any) is used. */
  ciphertext: text("ciphertext"),
  keyHint: text("key_hint"),
  /** OpenAI-compatible base URL override, https only. */
  baseUrl: text("base_url"),
  enabled: boolean("enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

/**
 * Admin rows for the model catalog. A row whose id is a catalog model overrides
 * it; any other id is an admin-added model with its own price and provider.
 */
export const platformModels = pgTable(
  "platform_models",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    displayName: text("display_name").notNull(),
    inputPricePerMTokMicro: microDollars("input_price_per_mtok_micro").notNull(),
    outputPricePerMTokMicro: microDollars("output_price_per_mtok_micro").notNull(),
    cachedInputPricePerMTokMicro: microDollars("cached_input_price_per_mtok_micro"),
    contextWindow: integer("context_window").notNull(),
    maxOutputTokens: integer("max_output_tokens"),
    toolCalling: boolean("tool_calling").notNull().default(true),
    vision: boolean("vision").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    minPlan: text("min_plan").$type<PlanId>().notNull().default("free"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (t) => [uniqueIndex("platform_models_one_default").on(t.isDefault).where(sql`${t.isDefault}`)],
);

/** Singleton row (id = 'singleton'): spend guards and kill switches. */
export const platformSettings = pgTable("platform_settings", {
  id: text("id").primaryKey().default("singleton"),
  globalDailyCapMicro: microDollars("global_daily_cap_micro").notNull(),
  globalMonthlyCapMicro: microDollars("global_monthly_cap_micro").notNull(),
  planCapFreeMicro: microDollars("plan_cap_free_micro").notNull(),
  planCapProMicro: microDollars("plan_cap_pro_micro").notNull(),
  /** Added in 0041 (Max plan). */
  planCapMaxMicro: microDollars("plan_cap_max_micro").notNull().default(10_000_000),
  planCapTeamMicro: microDollars("plan_cap_team_micro").notNull(),
  trialCreditMicro: microDollars("trial_credit_micro").notNull(),
  aiPaused: boolean("ai_paused").notNull().default(false),
  agentsPaused: boolean("agents_paused").notNull().default(false),
  /** Added in 0047: free (Ollama) tokens per account per UTC day. 0 = free models off. */
  freeTokensPerDay: integer("free_tokens_per_day").notNull().default(250_000),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});
