import { and, eq, isNull, sql } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { projectFileChunks, projectFiles } from "../../db/schema/repo-index";
import { resolveEmbedder } from "../search/embeddings";

/** One job embeds at most this many chunks; the rest is picked up by the next job. */
export const EMBED_MAX_CHUNKS_PER_JOB = 2_000;
const BATCH = 50;

/**
 * Embed the project's chunks that have no vector yet. The embedder is the
 * same metered one memory uses (the workspace's OpenAI key, else the platform
 * key within the budget, else the deterministic local-hash fallback), so
 * spend counts against the plan and caps like any other background call.
 * Returns how many chunks were embedded and whether more remain.
 */
export async function embedPendingChunks(
  projectId: string,
  workspaceId: string,
  max = EMBED_MAX_CHUNKS_PER_JOB,
): Promise<{ embedded: number; remaining: boolean }> {
  const embedder = await resolveEmbedder(workspaceId);
  let embedded = 0;
  while (embedded < max) {
    const rows = await db
      .select({
        id: projectFileChunks.id,
        content: projectFileChunks.content,
        path: projectFiles.path,
      })
      .from(projectFileChunks)
      .innerJoin(projectFiles, eq(projectFiles.id, projectFileChunks.fileId))
      .where(
        and(
          eq(projectFileChunks.projectId, projectId),
          eq(projectFileChunks.workspaceId, workspaceId),
          isNull(projectFileChunks.embedding),
        ),
      )
      .limit(Math.min(BATCH, max - embedded));
    if (rows.length === 0) return { embedded, remaining: false };
    for (const row of rows) {
      const { vector, model } = await embedder.embed(`${row.path}\n${row.content}`);
      await db
        .update(projectFileChunks)
        .set({ embedding: vector, embeddingModel: model })
        .where(and(eq(projectFileChunks.id, row.id), isNull(projectFileChunks.embedding)));
      embedded += 1;
    }
  }
  const [left] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(projectFileChunks)
    .where(and(eq(projectFileChunks.projectId, projectId), isNull(projectFileChunks.embedding)));
  logger.info({ projectId, embedded }, "repo chunk embedding batch done");
  return { embedded, remaining: (left?.n ?? 0) > 0 };
}
