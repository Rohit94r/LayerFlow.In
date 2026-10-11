CREATE TABLE IF NOT EXISTS "job_handoffs" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"from_agent_id" text NOT NULL,
	"to_agent_id" text NOT NULL,
	"intent" text NOT NULL,
	"artifacts" text[] DEFAULT '{}'::text[] NOT NULL,
	"constraints" text[] DEFAULT '{}'::text[] NOT NULL,
	"budget_remaining_micro" bigint,
	"status" text DEFAULT 'proposed' NOT NULL,
	"rejection_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_handoffs_job_id_idx" ON "job_handoffs" ("job_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_handoffs_workspace_id_idx" ON "job_handoffs" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_handoffs_status_idx" ON "job_handoffs" ("status");