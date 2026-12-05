import { index, integer, pgTable, text, timestamp, uniqueIndex, vector } from "drizzle-orm/pg-core";
import { idColumn } from "./_helpers";
import { workspaces } from "./tenancy";
import { projects } from "./workspace";

/**
 * Repository index (migration 0044). `path` is repo-relative. For source
 * 'local' `sha256` is the content hash the CLI computed; for 'github' it is
 * the git blob sha. The chunk table also has a generated `tsv` tsvector
 * column (not declared here: it is only ever read through raw SQL).
 */
export const projectFiles = pgTable(
  "project_files",
  {
    id: idColumn("pfile"),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    source: text("source").$type<"local" | "github">().notNull(),
    path: text("path").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    language: text("language"),
    revision: text("revision"),
    indexedAt: timestamp("indexed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_files_project_source_path_uq").on(t.projectId, t.source, t.path),
    index("project_files_workspace_idx").on(t.workspaceId),
  ],
);

export const projectFileChunks = pgTable(
  "project_file_chunks",
  {
    id: idColumn("pchk"),
    fileId: text("file_id")
      .notNull()
      .references(() => projectFiles.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    content: text("content").notNull(),
    /** NULL until the worker has embedded the chunk. */
    embedding: vector("embedding", { dimensions: 1536 }),
    embeddingModel: text("embedding_model"),
  },
  (t) => [
    uniqueIndex("project_file_chunks_file_idx_uq").on(t.fileId, t.idx),
    index("project_file_chunks_project_idx").on(t.projectId),
    index("project_file_chunks_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);
