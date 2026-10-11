CREATE TABLE IF NOT EXISTS "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"title" text,
	"objective" text,
	"state" text DEFAULT 'open' NOT NULL,
	"origin" text DEFAULT 'chat' NOT NULL,
	"budget_micro" bigint,
	"reserved_micro" bigint DEFAULT 0 NOT NULL,
	"spent_micro" bigint DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_id_idx" ON "jobs" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_state_idx" ON "jobs" ("workspace_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_created_idx" ON "jobs" ("workspace_id","created_at");