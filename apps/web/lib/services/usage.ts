import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/** GET /api/usage/allowance — free tokens today and LayerFlow-paid allowance this month. */
export interface UsageAllowance {
  free: { limitTokens: number; usedTokens: number; remainingTokens: number; resetsAt: string };
  managed: { plan: string; allowanceMicro: number; planCapMicro: number; trialRemainingMicro: number };
}

export const usageService = {
  allowance: async (): Promise<UsageAllowance> => {
    const headers = await getServerCookieHeader();
    return apiFetch<UsageAllowance>("/api/usage/allowance", { ...(headers.Cookie ? { headers } : {}) });
  },
};
