-- 0041_v1_plans_billing.sql
--
-- V1 plans (PRODUCT-V1 §5.5): Free / Pro / Max, priced in INR.
--
-- * platform_settings gets a managed-AI cap for the new Max plan. The default
--   ($10/month) matches DEFAULT_PLATFORM_SETTINGS; rows an admin already saved
--   keep their pro/team values.
-- * platform_models.min_plan accepts 'max'. 'team' stays valid: it is a legacy
--   value that may be stored, readable but no longer sold.
-- * subscriptions.plan is plain TEXT (no CHECK), so 'max' needs no change.
--   subscriptions.dodo_plan records the plan paid for through Dodo, kept apart
--   from `plan` so an admin grant that expires falls back to the right paid
--   plan. Before 0041 Dodo sold only Pro, so existing Dodo rows are Pro.
--
-- Additive only; existing values are kept.

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS plan_cap_max_micro BIGINT NOT NULL DEFAULT 10000000
  CHECK (plan_cap_max_micro >= 0);
--> statement-breakpoint
ALTER TABLE platform_models DROP CONSTRAINT IF EXISTS platform_models_min_plan_check;
--> statement-breakpoint
ALTER TABLE platform_models
  ADD CONSTRAINT platform_models_min_plan_check CHECK (min_plan IN ('free', 'pro', 'max', 'team'));
--> statement-breakpoint
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS dodo_plan TEXT;
--> statement-breakpoint
UPDATE subscriptions SET dodo_plan = 'pro'
  WHERE dodo_subscription_id IS NOT NULL AND dodo_plan IS NULL;
