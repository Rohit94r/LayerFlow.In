# Feature migration map (PRODUCT-V1 §2)

Decision = the §2 decision. "Actual" = what the repo does at `e392764`. Paths are directories or files that exist in the tree.
Verification status of each row lives in `ACCEPTANCE-CHECKLIST.md`; this file only records disposition.
Whole-range diff: `git diff --shortstat 15ec572 HEAD` = 772 files, +50,359 / -55,624.

| # | Feature | Decision | Actual | Main paths |
|---|---|---|---|---|
| 1 | AI coding terminal | KEEP | One Go agent loop, now the default `lf`. Confinement, approvals, audit log | `terminal/internal/agent`, `terminal/internal/tools`, `terminal/cmd/lf` |
| 2 | AI chat | KEEP | Project-scoped, streaming, cancel keeps partial reply, Plan mode. No repo file access | `apps/api/src/routes/chat`, `apps/api/src/services/chat`, `apps/web/components/features/chat` |
| 3 | Managed model access | KEEP | Platform keys in DB (encrypted), priced catalog, per-plan caps, global caps | `apps/api/src/gateway`, `services/platform`, `services/budgets`, `routes/admin`, `packages/model-registry` |
| 4 | Shared project memory | KEEP | Project-scoped memory + task API + commit-ordered sync. CLI task wiring IN PROGRESS | `services/memory`, `routes/memory`, `routes/tasks`, `routes/sync`, `terminal/internal/sync`, `terminal/internal/link` |
| 5 | Persistent scheduled agents | KEEP | Worker-only, atomic claim, 15-min minimum, plan limits, cancel, dead letter | `services/agents`, `routes/agents`, `apps/api/src/jobs`, `worker.ts` |
| 6 | BYOK gateway | KEEP | Kept; managed vs BYOK entitlements separate | `services/keys`, `routes/keys`, `routes/budgets` |
| 7 | Cost and usage analytics | KEEP | Ledger records platform vs BYOK cost; admin overview | `services/analytics`, `routes/admin`, `services/budgets` |
| 8 | Chat Rescue | MERGE | Rescue imports land in project chats | `routes/rescue`, `services/rescue` (commit `61b7dd0`) |
| 9 | Prompt Timeline | MERGE | Project-centred activity feed | `services/context`, `activity_events` (migration 0042), `apps/api/src/test/project-activity.test.ts` |
| 10 | Prompt optimization | MERGE | Not a required screen; `improve` service remains | `routes/improve`, `services/improve` |
| 11 | Multi-model comparison | DEFER | `routes/compare.ts` and `ide.ts` deleted as dead code (per `docs/V1-PLAN.md` §6); not in navigation | removed route; `apps/api/src/test/multi-model.test.ts` remains |
| 12 | Standalone prompt library | DEFER | Behind `FEATURE_PROMPT_LIBRARY` (default off, 404); saved prompts kept; `/prompts` redirects | `routes/prompts`, `db/schema/prompts.ts`, `feature-flags.test.ts` |
| 13 | Generic website scrapers | DEFER | No scraping marketplace; `website_check` allows only the agent's permitted URLs | `services/agents/monitor-urls.ts` |
| 14 | AutoSubmit | REMOVE | Route, schema export, Gmail sender gone. Data not dropped | tested by `v1-sec.test.ts` (D9) |
| 15 | Unrestricted cloud shell | REMOVE | Shell/write/edit tools unregistrable; MCP stdio refused | `services/agents/tools.ts`, `services/mcp` |
| 16 | OpenCode promotional inference | REMOVE | Zen slot, adapter, catalog models and copy removed; stored rows ignored | commit `8e3835d`; `platform-admin.test.ts` |
| 17 | GitHub integration | ADD | Read-only: issues, merged PRs, failed runs, file reads, Dependabot alerts. No writes | `routes/integrations/github.ts`, `services/integrations`, migration 0043 |
| 18 | Diff preview and rollback | ADD | Diff before write; checkpoints and `lf undo` | `terminal/internal/checkpoints`, `terminal/internal/tools/policy.go` |
| 19 | Plan and Build modes | ADD | CLI modes; web Plan mode with "Create task" | `terminal/internal/tools/mode.go`, `apps/web/components/features/chat/plan.test.ts` |
| 20 | Automated test repair loop | ADD | Bounded verify/repair; refuses to weaken tests | `terminal/internal/agent`, `terminal/internal/tools/testguard.go` |
| 21 | Project instructions and skills | ADD | `AGENTS.md` and command directories loaded (capped, confined). Reusable "skills" UI not built | `terminal/internal/agent/instructions_test.go` |
| 22 | Context compaction | ADD | CLI compaction (auto at threshold). Quality not measured | `terminal/internal/agent/compact_test.go` |
| 23 | Task checkpoints | ADD | Session run status, `lf sessions`/`lf resume`; server task events | `terminal/cmd/lf`, `routes/tasks`, migration 0042 |
| 24 | Cloud coding sandboxes | DEFER | Not built; no hosted execution of customer code (D1) | none |
| 25 | Team workspaces | DEFER | Behind `FEATURE_TEAM` (default off, 404); memberships and invitations kept | `routes/team`, `feature-flags.test.ts`, `team.test.ts` |

## Migrations 0036 to 0043 (`apps/api/drizzle/`)

All forward-only. `scripts/deploy.sh` runs them before the health gate and a rollback does NOT undo them.

| # | File | What it changes | Data risk / rollback |
|---|---|---|---|
| 0036 | `0036_v1_foundation.sql` | `project_id` on `ai_agents`, `ai_agent_runs` | Additive. Rollback: columns are nullable, ignore. |
| 0037 | `0037_v1_agents.sql` | FKs and columns on job tables and `ai_agent_runs` | DELETEs orphan job rows (rows with no parent) before adding FKs. Restore from backup to undo. |
| 0038 | `0038_v1_platform.sql` | New `platform_providers`, `platform_models`, `platform_settings`; columns on `subscriptions`, `usage_ledger`, `users` (incl. suspension) | Additive. |
| 0039 | `0039_v1_project_context.sql` | `projects` brief; `ai_chat_sessions` project/source columns | Additive. |
| 0040 | `0040_v1_security.sql` | New `terminal_devices`; `api_keys` ownership columns | Additive. Keys minted before ownership are refused by the terminal (tested). |
| 0041 | `0041_v1_plans_billing.sql` | Max plan: `plan_cap_max_micro`, model `min_plan` check, `subscriptions.dodo_plan` | Constraint replaced; existing rows kept. |
| 0042 | `0042_v1_tasks_context.sql` | New `tasks`, `task_events`, `project_task_cursors`, `sync_sequence_counters`; project scope on `memories`, `memory_embeddings`, `activity_events`, `jobs`, `sync_operations` | Additive with backfill. |
| 0043 | `0043_v1_dev_agents_github.sql` | New `github_integrations`, `agent_website_snapshots`; columns on `projects`, `ai_agents`, `ai_agent_runs` | Additive. |

Only 0037 deletes rows; everything else adds. `pnpm --filter @layerflow/api db:verify` applies the full chain to in-memory Postgres in CI. A restore drill against real data has not been run, so rollback by restore is untested.
