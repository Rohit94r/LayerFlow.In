import { Hono } from "hono";
import {
  createApiKeyRequestSchema,
  type CreateApiKeyResponse,
  type DeleteApiKeyResponse,
  type ListApiKeysResponse,
} from "@layerflow/contracts";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import {
  createWorkspaceApiKey,
  listWorkspaceApiKeys,
  revokeWorkspaceApiKey,
} from "../../services/keys/api-keys";
import { trackEvent } from "../../services/analytics/posthog";
import type { AppEnv } from "../../types";

export const apiKeysRouter = new Hono<AppEnv>();
apiKeysRouter.use(requireAuth);

// POST /api/keys
// Minting and revoking keys is admin-only; members are read-only.
apiKeysRouter.post("/", requireRole("admin"), async (c) => {
  const body = createApiKeyRequestSchema.parse(await c.req.json());
  const { key, secret } = await createWorkspaceApiKey(c.get("workspaceId"), body, c.get("userId"));
  trackEvent({
    distinctId: c.get("userId") || c.get("workspaceId"),
    workspaceId: c.get("workspaceId"),
    event: "api_key_created",
    properties: { name: key.name ?? null, projectId: key.projectId ?? null },
  });
  const response: CreateApiKeyResponse = { key, secret };
  return c.json(response, 201);
});

// GET /api/keys
apiKeysRouter.get("/", async (c) => {
  const keys = await listWorkspaceApiKeys(c.get("workspaceId"));
  const response: ListApiKeysResponse = { keys };
  return c.json(response);
});

// DELETE /api/keys/:id
apiKeysRouter.delete("/:id", requireRole("admin"), async (c) => {
  await revokeWorkspaceApiKey(c.get("workspaceId"), c.req.param("id"));
  const response: DeleteApiKeyResponse = { id: c.req.param("id"), revoked: true };
  return c.json(response);
});
