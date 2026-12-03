# Architecture

How LayerFlow is put together, as the code stands. The product definition is
[`docs/PRODUCT-V1.md`](docs/PRODUCT-V1.md); how to run it in production is
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

LayerFlow is a persistent AI development workspace with three surfaces that
share one project: **web chat**, the **`lf` terminal agent**, and **cloud
agents**. All three read the same project context and spend through the same
metered, capped AI gateway.

---

## 1. Runtime

Everything server-side runs as Docker containers on **one Hostinger KVM 8**
(8 vCPU, 32 GB RAM), defined in [`infra/compose.kvm8.yml`](infra/compose.kvm8.yml).
Coding tools run on the developer's own machine, never on the server.

```mermaid
flowchart TD
  B[Browser: web chat + dashboard] -->|HTTPS layerflow.dev| CADDY
  CLI[lf CLI / TUI on the developer's machine] -->|HTTPS, API key| CADDY
  CLI --> LT[Local tools: read/edit files, run commands, after approval]

  subgraph VPS[One KVM 8, Docker Compose]
    CADDY[lf-caddy: TLS, the only public ports]
    CADDY -->|layerflow.dev| WEB[lf-web: Next.js pages + the Hono API in-process]
    CADDY -->|api.layerflow.dev| API[lf-api: the same Hono app, standalone]
    WEB --> REDIS[(lf-redis: BullMQ queues, budget reservations, rate limits)]
    API --> REDIS
    REDIS --> WK[lf-worker: agent runs, schedules, embeddings, rollups]
    PG[(lf-postgres, optional: COMPOSE_PROFILES=localdb)]
  end

  WEB --> DB[(Postgres + pgvector: Neon or lf-postgres)]
  API --> DB
  WK --> DB
  WEB --> M[Model providers via the managed gateway + usage ledger]
  API --> M
  WK --> M
  WK --> T[Read-only network tools: fetch_url behind an SSRF guard, site audits]
```

What matters in this picture:

- **One origin.** The browser and the CLI only talk to `layerflow.dev`. Next.js
  serves the pages and mounts the Hono app in-process for `/api/*` and `/v1/*`,
  so there is one session cookie and no CORS. Next owns three routes itself:
  `/api/auth/*` (Better Auth), `/api/admin/analytics` and `/api/lf-health`.
  Do not add a Caddy rule that splits `/api/*` off to `lf-api`; it breaks those.
- **`api.layerflow.dev`** reaches the standalone `lf-api` container. It is the
  same code, useful for direct API access, debugging and the `/api/ws`
  WebSocket.
- **One image, three processes.** `lf-api`, `lf-worker` and the one-shot
  `migrate` container are the same `layerflow-api` image with different
  commands. `lf-web` is its own image. CI builds both and tags them
  `sha-<commit>`; the VPS only pulls.
- **Only Caddy publishes ports.** Redis and Postgres sit on an internal Docker
  network with no route to the internet.
- **Postgres** is Neon or a local `pgvector` container (profile `localdb`).
  Both are supported; backups are mandatory either way (`scripts/backup.sh`).
- **Cloud agents get no shell and no file access.** Server tools are
  network/read-only; `shell`, `write_file`, `read_file` and `run_command` are
  refused on the server (`apps/api/src/services/agents/tools.ts`).
- **Monitoring** is `scripts/healthcheck.sh` (cron, alerts to a webhook),
  optional Sentry, and capped JSON logs. A single VPS is a single point of
  failure; there is no HA.

---

## 2. Repository layout

```
apps/web/           Next.js 16 + React 19: pages, dashboard, /admin
  app/              routes. (dashboard) = signed in, (marketing) = public
  components/       UI, grouped by feature
  lib/              API client, server helpers (mounts the Hono app)
  e2e/              Playwright tests
apps/api/           Hono API + BullMQ worker (TypeScript)
  src/index.ts      HTTP entrypoint   → lf-api
  src/worker.ts     queue entrypoint  → lf-worker
  src/routes/       HTTP only: validate, call a service, respond
  src/services/     business logic, the part worth reading
  src/gateway/      OpenAI-compatible endpoint (/v1/*)
  src/jobs/         queue definitions and processors
  src/db/schema/    Drizzle tables, one file per domain
  src/middleware/   auth, admin, suspension, rate limits, errors
  src/config/env.ts every environment variable, validated at boot
  drizzle/          SQL migrations (hand-written, see §4)
packages/contracts/       Zod schemas: the wire format, shared by both apps
packages/model-registry/  model catalogue, prices, capabilities
terminal/           `lf`, the Go CLI and TUI (not a pnpm workspace)
infra/              production compose, Caddyfile, VPS bootstrap, local E2E stack
scripts/            deploy, rollback, health checks, backup/restore
tools/              mock LLM, E2E acceptance, k6 load tests, coding benchmark
docs/               spec, deployment runbook, API, security, learning course
```

`terminal/` is not under `apps/` because it is Go. Putting it there would make
every tool treat it as a Node package with a missing `package.json`.

**The rule that keeps `apps/api` navigable:** `routes/` never contains business
logic and `services/` never touches HTTP. If you are writing a query in a
route, it belongs in a service.

---

## 3. The invariants

Enforced in code and covered by tests. A test that fails when you change one is
telling you something real.

1. **Agents may only narrow permissions.** A child agent cannot widen what its
   parent holds, checked when a tool is called.
   → `apps/api/src/services/jobs/permissions.ts`.
   `null` means unrestricted and `[]` means no tools; mixing them up is a
   privilege escalation.
2. **Spend is reserved before it happens.** Every managed model call reserves
   from the user's budget, the plan cap and the global daily/monthly caps
   before it runs, and settles afterwards. Unknown or unpriced models are
   refused on platform keys. → `apps/api/src/services/budgets/`,
   `apps/api/src/gateway/`.
3. **Customer-visible output needs a human.** A gated step holds no permission
   that could publish. → `apps/api/src/services/jobs/approvals.ts`,
   `apps/api/src/services/business/blueprints.ts`.
4. **No hosted execution of customer code.** Coding runs in `lf` on the user's
   machine, confined to the project folder, with approval for every write and
   command. → `terminal/internal/tools/`.
5. **Admin is an allowlist.** Only verified accounts whose email is in
   `ADMIN_EMAILS` reach `/admin`; there is no default.

---

## 4. Database

Postgres 16 with `pgvector`, through Drizzle. Migrations are SQL files in
`apps/api/drizzle/`, applied in order.

- **Write migrations by hand** and add the entry to
  `apps/api/drizzle/meta/_journal.json`. `pnpm --filter @layerflow/api db:generate`
  does not work: the snapshot chain stops at 0020, so it emits the whole schema.
- **Locally:** `pnpm --filter @layerflow/api db:migrate`.
- **In production** `scripts/deploy.sh` runs them in a one-shot `migrate`
  container from the new image, under an advisory lock, before the new
  containers start. A failed migration stops the deploy with nothing changed.
- **Forward-only.** A rollback does not undo a migration, so each release must
  work on the next one's schema: add, don't rename or drop in the same release.

---

## 5. Testing

| Kind | Where | Run |
|---|---|---|
| API integration + unit | `apps/api/src/**/*.test.ts` | `pnpm test:api` (Redis on :6379; Postgres falls back to in-process PGlite) |
| Web unit | `apps/web/**/*.test.ts` | `pnpm test` |
| Model registry | `packages/model-registry` | `pnpm test:registry` |
| Web E2E | `apps/web/e2e/` | `pnpm test:e2e` |
| Go CLI | `terminal/**/*_test.go` | `cd terminal && go test ./...` |
| Whole stack, mock LLM | `infra/compose.local-e2e.yml`, `tools/e2e/acceptance.mjs` | see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) §1.11 |

CI (`.github/workflows/ci.yml`) runs lint, typecheck, migration verification,
the Node and Go tests, both builds, shellcheck on the ops scripts, renders the
compose files and validates the Caddyfile. On `main` it also boots the whole
stack against the mock LLM and runs a k6 smoke.

---

## 6. Where to change things

| Task | File |
|---|---|
| Add an API endpoint | `apps/api/src/routes/<domain>/`, logic in `services/<domain>/` |
| Change the wire format | `packages/contracts/src/` |
| Change pricing tiers | `packages/contracts/src/plans.ts` (one source) |
| Add or price a model | `packages/model-registry/`, or the `/admin` model catalogue |
| Change what an agent may do | `apps/api/src/services/jobs/permissions.ts`, `services/agents/tools.ts` |
| Change a table | `apps/api/src/db/schema/`, then a hand-written migration |
| Add an environment variable | `apps/api/src/config/env.ts` and `.env.production.example` |
| Change routing or TLS | `infra/Caddyfile` |
| Deploy | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) |
