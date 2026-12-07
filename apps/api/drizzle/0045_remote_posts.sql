-- 0045_remote_posts.sql
--
-- Blog articles pushed by the signed LayerFlow automation webhook. One row
-- per slug; re-delivery upserts.
CREATE TABLE IF NOT EXISTS remote_posts (
  slug TEXT PRIMARY KEY,
  post JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
