import { Hono } from "hono";
import {
  updateBudgetRequestSchema,
  updateBudgetScopesRequestSchema,
  type CurrentBudgetResponse,
  type ListBudgetScopesResponse,
  type UpdateBudgetScopesResponse,
} from "@layerflow/contracts";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import {
  assertBudgetWithinPlanCap,
  buildCurrentBudgetResponse,
  updateCurrentBudget,
} from "../../services/budgets/current";
import { trackEvent } from "../../services/analytics/posthog";
import { listBudgetScopes, replaceBudgetScopes } from "../../services/budgets/scopes";
import type { AppEnv } from "../../types";

export const budgetsRouter = new Hono<AppEnv>();
budgetsRouter.use(requireAuth);

// GET /api/budgets/current
budgetsRouter.get("/current", async (c) => {
  const response: CurrentBudgetResponse = await buildCurrentBudgetResponse(c.get("workspaceId"));
  return c.json(response);
});

// PUT /api/budgets/current
budgetsRouter.put("/current", requireRole("admin"), async (c) => {
  const body = updateBudgetRequestSchema.parse(await c.req.json());
  await assertBudgetWithinPlanCap(c.get("workspaceId"), body.monthlyLimitMicro);
  const response = await updateCurrentBudget(c.get("workspaceId"), body);
  trackEvent({
    distinctId: c.get("userId") || c.get("workspaceId"),
    workspaceId: c.get("workspaceId"),
    event: "budget.cap_updated",
    properties: {
      monthlyLimitUsd: Number((body.monthlyLimitMicro / 1_000_000).toFixed(6)),
      hardBlock: body.hardBlock ?? undefined,
      alertAtPct: body.alertAtPct ?? undefined,
    },
  });
  return c.json(response);
});

// GET /api/budgets/scopes
budgetsRouter.get("/scopes", async (c) => {
  const scopes = await listBudgetScopes(c.get("workspaceId"));
  const response: ListBudgetScopesResponse = { scopes };
  return c.json(response);
});

// PUT /api/budgets/scopes
budgetsRouter.put("/scopes", requireRole("admin"), async (c) => {
  const body = updateBudgetScopesRequestSchema.parse(await c.req.json());
  const scopes = await replaceBudgetScopes(c.get("workspaceId"), body);
  const response: UpdateBudgetScopesResponse = { scopes };
  return c.json(response);
});
