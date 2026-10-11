CREATE TABLE IF NOT EXISTS "job_dependencies" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"depends_on_agent_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_dependencies_job_id_idx" ON "job_dependencies" ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "job_dependencies_edge_uq" ON "job_dependencies" ("job_id","agent_id","depends_on_agent_id");