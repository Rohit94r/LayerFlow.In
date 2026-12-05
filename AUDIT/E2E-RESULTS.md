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

## Customer journey on the native stack (2026-12-05): NOT fully run

The journey (J1-J13 in `tools/e2e/acceptance.mjs`, no Docker, mock LLM only) and the browser sweep
(`apps/web/e2e/stack/sweep.spec.ts`) were stopped before a clean end-to-end pass on the final build.
Nothing in the checklist is promoted to VERIFIED on the strength of them. What did run:

- Earlier full runs on a fresh native stack: 220/237, then 237/238 on a build one commit before HEAD
  (the single failure was J10 "cancel a running run", fixed afterwards by a checkpoint after the last model call,
  test `agents-runs.test.ts`). J1-J13 each had passing checks; the last complete log is not saved as evidence.
- The browser sweep ran twice, partially (the second reached the chat flows). It found the defects fixed in
  `a20f75a`; the chat/plan/stop/create-task and agent flows in the sweep were never completed.
- Not run on HEAD: the full acceptance, the sweep, and the long test suites after the final merge of `main`.

Run it yourself (needs Homebrew `postgresql@17` + pgvector, `redis-server`, node 22+, pnpm, go, openssl, python3):

```bash
bash tools/e2e/native-stack.sh build && bash tools/e2e/native-stack.sh up
mkdir -p /tmp/lf-e2e-scratch
E2E_NATIVE=1 LF_E2E_DIR=/tmp/lf-e2e-native node tools/e2e/acceptance.mjs terminal/bin/lf /tmp/lf-e2e-scratch | tee acceptance.log
cd apps/web && E2E_BASE_URL=http://localhost:3310 E2E_MAILPIT_URL=http://localhost:8325 \
  E2E_ADMIN_EMAIL=admin@e2e.local E2E_ADMIN_PASSWORD=Correct-Horse-9-Battery \
  SWEEP_REPORT=/tmp/sweep-report.json pnpm exec playwright test -c playwright.stack.config.ts sweep
bash tools/e2e/native-stack.sh down
```

The acceptance run takes about 15 minutes (reaper wait, worker restart); the admin sign-up runs once, so use a
fresh stack. Known script caveats: `lf task accept` needs a terminal to approve writes, so J7 drives it through a
pty (python3); the sweep's Stop/Plan/agent flows are unproven.
