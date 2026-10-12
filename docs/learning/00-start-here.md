# Start here

**Read this when:** you have never seen this codebase, or you want to know what
LayerFlow actually is before touching anything.

---

## What LayerFlow is

**A guardrail layer between you and AI models.**

You bring your own API keys. LayerFlow sits in front of every model call and
enforces three things:

1. **Permission** — an agent may only do what its parent was given.
2. **Budget** — a hard ceiling per job, reserved *before* work starts.
3. **Proof** — a record of every call, what it cost, and who approved it.

That is the product. Everything else is the surface around it.

### Why that matters

Without a layer like this, an agent that gets a prompt injection can read your
files, spend your money, and post to production — and you find out from the
invoice. LayerFlow makes each of those a hard failure at the gateway rather
than a consequence.

---

## The one request path

```
Browser
  → Caddy (TLS)
  → Next.js      owns /api/auth, admin analytics, health
  → Hono API     in the same process
  → Postgres | Redis | Model providers
```

Plus a **BullMQ worker** consuming the same Redis queue, running agent steps in
the background.

Plus a **Go CLI** (`lf`) that talks to the same API and keeps its own SQLite
database locally.

### The decision that shapes everything

**Next.js serves the API too.** There is no separate backend host.

```
apps/web/app/api/[[...route]]/route.ts
```

That catch-all hands every `/api/*` request to the Hono app **inside the same
Node process**. Three routes are exceptions and stay in Next:

| Route | Why it stays |
|---|---|
| `/api/auth/*` | Better Auth needs the same session context as the pages rendering the session |
| `/api/admin/analytics` | Server-side state the browser already has a session for |
| `/api/lf-health` | The sign-in page polls it before offering sign-in |

Before this, the API and web were on different hosts. That meant
`BETTER_AUTH_SECRET` had to be byte-identical in two places, and any drift
produced *"logged in on the page but every API call 401s"*. It also made cookies
a cross-site question and required CORS.

One origin makes that entire class of bug unrepresentable. **Do not split
`/api/*` back out at the proxy.**

---

## The three invariants

Enforced in code, covered by tests. If you change one, the failing tests are
telling you something real.

### 1. Agents may only ever narrow permissions

`services/jobs/permissions.ts`. A child cannot gain a permission its parent
lacks — not by prompting, not by context injection, not by tool misuse.

```ts
export function isNarrowed(child: Permission[], parent: Permission[] | null): boolean {
  if (parent === null) return true;              // null parent = unrestricted root
  const parentSet = new Set(parent);
  return child.every((p) => parentSet.has(p));
}
```

Widening is a thrown error, not a warning.

### 2. One budget per job

Steps reserve from a shared pool **before** running. A step that would exceed
the ceiling is refused *before* it bills, not after.

The check and the increment are one atomic Lua script — see
[Chapter 4](04-data/05-redis.md).

### 3. Customer-visible output needs a human

A step holding approval carries no permission that could publish. The block is
enforced by the permission ceiling — not by asking a model nicely.

---

## The languages, and why each one

| Language | Where | Why |
|---|---|---|
| **TypeScript** | `apps/`, `packages/` | One type system across the browser and the server. A Zod schema in `packages/contracts` is the same type on both sides of the wire. |
| **Go** | `terminal/` | The CLI is installed by a non-developer with one line. It has to be a single static binary that starts instantly, with no runtime on their machine. |
| **SQL** | `apps/api/drizzle/*.sql` | The schema is readable SQL, not an ORM's invention. |
| **Bash / Python** | `scripts/`, `infra/` | Deploy and routing glue. Short, single-purpose, run by a human under pressure. |

There is no fifth language. A config file is not a language.

---

## Repository layout

```
LayerFlow/
├── apps/
│   ├── web/                    Next.js — the browser product
│   │   ├── app/                Routes. (dashboard) = signed in, (marketing) = public
│   │   ├── components/         UI, grouped by feature
│   │   └── lib/                Client helpers, API services, hooks
│   │
│   └── api/                    Hono API + BullMQ worker, one image
│       ├── drizzle/            33 hand-written SQL migrations
│       └── src/
│           ├── index.ts        entry: build app, mount routes, listen
│           ├── worker.ts       entry: consume the queue
│           ├── routes/         HTTP only — 45 files
│           ├── services/       business logic — the part worth reading
│           │   ├── jobs/       orchestration, budgets, permissions, approvals
│           │   ├── business/   the pure SEO/site agents and blueprints
│           │   ├── agents/     tools, agent policy, artifacts
│           │   ├── chat/       provider router, streaming, key health
│           │   ├── budgets/    reservations and enforcement
│           │   └── keys/       BYOK vault
│           ├── db/schema/      24 modules, 89 tables
│           ├── jobs/           queue definitions and processors
│           └── middleware/     auth, rate limiting, errors
│
├── packages/
│   ├── contracts/              Zod schemas = the wire format, defined once
│   └── model-registry/         model catalogue and pricing
│
├── terminal/                   `lf` — the Go CLI. Separate from pnpm on purpose
├── infra/                      compose, Caddy, the runbook
├── scripts/                    deploy, health checks
└── docs/                       STATUS, DEPLOYMENT, SECURITY, learning/
```

### Why `terminal/` is not in `apps/`

It is Go, not JavaScript. Putting it under `apps/` would imply pnpm workspace
membership it does not have, and every editor, test runner and CI matrix would
then treat it as a Node package with a missing `package.json`.

---

## Commands

Everything is **pnpm**. `npm run --workspace` does not work in this repo —
npm cannot read `pnpm-workspace.yaml`.

```bash
pnpm install          # always pnpm
pnpm dev              # web + api + worker together

pnpm typecheck        # all 4 workspace projects
pnpm lint
pnpm test:api         # 374 tests — needs Postgres + Redis
pnpm test             # 11 web unit tests
pnpm test:e2e
pnpm clean

pnpm --filter @layerflow/api test
pnpm --filter @layerflow/web build
cd terminal && go build ./... && go test ./...

pnpm deploy:vps       # ship to the server
pnpm check:vps        # is it actually up?
```

> **Order matters.** It is `pnpm --filter <pkg> <command>`. The reverse form
> re-enters the root script and recurses until the process limit.

---

## Where things are

| Question | File |
|---|---|
| What an agent may do | `apps/api/src/services/jobs/permissions.ts` |
| How a budget is reserved | `apps/api/src/services/budgets/` |
| Human approval | `apps/api/src/services/jobs/approvals.ts` |
| Blueprints | `apps/api/src/services/business/blueprints.ts` |
| Auth and tenancy | `apps/api/src/middleware/auth.ts` |
| Every environment variable | `apps/api/src/config/env.ts` |
| Next → Hono bridge | `apps/web/app/api/[[...route]]/route.ts` |
| Tables | `apps/api/src/db/schema/` |
| Worker entry | `apps/api/src/worker.ts` |
| Containers | `infra/compose.vps.yml` |
| Deploy script | `scripts/deploy-vps.sh` |
| Health check | `scripts/check-vps.sh` |
| Product smoke test | `apps/api/scripts/smoke-product.ts` |

---

## A suggested reading path

**If you know TypeScript already** — you said you do — skip
[Chapter 1](01-typescript/README.md) and go to
[Chapter 2](02-frontend/README.md). Come back to Chapter 1 when something in
Zod inference or the permission types is confusing.

**If you want to be dangerous in this repo** — read these four, in order:

1. [Chapter 1.3](01-typescript/03-narrowing-and-guards.md) — narrowing, because
   the permission code depends on it
2. [Chapter 3.6](03-backend/06-auth-and-tenancy.md) — tenancy, because a missed
   filter is a data leak
3. [Chapter 4.4](04-data/04-migrations.md) — migrations, because `db:generate`
   is broken here
4. [Chapter 5.6](05-infrastructure/06-deployment.md) — deployment, because the
   box is shared

**If you are reviewing the whole thing** — read every chapter README in order,
then the file that matches your task.

---

## The five things to remember

1. **One origin.** Next serves the API in-process. Never split `/api/*` back out.
2. **A child agent may only narrow permissions.** `null` is unrestricted; `[]` is
   nothing at all.
3. **Budgets reserve before they spend**, atomically, in a Lua script.
4. **Migrations are manual and forward-only.** `db:generate` is broken.
5. **CI builds; the server only pulls.** Building on the shared box froze it.

---

## Related

| | |
|---|---|
| [../STATUS.md](../STATUS.md) | What is built, verified, and still broken |
| [../DEPLOYMENT.md](../DEPLOYMENT.md) | The stack as an operations reference |
| [../../ARCHITECTURE.md](../../ARCHITECTURE.md) | The repo map |
| [../../infra/README.md](../../infra/README.md) | Box access, DNS, secrets |
