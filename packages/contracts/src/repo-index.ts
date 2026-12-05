import { z } from "zod";

/**
 * Repository index (PRODUCT-V1 §5.2). The `lf` CLI scans authorized files
 * locally (ignore rules, size caps, secret exclusions), chunks them and sends
 * only those chunks; the cloud can also index the project's bound GitHub
 * repository. Chat retrieves the best chunks and cites them as
 * `path:startLine-endLine`.
 *
 * Routes (all under /api/projects/:id/index, session or `lf_live_` key; a
 * project-bound key sees only its own project):
 *   GET    /manifest?source=local|github  → { files: [{ path, sha256 }] }
 *   POST   /files                         → IndexFilesResponse
 *   GET    /status                        → IndexStatusResponse
 *   GET    /file?path=&source=            → IndexFileResponse
 *   DELETE /?source=                      → { deleted }
 *   POST   /github                        → session, owner/admin
 *   PATCH  /settings                      → session
 */

export const indexSourceSchema = z.enum(["local", "github"]);
export type IndexSource = z.infer<typeof indexSourceSchema>;

/** Per-request and per-file limits. The server answers 413 above the first two. */
export const INDEX_MAX_FILES_PER_REQUEST = 200;
export const INDEX_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
export const INDEX_MAX_FILE_BYTES = 256 * 1024;
export const INDEX_MAX_CHUNK_CHARS = 4_000;
/**
 * Per-project, per-source caps on what the index may hold in total. They match
 * the CLI (terminal/internal/repoindex: MaxFiles 5000, DefaultMaxUploadMB 50).
 * A request that would push the source over a cap is refused whole with
 * 413 `index_cap_exceeded`; re-sending a changed file replaces its old size.
 */
export const INDEX_LOCAL_MAX_FILES = 5_000;
export const INDEX_LOCAL_MAX_BYTES = 50 * 1024 * 1024;
/** GitHub indexing caps, per project. */
export const INDEX_GITHUB_MAX_FILES = 2_000;
export const INDEX_GITHUB_MAX_BYTES = 20 * 1024 * 1024;
/** Chunking: about this many lines per chunk, overlapping by this many. */
export const INDEX_CHUNK_LINES = 80;
export const INDEX_CHUNK_OVERLAP_LINES = 10;

export const indexManifestQuerySchema = z.object({ source: indexSourceSchema.default("local") });

export const indexManifestResponseSchema = z.object({
  files: z.array(z.object({ path: z.string(), sha256: z.string() })),
});
export type IndexManifestResponse = z.infer<typeof indexManifestResponseSchema>;

export const indexChunkInputSchema = z.object({
  idx: z.number().int().min(0),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  /** At most INDEX_MAX_CHUNK_CHARS; an oversized chunk rejects its file. */
  content: z.string(),
});
export type IndexChunkInput = z.infer<typeof indexChunkInputSchema>;

export const indexFileInputSchema = z.object({
  path: z.string().min(1).max(1_024),
  sha256: z.string().min(1).max(128),
  size: z.number().int().min(0),
  language: z.string().max(64).optional(),
  chunks: z.array(indexChunkInputSchema).max(2_000),
});
export type IndexFileInput = z.infer<typeof indexFileInputSchema>;

export const indexFilesRequestSchema = z.object({
  source: indexSourceSchema,
  revision: z.string().max(200).optional(),
  files: z.array(indexFileInputSchema),
  deletePaths: z.array(z.string().max(1_024)).max(5_000).optional(),
});
export type IndexFilesRequest = z.infer<typeof indexFilesRequestSchema>;

export const indexFilesResponseSchema = z.object({
  accepted: z.number().int(),
  skipped: z.number().int(),
  deleted: z.number().int(),
  rejected: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export type IndexFilesResponse = z.infer<typeof indexFilesResponseSchema>;

export const indexSourceStatusSchema = z.object({
  files: z.number().int(),
  chunks: z.number().int(),
  lastIndexedAt: z.string().nullable(),
  revision: z.string().nullable(),
});
export type IndexSourceStatus = z.infer<typeof indexSourceStatusSchema>;

export const indexGithubJobSchema = z.object({
  state: z.enum(["idle", "running", "failed"]),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
});

export const indexStatusResponseSchema = z.object({
  local: indexSourceStatusSchema,
  github: indexSourceStatusSchema.extend({ job: indexGithubJobSchema }),
  /** True while some chunks have no embedding yet (lexical search still works). */
  embeddingPending: z.boolean(),
  /** projects.code_context_enabled */
  codeContextEnabled: z.boolean(),
  /** The bound repository ("owner/name"), or null. */
  githubRepo: z.string().nullable(),
  githubConnected: z.boolean(),
});
export type IndexStatusResponse = z.infer<typeof indexStatusResponseSchema>;

export const indexFileQuerySchema = z.object({
  path: z.string().min(1).max(1_024),
  source: indexSourceSchema.optional(),
});

export const indexFileResponseSchema = z.object({
  path: z.string(),
  source: indexSourceSchema,
  language: z.string().nullable(),
  size: z.number().int(),
  sha256: z.string(),
  revision: z.string().nullable(),
  indexedAt: z.string(),
  chunks: z.array(z.object({ idx: z.number().int(), startLine: z.number().int(), endLine: z.number().int(), content: z.string() })),
});
export type IndexFileResponse = z.infer<typeof indexFileResponseSchema>;

export const indexClearQuerySchema = z.object({ source: indexSourceSchema });
export const indexClearResponseSchema = z.object({ deleted: z.number().int() });

export const indexGithubResponseSchema = z.object({ queued: z.literal(true), startedAt: z.string() });
export type IndexGithubResponse = z.infer<typeof indexGithubResponseSchema>;

export const indexSettingsRequestSchema = z.object({ codeContextEnabled: z.boolean() });
export const indexSettingsResponseSchema = z.object({ codeContextEnabled: z.boolean() });
