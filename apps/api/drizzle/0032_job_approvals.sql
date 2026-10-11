-- Phase 6 — human approvals and resumable blocking.
--
-- Two things, and the second depends on the first:
--
--  1. `job_approvals` — a decision point a PERSON resolves. Distinct from the
--     `approver` agent role, which is just another model forming an opinion.
--
--  2. Two columns on `job_agents`:
--       requires_approval  the step must be signed off before the job continues
--       blocked_reason     why it is waiting, so the UI can say more than "blocked"
--
-- The partial unique index is the important one: at most ONE open decision per
-- step. Without it two people can approve the same draft in different tabs and
-- both decisions stand, and two things get shipped.
ALTER TABLE "job_agents" ADD COLUMN "requires_approval" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "job_agents" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "job_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"job_agent_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision_note" text,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_job_id_idx" ON "job_approvals" ("job_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_workspace_id_idx" ON "job_approvals" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_status_idx" ON "job_approvals" ("status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "job_approvals_open_per_agent_uq" ON "job_approvals" ("job_id","job_agent_id") WHERE status = 'pending';--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_job_id_jobs_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_workspace_id_workspaces_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_job_agent_id_job_agents_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_job_agent_id_job_agents_id_fk" FOREIGN KEY ("job_agent_id") REFERENCES "public"."job_agents"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;