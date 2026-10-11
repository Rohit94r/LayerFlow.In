CREATE TABLE IF NOT EXISTS "job_transitions" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"subject_id" text,
	"from_state" text,
	"to_state" text NOT NULL,
	"reason" text,
	"cost_micro" bigint DEFAULT 0 NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_transitions_job_id_idx" ON "job_transitions" ("job_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_transitions_created_at_idx" ON "job_transitions" ("created_at");