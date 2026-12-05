import { Hono, type Context } from "hono";
import {
  INDEX_MAX_FILES_PER_REQUEST,
  INDEX_MAX_REQUEST_BYTES,
  indexClearQuerySchema,
  indexFileQuerySchema,
  indexFilesRequestSchema,
  indexManifestQuerySchema,
  indexSettingsRequestSchema,
  type IndexFileResponse,
  type IndexFilesResponse,
  type IndexGithubResponse,
  type IndexManifestResponse,
  type IndexStatusResponse,
} from "@layerflow/contracts";
import { AppError } from "../../middleware/app-error";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import { requireRole } from "../../middleware/require-role";
import { requireSessionOrApiKey } from "../../services/context/auth";
import {
  clearIndex,
  getIndexStatus,
  getIndexedFile,
  getManifest,
  ingestFiles,
  setCodeContextEnabled,
  type IndexScope,
} from "../../services/repo-index/index-store";
import { startGithubIndex } from "../../services/repo-index/github-index";
import type { AppEnv } from "../../types";

/**
 * Repository index API (contract: packages/contracts/src/repo-index.ts).
 * Session cookie or `lf_live_` key; a key acts for its workspace only and,
 * when bound to a project, for that project only (anything else is a 404).
 */
export const projectIndexRouter = new Hono<AppEnv>();

function scopeOf(c: Context<AppEnv>): IndexScope {
  return { workspaceId: c.get("workspaceId"), apiKeyProjectId: c.get("apiKeyProjectId") ?? null };
}

// GET /api/projects/:id/index/manifest?source=
projectIndexRouter.get("/:id/index/manifest", requireSessionOrApiKey, async (c) => {
  const { source } = indexManifestQuerySchema.parse(c.req.query());
  const response: IndexManifestResponse = await getManifest(scopeOf(c), c.req.param("id"), source);
  return c.json(response);
});

// POST /api/projects/:id/index/files
projectIndexRouter.post("/:id/index/files", requireSessionOrApiKey, async (c) => {
  const tooLarge = () =>
    new AppError(413, "payload_too_large", `An index request holds at most ${INDEX_MAX_FILES_PER_REQUEST} files and 2 MB.`);
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > INDEX_MAX_REQUEST_BYTES) throw tooLarge();
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > INDEX_MAX_REQUEST_BYTES) throw tooLarge();
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new AppError(400, "validation_error", "Body must be JSON");
  }
  const files = (json as { files?: unknown } | null)?.files;
  if (Array.isArray(files) && files.length > INDEX_MAX_FILES_PER_REQUEST) throw tooLarge();
  const body = indexFilesRequestSchema.parse(json);
  const response: IndexFilesResponse = await ingestFiles(scopeOf(c), c.req.param("id"), body);
  return c.json(response);
});

// GET /api/projects/:id/index/status
projectIndexRouter.get("/:id/index/status", requireSessionOrApiKey, async (c) => {
  const response: IndexStatusResponse = await getIndexStatus(scopeOf(c), c.req.param("id"));
  return c.json(response);
});

// GET /api/projects/:id/index/file?path=&source= — one file's stored chunks.
projectIndexRouter.get("/:id/index/file", requireSessionOrApiKey, async (c) => {
  const query = indexFileQuerySchema.parse(c.req.query());
  const response: IndexFileResponse = await getIndexedFile(scopeOf(c), c.req.param("id"), query.path, query.source);
  return c.json(response);
});

// DELETE /api/projects/:id/index?source=
projectIndexRouter.delete("/:id/index", requireSessionOrApiKey, async (c) => {
  const { source } = indexClearQuerySchema.parse(c.req.query());
  const deleted = await clearIndex(scopeOf(c), c.req.param("id"), source);
  return c.json({ deleted });
});

// POST /api/projects/:id/index/github — session, owner/admin.
projectIndexRouter.post(
  "/:id/index/github",
  requireAuth,
  requireRole("admin"),
  rateLimit({ requestsPerMinute: 6, scope: "repo-index-github" }),
  async (c) => {
    const { startedAt } = await startGithubIndex(scopeOf(c), c.req.param("id"));
    const response: IndexGithubResponse = { queued: true, startedAt };
    return c.json(response, 202);
  },
);

// PATCH /api/projects/:id/index/settings — the code_context_enabled toggle (session).
projectIndexRouter.patch("/:id/index/settings", requireAuth, requireRole("admin"), async (c) => {
  const body = indexSettingsRequestSchema.parse(await c.req.json());
  const enabled = await setCodeContextEnabled(scopeOf(c), c.req.param("id"), body.codeContextEnabled);
  return c.json({ codeContextEnabled: enabled });
});
