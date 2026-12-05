import { Hono } from "hono";
import { generatePatchRequestSchema, type GeneratePatchResponse } from "@layerflow/contracts";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import { requireRole } from "../../middleware/require-role";
import { generatePatch } from "../../services/terminal/generate";
import type { AppEnv } from "../../types";

/**
 * POST /api/v1/terminal/generate — AI patch generation for the web Virtual
 * Terminal. Session-authenticated (dashboard only; the CLI never calls this).
 * Each request runs a paid model call, so it is rate-limited like /improve.
 */
export const terminalGenerateRouter = new Hono<AppEnv>();

terminalGenerateRouter.use(requireAuth);
terminalGenerateRouter.use("/", rateLimit({ requestsPerMinute: 20, scope: "terminal-generate", keyFn: (c) => String(c.get("userId")) }));

terminalGenerateRouter.post("/generate", requireRole("admin"), async (c) => {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const body = generatePatchRequestSchema.parse(await c.req.json());

  const result = await generatePatch({
    workspaceId,
    userId,
    instruction: body.instruction,
    context: body.context,
    targetModel: body.targetModel,
  });

  const response: GeneratePatchResponse = result;
  return c.json(response);
});
