import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  INDEX_GITHUB_MAX_BYTES,
  INDEX_GITHUB_MAX_FILES,
  INDEX_LOCAL_MAX_BYTES,
  INDEX_LOCAL_MAX_FILES,
  INDEX_MAX_CHUNK_CHARS,
  INDEX_MAX_FILE_BYTES,
  type IndexFileInput,
  type IndexFileResponse,
  type IndexFilesRequest,
  type IndexFilesResponse,
  type IndexSource,
  type IndexStatusResponse,
} from "@layerflow/contracts";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { projectFileChunks, projectFiles } from "../../db/schema/repo-index";
import { githubIntegrations } from "../../db/schema/integrations";
import { projects } from "../../db/schema/workspace";
import { enqueue } from "../../jobs/queues";
import { AppError } from "../../middleware/app-error";
import { redactText } from "../tasks/redact";
import { embedPendingChunks } from "./embed";
import { checkIndexPath, languageForPath } from "./paths";

/** Who is asking: a workspace, and optionally the one project a key is bound to. */
export interface IndexScope {
  workspaceId: string;
  apiKeyProjectId?: string | null;
}

/**
 * The project, only when it belongs to the caller's workspace and (for a
 * project-bound key) is the key's own project. Anything else is a 404, never
 * a partial read or write.
 */
export async function requireIndexProject(scope: IndexScope, projectId: string) {
  if (scope.apiKeyProjectId && scope.apiKeyProjectId !== projectId) {
    throw new AppError(404, "not_found", "Project not found");
  }
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.workspaceId, scope.workspaceId)),
  });
  if (!project) throw new AppError(404, "not_found", "Project not found");
  return project;
}

export async function getManifest(scope: IndexScope, projectId: string, source: IndexSource) {
  await requireIndexProject(scope, projectId);
  const rows = await db
    .select({ path: projectFiles.path, sha256: projectFiles.sha256 })
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, source)))
    .orderBy(projectFiles.path);
  return { files: rows };
}

const CHUNK_BATCH = 150;

/**
 * Write (or skip) files. Every rule is re-checked here: the client is not
 * trusted. Chunk text is redacted before it is stored. Embeddings are left
 * NULL; the worker fills them (see ./embed.ts).
 */
export async function ingestFiles(
  scope: IndexScope,
  projectId: string,
  body: IndexFilesRequest,
  opts: {
    scheduleEmbedding?: boolean;
    /** The caller bounds its own totals (the GitHub job trims to the caps and sends deletes in its last batch). */
    skipCapCheck?: boolean;
  } = {},
): Promise<IndexFilesResponse> {
  await requireIndexProject(scope, projectId);
  const { workspaceId } = scope;
  const result: IndexFilesResponse = { accepted: 0, skipped: 0, deleted: 0, rejected: [] };

  // The per-project cap is checked up front, for the whole request, so a
  // refused request writes nothing.
  if (!opts.skipCapCheck) await enforceProjectCap(projectId, body);

  for (const file of body.files) {
    const checked = validateIndexFile(file);
    if (!checked.ok) {
      result.rejected.push({ path: checked.path, reason: checked.reason });
      continue;
    }
    const path = checked.path;

    const existing = await db.query.projectFiles.findFirst({
      where: and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, body.source), eq(projectFiles.path, path)),
      columns: { id: true, sha256: true, revision: true },
    });
    if (existing && existing.sha256 === file.sha256) {
      result.skipped += 1;
      continue;
    }

    const language = file.language?.slice(0, 64) || languageForPath(path);
    await db.transaction(async (tx) => {
      const values = {
        projectId,
        workspaceId,
        source: body.source,
        path,
        sha256: file.sha256,
        size: file.size,
        language,
        revision: body.revision ?? existing?.revision ?? null,
        indexedAt: new Date(),
      };
      let fileId = existing?.id;
      if (fileId) {
        await tx.update(projectFiles).set(values).where(eq(projectFiles.id, fileId));
        await tx.delete(projectFileChunks).where(eq(projectFileChunks.fileId, fileId));
      } else {
        const [row] = await tx.insert(projectFiles).values(values).returning({ id: projectFiles.id });
        fileId = row!.id;
      }
      const rows = file.chunks.map((c) => ({
        fileId: fileId!,
        projectId,
        workspaceId,
        idx: c.idx,
        startLine: c.startLine,
        endLine: c.endLine,
        content: redactText(c.content),
      }));
      for (let i = 0; i < rows.length; i += CHUNK_BATCH) {
        await tx.insert(projectFileChunks).values(rows.slice(i, i + CHUNK_BATCH));
      }
    });
    result.accepted += 1;
  }

  if (body.deletePaths?.length) {
    const paths = body.deletePaths.flatMap((p) => {
      const c = checkIndexPath(p);
      return c.ok ? [c.path] : [];
    });
    if (paths.length > 0) {
      const gone = await db
        .delete(projectFiles)
        .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, body.source), inArray(projectFiles.path, paths)))
        .returning({ id: projectFiles.id });
      result.deleted = gone.length;
    }
  }

  if (result.accepted > 0 && opts.scheduleEmbedding !== false) await scheduleChunkEmbedding(projectId, workspaceId);
  return result;
}

/** Per-project, per-source totals. A const object so tests can shrink them. */
export const indexCaps: Record<IndexSource, { files: number; bytes: number }> = {
  local: { files: INDEX_LOCAL_MAX_FILES, bytes: INDEX_LOCAL_MAX_BYTES },
  github: { files: INDEX_GITHUB_MAX_FILES, bytes: INDEX_GITHUB_MAX_BYTES },
};

/** Every per-file rule that does not need the database. */
function validateIndexFile(file: IndexFileInput): { ok: true; path: string } | { ok: false; path: string; reason: string } {
  const checked = checkIndexPath(file.path);
  if (!checked.ok) return { ok: false, path: file.path, reason: checked.reason };
  const path = checked.path;
  if (file.size > INDEX_MAX_FILE_BYTES) return { ok: false, path, reason: "file_too_large" };
  let totalChars = 0;
  let bad: string | null = null;
  const seen = new Set<number>();
  for (const c of file.chunks) {
    totalChars += c.content.length;
    if (c.content.length > INDEX_MAX_CHUNK_CHARS) bad = "chunk_too_large";
    else if (c.endLine < c.startLine || seen.has(c.idx)) bad = "invalid_chunks";
    seen.add(c.idx);
  }
  if (!bad && totalChars > INDEX_MAX_FILE_BYTES * 2) bad = "file_too_large";
  if (bad) return { ok: false, path, reason: bad };
  return { ok: true, path };
}

/**
 * Refuse (413 `index_cap_exceeded`) a request that would take one source of one
 * project over its file-count or byte cap. Net effect is computed: a changed
 * file replaces its old size, an unchanged one costs nothing, and `deletePaths`
 * free their space.
 */
async function enforceProjectCap(projectId: string, body: IndexFilesRequest): Promise<void> {
  const { files: maxFiles, bytes: maxBytes } = indexCaps[body.source];

  const incoming = new Map<string, IndexFileInput>();
  for (const f of body.files) {
    const v = validateIndexFile(f);
    if (v.ok) incoming.set(v.path, f);
  }
  if (incoming.size === 0) return;
  const deletes = new Set<string>();
  for (const p of body.deletePaths ?? []) {
    const c = checkIndexPath(p);
    if (c.ok) deletes.add(c.path);
  }

  const [totals] = await db
    .select({ files: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${projectFiles.size}), 0)::float8` })
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, body.source)));
  let files = Number(totals?.files ?? 0);
  let bytes = Number(totals?.bytes ?? 0);

  const touched = [...new Set([...incoming.keys(), ...deletes])];
  const existing = new Map<string, { size: number; sha256: string }>();
  for (let i = 0; i < touched.length; i += 500) {
    const rows = await db
      .select({ path: projectFiles.path, size: projectFiles.size, sha256: projectFiles.sha256 })
      .from(projectFiles)
      .where(
        and(
          eq(projectFiles.projectId, projectId),
          eq(projectFiles.source, body.source),
          inArray(projectFiles.path, touched.slice(i, i + 500)),
        ),
      );
    for (const r of rows) existing.set(r.path, { size: Number(r.size), sha256: r.sha256 });
  }
  for (const p of deletes) {
    const row = existing.get(p);
    if (row && !incoming.has(p)) {
      files -= 1;
      bytes -= row.size;
    }
  }
  for (const [path, f] of incoming) {
    const row = existing.get(path);
    if (row && row.sha256 === f.sha256) continue; // unchanged: skipped, costs nothing
    if (row) bytes += f.size - row.size;
    else {
      files += 1;
      bytes += f.size;
    }
  }
  if (files > maxFiles || bytes > maxBytes) {
    throw new AppError(
      413,
      "index_cap_exceeded",
      `A project's ${body.source} index holds at most ${maxFiles.toLocaleString("en-US")} files and ${Math.round(maxBytes / (1024 * 1024))} MB. ` +
        `This request would bring it to ${files.toLocaleString("en-US")} files and ${(bytes / (1024 * 1024)).toFixed(1)} MB. ` +
        "Narrow what is indexed (.layerflowignore) or clear the index first.",
    );
  }
}

export interface RepoEmbedPayload {
  projectId: string;
  workspaceId: string;
}

/**
 * Embeddings are computed in the worker. In `NODE_ENV=test`, or when the
 * queue is unreachable, they run inline so the index is still searchable.
 */
export async function scheduleChunkEmbedding(projectId: string, workspaceId: string): Promise<"queued" | "inline"> {
  if (process.env.NODE_ENV !== "test") {
    try {
      await Promise.race([
        enqueue<RepoEmbedPayload>("repo-embed", { projectId, workspaceId }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("enqueue timed out after 1s")), 1_000)),
      ]);
      return "queued";
    } catch (err) {
      logger.warn({ err, projectId }, "queue unavailable; embedding repo chunks inline");
    }
  }
  await embedPendingChunks(projectId, workspaceId).catch((err) => logger.warn({ err, projectId }, "inline chunk embedding failed"));
  return "inline";
}

export async function clearIndex(scope: IndexScope, projectId: string, source: IndexSource): Promise<number> {
  await requireIndexProject(scope, projectId);
  const gone = await db
    .delete(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, source)))
    .returning({ id: projectFiles.id });
  return gone.length;
}

export async function getIndexedFile(
  scope: IndexScope,
  projectId: string,
  path: string,
  source?: IndexSource,
): Promise<IndexFileResponse> {
  await requireIndexProject(scope, projectId);
  const checked = checkIndexPath(path);
  if (!checked.ok) throw new AppError(404, "not_found", "File is not indexed");
  const rows = await db
    .select()
    .from(projectFiles)
    .where(
      and(
        eq(projectFiles.projectId, projectId),
        eq(projectFiles.path, checked.path),
        source ? eq(projectFiles.source, source) : undefined,
      ),
    );
  // Without an explicit source the local copy wins (it is what the developer is editing).
  const file = rows.find((r) => r.source === "local") ?? rows[0];
  if (!file) throw new AppError(404, "not_found", "File is not indexed");
  const chunks = await db
    .select({
      idx: projectFileChunks.idx,
      startLine: projectFileChunks.startLine,
      endLine: projectFileChunks.endLine,
      content: projectFileChunks.content,
    })
    .from(projectFileChunks)
    .where(and(eq(projectFileChunks.fileId, file.id), eq(projectFileChunks.projectId, projectId)))
    .orderBy(projectFileChunks.idx);
  return {
    path: file.path,
    source: file.source,
    language: file.language ?? null,
    size: file.size,
    sha256: file.sha256,
    revision: file.revision ?? null,
    indexedAt: file.indexedAt.toISOString(),
    chunks,
  };
}

async function sourceStatus(projectId: string, source: IndexSource) {
  const [files] = await db
    .select({
      count: sql<number>`count(*)::int`,
      last: sql<Date | null>`max(${projectFiles.indexedAt})`,
    })
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, source)));
  const [chunks] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(projectFileChunks)
    .innerJoin(projectFiles, eq(projectFiles.id, projectFileChunks.fileId))
    .where(and(eq(projectFileChunks.projectId, projectId), eq(projectFiles.source, source)));
  const [latest] = await db
    .select({ revision: projectFiles.revision })
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.source, source), sql`${projectFiles.revision} is not null`))
    .orderBy(sql`${projectFiles.indexedAt} desc`)
    .limit(1);
  return {
    files: files?.count ?? 0,
    chunks: chunks?.count ?? 0,
    lastIndexedAt: files?.last ? new Date(files.last).toISOString() : null,
    revision: latest?.revision ?? null,
  };
}

export async function getIndexStatus(scope: IndexScope, projectId: string): Promise<IndexStatusResponse> {
  const project = await requireIndexProject(scope, projectId);
  const [local, github, pending, integration] = await Promise.all([
    sourceStatus(projectId, "local"),
    sourceStatus(projectId, "github"),
    db
      .select({ id: projectFileChunks.id })
      .from(projectFileChunks)
      .where(and(eq(projectFileChunks.projectId, projectId), isNull(projectFileChunks.embedding)))
      .limit(1),
    db.query.githubIntegrations.findFirst({
      where: eq(githubIntegrations.workspaceId, scope.workspaceId),
      columns: { id: true },
    }),
  ]);
  return {
    local,
    github: {
      ...github,
      job: {
        state: project.githubIndexState,
        error: project.githubIndexError ?? null,
        startedAt: project.githubIndexStartedAt?.toISOString() ?? null,
      },
    },
    embeddingPending: pending.length > 0,
    codeContextEnabled: project.codeContextEnabled,
    githubRepo: project.githubRepo ?? null,
    githubConnected: Boolean(integration),
  };
}

export async function setCodeContextEnabled(scope: IndexScope, projectId: string, enabled: boolean): Promise<boolean> {
  await requireIndexProject(scope, projectId);
  await db
    .update(projects)
    .set({ codeContextEnabled: enabled })
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, scope.workspaceId)));
  return enabled;
}
