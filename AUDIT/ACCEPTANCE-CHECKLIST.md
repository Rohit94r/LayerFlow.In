# V1 acceptance checklist (PRODUCT-V1 §8, 41 items)

Last updated 2026-12-05 at commit `e392764`. Source of the list: `docs/PRODUCT-V1.md` §8.

**Rules used here.** VERIFIED means a test in this repo covers the behaviour, and the test file is named.
It does not mean "proven in production". Most API tests run against in-memory Postgres and mocked
providers/webhooks, and the Go tests drive the agent loop with a scripted model. Anything that needs a
real VPS, real money, or real model spend is NOT claimed.

Statuses: VERIFIED (test path) / IMPLEMENTED-UNVERIFIED / NEEDS-VPS / NEEDS-PAYMENT / NEEDS-PAID-BUDGET / MISSING.

Test runs cited from this session (2026-12-05): API 684/684 (82 files), web 97/97, Go all packages incl. `-race`, typecheck clean, lint 0 errors, CI and docker workflows green on `e392764`.

## Account and commercial access

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 1 | Registration and email verification | VERIFIED | `apps/api/src/test/v1-sec.test.ts` (D6: no session until verified, then sign-in) |
| 2 | Login, logout, password reset | IMPLEMENTED-UNVERIFIED | Sign-in and reset-by-emailed-link covered by `v1-sec.test.ts`; CLI logout revokes key: `terminal/cmd/lf/login_test.go`. No test for web sign-out. |
| 3 | Subscription checkout | NEEDS-PAYMENT | Webhook handling tested with simulated events (`billing-webhook.test.ts`, `billing-plans.test.ts`); no real Dodo sandbox or live checkout run. |
| 4 | Managed AI without customer keys | VERIFIED | `apps/api/src/test/managed-spend.test.ts` (platform key, mock provider; no real provider call) |
| 5 | Credit limits cannot be bypassed | VERIFIED | `managed-spend.test.ts`, `gateway-budget.test.ts`, `fail-open.test.ts` |
| 6 | Cancellation and expiry | VERIFIED | `apps/api/src/test/billing-plan.test.ts` (simulated events; real sandbox cancel not run, see #3) |

## AI coding terminal

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 7 | CLI installation and authentication | IMPLEMENTED-UNVERIFIED | Device-code auth: `terminal/internal/auth/auth_test.go`, `terminal/cmd/lf/login_test.go`. Installers and release archives never exercised; release workflow not run. |
| 8 | Repository reading and searching | VERIFIED | `terminal/internal/tools/confine_test.go` (read_file, list_dir, search_files, grep inside the root) |
| 9 | Multi-file editing | VERIFIED | `terminal/internal/agent/multifile_test.go` |
| 10 | Plan and Build modes | VERIFIED | `terminal/internal/tools/mode_test.go`, `terminal/internal/agent/agent_test.go`, `terminal/internal/ui/mode_test.go` |
| 11 | Command approvals enforced | VERIFIED | `terminal/internal/tools/policy_test.go`, `terminal/internal/tools/destructive_test.go` |
| 12 | Agent runs tests and attempts repairs | VERIFIED | `terminal/internal/agent/verify_test.go` (scripted model, not a real one) |
| 13 | Diff preview and rollback | VERIFIED | `policy_test.go` (diff shown before write), `terminal/internal/checkpoints/checkpoints_test.go` (`lf undo`) |
| 14 | Sessions resume after interruption | VERIFIED | `terminal/cmd/lf/chat_test.go` (`TestSessionsStatusAndContinue`), `terminal/internal/ui/backend/backend_test.go` (`TestRunStoresSessionStatus`) |

## Chat and context

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 15 | Repository-aware chat | IMPLEMENTED-UNVERIFIED | Server + web: incremental code index (`lf`-fed local source and GitHub tree/blob job), hybrid retrieval, cited "Relevant code" block in chat and Plan mode, per-project toggle, Code index card, citation chips and file viewer. Evidence: `apps/api/src/test/repo-index.test.ts`, `apps/web/components/features/chat/citations.test.ts`. The CLI side (`lf index`) is built separately and not yet run against the real API; retrieval quality is not measured. |
| 16 | Streaming and cancellation | VERIFIED | `apps/api/src/test/chat-cancel.test.ts`, `apps/web/lib/services/chat.stream.test.ts` |
| 17 | Project memory | VERIFIED | `apps/api/src/test/project-memory.test.ts` (includes cross-project leak test) |
| 18 | Context retrieval and compaction | VERIFIED | Retrieval: `project-context.test.ts`, `memory-search.test.ts`. Compaction (CLI): `terminal/internal/agent/compact_test.go`. Token reduction and answer quality are NOT measured (PRODUCT-V1 §7). |
| 19 | Web-to-terminal continuation | IMPLEMENTED-UNVERIFIED | Server task offer/accept: `apps/api/src/test/tasks.test.ts`. CLI side (`lf tasks`, `lf task accept`, offline event outbox): `terminal/cmd/lf/task_test.go`, `terminal/internal/taskrun/taskrun_test.go`, against a fake server. Not yet run CLI-against-real-API end to end; add it to `tools/e2e/acceptance.mjs`. |
| 20 | Terminal-to-web synchronization | VERIFIED | `project-context.test.ts`, `sync.test.ts`, `sync-ordering.test.ts`, `terminal/internal/sync/syncer_test.go` |
| 21 | Task history survives restarts | IMPLEMENTED-UNVERIFIED | Tasks persist in Postgres (migration 0042); no restart test. |

## Persistent agents

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 22 | Agent creation and scheduling | VERIFIED | `agents-templates.test.ts`, `agents-limits.test.ts`, `agents-config.test.ts` |
| 23 | Agents run while the user is offline | VERIFIED | `agents-runs.test.ts` ("a scheduled fire queues one run with no user") |
| 24 | Permitted data collection | VERIFIED | `github-integration.test.ts`, `ssrf.test.ts`, `apps/api/src/services/agents/server-tools.test.ts` |
| 25 | Pause, resume and cancellation | VERIFIED | `agents-runs.test.ts` (cancel, `agentsPaused`), `agents-limits.test.ts` (resume) |
| 26 | Retries do not duplicate side effects | VERIFIED | `agents-runs.test.ts` (one run per fire, notify/email once, one bounded retry) |
| 27 | Results and notifications delivered | VERIFIED | `agents-runs.test.ts` (email once, one in-app notification per run; email transport mocked) |
| 28 | Schedules recover after service restart | IMPLEMENTED-UNVERIFIED | Covered only by `tools/e2e/acceptance.mjs` step 7 (51/51 recorded in `docs/V1-PLAN.md` at an earlier commit). Not re-run after today's scheduler changes; not in CI. |

(Unqualified `*.test.ts` names above live in `apps/api/src/test/`.)

## Security and infrastructure

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 29 | Critical findings resolved, no unresolved high | IMPLEMENTED-UNVERIFIED | See `SECURITY-REGRESSION.md`. Mandatory independent security review not done; no dependency/secret scan in CI. |
| 30 | Cross-tenant isolation tests pass | VERIFIED | `tenant-isolation.test.ts` plus per-feature cross-tenant cases (`project-context`, `tasks`, `account`, `billing-portal`, `github-integration`) |
| 31 | Hard global platform spend limits | VERIFIED | `managed-spend.test.ts` (global daily/monthly 503 `platform_cap_reached`, `aiPaused`) |
| 32 | 20-user mixed workload load test | NEEDS-VPS | See `KVM8-LOAD-TEST.md`. No mixed scenario exists yet. |
| 33 | Two-hour soak test | NEEDS-VPS | Command in `KVM8-LOAD-TEST.md`. Not run. |
| 34 | Backup restoration | NEEDS-VPS | `scripts/restore.sh --drill` exists; never run against a real backup. |
| 35 | Deployment rollback | NEEDS-VPS | `scripts/deploy.sh --rollback` exists; never run on the VPS. |

## AI and business validation

| # | Item | Status | Evidence / gap |
|---|---|---|---|
| 36 | Coding benchmark suite completed | NEEDS-PAID-BUDGET | Suite exists and self-tests free; no real-model run. See `AI-BENCHMARK.md`. |
| 37 | Default model meets quality target | NEEDS-PAID-BUDGET | No target set yet; no run. |
| 38 | Commercial inference rights confirmed | MISSING | No written confirmation from DeepSeek/OpenRouter/other in the repo. Founder task. |
| 39 | Cost per successful coding task measured | NEEDS-PAID-BUDGET | Depends on #36. |
| 40 | Subscription economics sustainable | NEEDS-PAYMENT | Formula only, assumptions unverified: `UNIT-ECONOMICS.md`. Needs #39 and real fees/renewals. |
| 41 | First customer completes onboarding | MISSING | No customer yet. |

## Tally

| Status | Count | Items |
|---|---|---|
| VERIFIED | 23 | 1, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18, 20, 22, 23, 24, 25, 26, 27, 30, 31 |
| IMPLEMENTED-UNVERIFIED | 6 | 2, 7, 19, 21, 28, 29 |
| NEEDS-VPS | 4 | 32, 33, 34, 35 |
| NEEDS-PAYMENT | 2 | 3, 40 |
| NEEDS-PAID-BUDGET | 3 | 36, 37, 39 |
| MISSING | 3 | 15, 38, 41 |
| **Total** | **41** | PRODUCT-V1 §8 requires all 41; VERIFIED here means test-covered, not production-proven |
