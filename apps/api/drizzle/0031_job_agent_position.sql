ALTER TABLE "job_agents" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_agents_job_position_idx" ON "job_agents" ("job_id","position");
