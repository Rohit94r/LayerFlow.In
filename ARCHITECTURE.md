# Architecture

Written for someone joining the project without reading all of it. If you are
new, read this first, then the folder you were given.

> **What LayerFlow is, in one line:** a guardrail layer between you and AI
> models. It holds your keys, caps what each project can spend, and records
> everything that happened. See [`README.md`](./README.md) for the product.

---

## 0. The runtime, drawn

[`.archify/architecture-layerflow-runtime-20261012-194000/layerflow-runtime.html`](./.archify/architecture-layerflow-runtime-20261012-194000/layerflow-runtime.html)
— interactive. Caddy, Next, Hono, the worker, Redis and Neon, with the trust
boundaries marked. Open it in a browser; the text below is the same thing in
prose.

---

## 1. The four processes

Everything runs as Docker containers on one box. Two of them are the same
image.

```
                      ┌──────────────────── VPS ────────────────────┐
   browser  ──HTTPS──► │  Caddy  :443   reverse proxy + TLS          │
                      │      │                                         │
                      │      ▼                                         │
                      │  lf-web        Next.js   :3200  ◄── the UI    │
                      │      │                                         │
                      │      │  /api/*  (in-process)                  │
                      │      ▼                                         │
                      │  lf-api        Hono      :3100  ◄── HTTP API  │
                      │  lf-worker     BullMQ           ◄── queue      │
                      │  lf-redis      Redis                       │
                      └──────┬─────────────────────────────┬───────────┘
                             │                             │
                      Neon (Postgres)              outbound model calls
```

**The one thing to understand first:** `layerflow.dev` is a *single origin*.
The browser only ever talks to `lf-web`. Next.js serves the pages **and** the
few API routes it owns, and forwards everything else under `/api/*` to the
same Hono app that `lf-api` runs.

That is why there is no Caddy rule splitting `/api/*` — if you add one, you
break Better Auth, the admin route and the health probe. `api.layerflow.dev`
exists as a separate host that bypasses Next entirely; it is for debugging,
not what the browser uses.

`lf-api` and `lf-worker` are **the same image**. The compose file picks the
process; nothing differs between them except `dist/index.js` vs
`dist/worker.js`.

---

## 2. Repository layout

```
layerflow/
├── apps/
│   ├── api/            Hono HTTP API + BullMQ worker       (TypeScript)
│   └── web/            Next.js frontend                     (TypeScript/React)
├── packages/
│   ├── contracts/      Zod schemas — the wire format, defined once
│   └── model-registry/ Model catalogue and pricing
├── terminal/           `lf` — the CLI                       (Go)
├── infra/              Compose, Caddy, deploy runbook
├── scripts/            clean · deploy · health checks
└── docs/               Phase reports and decisions
```

`terminal/` is deliberately **not** in `apps/`. It is Go; putting it there
would make every tool treat it as a Node package with a mysteriously missing
`package.json`.

---

## 3. `apps/api` — the inside

```
src/
├── index.ts        HTTP entrypoint        → lf-api
├── worker.ts       Queue entrypoint       → lf-worker
├── app.ts          Builds the Hono app. Routes registered here.
│
├── routes/         HTTP surface. Thin: validate, call a service, respond.
│   └── <domain>/   One folder per domain.
│
├── services/       Business logic. THE PART WORTH READING.
│   └── <domain>/   Owns its queries and rules. Never imported by routes/.
│
├── db/
│   ├── schema/     Drizzle table definitions, one file per domain
│   └── client.ts   The pool. Import this, never construct your own.
│
├── jobs/
│   ├── queues.ts   Queue names and helpers
│   └── processors/ One file per background job
│
├── middleware/     Auth, rate limiting, error shaping
└── config/         Env parsing and validation (fails fast on boot)
```

**The rule that makes this navigable:** `routes/` never contains business
logic and `services/` never touches HTTP. A route validates and delegates; a
service decides. If you find yourself writing a database query inside a route,
it belongs in a service.

### Adding a feature

1. Table → `db/schema/<domain>.ts`, then a migration (see §5).
2. Logic → `services/<domain>/`. One file per concern, named for what it does.
3. Endpoint → `routes/<domain>/<name>.ts`, registered in `routes/index.ts`.
4. Test → `test/<domain>.test.ts` for integration, `*.test.ts` beside the
   module for unit tests.

---

## 4. The invariants — read before changing anything

These are enforced in code and covered by tests. The tests that fail when you
break one are telling you something real, not being fussy.

### Rule 1 — agents may only narrow permissions

A child agent cannot widen what its parent holds. Enforced at the moment a
tool is *called*, not when permissions were assigned.
→ `services/jobs/permissions.ts`, `services/jobs/orchestrator.ts`

`[]` and `null` mean opposite things here and the distinction is load-bearing:

| Value | Meaning |
|---|---|
| `null` | Unrestricted — a parentless root that delegates freely |
| `[]` | Restricted — this step may use no tools |

Getting these backwards is a privilege escalation, not a style issue.

### Rule 2 — one budget per job

Steps reserve from a shared pool *before* running. A step that would exceed
it is refused before it bills. → `services/jobs/jobs.ts` (`reserveJobBudget`)

### Rule 3 — customer-visible output needs a human

A gated step holds no permission that could publish. Approval is a missing
permission, not a prompt asking nicely.
→ `services/business/blueprints.ts`, `services/jobs/approvals.ts`

### The numbers are measured, not generated

The SEO report may only contain figures read off a real page. The model
describes what `services/business/` measured; it does not produce the numbers.
→ `services/business/html-extract.ts` (pure), `seo-audit.ts` (pure),
`site-compare.ts` (pure)

---

## 5. Database

Drizzle over Postgres, with `pgvector`.

**Migrations are hand-written SQL** in `apps/api/drizzle/`, with the entry
added to `meta/_journal.json`. `db:generate` is broken on this schema — the
snapshot chain skips 0021–0031, so it emits `CREATE TABLE` for the entire
database. See the warning in `README.md`.

Apply them deliberately, never as part of a deploy:

```bash
pnpm --filter @layerflow/api db:migrate
```

> **This has bitten us once already.** Migrations 0023–0032 sat unapplied on
> production while the code that used them was live, and every chat and job
> request 500'd on `relation "jobs" does not exist`. After deploying code,
> check the migrations are applied. `apps/api/scripts/verify-prod.ts` exists
> because curl was not enough.

---

## 6. Testing

| Kind | Where | How to run |
|---|---|---|
| Integration | `apps/api/src/test/` | `pnpm test:api` — needs Postgres + Redis |
| Unit | beside the module | same |
| Production | `apps/api/scripts/verify-prod.ts` | signs up for real, hits real endpoints |
| Go | `terminal/**/*_test.go` | `cd terminal && go test ./...` |
| e2e | `apps/web/e2e/` | `pnpm test:e2e` |

`verify-prod.ts` is the one to run after any deploy. It signs up through the
real Better Auth endpoint and exercises the API with a real session, which is
the only way to catch an auth-cookie or migration fault. An unauthenticated
`curl` returning 401 tells you almost nothing.

---

## 7. Conventions

**Comments explain why, not what.** The code says what it does. A comment
earns its place by recording a decision, a constraint, or a failure that
already happened once.

**Services return DTOs, rows, or throw `AppError`.** Never a bare HTTP
response from a service — routes own the HTTP.

**No new dependencies without a reason in the PR.** This tree is already large;
the bundle size and the audit surface both matter.

**Config is validated at boot.** `config/env.ts` throws on a missing required
variable, so a misconfigured deploy fails immediately rather than at the first
user request.

---

## 8. Where things are

| Task | File |
|---|---|
| Add an API endpoint | `apps/api/src/routes/<domain>/` |
| Change agent permissions | `apps/api/src/services/jobs/permissions.ts` |
| Add an agent tool | `apps/api/src/services/agents/tools.ts` |
| Change pricing | `packages/contracts/src/plans.ts` — one source |
| Change the wire format | `packages/contracts/src/` — schemas both sides validate against |
| Add a pipeline | `apps/api/src/services/business/blueprints.ts` |
| Change a table | `apps/api/src/db/schema/` then a migration |
| Deploy | `infra/README.md` |