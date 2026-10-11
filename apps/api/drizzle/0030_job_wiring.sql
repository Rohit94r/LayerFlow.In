ALTER TABLE "ai_chat_sessions" ADD COLUMN "job_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_chat_sessions_job_id_idx" ON "ai_chat_sessions" ("job_id");--> statement-breakpoint
ALTER TABLE "ai_agent_runs" ADD COLUMN "job_id" text;--> statement-breakpoint
ALTER TABLE "ai_agent_runs" ADD COLUMN "job_agent_id" text;--> statement-breakpoint
ALTER TABLE "ai_agent_runs" ADD COLUMN "session_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_agent_runs_job_id_idx" ON "ai_agent_runs" ("job_id");--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD COLUMN "job_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "usage_ledger_job_id_idx" ON "usage_ledger" ("job_id");