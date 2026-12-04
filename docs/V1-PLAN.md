# LayerFlow V1 — Execution Plan

Branch: `v1/production-hardening` (from `origin/main` @ `15ec572`, 2026-10-18).
Source audit: `../overall.md` (2026-12-03). This file is the working prompt for every
contributor (human or agent) on V1. Keep it current: tick the tracker at the bottom.

## 1. What V1 is

One product, three connected surfaces, one VPS:

- **Web chat**: sign up → verify email → pick a model → chat inside a **project**.
- **`lf` CLI**: `lf login` → `lf link <project>` → an OpenCode-style coding agent that
  reads/edits files and runs commands **on the developer's machine**, with approvals.
- **Cloud agents**: scheduled research/monitoring jobs (fetch, summarize, report,
  notify) attached to the same project. **No server-side shell or file tools.**

All three read the same project context (brief + memories + recent chats + agent results)
from `GET /api/projects/:id/context`, and all three spend through the same metered,
hard-capped managed AI path.

**Admin panel** (new): the operator adds provider keys and a priced model catalog, sets
plan caps and global spend caps, grants plans, suspends users, and has kill switches.
Users never need their own provider keys (BYOK stays optional).

## 2. Decisions (do not re-litigate inside a work stream)

| # | Decision |
|---|---|
| D1 | No hosted execution of customer code in V1. Coding runs only in the CLI on the user's machine. Server agents get network/read-only tools (`fetch_url`, business audits, web search if configured) — never shell, file write, or server filesystem reads. |
| D2 | MCP `stdio` transport is refused by the API (CLI keeps local MCP). http/sse MCP URLs go through the same SSRF guard as `fetch_url` (resolve + pin IP, block private/loopback/link-local/CGNAT/metadata, IPv4-mapped IPv6). |
| D3 | Remote terminal (dashboard → device) is **off by default** (`REMOTE_TERMINAL_ENABLED=false`). When on: session-only (no API keys), owner of the device only, explicit `device_id`, 10-minute expiry, and the device must confirm each command locally. |
| D4 | Managed spend is capped on the server per plan (`planMonthlyCapMicro`) and globally (daily + monthly). Users can only set a budget **lower** than their plan cap; hard block is always on for platform keys. Unknown/unpriced models are refused on platform keys. Aborted streams settle at the larger of tokens seen and the reserve estimate. Background calls (summarizer, memory extract, embeddings) are metered. |
| D5 | Provider credentials live in the DB, encrypted with the existing KEK (`services/crypto.ts`), managed in the admin panel; env keys remain a fallback. OpenCode Zen is **removed** (PRODUCT-V1 §2: no promotional inference, no redistribution): no slot, adapter, catalog models or copy; stored `opencode` rows are ignored. |
| D6 | Admin = verified email in `ADMIN_EMAILS` (no hardcoded default). Email verification on by default; password reset on. Email transport: Resend if `RESEND_API_KEY`, else SMTP if `SMTP_URL`, else (non-production only) log the link. Production boot fails if verification is required and no transport is configured. |
| D7 | Postgres: keep Neon **or** run Postgres 16 on the KVM 8 (compose profile `localdb`). Both supported; backups mandatory either way. |
| D8 | Agent runs: worker only (delete the API in-process fallback), atomic claim, validated cron with a 15-minute minimum, schedules rebuilt from Postgres on worker start, stale-run reaper, cancel, per-workspace concurrency cap. |
| D9 | AutoSubmit and the personal-Gmail mail path are deleted. `lf content` moves behind a build tag. |
| D10 | Default model: DeepSeek V4.1 Flash (via DeepSeek or OpenRouter). Benchmark suite ships, but paid benchmark runs need founder approval. |

## 3. Shared contracts (already committed — build against these)

- `packages/contracts/src/admin-platform.ts` — admin providers / models / settings / users / overview.
- `packages/contracts/src/project-context.ts` — quick project create, brief, context, CLI link file.

Route map (all JSON, all workspace-scoped unless admin):

| Method | Path | Auth | Owner |
|---|---|---|---|
| GET | `/api/admin/me` | session | GW |
| GET | `/api/admin/overview` | admin | GW |
| GET | `/api/admin/platform/providers` | admin | GW |
| PUT/DELETE | `/api/admin/platform/providers/:provider` | admin | GW |
| POST | `/api/admin/platform/providers/:provider/test` | admin | GW |
| GET/POST | `/api/admin/platform/models` | admin | GW |
| PATCH/DELETE | `/api/admin/platform/models/:id` (id URL-encoded) | admin | GW |
| GET/PUT | `/api/admin/platform/settings` | admin | GW |
| GET | `/api/admin/users?q=&cursor=` | admin | GW |
| PATCH | `/api/admin/users/:id` | admin | GW |
| GET | `/api/models` (existing) → only enabled, entitled models | session or key | GW |
| POST | `/api/projects/quick` | session or key | CTX |
| PUT | `/api/projects/:id/brief` | session or key | CTX |
| GET | `/api/projects/:id/context` | session or key | CTX |
| POST | `/api/chat/sessions` accepts `projectId` | session | CTX |
| GET | `/api/chat/sessions?projectId=` | session or key | CTX |
| POST | `/api/agents` accepts `projectId` | session | AGENTS |

## 4. Work streams (one branch + worktree each; touch only the files you own)

Worktrees live in `../wt/<stream>` on branch `v1/<stream>`, all cut from the plan commit.
If you must change a file owned by another stream, don't — write it under
"Cross-stream requests" in your final report instead.

### SEC — security containment (`v1/sec`)
Owns: `apps/api/src/services/mcp/**`, `routes/mcp/**`, `services/agents/tools.ts`,
`services/agents/ssrf.ts`, `services/agents/permissions.ts`, `routes/terminal/**`,
`services/terminal/**`, `auth/**`, `middleware/admin.ts`, `config/admin.ts`,
`packages/contracts/src/admin.ts`, `routes/team/**`, `routes/waitlist/**`,
`routes/auth/device.ts`, `routes/autosubmit.ts`, `db/schema/autosubmit.ts`,
`services/email/**`, `routes/admin/security.ts`, `routes/ws/ws.ts`, `scripts/terminal-agent.mjs`.
Tasks: D2, D3, D6, D9 (API side); `requireRole` on keys/budgets/mcp/terminal/team mutations
(add a reusable middleware); device-code rate limit + per-caller `SCAN`; waitlist delete
admin-only + right-most XFF; WS Origin check; new `requireAdmin` (verified + allowlist) that
GW's admin routes import. Regression test for **every** item.

### GW — managed AI gateway + admin platform backend (`v1/gw`)
Owns: `apps/api/src/gateway/**`, `services/ai/**`, `services/budgets/**`, `services/runs/**`,
`services/chat/router.ts`, `services/chat/context.ts`, `services/chat/health.ts`,
`services/demo/**`, `middleware/plan-limits.ts`, `services/billing/**`, `routes/billing/**`,
`routes/budgets/**`, `routes/models/**`, `routes/admin/analytics.ts`, new `routes/admin/platform.ts`,
new `routes/admin/users.ts`, new `services/platform/**`, `packages/model-registry/**`,
`packages/contracts/src/{budget,plans,gateway,models}.ts`, `jobs/processors/memory-extract.ts`,
`jobs/processors/embed*.ts`, `services/memory/embed.ts`, `services/search/embeddings.ts`.
Tasks: D4, D5, admin API per §3, `users.suspended_at` + suspension check (coordinate: add the
column in your migration; SEC's auth middleware is not touched — put the check in a new
`middleware/suspended.ts` and mount it in `routes/index.ts`), plan grants (subscription
`plan_source`/`expires_at`), Dodo period-end + event ordering, per-tenant provider circuit
breaker, gateway streamed `tool_calls[].index`, Anthropic/Gemini tool mapping (or mark those
models `toolCalling:false` for agent mode), remove the `?? 0`/flat-estimate pricing paths,
default model from settings. Regression tests for every money path.

### AGENTS — cloud agents + jobs reliability (`v1/agents`)
Owns: `services/agents/agents.ts`, `services/agents/spec.ts`, `services/agents/render.ts`,
`services/agents/builder.ts`, `routes/agents/**`, `jobs/**` (except memory-extract/embed*),
`worker.ts`, `services/jobs/**`, `routes/jobs/**`, `db/schema/agents.ts`, `db/schema/jobs.ts`.
Tasks: D8; ignore client `allow_always` for write/execute tools and drop shell/write/edit
from specs/templates (SEC removes the tool implementations); `project_id` on agents and runs;
job "completed" transition + stranded-participant recovery; job-type templates mark runs
failed; history trim keeps the goal; skip exact cache for agents; idempotent emails
(send once per run, not per attempt); `removeOnComplete/Fail` on all schedulers;
`removeJobScheduler` on delete; agentsPaused switch (read via GW's `services/platform`
settings getter — call it through a tiny local wrapper so you compile before the merge);
FK migration for job tables. PDF: render only if Chromium starts, behind a global semaphore
of 1, never inside an agent retry.

### CTX — shared project context + sync (server) (`v1/ctx`)
Owns: `routes/workspace/projects.ts`, `services/workspace/**`, `db/schema/workspace.ts`,
`db/schema/chat.ts`, `services/chat/store.ts`, `routes/chat/**` (not `services/chat/router.ts`),
`routes/sync/**`, `db/schema/sync.ts`, `services/context/**`, `routes/sessions/**`,
`services/memory/memory.ts`, `routes/memory/**`, `routes/jobs/jobs.ts` auth only (accept API keys).
Tasks: endpoints in §3; `projects.brief`; chat sessions `project_id` (FK) + `source`;
project context injected into chat system prompt; sync: pull from the client watermark
(not server head), return handshake backlog, unique op ids, materialize CLI session/message
ops into chat tables tagged `source:"cli"` with the projectId; API-key auth on job + chat
read routes. Tests for tenant isolation of every new endpoint.

### CLI — terminal agent + TUI (`v1/cli`)
Owns: `terminal/**`, `apps/web/public/install*`, any install script routes in `apps/web/app/install*`,
`.github/workflows/release.yml`.
Tasks: make the **default `lf` TUI** the agent (tools sent, tool calls executed, results fed
back, multi-step), with the permission dialog wired: reads auto-allowed inside the project,
writes show a diff and need approval, commands need approval (allow-once / allow-for-session);
project-root confinement (resolve symlinks, reject absolute/`..` escapes); `-n` never
auto-approves writes/commands unless `--yes` is passed explicitly; ignore `api_url` from
project-level config; `lf link` / `lf init` writing `.layerflow/project.json`; fetch project
context at session start; tag synced sessions with projectId; fix sync pull watermark per
CTX; `lf logout` revokes the key server-side; device login flow matching the server;
`lf content` behind a `founder` build tag; NOTICE/LICENSE in release archives; goreleaser
pinned; install.ps1 fail-closed; remote worker requires local confirmation (D3); Windows
support for `run_command` (PowerShell/cmd fallback). Make the TUI good: clear layout,
streaming, tool-call cards, diff view, status bar with model/project/spend. Tests for
confinement, approval policy, tool-call loop, sync.

### WEB — web app + admin UI (`v1/web`)
Owns: `apps/web/**` except install scripts.
Tasks: admin section `/admin` (overview, providers, models, settings, users) against §3;
sign-up deep link, verify-email + forgot/reset password pages; onboarding (pick project →
first chat → connect CLI); project picker in chat + project page showing context (brief,
chats incl. CLI ones, agent runs, usage); chat: Stop button, keep partial reply on error,
"done"-less stream handling; home cookie bug; invite query string kept; billing success
state + manage link; one price source (contracts/plans); sidebar links; key revoke confirm;
remove autosubmit page; hide remote-terminal UI behind the flag. Playwright e2e for:
sign-up→verify→chat, admin adds provider+model, project context page.

### INFRA — VPS, deploy, ops (`v1/infra`)
Owns: `infra/**`, `scripts/**` (except `terminal-agent.mjs`), `apps/api/Dockerfile`,
`apps/web/Dockerfile`, `docker-compose.yml`, `.github/workflows/{ci,docker}.yml`,
`docs/DEPLOYMENT.md`, new `tools/mock-llm/**`, new `tools/loadtest/**`, new `tools/bench/**`.
Tasks: `infra/compose.kvm8.yml` (Caddy, web, api, worker, redis, optional postgres profile,
optional mailpit for staging, limits per overall.md §8.3, log caps, volumes, healthchecks,
stop grace); root-owned Caddyfile with HSTS; `infra/bootstrap-vps.sh` (ufw, ssh hardening,
docker, fail2ban, unattended-upgrades, users); `scripts/deploy.sh` (image by sha, migrate
step, health gate, rollback); `scripts/backup.sh` + `scripts/restore.sh` + restore drill;
`scripts/healthcheck.sh`; `.env.production.example`; mock OpenAI-compatible LLM
(`tools/mock-llm`, streaming + tool calls, deterministic scripts) for E2E and load tests;
k6 scenarios (`tools/loadtest`); benchmark harness with 15 tasks (`tools/bench`, does not
spend money unless a key and `--yes` are given); a `infra/compose.local-e2e.yml` that runs
the whole stack on a laptop against mock-llm; CI: run e2e against compose. Dockerfile:
Chromium runtime libs or drop Chromium; migrations step.

## 5. Acceptance — the end-to-end scenario (must pass on the local E2E stack)

1. Admin signs up with an `ADMIN_EMAILS` address, verifies email, opens `/admin`.
2. Admin adds a provider key (mock-llm in E2E; DeepSeek/OpenRouter in prod), adds a priced
   model, marks it default, sets plan caps and global caps.
3. A user signs up, verifies, lands in onboarding, creates project "Demo", writes a brief.
4. User chats in the project; reply streams; usage recorded; cap enforced (set cap low → 402).
5. User creates an API key, runs `lf login`, `lf link <project>`, `lf` → the agent reads the
   brief, edits a file after approval (diff shown), runs a command after approval.
6. Session syncs; the web project page shows the CLI conversation.
7. User creates a scheduled agent on the project (15-min cron); worker restarts; the run
   executes exactly once; result + usage appear on the project page; email sent once.
8. Admin sees spend in overview; flips `aiPaused` → all managed calls refused; un-pauses.
9. Security regressions: MCP stdio refused; agent shell tool absent; budget raise above plan
   cap refused; unknown model refused; remote terminal 404/403 when disabled.

## 6. Tracker

| Stream | Status | Commits | Tests | Notes |
|---|---|---|---|---|
| Plan + contracts | done | 55eeaef, b3ed2bb | contracts typecheck | b3ed2bb = shared `project_id` on agents/runs (migration 0036) |
| SEC | merged (dba6db5) | 9 | 525/525 on branch | migration 0040; `ADMIN_EMAILS` has no default; prod needs `RESEND_API_KEY` or `SMTP_URL` |
| GW | merged (56934f8) | 10 | 502/502 on branch | migration 0038; settings defaults: $20/day, $300/mo global; free 0 / pro $10 / team $40; trial $0.50 |
| AGENTS | merged (7071fe2) | 9 | 493/493 on branch | migration 0037 (deletes orphan job rows before FKs); worker required for every run |
| CTX | merged (3b8c571) | 6 | 475/475 on branch | migration 0039; CLI chats mirrored with `origin='cli'` |
| CLI | merged (9c586b6) | 16 | go build/vet/test clean (default + `founder` tag) | agent is the default `lf`; `lf link`/`lf init` |
| WEB | merged (2ba966a) | 13 | 79/79 on branch | `/admin`, auth pages, onboarding, project page |
| INFRA | merged (b2b82fc) | 17 | compose config + healthcheck scripts | KVM 8 compose + Caddy, bootstrap/deploy/rollback/backup scripts, mock-llm, local E2E compose, k6 (scenarios 3/6/7 not written) |
| Integration + E2E | done | 3b8c571..HEAD | API 602/602, web 81/81, Go 12/12 pkgs, `next build` ok, **acceptance 51/51** (twice, fresh stack) | wiring c037557, 7332e64, 5caf50e, 5dd897a, 54e2fc8, f05b06f, bb7d02e; bugs the acceptance run found: 8acc831 (chat said `no_provider` while AI paused), 5097880 (`lf logout` without a keyring); scenario d0722aa |

| Commercial + removals | done (branch `worktree-agent-a24085c5718ff734f`) | 8 | API 632/632, web 93/93, registry 6/6, `db:verify`, `next build` ok | migration 0041 (`plan_cap_max_micro`, min_plan 'max', `subscriptions.dodo_plan`); Free ₹0 / Pro ₹999 / Max ₹1,999 in `contracts/plans.ts` with `scheduledAgentLimit` 1/2/5 (enforcement is the AGENTS stream's); caps pro $4.50 / max $10 / trial $0.50; `DODO_PRODUCT_MAX`, INR default; change-plan + portal routes; invoices per workspace in ₹; OpenCode Zen removed; `ide.ts` + `routes/compare.ts` deleted; `FEATURE_TEAM` / `FEATURE_PROMPT_LIBRARY` default off; account export + delete |

Migration order: 0036 foundation → 0037 AGENTS → 0038 GW → 0039 CTX → 0040 SEC → 0041 plans/billing.
Acceptance: `docker compose -f infra/compose.local-e2e.yml down -v && … up -d --wait`, then
`node tools/e2e/acceptance.mjs <lf> <scratch-dir> <lf-linux>` (needs a fresh stack: the admin sign-up runs once).
Run the API suite with `--maxWorkers=4` (V8 "Zone" OOM on the default worker count on 8-core laptops).
