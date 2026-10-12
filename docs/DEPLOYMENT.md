# Deployment — LayerFlow

How this project is built, and how it reaches production. Replaces the old
Fly.io + Vercel + Upstash era; LayerFlow runs on one VPS and has since.

**The short version**

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm test:api && pnpm test
pnpm deploy:vps --migrate        # or: --migrate on the box first, then deploy
pnpm check:vps
cd apps/api && npx tsx scripts/smoke-product.ts
```

The operational runbook — box access, DNS, secrets — is
[`infra/README.md`](../infra/README.md). This document is the *what and why*:
what stack this is, how the pieces fit, and how a change reaches the server.

---

# Part 1 — The stack

Everything LayerFlow is, and why it is that.

## 1.1 Languages

| Language | Version | Where | Why this one |
|---|---|---|---|
| **TypeScript** | 5.7+ | `apps/`, `packages/` | One type system across the browser and the server. A Zod schema in `packages/contracts` is the same type on both sides of the wire — impossible to drift. |
| **Go** | 1.25 | `terminal/` | The `lf` CLI. Ships as a single static binary users install with one command. Startup time and binary size are the product; Go gets both for free and Node gets neither. |
| **SQL** | Postgres 15+ | `apps/api/drizzle/*.sql` | The schema is readable SQL, not an ORM's invention. When you need a window function you write it. |
| **Bash / Python** | — | `scripts/`, `infra/` | Deploy and Caddy-routing glue. Short, single-purpose, run by a human under pressure. |

There is no fourth language. A config file is not a language.

## 1.2 Frontend — Next.js 16, React 19

`apps/web`

| | |
|---|---|
| Framework | **Next.js 16** (App Router, Turbopack) |
| UI | **React 19** |
| Styling | **Tailwind CSS 4** |
| Animation | **Framer Motion 11** |
| Fonts | **Geist** |
| Validation | **Zod 4** (shared with the API) |
| Icons | **Hugeicons** + **DiceBear** (avatars) |
| Auth | **Better Auth 1.6** |
| Tests | **Vitest 3** + **Playwright** (e2e) |

### Why Next owns the API too

The single most important decision in this codebase:

```
Browser ──▶ Caddy ──▶ Next (lf-web)
                         ├─ /api/auth/*          handled here (Better Auth)
                         ├─ /api/admin/analytics handled here
                         ├─ /api/lf-health       handled here
                         └─ /api/* (everything else)
                                    └─▶ Hono, in the same process
```

Next mounts the Hono app in-process via `app/api/[[...route]]/route.ts`.
There is **one origin**, so:

- one session cookie, first-party, `SameSite` never becomes a cross-site question
- no CORS configuration to get wrong
- **no `BETTER_AUTH_SECRET` to keep identical in two places**

That last one is not theoretical. When the API and web were on separate hosts,
the secret had to match byte-for-byte across both, and any drift produced
"logged in on the page but every API call 401s". One origin makes that class of
bug unrepresentable.

Caddy sends **all** traffic to Next with no path split. Splitting `/api/*` at the
proxy would 404 the three routes Next owns, and the sign-in page would then tell
users the backend is down.

### Route groups

```
apps/web/app/
├── (marketing)/   public — no auth
├── (auth)/        sign in, sign up
├── (dashboard)/   signed in — home, chat, jobs, models, billing, team…
├── api/           the catch-all above
└── v1/            OpenAI-compatible gateway
```

The parentheses are route groups: they organise files without affecting the URL.
`(dashboard)/home/page.tsx` serves `/home`.

### The three Next-owned API routes

| Route | Why Next, not Hono |
|---|---|
| `/api/auth/*` | Better Auth needs the same session context as the pages rendering the session |
| `/api/admin/analytics` | Reads server-side state the browser already has a session for |
| `/api/lf-health` | The sign-in page polls it before offering to sign in |

## 1.3 Backend — Hono 4, one image, three processes

`apps/api`

| | |
|---|---|
| HTTP framework | **Hono 4** on `@hono/node-server` |
| Language | TypeScript, built with **tsup** → `dist/` |
| Queue | **BullMQ 5** on **ioredis** |
| Validation | **Zod 4** |
| Logging | **Pino 10** (`pino-pretty` in dev) |
| Errors | **Sentry** (`@sentry/node`) |
| Email | **Nodemailer 10** |
| Billing | **Dodo Payments** (Stripe keys also supported) |
| Objects | **AWS S3 SDK** — pre-signed uploads |
| Tests | **Vitest 4**, **PGlite** (in-process Postgres), `ioredis-mock` |

### Hono, not Express or Fastify

Hono is small, typed end to end, and runs on every runtime. For a service whose
main job is streaming LLM tokens to a browser, the routing layer should not be
the heaviest thing in the process.

### One image, three processes

`apps/api/Dockerfile` builds once. The same artifact runs three ways:

| Process | Command | Job |
|---|---|---|
| API | `node apps/api/dist/index.js` | HTTP on `:8787` |
| Worker | `node dist/worker.js` | Consumes the BullMQ queue, runs agent steps |

Plus Redis. Three containers from one build — no chance of the API and worker
disagreeing about what version they are.

### The structure

```
apps/api/src/
├── index.ts        entry: build app, mount routes, listen
├── worker.ts       entry: consume BullMQ, dispatch by job name
├── routes/         HTTP only — 45 files, one folder per feature
├── services/       business logic — the part worth reading
│   ├── jobs/       orchestration, budgets, permissions, approvals
│   ├── business/   the pure SEO/site agents and blueprints
│   ├── agents/     tools, agent policy, artifacts
│   ├── chat/       provider router, streaming, key health
│   ├── budgets/    reservations and enforcement
│   └── keys/       BYOK vault
├── db/schema/      24 modules, 89 tables
├── jobs/           queue definitions and processors
├── middleware/     auth, rate limiting, error mapping
├── gateway/        OpenAI-compatible surface
└── config/env.ts   every environment variable, validated once
```

The rule: **`routes/` decides what is allowed to happen. `services/` decides what
happens.** A route that contains business logic is a route that will be
duplicated.

### Env validation happens once, at boot

`src/config/env.ts` parses every variable with Zod. A missing or malformed value
crashes at startup with a precise message, rather than surfacing as a 500 at
3am in production. The sign-in page catches `Invalid environment
configuration` and returns **503**, not 500 — a misconfiguration is not a bug.

## 1.4 Database — Postgres via Drizzle

| | |
|---|---|
| Database | **Postgres** on **Neon** (us-east-1, serverless) |
| Driver | **`pg`** 8 — a real pool, not a driver |
| ORM | **Drizzle 0.45** |
| Migrations | 33 hand-written `.sql` files |
| Vector | **pgvector** for memory embeddings |

### Why Drizzle and not Prisma

Prisma hides the SQL and generates a client. Drizzle keeps the SQL visible and
generates types. For a product whose selling point is *an auditable record of
what happened*, being able to read the query matters.

### Why Neon and not a local Postgres

The box is shared, 2 vCPUs, and already loaded. Neon also gives branching for
staging — a copy-on-write database per branch, which costs nothing when idle.

### 89 tables, 24 modules

| Module | Tables | What lives there |
|---|---|---|
| `tenancy` | 6 | `workspaces`, `workspace_members`, `invitations`, `subscriptions`, `billing_events`, `entitlements` |
| `jobs` | 7 | `jobs`, `job_agents`, `job_dependencies`, `job_blackboard`, `job_handoffs`, `job_transitions`, `job_approvals` |
| `agents` | 13 | `ai_agents`, `agent_steps`, `agent_permissions`, `agent_memories`, `agent_approvals`, `agent_templates` |
| `chat` | 3 | `ai_chat_sessions`, `ai_chat_messages`, `provider_key_health` |
| `cost` | 4 | `budgets`, `budget_scopes`, `usage_ledger`, `usage_rollups` |
| `gateway` | 6 | `api_keys`, `provider_keys`, `gateway_logs`, `audit_logs`, `rate_limit_policies`, `cache_entries` |
| `prompts` | 7 | `prompts`, `prompt_versions`, `prompt_variables`, `prompt_outputs`, `favorites` |
| `intelligence` | 7 | `prompt_analyses`, `routing_rules`, `model_pricing`, `model_performance`, `savings_insights` |
| `workspace` | 4 | `projects`, `folders`, `domains`, `activity_events` |
| `community` | 8 | `profiles`, `collections`, `follows`, `likes`, `comments`, `prompt_clones` |
| `auth` | 4 | `users`, `sessions`, `accounts`, `verification_tokens` |
| the rest | 19 | memory, runs, sync, learning, files, email, rescue, terminal, autosubmit, waitlist |

### Why `gen_random_uuid()` and `text` ids

Ids are text, generated in Postgres, not `serial` integers. An integer id leaks
how many rows you have and makes multi-tenant routing awkward; a uuid id is
opaque and can be generated anywhere.

### Migrations are hand-written. This is not ideal, and here is why.

`db:generate` is **broken on this repo**: the drizzle snapshot chain skips
0021–0031, so it emits a migration containing `CREATE TABLE` for the entire
schema. Running it against a live database fails immediately.

So migrations are written by hand — forward-only, idempotent where it matters,
and applied manually. Each file adds its entry to
`apps/api/drizzle/meta/_journal.json`.

This is a real debt and should be fixed properly. Until then, do not run
`db:generate`.

## 1.5 Redis — queue, budgets, cache

| | |
|---|---|
| Server | **Redis 7** (alpine container on the VPS) |
| Client | **ioredis 5** |
| Queue | **BullMQ 5** — one queue named `layerflow`, keys prefixed `bull:` |
| Flags | `--appendonly yes --maxmemory 256mb --maxmemory-policy noeviction` |

Three settings, each load-bearing:

- **`appendonly yes`** — the queue survives a restart. Without it every reboot
  drops pending agent runs and in-flight budget reservations.
- **`noeviction`** — a full Redis errors loudly instead of silently discarding a
  job. Evicting a queued job is worse than failing the write.
- **256mb cap** — Redis must never be the reason the box runs out of memory.

**Why local and not Upstash:** queue state and budget reservations are worthless
one second after a restart, and a serverless Redis with eviction is the wrong
tool for a reservation that must hold. Everything LayerFlow keeps in Redis must
be reconstructible from Postgres, but reconstructible-on-demand is not the same
as durable.

## 1.6 Shared packages

```
packages/
├── contracts/       Zod schemas = the wire format, defined once
└── model-registry/  the model catalogue and its pricing
```

Internal dependencies are declared `workspace:*`, so pnpm links the local copy
and **never resolves one from the registry**. The difference between "you are
testing a published 0.0.1 that is three weeks stale" and "you are testing what
is in this repo".

`packages/contracts` is the reason a TypeScript type mismatch across the network
boundary is a build error rather than a production incident.

## 1.7 The Go CLI

`terminal/` — the `lf` binary.

| | |
|---|---|
| Language | **Go 1.25** |
| CLI framework | **Cobra** |
| TUI | **Bubble Tea** + **Lip Gloss** + **Glamour** (markdown) |
| Local DB | **SQLite** (`modernc.org/sqlite` — pure Go, no cgo) |
| Migrations | **golang-migrate** |
| Secrets | **go-keyring** (OS keychain) |
| Files it watches | **fsnotify** |

**Why Go and not TypeScript:** `lf` is installed by a non-developer with one
line. It has to be a single binary that starts instantly and does not need a
Node runtime on their machine.

`modernc.org/sqlite` rather than `mattn/go-sqlite3` specifically because it is
pure Go — no cgo means no C toolchain in the build.

`terminal/` sits outside `apps/` on purpose: putting Go under `apps/` would
imply pnpm workspace membership it does not have, and every editor, test runner
and CI matrix would then treat it as a Node package with a missing
`package.json`.

## 1.8 Testing and CI

| | |
|---|---|
| Runner | **Vitest** 3 (web) / 4 (API) |
| DB in tests | **PGlite** with pgvector — a real Postgres in the process |
| Redis in tests | **ioredis-mock** |
| e2e | **Playwright** (chromium only) |
| CI | GitHub Actions, `.github/workflows/ci.yml` |

PGlite matters: tests run against **real Postgres semantics** — real
transactions, real constraints, real SQL — without a container or a network hop.
An in-memory fake would not have caught the budget-reservation race.

```
pnpm lint          pnpm typecheck
pnpm test:api      pnpm test
```

CI runs Node 22 and Go in parallel jobs, and runs `go test -race` for the CLI.

## 1.9 The complete picture

```
Browser
  │
  ▼
Caddy ─── TLS, one route per host
  │
  ▼
Next.js 16 / React 19 / Tailwind 4        ← owns /api/auth, analytics, health
  │  proxies everything else in-process
  ▼
Hono 4 / TypeScript / tsup
  │
  ├──▶ Postgres 15 + pgvector  (Neon, us-east-1)   89 tables
  ├──▶ Redis 7  (local container)                   queue, budgets, cache
  └──▶ Model providers (OpenAI, Anthropic, Gemini, Groq, …)

BullMQ worker ── consumes the same queue ──▶ runs agent steps

Go 1.25 `lf` CLI ── SQLite locally, talks to the same API
```

---

# Part 2 — Deploying

## 2.1 Where it runs

One VPS. `rohit@72.60.99.68`, Ubuntu 24.04, **2 shared vCPUs**, 7.8 GB RAM.

The box is **shared** with other people's applications. That is not a detail —
it changes how you deploy:

- Never `docker system prune -a`.
- Never touch a container without an `lf-` prefix.
- Never build images here (see §2.4).
- Host port 3000 belongs to someone else.

| Container | Image | Port | CPU | Memory |
|---|---|---|---|---|
| `lf-web` | `layerflow/web:latest` | `127.0.0.1:3200` | 1.0 | 768 MB |
| `lf-api` | `layerflow/api:latest` | `127.0.0.1:3100` | 1.0 | 512 MB |
| `lf-worker` | `layerflow/worker:latest` | none | 0.5 | 384 MB |
| `lf-redis` | `redis:7-alpine` | none | — | 384 MB |

Both app ports bind **loopback only**. If the proxy config is ever wrong, the
failure is "the site is down" — never "the site is up but unprotected". Fail
closed.

Memory limits total ~2 GB of 7.8 GB. The rest belongs to other apps.

## 2.2 Two environment overrides that are not optional

`compose.vps.yml` sets these on `lf-web`, and they override the shared `.env`:

```yaml
environment:
  PORT: "3000"
  HOSTNAME: "0.0.0.0"
```

**`PORT`.** The shared `.env` sets `PORT=8787` for the API. A Next standalone
server that inherits it listens on 8787 instead of 3000 — so the container
starts, reports healthy, and Caddy gets connection-refused on the port it is
proxying. Healthy and broken at the same time.

**`HOSTNAME`.** Next's standalone server binds to `$HOSTNAME`, and Docker sets
that to the container ID. It then listens on one interface only, so a loopback
healthcheck fails and the container reports unhealthy while serving traffic
perfectly.

`environment` overrides `env_file`. That ordering is load-bearing — remove it and
the site goes down in a way that looks like a network fault.

## 2.3 Deploying by hand

```bash
pnpm deploy:vps                  # everything
pnpm deploy:vps -- --web-only    # just the frontend
pnpm deploy:vps -- --api-only    # just the API and worker
pnpm deploy:vps -- --migrate     # run migrations first, then deploy
```

The script, in order:

1. **Preflight** — pnpm, docker, clean git tree, passwordless SSH. Cheap checks
   that turn a confusing failure in ten minutes into an obvious one now.
2. **Build** both Dockerfiles locally.
3. **Ship** — `docker save | gzip | ssh | gunzip | docker load`. No registry
   credentials needed, so no "works locally, 404 from the registry".
4. **Migrate**, only with `--migrate`.
5. **Restart** with `docker compose -f docker-compose.vps.yml up -d`.
6. **Verify** — hits `/health` on 3100 and `/` on 3200 and **exits non-zero if
   either fails**, printing container logs.

Step 6 matters most. A deploy script that prints "done" and leaves a crashed
container is worse than no deploy script.

`HOST` defaults to the SSH alias `lf-vps`. Override with `LF_VPS_HOST`,
`LF_VPS_DIR`, `LF_REGISTRY`.

## 2.4 CI builds; it does not deploy

`.github/workflows/docker.yml` builds all three images on every push to `main`
and pushes them to `ghcr.io/rohit94r/`:

```
ghcr.io/rohit94r/layerflow-api    API + worker
ghcr.io/rohit94r/layerflow-web    Next.js frontend
ghcr.io/rohit94r/layerflow-lf     the Go CLI
```

**There is no auto-deploy workflow.** Push, wait for green, then run
`pnpm deploy:vps`.

Wiring one up needs three repository secrets — `VPS_HOST`, `VPS_USER`,
`VPS_SSH_KEY` — and a dedicated **deploy key**, not a personal one:

```bash
ssh-keygen -t ed25519 -C "github-deploy-vps" -f ~/.ssh/lf_deploy -N ""
ssh-copy-id -i ~/.ssh/lf_deploy.pub lf-vps
# paste the PRIVATE key into VPS_SSH_KEY
```

### Why the VPS never builds

This was tried. A Next.js production build saturated the shared box — load
average **21** on 2 vCPUs — and froze it for minutes. Other people's services
went down with it.

The VPS now only ever pulls a finished image, which costs seconds. This is the
reason `docker.yml` exists at all.

## 2.5 Migrations

**Migrations do not run as part of a deploy.** Deliberately:

```bash
ssh lf-vps
cd ~/apps/layerflow
pnpm --filter @layerflow/api db:migrate
```

A migration inside a deploy can take the site down at the worst moment and
leaves no clean rollback point. Run it, confirm, then deploy the code that
needs it.

**This has already cost real downtime.** Migrations 0023–0032 sat unapplied for
weeks because the step was manual and got forgotten. Every authenticated request
returned 500. Nothing in the code noticed; only a human did.

Fly.io used to solve this with `release_command` — migrations run on a throwaway
machine *before* new machines go live, and a failed migration **aborts the
deploy**. We do not have that safety net. The fix is one step in a workflow:

```yaml
- name: Apply migrations
  run: pnpm --filter @layerflow/api db:migrate
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
```

It has not been added. Until it is, run migrations by hand.

## 2.6 Verifying a deploy

```bash
pnpm check:vps
```

This checks what `docker ps` cannot. A container can read `Up` for a week while
the process inside it serves 500s — which is exactly what happened to the worker,
whose healthcheck probes a port it never listens on.

```bash
pnpm check:vps -- --local    # check the containers from inside the box
```

What it verifies:

- API `/health` on `127.0.0.1:3100` reports `status: ok`
- Web `/` on `127.0.0.1:3200` returns 2xx/3xx
- all four `lf-*` containers are running
- **worker logs contain no error / fatal / ECONNREFUSED**
- Redis answers `PONG`
- public endpoints respond from the outside

From anywhere:

```bash
curl -s https://layerflow.dev/api/lf-health     # {"ok":true,...}
curl -sI https://layerflow.dev | head -1         # HTTP/2 200
```

**A container being `Up` proves nothing about the worker.** It has no healthcheck
on purpose, so it will show `Up` forever even if the consumer died:

```bash
docker logs --tail 50 lf-worker
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

## 2.7 Proving the product works, not just the ports

Port checks miss everything that matters. This is the real verification:

```bash
cd apps/api && npx tsx scripts/smoke-product.ts
```

Signs up through the real auth endpoint, then **uses the product**: creates a
chat, creates a job, reads the timeline, composes a blueprint, runs a real SEO
audit against example.com, and confirms a second user cannot read the first
user's job. 13 checks.

Against local:

```bash
SMOKE_BASE=http://localhost:3200 npx tsx scripts/smoke-product.ts
```

Run it after **every** deploy. It found the unapplied-migrations bug that port
checks reported as healthy.

## 2.8 Rollback

```bash
ssh lf-vps
cd ~/apps/layerflow
docker compose -f docker-compose.vps.yml up -d   # previous images, if still local
```

There is no automated rollback and no image tag per release — `latest` is
overwritten. If you deploy often, pin release tags; that is worth doing.

**Database rollbacks are forward-only.** There is no `down` migration. If a
migration is wrong, write a new one that corrects it.

## 2.9 When something breaks

```bash
ssh lf-vps
docker ps --filter name=lf-                        # what is running
docker stats --no-stream                           # memory
docker logs --tail 100 lf-api
docker logs --tail 100 lf-worker
docker logs --tail 100 lf-web
docker compose -f docker-compose.vps.yml restart lf-api
```

| Symptom | Most likely cause |
|---|---|
| Site loads, every API call 401s | `BETTER_AUTH_URL` ≠ `WEB_URL`, or the secret differs between containers |
| Every request 500s | Migrations not applied. Run `db:migrate` |
| Web healthy, Caddy gets connection refused | The `PORT` override is missing from `compose.vps.yml` |
| Web reports unhealthy but serves fine | The `HOSTNAME` override is missing |
| Worker silent, jobs never run | Check `docker logs lf-worker`; its healthcheck is disabled so `Up` lies |
| 502s under load | Memory. `docker stats` before anything else |
| Site fine, `/api/auth/*` 404s | Caddy is splitting `/api/*` instead of sending everything to Next |

## 2.10 What will bite you

**Memory.** ~2 GB of limits on a shared 7.8 GB box. If the API returns 502s
under load, check `docker stats` first.

**Redis eviction is off** (`noeviction`). Correct: silently dropping a queued job
is worse than failing a write. A full Redis errors loudly.

**Ports 3200 and 3100 are LayerFlow's. 3000 is not.** Do not "tidy" these
numbers without checking what is listening.

**Caddy runs on the admin API.** `rohit` has no sudo and `/etc/caddy/Caddyfile`
is root-owned, so the route is applied via `127.0.0.1:2019`. **Admin API changes
are runtime-only and vanish on restart.** That is why `infra/install-caddy-cron.sh`
exists — a cron job that re-applies the route every 5 minutes. Delete the cron
the moment someone with root appends `infra/Caddyfile.layerflow` to the Caddyfile.

**Migrations are forward-only.** No `down`. Correct a mistake with a new
migration.

**`db:generate` is broken.** The snapshot chain skips 0021–0031. Write SQL by
hand. Running the generator emits `CREATE TABLE` for the whole schema and fails
against a live database.

## 2.11 Current gaps in the deploy path

Stated plainly rather than buried:

| Gap | Effect | Fix |
|---|---|---|
| No auto-deploy | A green build does not ship. Someone must run `pnpm deploy:vps` | Add `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` and a workflow step |
| Migrations manual | Already caused a full outage. 0023–0032 sat unapplied for weeks | One workflow step, run before the deploy |
| `www.layerflow.dev` points at Vercel | The `www` host does not reach this box | Add `A → 72.60.99.68` at Spaceship |
| Caddy route not in the Caddyfile | A Caddy restart silently drops the route until cron re-applies it | Root appends `infra/Caddyfile.layerflow` |
| No release tags | No clean rollback point | Tag images with the commit SHA |
| Single worker, single box | A restart drops in-flight jobs; BullMQ retries from that step | Accept it, or run two workers |

---

## Related

| | |
|---|---|
| [`infra/README.md`](../infra/README.md) | Box access, DNS, secrets, Caddy route — the runbook |
| [`docs/STATUS.md`](STATUS.md) | What is built, verified, and still broken |
| [`docs/learning/stack.md`](learning/stack.md) | The same stack, taught as a 4-chapter course |
| [`docs/SECURITY.md`](SECURITY.md) | Auth, key encryption, SSRF, tenant isolation |
| [`../ARCHITECTURE.md`](../ARCHITECTURE.md) | Where everything lives in the repo |
