import type { Job } from "bullmq";
import { logger } from "../../config/logger";
import { embedPendingChunks } from "../../services/repo-index/embed";
import { indexGithubRepo, type GithubIndexPayload } from "../../services/repo-index/github-index";
import { scheduleChunkEmbedding, type RepoEmbedPayload } from "../../services/repo-index/index-store";
import { enqueue } from "../queues";

/** `repo-embed`: embed a project's chunks that have no vector yet (metered, local-hash fallback). */
export async function processRepoEmbed(job: Job<RepoEmbedPayload>): Promise<void> {
  const { projectId, workspaceId } = job.data;
  if (!projectId || !workspaceId) throw new Error("repo-embed job requires projectId and workspaceId");
  const { embedded, remaining } = await embedPendingChunks(projectId, workspaceId);
  logger.info({ jobId: job.id, projectId, embedded, remaining }, "repo chunks embedded");
  if (remaining) await enqueue<RepoEmbedPayload>("repo-embed", { projectId, workspaceId });
}

/**
 * `repo-index-github`: index the project's bound repository. A failure is
 * recorded on the project (visible in the Code index card) and not retried
 * blindly: a revoked token or a missing repository will not fix itself.
 */
export async function processRepoIndexGithub(job: Job<GithubIndexPayload>): Promise<void> {
  const { projectId, workspaceId } = job.data;
  if (!projectId || !workspaceId) throw new Error("repo-index-github job requires projectId and workspaceId");
  try {
    const res = await indexGithubRepo({ projectId, workspaceId });
    logger.info({ jobId: job.id, projectId, ...res }, "github index job finished");
  } catch (err) {
    logger.warn({ jobId: job.id, projectId, err: err instanceof Error ? err.message : String(err) }, "github index job failed");
    return;
  }
  await scheduleChunkEmbedding(projectId, workspaceId);
}
