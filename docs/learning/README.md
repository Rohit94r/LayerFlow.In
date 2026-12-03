# LayerFlow — Learning Library

The stack behind LayerFlow, taught from absolute basics to the level where you
can change any part of it confidently. Written for reading, not skimming.

Every claim here was read out of this repository. Every file path exists, every
version matches `package.json`, every command was run. If a statement disagrees
with the code, the code is right and this file has a bug.

> **Written in October 2026, before V1.** The chapters describe the code and
> hosting of that time: the old shared 2-vCPU box (ports 3200/3100, a borrowed
> Caddy) and some leftover Vercel code paths. Production now runs on one
> Hostinger KVM 8 with `infra/compose.kvm8.yml`. For how it runs today, read
> [`../DEPLOYMENT.md`](../DEPLOYMENT.md) and
> [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md); the concepts here still apply.

---

## How to use this

**Do not read it front to back.** Pick the chapter for what you are doing.

| I want to… | Read |
|---|---|
| Understand what LayerFlow is | [00-start-here.md](00-start-here.md) |
| Write better TypeScript | [Chapter 1](01-typescript/README.md) |
| Build a page or component | [Chapter 2](02-frontend/README.md) |
| Add an endpoint or fix a bug in the API | [Chapter 3](03-backend/README.md) |
| Add a table, a query, or an index | [Chapter 4](04-data/README.md) |
| Deploy, or debug why deploy broke | [Chapter 5](05-infrastructure/README.md) |
| `gh`, `git`, and the tools worth installing | [github-learn.md](github-learn.md) |

Each chapter is self-contained. Each chapter's README has a **"Read this when"**
line at the top so you can tell in two seconds whether it is the right one.

---

## The whole system

```
Browser
  │
  ▼
Caddy  ── TLS termination, one route per host
  │
  ▼
Next.js 16 / React 19 / Tailwind 4
  │      owns /api/auth, /api/admin/analytics, /api/lf-health
  │      proxies every other /api/* to Hono, in the same process
  ▼
Hono 4 / TypeScript
  │
  ├──▶ Postgres 15 + pgvector  (Neon, us-east-1)     89 tables
  ├──▶ Redis 7  (local container)                     queue, budgets, cache
  └──▶ Model providers (OpenAI, Anthropic, Gemini, …)

BullMQ worker  ── consumes the same Redis queue ──▶ runs agent steps

Go 1.25 `lf` CLI  ── SQLite locally, talks to the same API
```

## The stack in one table

| Layer | Technology | Why this one |
|---|---|---|
| **Language** | TypeScript 5.7 | One type system across client and server |
| | Go 1.25 | The CLI ships as a static binary that starts instantly |
| **Frontend** | Next.js 16 | App Router, SSR, and it can host the API in-process |
| | React 19 | Server Components, concurrent rendering |
| | Tailwind CSS 4 | No CSS files; design tokens make dark mode automatic |
| | Framer Motion 11 | Animation without a physics engine |
| | Geist | The product's typeface |
| **Backend** | Hono 4 | Small, typed, built on Web standard `Request`/`Response` |
| | tsup | esbuild-based bundling to `dist/` |
| | BullMQ 5 + ioredis 5 | Retries, scheduling, delayed jobs |
| | Zod 4 | Validation that infers the type — one definition, not two |
| | Pino 10 | Structured JSON logs |
| | Sentry | Error tracking and traces |
| **Data** | Postgres + Neon | Branching per Git branch; pooled; serverless |
| | Drizzle 0.45 | SQL you can read, types you can trust |
| | pgvector | Embeddings with an HNSW index |
| | Redis 7 | Durable queue, atomic budget counters |
| **Infra** | Docker | Four containers from two builds |
| | Caddy | TLS certificates obtained and renewed automatically |
| | GitHub Actions | Builds images to GHCR |
| **Tooling** | pnpm 10.32 | Workspaces; npm cannot read this config |
| | Vitest | Fast, ESM-native, same runner for web and API |
| | PGlite | A real Postgres inside the test process |
| | Playwright | Browser end-to-end tests |
| | Go CLI: Cobra, Bubble Tea, Lip Gloss, SQLite, go-keyring | Commands, TUI, local storage, OS keychain |

---

## Chapters

| Chapter | Files |
|---|---|
| **Start here** | [00-start-here.md](00-start-here.md) |
| **1. TypeScript** | [README](01-typescript/README.md) · [types](01-typescript/01-types-and-inference.md) · [generics](01-typescript/02-generics.md) · [narrowing](01-typescript/03-narrowing-and-guards.md) · [utility-types](01-typescript/04-utility-types.md) · [advanced](01-typescript/05-advanced-patterns.md) · [errors](01-typescript/06-error-handling.md) · [async](01-typescript/07-async-and-promises.md) |
| **2. Frontend** | [README](02-frontend/README.md) · [react](02-frontend/01-react.md) · [nextjs](02-frontend/02-nextjs-app-router.md) · [rendering](02-frontend/03-rendering-and-data.md) · [styling](02-frontend/04-tailwind-and-design-system.md) · [forms](02-frontend/05-forms-and-validation.md) · [state](02-frontend/06-state-and-performance.md) |
| **3. Backend** | [README](03-backend/README.md) · [node](03-backend/01-node-and-http.md) · [hono](03-backend/02-hono.md) · [api-design](03-backend/03-api-design.md) · [streaming](03-backend/04-streaming-and-sse.md) · [jobs](03-backend/05-background-jobs.md) · [auth](03-backend/06-auth-and-tenancy.md) · [security](03-backend/07-security.md) |
| **4. Data** | [README](04-data/README.md) · [sql](04-data/01-sql-fundamentals.md) · [postgres](04-data/02-postgres.md) · [drizzle](04-data/03-drizzle-orm.md) · [migrations](04-data/04-migrations.md) · [redis](04-data/05-redis.md) · [vectors](04-data/06-vectors-and-search.md) |
| **5. Infrastructure** | [README](05-infrastructure/README.md) · [linux](05-infrastructure/01-linux-and-processes.md) · [docker](05-infrastructure/02-docker.md) · [compose](05-infrastructure/03-docker-compose.md) · [proxy-tls](05-infrastructure/04-reverse-proxy-and-tls.md) · [ci-cd](05-infrastructure/05-ci-cd.md) · [06 deployment](05-infrastructure/06-deployment.md) · [go](05-infrastructure/07-go.md) · [observability](05-infrastructure/08-observability.md) |
| **2. Frontend** | [README](02-frontend/README.md) · [react](02-frontend/01-react.md) · [nextjs](02-frontend/02-nextjs-app-router.md) · [rendering](02-frontend/03-rendering-and-data.md) · [styling](02-frontend/04-tailwind-and-design-system.md) · [forms](02-frontend/05-forms-and-validation.md) · [state](02-frontend/06-state-and-performance.md) |
| **3. Backend** | [README](03-backend/README.md) · [node](03-backend/01-node-and-http.md) · [hono](03-backend/02-hono.md) · [api-design](03-backend/03-api-design.md) · [streaming](03-backend/04-streaming-and-sse.md) · [jobs](03-backend/05-background-jobs.md) · [auth](03-backend/06-auth-and-tenancy.md) · [security](03-backend/07-security.md) |
| **4. Data** | [README](04-data/README.md) · [sql](04-data/01-sql-fundamentals.md) · [postgres](04-data/02-postgres.md) · [drizzle](04-data/03-drizzle-orm.md) · [migrations](04-data/04-migrations.md) · [redis](04-data/05-redis.md) · [vectors](04-data/06-vectors-and-search.md) |
| **5. Infrastructure** | [README](05-infrastructure/README.md) · [linux](05-infrastructure/01-linux-and-processes.md) · [docker](05-infrastructure/02-docker.md) · [compose](05-infrastructure/03-docker-compose.md) · [nginx-caddy](05-infrastructure/04-reverse-proxy-and-tls.md) · [ci-cd](05-infrastructure/05-ci-cd.md) · [deploy](05-infrastructure/06-deployment.md) · [go](05-infrastructure/07-go.md) · [observability](05-infrastructure/08-observability.md) |

---

## Conventions in this folder

- **Verified, not asserted.** Every version, count, path and command was checked
  against this repository. If something could not be verified, it says so.
- **Explain why, not just what.** A command list with no reasoning is memorised
  and forgotten. Why you would reach for it is the part that sticks.
- **Show the real code.** Examples are from this repo, not invented.
- **Long is fine.** These are read once, carefully, then used as reference.
