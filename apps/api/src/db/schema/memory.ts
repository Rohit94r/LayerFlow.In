import { index, jsonb, pgTable, text, vector } from "drizzle-orm/pg-core";
import { createdAtOnly, idColumn, timestamps } from "./_helpers";
import { users } from "./auth";
import { workspaces } from "./tenancy";
import { projects } from "./workspace";

/** AI Memory: distilled facts/snippets retrieved into future prompts. */
export const memories = pgTable(
  "memories",
  {
    id: idColumn("mem"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    /** NULL = workspace-level memory; set = only that project's chats retrieve it. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    sourceType: text("source_type")
      .$type<"prompt" | "session" | "run" | "manual" | "chat" | "file" | "cli">()
      .notNull(),
    /** ID of the source entity (loose reference across types). */
    sourceId: text("source_id"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    meta: jsonb("meta"),
    ...timestamps,
  },
  (t) => [
    index("memories_workspace_id_idx").on(t.workspaceId),
    // File/RAG scoped lookups: ingestion idempotency + per-file memory listing
    // filter on (workspaceId, sourceType, sourceId).
    index("memories_workspace_source_idx").on(t.workspaceId, t.sourceType, t.sourceId),
    // listMemories orders by (workspaceId, updatedAt desc).
    index("memories_workspace_updated_idx").on(t.workspaceId, t.updatedAt),
    index("memories_workspace_project_idx").on(t.workspaceId, t.projectId),
  ],
);

export const memoryEmbeddings = pgTable(
  "memory_embeddings",
  {
    id: idColumn("memb"),
    memoryId: text("memory_id")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Copy of memories.project_id, so vector search filters without a join. */
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    embedding: vector("embedding", { dimensions: 1536 }).notNull(),
    /** Embedding model used, e.g. "text-embedding-3-small". */
    model: text("model").notNull(),
    ...createdAtOnly,
  },
  (t) => [
    index("memory_embeddings_workspace_id_idx").on(t.workspaceId),
    index("memory_embeddings_memory_id_idx").on(t.memoryId),
    index("memory_embeddings_workspace_project_idx").on(t.workspaceId, t.projectId),
    index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);
