import type { PlanId, PlatformSettings, UpdatePlatformSettingsRequest } from "@layerflow/contracts";
import { db } from "../../db/client";
import { platformSettings } from "../../db/schema/platform";

/**
 * Platform spend guards and kill switches (admin panel → Settings).
 *
 * Defaults are deliberately conservative so a fresh deploy can never run up a
 * large provider bill before the operator has looked at the panel:
 *   - global caps: $20 per UTC day, $300 per UTC month (all platform-key spend)
 *   - per-workspace monthly managed cap: free $0 (trial credit only),
 *     pro $4.50 (about ₹380, the audit assumption in PRODUCT-V1 §5.5),
 *     max $10; legacy team as max
 *   - one-time trial credit for a verified free account: $0.50
 * Caps must stay below the plan price (Pro ₹999, Max ₹1,999).
 *   - aiPaused / agentsPaused: off
 * `requireEmailVerification` mirrors env REQUIRE_EMAIL_VERIFICATION (owned by
 * the auth stream, default true); it is reported read-only and ignored on PUT.
 */
export const DEFAULT_PLATFORM_SETTINGS: Omit<PlatformSettings, "requireEmailVerification"> = {
  globalDailyCapMicro: 20_000_000,
  globalMonthlyCapMicro: 300_000_000,
  planMonthlyCapMicro: { free: 0, pro: 4_500_000, max: 10_000_000, team: 10_000_000 },
  trialCreditMicro: 500_000,
  aiPaused: false,
  agentsPaused: false,
  freeTokensPerDay: 250_000,
};

/** Read straight from process.env: the variable belongs to the auth stream's schema. */
function requireEmailVerification(): boolean {
  const raw = process.env.REQUIRE_EMAIL_VERIFICATION?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off" || raw === "no");
}

/** Cross-process staleness bound: another process sees a change within this window. */
const CACHE_TTL_MS = 10_000;
let cache: { at: number; value: PlatformSettings } | null = null;

type Row = typeof platformSettings.$inferSelect;

function fromRow(row: Row | undefined): PlatformSettings {
  if (!row) return { ...DEFAULT_PLATFORM_SETTINGS, requireEmailVerification: requireEmailVerification() };
  return {
    globalDailyCapMicro: row.globalDailyCapMicro,
    globalMonthlyCapMicro: row.globalMonthlyCapMicro,
    planMonthlyCapMicro: {
      free: row.planCapFreeMicro,
      pro: row.planCapProMicro,
      max: row.planCapMaxMicro,
      team: row.planCapTeamMicro,
    },
    trialCreditMicro: row.trialCreditMicro,
    aiPaused: row.aiPaused,
    agentsPaused: row.agentsPaused,
    freeTokensPerDay: row.freeTokensPerDay,
    requireEmailVerification: requireEmailVerification(),
  };
}

async function loadFresh(): Promise<PlatformSettings> {
  const row = await db.query.platformSettings.findFirst();
  const value = fromRow(row);
  cache = { at: Date.now(), value };
  return value;
}

/** Current settings, cached for at most 10 s and invalidated on write. */
export async function getPlatformSettings(): Promise<PlatformSettings> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  return loadFresh();
}

/** Managed monthly cap for a plan. */
export function planCapMicro(settings: PlatformSettings, plan: PlanId): number {
  return settings.planMonthlyCapMicro[plan] ?? 0;
}

export function invalidatePlatformSettingsCache(): void {
  cache = null;
}

/** Partial update. `requireEmailVerification` is env-owned and ignored. */
export async function updatePlatformSettings(
  patch: UpdatePlatformSettingsRequest,
  updatedBy: string | null,
): Promise<PlatformSettings> {
  const current = await loadFresh();
  const next = {
    ...current,
    ...patch,
    planMonthlyCapMicro: { ...current.planMonthlyCapMicro, ...(patch.planMonthlyCapMicro ?? {}) },
  };
  const values = {
    id: "singleton",
    globalDailyCapMicro: next.globalDailyCapMicro,
    globalMonthlyCapMicro: next.globalMonthlyCapMicro,
    planCapFreeMicro: next.planMonthlyCapMicro.free,
    planCapProMicro: next.planMonthlyCapMicro.pro,
    planCapMaxMicro: next.planMonthlyCapMicro.max,
    planCapTeamMicro: next.planMonthlyCapMicro.team,
    trialCreditMicro: next.trialCreditMicro,
    aiPaused: next.aiPaused,
    agentsPaused: next.agentsPaused,
    freeTokensPerDay: next.freeTokensPerDay,
    updatedAt: new Date(),
    updatedBy,
  };
  const { id: _id, ...set } = values;
  await db.insert(platformSettings).values(values).onConflictDoUpdate({
    target: platformSettings.id,
    set,
  });
  invalidatePlatformSettingsCache();
  return loadFresh();
}
