import {
  auditRequestSchema,
  blueprintSchema,
  compareRequestSchema,
  listBlueprintsResponseSchema,
  pageAuditSchema,
  siteComparisonSchema,
  applyBlueprintRequestSchema,
  applyBlueprintResponseSchema,
  type ApplyBlueprintResponse,
  type Blueprint,
  type PageAudit,
  type SiteComparison,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Business agents service.
 *
 * Split by cost, which is also why the UI is split:
 *
 *   - `audit` and `compare` are MEASUREMENT. No model, no spend, and the same
 *     URL returns the same numbers every time. Cheap enough to run on a form
 *     submit, so the panel can see real output in seconds.
 *
 *   - `applyBlueprint` composes a pipeline. It does not run it — running is a
 *     second call, because running spends money and the caller should see the
 *     graph and its permissions first.
 */
export const businessService = {
  /** POST /api/seo/audit — measured on-page signals for one page. */
  audit: async (url: string): Promise<PageAudit> => {
    const headers = await getServerCookieHeader();
    return apiFetch<PageAudit>(
      "/api/seo/audit",
      {
        method: "POST",
        body: auditRequestSchema.parse({ url }),
        ...(headers.Cookie ? { headers } : {}),
      },
      pageAuditSchema,
    );
  },

  /** POST /api/seo/compare — measured gaps against named competitors. */
  compare: async (subject: string, competitors: string[]): Promise<SiteComparison> => {
    const headers = await getServerCookieHeader();
    return apiFetch<SiteComparison>(
      "/api/seo/compare",
      {
        method: "POST",
        body: compareRequestSchema.parse({ subject, competitors }),
        ...(headers.Cookie ? { headers } : {}),
      },
      siteComparisonSchema,
    );
  },

  /** GET /api/blueprints. */
  listBlueprints: async (): Promise<Blueprint[]> => {
    const headers = await getServerCookieHeader();
    const res = await apiFetch<{ blueprints: Blueprint[] }>(
      "/api/blueprints",
      headers.Cookie ? { headers } : {},
      listBlueprintsResponseSchema,
    );
    return res.blueprints;
  },

  /**
   * POST /api/jobs/:jobId/blueprint — compose only.
   *
   * Returns the permission ceiling per step so the UI can show exactly what
   * each agent is allowed to touch, rather than asking the user to trust it.
   */
  applyBlueprint: async (jobId: string, blueprint: string): Promise<ApplyBlueprintResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ApplyBlueprintResponse>(
      `/api/jobs/${jobId}/blueprint`,
      {
        method: "POST",
        body: applyBlueprintRequestSchema.parse({ blueprint }),
        ...(headers.Cookie ? { headers } : {}),
      },
      applyBlueprintResponseSchema,
    );
  },
};

export { blueprintSchema };