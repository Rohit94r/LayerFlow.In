# E2E and integration results

Last updated 2026-12-05, commit `e392764`. Only runs listed under "Run" actually happened.

## What exists

| Layer | Where | Runs in CI |
|---|---|---|
| API tests (in-memory Postgres, mocked providers) | `apps/api/src/test/*.test.ts`, `apps/api/src/**/*.test.ts` (82 files) | Yes |
| Web unit tests | `apps/web/**/*.test.ts` (16 files) | Yes |
| Go tests | `terminal/**/*_test.go` (36 files); `go build`, `vet`, `test`, `test -race` | Yes |
| Full-stack acceptance (9 scenario groups, 51 checks) | `tools/e2e/acceptance.mjs` against `infra/compose.local-e2e.yml` with `tools/mock-llm` | No |
| Playwright, mocked API | `apps/web/e2e/*.spec.ts` (agent-builder, chat-sessions, direct-key, mcp, virtual-terminal, wedge) | No |
| Playwright, real stack | `apps/web/e2e/stack/*.spec.ts` (signup-verify-chat, admin-provider-model, project-context) | No |
| Compose health + k6 smoke | CI job "E2E stack": `scripts/healthcheck.sh --e2e`, k6 chat/sync/gateway smoke | Yes |
| Mock LLM and bench self-tests | `tools/mock-llm/selftest.mjs`, `node tools/bench/run.mjs --self-test` | Yes |

The acceptance scenario covers: admin sign-up and verify, provider and model setup, user project and brief, chat with cap enforcement (402), `lf login`/`link`/agent edit after approval, CLI sync to the web project page, scheduled agent with worker restart (exactly one run, one email), `aiPaused`, and security checks (MCP stdio refused, no agent shell tool, budget over plan cap refused, unknown model refused, remote terminal 404, `lf logout` revokes key).

## Run

| Run | Date | Commit | Result |
|---|---|---|---|
| API tests | 2026-12-05 | after the context/tasks merge, then `e392764` | 684/684, 82 files |
| Web unit tests | 2026-12-05 | same | 97/97 |
| Go tests incl. `-race` | 2026-12-05 | same | all packages pass |
| Typecheck, lint | 2026-12-05 | same | clean, 0 errors |
| CI + docker workflows | 2026-12-05 | `e392764` | green |
| Acceptance on a fresh stack | earlier (recorded in `docs/V1-PLAN.md` §6) | earlier than today's work | 51/51, twice. NOT re-run on current HEAD. Several scenarios (agents, sync, billing, CLI) changed since. |
| k6 on a laptop, mock LLM, 5 VUs, 30 s | 2026-12-03 | earlier | recorded in `tools/loadtest/README.md`; not a capacity result |

## NOT RUN

| What | Command |
|---|---|
| Acceptance on current HEAD (needs a fresh stack; admin sign-up runs once) | `docker compose -f infra/compose.local-e2e.yml down -v && docker compose -f infra/compose.local-e2e.yml up -d --build --wait` then `node tools/e2e/acceptance.mjs <lf> <scratch-dir> <lf-linux>` |
| Playwright with mocked API | `pnpm --filter @layerflow/web test:e2e` |
| Playwright on the real stack | `pnpm --filter @layerflow/web test:e2e:stack` (stack must be up) |
| Browser E2E for today's work (Plan mode "Create task", Terminal page, project activity) | no spec exists yet |
| CLI on Windows | no run; Windows `run_command` code exists (`terminal/internal/tools/shell_windows.go`) |
| Real email delivery, real Dodo, real provider | needs credentials; see `ACCEPTANCE-CHECKLIST.md` |

## Gaps

- Acceptance and Playwright are not wired into CI, so regressions there are invisible until someone runs them.
- The CLI task wiring (`lf tasks`, `lf task accept`) is IN PROGRESS and has no E2E step.
