CREATE TABLE IF NOT EXISTS "job_agents" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"role" text NOT NULL,
	"agent_id" text,
	"parent_agent_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"cost_micro" bigint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_agents_job_id_idx" ON "job_agents" ("job_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_agents_workspace_id_idx" ON "job_agents" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "job_agents_job_role_agent_uq" ON "job_agents" ("job_id","role","agent_id");