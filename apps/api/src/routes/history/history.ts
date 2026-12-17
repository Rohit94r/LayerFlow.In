import { listHistoryQuerySchema, type ListHistoryResponse } from "@layerflow/contracts";
import { Hono } from "hono";
import { requireAuth } from "../../middleware/auth";
import { listHistory } from "../../services/history/history";
import type { AppEnv } from "../../types";

export const historyRouter = new Hono<AppEnv>();
historyRouter.use(requireAuth);

// GET /api/history?kind=all|chat|terminal|agent&q=&projectId=&before=&limit=
historyRouter.get("/", async (c) => {
  const query = listHistoryQuerySchema.parse(c.req.query());
  const response: ListHistoryResponse = await listHistory(c.get("workspaceId"), query);
  return c.json(response);
});
