CREATE TABLE IF NOT EXISTS "job_blackboard" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"key" text NOT NULL,
	"type" text DEFAULT 'finding' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"written_by" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ttl_seconds" integer,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_blackboard_job_id_idx" ON "job_blackboard" ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "job_blackboard_job_key_version_uq" ON "job_blackboard" ("job_id","key","version");