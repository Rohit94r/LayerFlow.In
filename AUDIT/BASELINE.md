# Baseline (PRODUCT-V1 §10)

| | |
|---|---|
| Commit | `e392764` (merge of `main` into a worktree branch), committed 2026-12-05 |
| V1 start point | `15ec572` (`origin/main` on 2026-10-18, per `docs/V1-PLAN.md`) |
| Since then | 161 commits; `git diff --shortstat 15ec572 HEAD`: 772 files changed, 50,359 insertions, 55,624 deletions |
| Remote CI | CI and docker workflows green on `e392764` (reported this session; not re-checked from here) |

## Repo inventory (counted from the tree)

| Area | What | Count |
|---|---|---|
| `apps/api` | Hono API + BullMQ worker; route source files in `src/routes/` | 53 files |
| `apps/api/src/db/schema` | Drizzle schema modules | 27 files |
| `apps/api/drizzle` | SQL migrations (0000 to 0043) | 44 files |
| `apps/api` tests | Vitest files (reported run: 82 files, 684 tests) | 82 files |
| `apps/web` | Next.js app, `page.tsx` routes | 53 pages |
| `apps/web` tests | Vitest unit files / Playwright specs (`e2e/`, `e2e/stack/`) | 16 / 9 |
| `terminal` | Go `lf` CLI; non-test `.go` files / `_test.go` files | 124 / 36 |
| `packages` | `contracts`, `model-registry` | 2 |
| `tools` | `bench` (15 tasks), `e2e/acceptance.mjs`, `loadtest` (k6), `mock-llm` | 4 |
| `infra`, `scripts` | KVM 8 compose, local E2E compose, Caddy, bootstrap, deploy, backup, restore, healthcheck | see dirs |
| CI | `.github/workflows/{ci,docker,release}.yml` | 3 |

## Verified in this session (2026-12-05)

| Check | Result |
|---|---|
| API tests | 684/684, 82 files |
| Web unit tests | 97/97 |
| Go tests | all packages pass, including `-race` |
| Typecheck / lint | clean / 0 errors |

## Not re-run in this session

`tools/e2e/acceptance.mjs` (last recorded 51/51 in `docs/V1-PLAN.md` at an earlier commit), Playwright specs, `tools/loadtest`, `tools/bench` with a real model, backup/restore drill, deploy/rollback on a VPS, real payments.

## Current feature status (PRODUCT-V1 §2 areas)

| Area | Status | Notes |
|---|---|---|
| Chat (web) | Working in tests | Project-scoped, streaming, cancel keeps partial text. No repository file access. |
| CLI `lf` | Working in tests | Plan/Build, approvals, `lf undo`, compaction, verify/repair loop, AGENTS.md, `lf sessions`/`lf resume`, audit log, destructive-command gating. Task wiring (`lf tasks`, `lf task accept`) IN PROGRESS. |
| Terminal page (web) | Shows real CLI state; remote terminal off by default | `REMOTE_TERMINAL_ENABLED=false`. |
| Managed AI + billing | Working in tests, no real payment | Free/Pro/Max in INR, portal, change-plan, export/delete, Zen removed. |
| Project context | Working in tests | Project-scoped memory, tasks API, web Plan mode ("Create task"), project activity, commit-ordered sync cursors. |
| Cloud agents | Working in tests | Repository/Dependency/Documentation/Website Monitor templates, read-only GitHub tools, npm/OSV/RSS/website_check, plan limits, scheduler hardening, cancel. |
| Admin panel | Working in tests | `/admin` providers, models, settings, users (`platform-admin.test.ts`). |
| Infra (KVM 8) | Written, never deployed from this repo's evidence | `infra/compose.kvm8.yml`, scripts. |
| Team workspaces, prompt library | Hidden behind flags (default off) | `FEATURE_TEAM`, `FEATURE_PROMPT_LIBRARY`. |

Revalidated audit findings: `SECURITY-REGRESSION.md`. Per-feature disposition: `FEATURE-MIGRATION.md`.
