import { and, eq } from "drizzle-orm";
import { INDEX_GITHUB_MAX_BYTES, INDEX_GITHUB_MAX_FILES, INDEX_MAX_FILE_BYTES } from "@layerflow/contracts";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { projectFiles } from "../../db/schema/repo-index";
import { projects } from "../../db/schema/workspace";
import { enqueue } from "../../jobs/queues";
import { AppError } from "../../middleware/app-error";
import { GithubError, getWorkspaceGithubToken, githubGet, parseRepo } from "../integrations/github";
import { chunkText } from "./chunk";
import { ingestFiles, requireIndexProject, type IndexScope } from "./index-store";
import { checkIndexPath, isIgnoredPath, languageForPath } from "./paths";

/** A job that has been "running" this long is presumed dead and may be restarted. */
const STALE_RUNNING_MS = 30 * 60 * 1000;
const BLOB_CONCURRENCY = 4;
/** The caller's own ingest limit is 200 files; the job writes in similar slices. */
const WRITE_BATCH = 50;

export interface GithubIndexPayload {
  projectId: string;
  workspaceId: string;
}

/** POST /api/projects/:id/index/github — mark the job running and enqueue it. */
export async function startGithubIndex(scope: IndexScope, projectId: string): Promise<{ startedAt: string }> {
  const project = await requireIndexProject(scope, projectId);
  if (!project.githubRepo || !parseRepo(project.githubRepo)) {
    throw new AppError(409, "github_repo_not_bound", "Bind a GitHub repository to this project first.");
  }
  if (!(await getWorkspaceGithubToken(scope.workspaceId))) {
    throw new AppError(409, "github_not_connected", "Connect a GitHub token in Settings → GitHub first.");
  }
  const started = project.githubIndexStartedAt?.getTime() ?? 0;
  if (project.githubIndexState === "running" && Date.now() - started < STALE_RUNNING_MS) {
    throw new AppError(409, "index_running", "GitHub indexing is already running for this project.");
  }
  const startedAt = new Date();
  await db
    .update(projects)
    .set({ githubIndexState: "running", githubIndexError: null, githubIndexStartedAt: startedAt })
    .where(eq(projects.id, projectId));
  try {
    await enqueue<GithubIndexPayload>("repo-index-github", { projectId, workspaceId: scope.workspaceId });
  } catch (err) {
    await db
      .update(projects)
      .set({ githubIndexState: "failed", githubIndexError: "Could not queue the indexing job." })
      .where(eq(projects.id, projectId));
    logger.error({ err, projectId }, "could not enqueue github index job");
    throw new AppError(503, "queue_unavailable", "Could not queue the indexing job. Try again shortly.");
  }
  return { startedAt: startedAt.toISOString() };
}

interface TreeEntry {
  path?: string;
  type?: string;
  sha?: string;
  size?: number;
}

function describe(err: unknown): string {
  if (err instanceof GithubError || err instanceof AppError) return err.message;
  return "Indexing failed unexpectedly.";
}

/**
 * Index the project's bound repository (default branch) through the GitHub
 * tree and blob API with the workspace's stored token. Incremental by blob
 * sha: only new or changed blobs are fetched; files that left the tree are
 * deleted. Same filters, chunking and redaction as the CLI path (it goes
 * through the same ingest), within 2,000 files and 20 MB per project.
 */
export async function indexGithubRepo(payload: GithubIndexPayload): Promise<{ accepted: number; skipped: number; deleted: number }> {
  const { projectId, workspaceId } = payload;
  const scope: IndexScope = { workspaceId };
  try {
    const project = await requireIndexProject(scope, projectId);
    const repo = project.githubRepo ? parseRepo(project.githubRepo) : null;
    if (!repo) throw new AppError(409, "github_repo_not_bound", "No GitHub repository is bound to this project.");
    const token = await getWorkspaceGithubToken(workspaceId);
    if (!token) throw new AppError(409, "github_not_connected", "GitHub is not connected for this workspace.");

    const base = `/repos/${repo.owner}/${repo.name}`;
    let branch = project.defaultBranch;
    if (!branch) {
      const { data } = await githubGet<{ default_branch?: string }>(token, base);
      branch = data?.default_branch ?? "main";
    }
    const { data: br } = await githubGet<{ commit?: { sha?: string; commit?: { tree?: { sha?: string } } } }>(
      token,
      `${base}/branches/${encodeURIComponent(branch).replace(/%2F/g, "/")}`,
    );
    const revision = br?.commit?.sha ?? branch;
    const treeSha = br?.commit?.commit?.tree?.sha ?? revision;
    const { data: tree } = await githubGet<{ tree?: TreeEntry[]; truncated?: boolean }>(token, `${base}/git/trees/${treeSha}`, {
      recursive: 1,
    });
    if (tree?.truncated) logger.warn({ projectId, repo: repo.fullName }, "github tree truncated; indexing what GitHub returned");

    // Filter, then apply the project caps in path order (deterministic).
    const wanted: Array<{ path: string; sha: string; size: number }> = [];
    let totalBytes = 0;
    const entries = (tree?.tree ?? [])
      .filter((e): e is Required<Pick<TreeEntry, "path" | "sha">> & TreeEntry => e.type === "blob" && !!e.path && !!e.sha)
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const e of entries) {
      const checked = checkIndexPath(e.path);
      if (!checked.ok || isIgnoredPath(checked.path)) continue;
      const size = typeof e.size === "number" ? e.size : 0;
      if (size > INDEX_MAX_FILE_BYTES || size === 0) continue;
      if (wanted.length >= INDEX_GITHUB_MAX_FILES || totalBytes + size > INDEX_GITHUB_MAX_BYTES) break;
      wanted.push({ path: checked.path, sha: e.sha, size });
      totalBytes += size;
    }

    const existing = await db
      .select({ path: projectFiles.path, sha256: projectFiles.sha256 })
      .from(projectFiles)
      .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, "github")));
    const known = new Map(existing.map((r) => [r.path, r.sha256]));
    const keep = new Set(wanted.map((w) => w.path));
    const deletePaths = existing.map((r) => r.path).filter((p) => !keep.has(p));
    const changed = wanted.filter((w) => known.get(w.path) !== w.sha);

    const total = { accepted: 0, skipped: wanted.length - changed.length, deleted: 0 };
    let batch: Array<{ path: string; sha256: string; size: number; language?: string; chunks: ReturnType<typeof chunkText> }> = [];
    // Writes are serialized: workers fetch blobs in parallel, one writer stores them.
    let writing: Promise<unknown> = Promise.resolve();
    const flush = (withDeletes: boolean): Promise<unknown> => {
      if (batch.length === 0 && !(withDeletes && deletePaths.length)) return writing;
      const files = batch;
      batch = []; // swap before awaiting: other workers keep appending
      writing = writing.then(() => write(files, withDeletes));
      return writing;
    };
    const write = async (files: typeof batch, withDeletes: boolean) => {
      const res = await ingestFiles(scope, projectId, {
        source: "github",
        revision,
        files,
        ...(withDeletes && deletePaths.length ? { deletePaths } : {}),
      }, { scheduleEmbedding: false, skipCapCheck: true });
      total.accepted += res.accepted;
      total.skipped += res.skipped;
      total.deleted += res.deleted;
    };

    let cursor = 0;
    const worker = async () => {
      while (cursor < changed.length) {
        const file = changed[cursor++]!;
        const { data } = await githubGet<{ content?: string; encoding?: string }>(token, `${base}/git/blobs/${file.sha}`);
        if (!data?.content || data.encoding !== "base64") continue;
        const buf = Buffer.from(data.content, "base64");
        if (buf.includes(0)) continue; // binary
        const text = buf.toString("utf8");
        batch.push({
          path: file.path,
          sha256: file.sha,
          size: buf.length,
          ...(languageForPath(file.path) ? { language: languageForPath(file.path)! } : {}),
          chunks: chunkText(text),
        });
        if (batch.length >= WRITE_BATCH) await flush(false);
      }
    };
    await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, Math.max(1, changed.length)) }, worker));
    await flush(true);

    await db
      .update(projects)
      .set({ githubIndexState: "idle", githubIndexError: null })
      .where(eq(projects.id, projectId));
    logger.info({ projectId, repo: repo.fullName, ...total }, "github repo indexed");
    return total;
  } catch (err) {
    await db
      .update(projects)
      .set({ githubIndexState: "failed", githubIndexError: describe(err).slice(0, 500) })
      .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)));
    throw err;
  }
}
