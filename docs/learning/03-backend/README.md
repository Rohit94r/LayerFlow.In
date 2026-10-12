# Chapter 3 — The backend

**Read this when:** you are adding an endpoint, fixing a bug in the API, or you
want to understand why the server is shaped the way it is.

The API is **Hono on Node 22**, built with tsup, running as **one image with two
processes** — the HTTP server and the BullMQ worker.

| | |
|---|---|
| HTTP framework | **Hono 4.12** on `@hono/node-server` |
| Runtime | **Node 22** (`node:22-slim`) |
| Language | TypeScript → **tsup 8** → `dist/` |
| Queue | **BullMQ 5.80** + **ioredis 5.11** |
| Validation | **Zod 4.4** — schemas in `packages/contracts` |
| Logging | **Pino 10** (`pino-pretty` in dev) |
| Errors | **Sentry** (`@sentry/node`) |
| Email | **Nodemailer 10** |
| Billing | **Dodo Payments** (Stripe also supported) |
| Objects | **AWS S3** pre-signed uploads |
| Tests | **Vitest 4**, **PGlite**, `ioredis-mock` |

45 route files · 9 middleware · 50 test files · 374 tests.

---

## Files in this chapter

| File | Covers |
|---|---|
| [01 — Node and HTTP](01-node-and-http.md) | The event loop, modules, streams, env, graceful shutdown, tsx vs tsup |
| [02 — Hono](02-hono.md) | Routing, Context, middleware, errors, testing handlers |
| [03 — API design](03-api-design.md) | Resources, methods, status codes, envelopes, pagination, rate limits |
| [04 — Streaming and SSE](04-streaming-and-sse.md) | Chunked encoding, the SSE wire format, proxy buffering, abort chains |
| [05 — Background jobs](05-background-jobs.md) | BullMQ, producers/consumers, retries, scheduling, idempotency |
| [06 — Auth and tenancy](06-auth-and-tenancy.md) | Sessions, OAuth, API keys, workspaces, tenant isolation |
| [07 — Security](07-security.md) | Injection, the key vault, SSRF, headers, rate limits, error leakage |

---

## The decision that shapes this layer

**Next.js and the API are one process, not two services.**

```
Browser → Caddy → Next (lf-web)
                     ├─ /api/auth/*            Better Auth, stays here
                     ├─ /api/admin/analytics   stays here
                     ├─ /api/lf-health         stays here
                     └─ everything else → handleHonoRequest()
                                              └─ Hono, same Node process
```

So the Hono app is built **twice, from one module**:

- `apps/api/src/index.ts` — listens on `:8787` as a standalone container
- `apps/web/lib/server/hono-app.ts` — exposes `app.fetch()` to Next

There is no second deployment to keep in sync, and no `BETTER_AUTH_SECRET` that
has to match in two places.

**Do not split `/api/*` back out at the proxy.** Caddy sends everything to Next;
the three routes Next owns would 404 and the sign-in page would then tell users
the backend is down.

---

## The layering rule

```
routes/     HTTP only. Parse input, check auth, call a service, shape a response.
services/   Business logic. No knowledge of HTTP.
db/schema/  Tables.
jobs/       Queue definitions and processors.
middleware/ Cross-cutting: auth, rate limiting, errors.
```

**A route must not contain business logic.**

Why: the worker needs the same rules without an HTTP request. When they live in
a service, the API process and the worker call the same function. When they
live in a route, they get copied into a processor — and the copies drift.

---

## The middleware chain

`apps/api/src/app.ts` mounts these in order, and **order matters**:

| Middleware | File | Purpose |
|---|---|---|
| `requestId` | `middleware/request-id.ts` | Stamps every request; appears in every log line |
| `rateLimit` | `middleware/rate-limit.ts` | Backstop per user/IP |
| `admin` | `middleware/admin.ts` | Restricts to `ADMIN_EMAILS` |
| `planLimits` | `middleware/plan-limits.ts` | Entitlements from the subscription |
| `apiKeyAuth` | `middleware/api-key-auth.ts` | The `/v1/*` gateway path |
| `authRateLimit` | `middleware/auth-rate-limit.ts` | 20 req/min per IP on credential POSTs |
| `requireAuth` | `middleware/auth.ts` | session → `userId` → `workspaceId` |
| error handler | `app.onError(handleError)` | One place that maps everything to a status |

`requireAuth` does the load-bearing work: it resolves the session, finds the
user's workspace membership, **onboards a brand-new user** if they have none, and
puts both IDs on the context for every downstream handler.

---

## The three invariants, and where they live

| Rule | File |
|---|---|
| A child agent may only **narrow** permissions | `services/jobs/permissions.ts` |
| One budget per job, reserved **before** work runs | `services/budgets/` |
| Customer-visible output needs a **human** | `services/jobs/approvals.ts` |

Read [Chapter 1.3 — Narrowing](../01-typescript/03-narrowing-and-guards.md)
first if the permission model looks cryptic. It is written entirely in
discriminated-union terms, including the `null` vs `[]` distinction that once
meant a tool-less step was treated as *unrestricted*.

---

## Adding an endpoint

1. **Schema first** — a Zod schema in `packages/contracts`
2. **Service** — `apps/api/src/services/thing/thing.ts`
3. **Route** — `apps/api/src/routes/thing/thing.ts`
4. **Register** — add it to `apps/api/src/routes/index.ts`
5. **Test** — a `.test.ts` beside the service

Step 4 is the most commonly forgotten, and the usual reason for a 404 on an
endpoint that "definitely exists".

---

## Running it locally

```bash
docker compose up -d              # Postgres (pgvector/pgvector:pg16) + Redis
pnpm --filter @layerflow/api db:migrate
pnpm dev                          # web + api + worker together
```

Redis on `6379`; Postgres on `5432`. The API listens on `8787`.

`pnpm test:api` needs both running. It uses **PGlite** for the database — a real
Postgres compiled to WASM — so the SQL semantics are genuine, but Redis is
mocked with `ioredis-mock`.

---

## A summary to remember

| | |
|---|---|
| The API runs **in-process** inside Next | one secret, one origin, no CORS |
| `routes/` never holds business logic | the worker must be able to call it |
| `null` permissions ≠ `[]` permissions | one is root, one is nothing |
| Budgets reserve before they spend | atomically, in a Lua script |
| Every query scopes by `workspaceId` | a missed filter is a data leak |
| Migrations are manual | and not being applied once took the site down |

---

**Next:** [Chapter 4 — Data](../04-data/README.md) →
