import { Hono } from "hono";
import {
  saveGithubTokenRequestSchema,
  setProjectGithubRepoRequestSchema,
  type GithubIntegrationStatus,
  type GithubRepoListResponse,
  type ProjectGithubRepo,
} from "@layerflow/contracts";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import { requireRole } from "../../middleware/require-role";
import {
  deleteGithubToken,
  getGithubStatus,
  getProjectGithubRepo,
  GITHUB_TOKEN_PERMISSIONS,
  listAccessibleRepos,
  saveGithubToken,
  setProjectGithubRepo,
  type GithubStatus,
} from "../../services/integrations/github";
import type { AppEnv } from "../../types";

/**
 * Read-only GitHub (V1). The token is write-only from the client's side:
 * these routes accept it, validate it and report what it can read, and never
 * send it back. Saving or removing it is owner/admin only; members can see
 * the status.
 */
export const githubIntegrationRouter = new Hono<AppEnv>();
githubIntegrationRouter.use(requireAuth);

function dto(status: GithubStatus): GithubIntegrationStatus {
  return { ...status, requiredPermissions: GITHUB_TOKEN_PERMISSIONS.map((p) => ({ key: p.key, label: p.label })) };
}

// GET /api/integrations/github — status, login, measured permissions
githubIntegrationRouter.get("/", async (c) => {
  return c.json(dto(await getGithubStatus(c.get("workspaceId"))));
});

// PUT /api/integrations/github — validate and save a fine-grained token
githubIntegrationRouter.put("/", requireRole("admin"), rateLimit({ requestsPerMinute: 10, scope: "github-config" }), async (c) => {
  const body = saveGithubTokenRequestSchema.parse(await c.req.json());
  const status = await saveGithubToken(c.get("workspaceId"), c.get("userId"), body);
  return c.json(dto(status));
});

// DELETE /api/integrations/github — forget the token
githubIntegrationRouter.delete("/", requireRole("admin"), async (c) => {
  await deleteGithubToken(c.get("workspaceId"));
  return c.json(dto(await getGithubStatus(c.get("workspaceId"))));
});

// GET /api/integrations/github/repos — repositories the token can read
githubIntegrationRouter.get("/repos", rateLimit({ requestsPerMinute: 20, scope: "github-repos" }), async (c) => {
  const response: GithubRepoListResponse = { repos: await listAccessibleRepos(c.get("workspaceId")) };
  return c.json(response);
});

/**
 * GET/PUT /api/projects/:id/github-repo — the one repository a project's
 * cloud agents may read. Mounted on /api/projects next to the projects router.
 */
export const projectGithubRepoRouter = new Hono<AppEnv>();
projectGithubRepoRouter.use("/:id/github-repo", requireAuth);

projectGithubRepoRouter.get("/:id/github-repo", async (c) => {
  const response: ProjectGithubRepo = await getProjectGithubRepo(c.get("workspaceId"), c.req.param("id"));
  return c.json(response);
});

projectGithubRepoRouter.put("/:id/github-repo", requireRole("admin"), rateLimit({ requestsPerMinute: 20, scope: "github-project-repo" }), async (c) => {
  const body = setProjectGithubRepoRequestSchema.parse(await c.req.json());
  const response: ProjectGithubRepo = await setProjectGithubRepo(c.get("workspaceId"), c.req.param("id"), {
    repo: body.repo,
    defaultBranch: body.defaultBranch ?? null,
  });
  return c.json(response);
});
