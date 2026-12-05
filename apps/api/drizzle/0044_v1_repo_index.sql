-- 0044_v1_repo_index.sql
--
-- V1 repository-aware chat (PRODUCT-V1 §5.2): an incremental, per-project code
-- index fed by the `lf` CLI (source 'local') or the GitHub tree/blob API
-- (source 'github'). Files are keyed by (project, source, path) and skipped
-- when sha256 is unchanged. Chunks carry a generated tsvector (lexical) and a
-- pgvector embedding (semantic, filled by the worker; NULL until then).
--
-- projects.code_context_enabled: when false, chat never uses the index.
-- projects.github_index_*: the state of the last GitHub indexing job.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS code_context_enabled BOOLEAN NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN IF NOT EXISTS github_index_state TEXT NOT NULL DEFAULT 'idle';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN IF NOT EXISTS github_index_error TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN IF NOT EXISTS github_index_started_at TIMESTAMPTZ;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('local', 'github')),
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  language TEXT,
  revision TEXT,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS project_files_project_source_path_uq ON project_files (project_id, source, path);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_files_workspace_idx ON project_files (workspace_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_file_chunks (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES project_files (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  embedding vector(1536),
  embedding_model TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS project_file_chunks_file_idx_uq ON project_file_chunks (file_id, idx);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_file_chunks_project_idx ON project_file_chunks (project_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_file_chunks_tsv_idx ON project_file_chunks USING gin (tsv);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_file_chunks_embedding_idx ON project_file_chunks USING hnsw (embedding vector_cosine_ops);
