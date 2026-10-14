# LayerFlow

**The guardrail layer for AI agents — permission, budget, and proof.**

An OpenAI-compatible gateway in front of every model. Bring your own keys, set a
hard cap per project, and get an audit trail you can check.

---

## Start here

**New to the project?** Read in this order:

| # | Read | What it answers |
|---|---|---|
| 1 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Processes, folder layout, the invariants, and where things are |
| 2 | [`infra/README.md`](./infra/README.md) | What is deployed where, and how to deploy it |
| 3 | [`docs/STATUS.md`](./docs/STATUS.md) | What is built, what is verified, what is still broken |

**Learning the tools?** [`docs/learning/github-learn.md`](./docs/learning/github-learn.md)
covers `gh`, `git`, and the handful of tools actually worth installing.

**Learning the codebase?** [`docs/learning/`](./docs/learning/README.md) — five chapters: TypeScript, frontend, backend, data, infrastructure
is a four-chapter course on the whole stack — frontend, backend, database,
deployment — written for reading the code you already built.

| I want to… | Go to |
|---|---|
| Change an API route | `apps/api/src/routes/` |
| Change what an agent may do | `apps/api/src/services/jobs/permissions.ts` |
| Add a tool an agent can call | `apps/api/src/services/agents/tools.ts` |
| Change the pricing tiers | `packages/contracts/src/plans.ts` ← one source, no copies |
| Change what the web app shows | `apps/web/app/` (routes) and `apps/web/components/` |
| Add a pipeline | `apps/api/src/services/business/blueprints.ts` |
| Change a database table | `apps/api/src/db/schema/` then generate a migration |

---

## Layout

```
layerflow/
├── apps/
│   ├── web/                    Next.js app — the browser product
│   │   ├── app/                Routes. (dashboard) = signed in, (marketing) = public
│   │   ├── components/         UI, grouped by feature
│   │   └── lib/                Client helpers and API services
│   │
│   └── api/                    Hono API + BullMQ worker, one image
│       └── src/
│           ├── routes/         HTTP endpoints, one folder per feature
│           ├── services/       Business logic — the part worth reading
│           │   ├── jobs/       Multi-agent orchestration, budgets, permissions
│           │   ├── business/   SEO audit, site comparison, pipelines
│           │   └── agents/     Tools, agent policy, artifacts
│           ├── db/             Drizzle schema (one file per domain)
│           ├── jobs/           Queue workers — the background processes
│           └── middleware/     Auth, rate limiting, errors
│
├── packages/                   Shared, published to both apps
│   ├── contracts/              Zod schemas = the wire format, defined once
│   └── model-registry/         Model catalogue and pricing
│
├── terminal/                   `lf` — the Go CLI. Separate from pnpm on purpose.
│
├── infra/                      Deployment. compose, Caddy, the runbook.
├── scripts/                    Clean, deploy, health checks
└── docs/                       STATUS.md, API, security, research, learning/
```

### Why `terminal/` is not in `apps/`

It is Go, not JavaScript. Putting it under `apps/` would imply a pnpm
workspace membership it does not have, and every editor, test runner and CI
matrix would then treat it as a Node package that mysteriously has no
`package.json`.

---

## Commands

Everything runs through **pnpm**. `npm` and `yarn` are not used.

```bash
pnpm install                 # install (never npm install)
pnpm dev                     # web + api + worker together

pnpm typecheck               # every workspace
pnpm lint                    # eslint
pnpm test:api                # API tests (needs Postgres + Redis)
pnpm test                    # web unit tests
pnpm clean                   # remove build output and caches

pnpm build                   # build the web app
pnpm check:vps               # is the deployment actually up?
pnpm deploy:vps              # ship to the VPS
```

Run one workspace directly:

```bash
pnpm --filter @layerflow/api test
pnpm --filter @layerflow/web dev
```

> **pnpm ordering.** It is `pnpm --filter <pkg> <command>`, not
> `pnpm <command> --filter <pkg>`. The second form re-enters the root script
> and recurses until the process limit.

---

## Local development

You need **Postgres** and **Redis** running locally.

```bash
docker compose up -d          # both, in containers
```

No Docker? Start them directly:

```bash
initdb -D /tmp/lf-pg -U "$(whoami)" --auth=trust
pg_ctl -D /tmp/lf-pg -o "-p 5432" -l /tmp/lf-pg.log start
redis-server --daemonize yes --port 6379 --dir /tmp
```

The role and database must match `DATABASE_URL` in `apps/api/.env`, or every
query fails with `ECONNREFUSED` or `role does not exist`:

```bash
psql -h 127.0.0.1 -d postgres -c "CREATE ROLE layerflow LOGIN PASSWORD 'layerflow' SUPERUSER;"
psql -h 127.0.0.1 -d postgres -c "CREATE DATABASE layerflow OWNER layerflow;"
```

pgvector does **not** need installing by hand — migration `0000` runs
`CREATE EXTENSION IF NOT EXISTS vector` itself.

> `pg_ctl start` blocks the shell. If your terminal hangs after it, that is
> expected; background it or use a separate window.

Then apply migrations:

```bash
pnpm --filter @layerflow/api db:migrate
```

Copy `apps/api/.env.example` → `apps/api/.env`. It will not work without a real
`BETTER_AUTH_SECRET`; the API returns 503 rather than starting with a default,
which is deliberate.

### Google sign-in on localhost

**Email and password works locally with no setup.** Google does not.

Google rejects any redirect URI that is not registered in Google Cloud Console,
and the console holds the production value — `https://layerflow.dev/api/auth/callback/google`.
Locally the server sends `http://localhost:3000/api/auth/callback/google`, so
Google answers `400 redirect_uri_mismatch` on its own "Access blocked" page. That
page looks like a broken app; it is a console setting.

To fix it, add the exact local value to the OAuth client's **Authorized redirect
URIs** (Google Cloud Console → APIs & Services → Credentials → your OAuth client):

```
http://localhost:3000/api/auth/callback/google
http://127.0.0.1:3000/api/auth/callback/google
```

`http://localhost` is accepted by Google; the HTTPS requirement does not apply
to loopback.

The exact URI the server will send is at `GET /api/auth-config`, and the sign-in
page now shows it inline whenever it detects a local host — so you never have to
guess which value Google rejected.

---

## The three rules

These are enforced in code and tested. If you change them, the tests that fail
are telling you something real.

1. **Agents may only ever narrow permissions.** A child agent cannot widen what
   its parent holds, no matter what it is told. → `services/jobs/permissions.ts`
2. **One budget per job.** Steps reserve from a shared pool before running; a
   step that would exceed it is refused *before* it bills.
3. **Customer-visible output needs a human.** A gated step holds no permission
   that could publish. Approval is enforced by the permission ceiling, not by
   asking a model nicely.

---

## Database

Postgres, via Drizzle, with `pgvector`.

Migrations are **not** run automatically on deploy — see
[`infra/README.md`](./infra/README.md). Run them deliberately:

```bash
pnpm --filter @layerflow/api db:migrate
```

> ⚠️ `db:generate` does not currently work on this repo. The drizzle snapshot
> chain skips 0021–0031, so it produces a migration containing `CREATE TABLE`
> for the entire schema. Write migration SQL by hand and add the journal entry
> in `apps/api/drizzle/meta/_journal.json`. This should be fixed properly
> before it bites.

---

## Testing

| Suite | Command | Needs |
|---|---|---|
| API (374 tests) | `pnpm test:api` | Postgres + Redis |
| Web unit | `pnpm test` | nothing |
| End to end | `pnpm test:e2e` | Postgres + Redis, a browser |
| Go CLI | `cd terminal && go test ./...` | nothing |

Live smoke tests drive a running server and are run manually. The one worth
knowing is `smoke-product.ts` — it signs up for real and uses the product:

```bash
cd apps/api && npx tsx scripts/smoke-product.ts       # against prod, 13 checks
cd apps/api && SMOKE_BASE=http://localhost:3200 npx tsx scripts/smoke-product.ts
```

It creates a chat, creates a job, reads the timeline, composes a blueprint, runs
a real SEO audit against example.com, and confirms a second user cannot read the
first user's job. Run it after any deploy.