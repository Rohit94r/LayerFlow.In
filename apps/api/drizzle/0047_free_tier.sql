-- Free hosted models (self-hosted Ollama): a daily token allowance per account
-- instead of a dollar charge. Admin -> Settings edits it; 0 turns free models off.
ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS free_tokens_per_day INTEGER NOT NULL DEFAULT 250000;

-- Self-hosted Ollama is reached over the VPS's private network, often plain
-- http. Every hosted provider keeps the https-only rule (keys travel to them).
ALTER TABLE platform_providers DROP CONSTRAINT IF EXISTS platform_providers_base_url_check;
ALTER TABLE platform_providers ADD CONSTRAINT platform_providers_base_url_check CHECK (
  base_url IS NULL
  OR base_url LIKE 'https://%'
  OR (provider = 'ollama' AND base_url LIKE 'http://%')
);
