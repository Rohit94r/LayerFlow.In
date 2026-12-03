-- 0038_v1_platform.sql
--
-- V1 managed AI ("platform keys") and the admin panel behind it.
--
-- Until now the platform's provider keys lived only in env vars, every catalog
-- model was billable on them, and the only dollar limit was a workspace budget
-- the workspace itself could raise. This migration adds what the operator
-- needs to run managed AI on a hard ceiling:
--
--   platform_providers  provider keys, encrypted with the existing KEK
--                       (AES-256-GCM, services/crypto.ts); env keys stay a
--                       fallback. Never returned to any client: only a hint.
--   platform_models     admin overrides of the shipped catalog (price,
--                       enabled, min plan, default) and admin-added models
--                       (e.g. any OpenRouter id) with their own price and
--                       provider. At most one default.
--   platform_settings   singleton: global daily/monthly caps, per-plan monthly
--                       caps, trial credit, kill switches.
--   users.suspended_at  a suspended user is refused everywhere (403).
--   subscriptions       plan_source ('dodo' | 'admin' | 'default'), the grant
--                       expiry for admin grants, and the last Dodo event time
--                       so out-of-order webhooks are ignored.
--   usage_ledger        key_source: which key paid ('platform' | 'byok' |
--                       'direct'), so managed spend and trial use are durable.

CREATE TABLE IF NOT EXISTS platform_providers (
  -- One row per built-in provider slot (openai, anthropic, ..., opencode).
  provider     TEXT PRIMARY KEY,
  -- iv || authTag || ciphertext, base64. NULL = no stored key (env fallback).
  ciphertext   TEXT,
  -- Last 4 characters of the key, for display only.
  key_hint     TEXT,
  -- OpenAI-compatible base URL override. https only.
  base_url     TEXT CHECK (base_url IS NULL OR base_url LIKE 'https://%'),
  enabled      BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by   TEXT
);

CREATE TABLE IF NOT EXISTS platform_models (
  -- Model id exactly as the provider expects it.
  id                                TEXT PRIMARY KEY,
  provider                          TEXT        NOT NULL,
  display_name                      TEXT        NOT NULL,
  input_price_per_mtok_micro        BIGINT      NOT NULL CHECK (input_price_per_mtok_micro >= 0),
  output_price_per_mtok_micro       BIGINT      NOT NULL CHECK (output_price_per_mtok_micro >= 0),
  cached_input_price_per_mtok_micro BIGINT      CHECK (cached_input_price_per_mtok_micro >= 0),
  context_window                    INTEGER     NOT NULL CHECK (context_window > 0),
  max_output_tokens                 INTEGER     CHECK (max_output_tokens > 0),
  tool_calling                      BOOLEAN     NOT NULL DEFAULT TRUE,
  vision                            BOOLEAN     NOT NULL DEFAULT FALSE,
  enabled                           BOOLEAN     NOT NULL DEFAULT TRUE,
  min_plan                          TEXT        NOT NULL DEFAULT 'free'
                                    CHECK (min_plan IN ('free', 'pro', 'team')),
  is_default                        BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at                        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by                        TEXT
);

-- At most one default model.
CREATE UNIQUE INDEX IF NOT EXISTS platform_models_one_default
  ON platform_models (is_default)
  WHERE is_default;

CREATE TABLE IF NOT EXISTS platform_settings (
  id                        TEXT PRIMARY KEY DEFAULT 'singleton' CHECK (id = 'singleton'),
  global_daily_cap_micro    BIGINT      NOT NULL CHECK (global_daily_cap_micro >= 0),
  global_monthly_cap_micro  BIGINT      NOT NULL CHECK (global_monthly_cap_micro >= 0),
  plan_cap_free_micro       BIGINT      NOT NULL CHECK (plan_cap_free_micro >= 0),
  plan_cap_pro_micro        BIGINT      NOT NULL CHECK (plan_cap_pro_micro >= 0),
  plan_cap_team_micro       BIGINT      NOT NULL CHECK (plan_cap_team_micro >= 0),
  trial_credit_micro        BIGINT      NOT NULL CHECK (trial_credit_micro >= 0),
  ai_paused                 BOOLEAN     NOT NULL DEFAULT FALSE,
  agents_paused             BOOLEAN     NOT NULL DEFAULT FALSE,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by                TEXT
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_source TEXT NOT NULL DEFAULT 'default';
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ;
-- Existing paid rows came from Dodo webhooks.
UPDATE subscriptions SET plan_source = 'dodo'
  WHERE plan_source = 'default' AND (plan <> 'free' OR dodo_subscription_id IS NOT NULL);

ALTER TABLE usage_ledger ADD COLUMN IF NOT EXISTS key_source TEXT;
