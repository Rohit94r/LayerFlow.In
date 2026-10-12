# LayerFlow — the whole stack, start to finish

A course for reading the codebase you built. Four chapters: **frontend**,
**backend**, **database**, **infrastructure**. Each one explains what the piece
is, why it was chosen, and how to change it safely.

Read it in order the first time. After that, use it as a reference.

> Every file path, version and number in here was read out of the repo. If one
> disagrees with the code, the code is right and this file has a bug.

---

## How to use this

| If you want to… | Go to |
|---|---|
| Understand what the site does | [Chapter 0](#chapter-0--the-product-in-one-page) |
| Add a page or component | [Chapter 1](#chapter-1--the-frontend) |
| Add an API endpoint | [Chapter 2](#chapter-2--the-backend) |
| Add a table or a column | [Chapter 3](#chapter-3--the-database) |
| Deploy, or debug why deploy broke | [Chapter 4](#chapter-4--infrastructure-and-deployment) |
| Know the commands | [Chapter 5](#chapter-5--the-whole-system-on-one-page) |

---

# Chapter 0 — The product in one page

LayerFlow is a **guardrail layer between you and AI models**.

You bring your own API keys. LayerFlow sits in front of every model call and
enforces three things:

1. **Permission** — an agent may only do what its parent was given.
2. **Budget** — a hard ceiling per job, reserved *before* work starts.
3. **Proof** — a record of every call, what it cost, and who approved it.

That is the product. Everything else is the surface around it.

### The one request path

```
Browser
  → Caddy (TLS)
  → Next.js  ← owns /api/auth, admin analytics, health
  → Hono API (in the same process)
  → Postgres  |  Redis  |  Model providers
```

Plus a **BullMQ worker** consuming the same Redis queue, running agent steps in
the background.

And a **Go CLI** (`lf`) that talks to the same API and keeps its own SQLite
database locally.

### The three invariants

These are enforced in code and covered by tests. If you change one, the tests
that fail are telling you something real.

**1. Agents may only ever narrow permissions.**
`services/jobs/permissions.ts`. A child cannot gain a permission its parent
lacks — not by prompting, not by injection, not by tool misuse. Widening is a
hard error, not a warning.

**2. One budget per job.**
Steps reserve from a shared pool *before* running. A step that would exceed the
ceiling is refused before it bills, not after.

**3. Customer-visible output needs a human.**
A step holding approval carries no permission that could publish. The block is
enforced by the permission ceiling — not by asking a model nicely.

---

# Chapter 1 — The frontend

`apps/web`

## 1.1 What it is

| | |
|---|---|
| Framework | **Next.js 16** — App Router, Turbopack |
| UI | **React 19** |
| Styling | **Tailwind CSS 4** |
| Animation | **Framer Motion 11** |
| Fonts | **Geist** |
| Validation | **Zod 4** — shared with the API |
| Icons / avatars | **Hugeicons**, **DiceBear** |
| Auth | **Better Auth 1.6** |
| Tests | **Vitest 3** (unit), **Playwright** (e2e) |

## 1.2 The decision that shapes everything

**Next.js serves the API too.** There is no separate backend host.

```
apps/web/app/api/[[...route]]/route.ts
```

That catch-all hands every `/api/*` request to the Hono app **inside the same
Node process**. Three routes are exceptions and stay in Next:

| Route | Why it stays |
|---|---|
| `/api/auth/*` | Better Auth needs the same session context as the pages |
| `/api/admin/analytics` | Server-side state the browser already has a session for |
| `/api/lf-health` | The sign-in page polls it before offering sign-in |

### Why this matters more than it looks

Before this, the API and the web were on **different hosts**. That meant:

- `BETTER_AUTH_SECRET` had to be byte-identical in two places, and any drift
  produced *"logged in on the page but every API call 401s"*.
- CORS had to be configured correctly, and cookies became a cross-site question.
- `SameSite` stopped being a default and became a risk.

One origin makes that entire class of bug unrepresentable. **Do not split
`/api/*` back out at the proxy.**

## 1.3 Route groups

```
apps/web/app/
├── (marketing)/    public pages — no auth
├── (auth)/         sign in, sign up
├── (dashboard)/    signed in
│   ├── home/         → /home
│   ├── chat/         → /chat
│   ├── history/      → /history
│   ├── search/       → /search
│   ├── memory/       → /memory
│   ├── jobs/         → /jobs
│   ├── pipelines/    → /pipelines
│   ├── seo/          → /seo
│   ├── agents/       → /agents
│   ├── autosubmit/   → /autosubmit
│   ├── integrations/ → /integrations
│   ├── terminal/     → /terminal
│   ├── models/       → /models
│   ├── keys/         → /keys
│   ├── files/        → /files
│   ├── workspace/    → /workspace, /workspace/[projectId]
│   ├── costs/        → /costs
│   ├── billing/      → /billing
│   ├── team/         → /team
│   └── settings/     → /settings
├── api/            the catch-all
├── v1/             OpenAI-compatible gateway
├── layout.tsx       root layout
└── globals.css
```

**The parentheses matter conceptually, not functionally.** A route group
organises files without changing the URL. `(dashboard)/home/page.tsx` serves
`/home`, not `/dashboard/home`.

Use a group to express *who can see this*, not just where it lives.

## 1.4 Server vs client components

Next decides this by whether a file has `"use client"`.

**Server components (default)** run only on the server. Use them for anything
that touches a secret, reads the database, or should never ship to the browser:

```tsx
// no "use client" — stays on the server
export default async function Page() {
  const data = await fetchJobs();
  return <JobList jobs={data} />;
}
```

**Client components** need `"use client"` at the very top. They run in the
browser and can hold state, handle events, and use browser APIs:

```tsx
"use client";
export function SignInForm() {
  const [mode, setMode] = useState<Mode>("signin");
  ...
}
```

### The rule that keeps React 19 quiet

**Do not call `setState` synchronously inside `useEffect`.** React 19 warns
about this, and the warning is correct — it causes cascading renders.

Two correct patterns:

```tsx
// 1. async fetch — guard against setting state after unmount
useEffect(() => {
  let ignore = false;
  fetchJobs().then((d) => { if (!ignore) setJobs(d); });
  return () => { ignore = true; };
}, []);

// 2. a UI state change — mark it non-urgent
startTransition(() => setTab(next));
```

## 1.5 Navigation

```tsx
import Link from "next/link";

<Link href="/jobs">Jobs</Link>       // client-side navigation + prefetch
<a href="https://stripe.com">Pay</a>  // external — a plain <a> is correct
```

Using `<a href="/jobs">` for an internal route breaks prefetch and triggers
`@next/next/no-html-link-for-pages`. That lint rule has caught real bugs here.

For a programmatic redirect after an action:

```tsx
router.push("/jobs");     // client-side
// NOT: window.location.href = "/jobs"   // full reload, loses state
```

Seven full-page reloads were replaced with `router.push` for exactly this reason.

## 1.6 Styling

Tailwind 4, utility-first. There is no CSS file per component.

```tsx
<div className="rounded-2xl border border-border bg-surface p-8
                shadow-[var(--card-shadow)] backdrop-blur-sm">
```

- **Semantic tokens**, not raw colours: `bg-surface`, `text-ink`, `text-muted`,
  `border-border`. They come from CSS variables in `globals.css` and flip with
  the theme automatically. Never hardcode `bg-white` or `text-gray-500`.
- Arbitrary values `shadow-[...]` are fine when a design token does not exist.
- Dark mode works because the tokens are variables. Hardcoding a colour is how
  dark mode breaks.

## 1.7 Talking to the API

```ts
// lib/api/client.ts
const res = await fetch("/api/jobs", { credentials: "include" });
```

Same-origin. No base URL, no CORS, and the session cookie just works.

For typed responses, import the schema from the shared package — do not
redeclare the shape:

```ts
import { JobSchema } from "@layerflow/contracts";
```

## 1.8 Adding a page

1. Create `apps/web/app/(dashboard)/thing/page.tsx`
2. Fetch on the server, render
3. Add a client component only if you need interactivity
4. Add the route to the nav

That is the whole process.

---

# Chapter 2 — The backend

`apps/api`

## 2.1 What it is

| | |
|---|---|
| HTTP | **Hono 4** on `@hono/node-server` |
| Language | TypeScript → **tsup** → `dist/` |
| Queue | **BullMQ 5** + **ioredis 5** |
| Validation | **Zod 4** |
| Logging | **Pino 10** (`pino-pretty` in dev) |
| Errors | **Sentry** |
| Email | **Nodemailer 10** |
| Billing | **Dodo Payments** (Stripe also supported) |
| Objects | **AWS S3** pre-signed uploads |
| Tests | **Vitest 4**, **PGlite**, `ioredis-mock` |

## 2.2 One image, three processes

`apps/api/Dockerfile` builds once. The same artifact runs as:

| Process | Command |
|---|---|
| API | `node apps/api/dist/index.js` |
| Worker | `node dist/worker.js` |

The API and the worker can never disagree about which version they are — they
are the same bytes. That is the whole argument for one image.

## 2.3 The layers — and the rule that keeps them separate

```
routes/     HTTP only. Parse input, check auth, call a service, shape a response.
services/   Business logic. No knowledge of HTTP.
db/schema/  Tables.
jobs/       Queue definitions and processors.
middleware/ Cross-cutting: auth, rate limit, errors.
```

**A route must not contain business logic.**

Why: the worker needs the same logic without an HTTP request. When the rules
live in a service, both processes call the same function. When they live in a
route, you end up copying them into a processor — and the copies drift.

```ts
// ✗ route with the rules baked in
app.post("/jobs", requireAuth, async (c) => {
  const job = await db.insert(jobs).values({ ... }).returning();
  const budget = await reserve(estimate);      // logic living in a route
  ...
});

// ✓ route delegates; service owns the rules
app.post("/jobs", requireAuth, async (c) => {
  const input = CreateJob.parse(await c.req.json());
  const job = await createJob(c.get("userId"), c.get("workspaceId"), input);
  return c.json({ job });
});
```

## 2.4 Adding an endpoint

1. **Schema first** — add a Zod schema to `packages/contracts`
2. **Service** — `apps/api/src/services/thing/thing.ts`
3. **Route** — `apps/api/src/routes/thing/thing.ts`
4. **Register** — add it to `apps/api/src/routes/index.ts`
5. **Test** — `apps/api/src/services/thing/thing.test.ts`

Forgetting step 4 is the most common reason an endpoint 404s.

## 2.5 Auth and tenancy

`middleware/auth.ts` exposes one middleware:

```ts
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: ... }, 401);

  // resolve workspace membership
  c.set("userId", session.user.id);
  c.set("workspaceId", membership?.workspaceId ?? await onboardNewUser(...));
  await next();
};
```

It resolves three things in one pass: **session → userId → active workspace**.
Everything downstream reads `c.get("userId")` and `c.get("workspaceId")`.

### The rule that prevents data leaks

**Scope every query by `workspaceId`.** Tenant isolation is not a feature you
add — it is a filter you never forget. `smoke-product.ts` tests it by creating
a second user and asserting a 404 on the first user's job.

A missed filter here is a cross-tenant data leak.

## 2.6 The permission model

`apps/api/src/services/jobs/permissions.ts` — the security core.

### Rule 1: a child may only narrow

```ts
export function isNarrowed(child: Permission[], parent: Permission[] | null): boolean {
  if (parent === null) return true;              // null parent = unrestricted root
  const parentSet = new Set(parent);
  return child.every((p) => parentSet.has(p));
}
```

If the coder agent is read-only, **no amount of prompting, context injection or
tool misuse gets it write access** — the gateway rejects the call, because the
permission is not in its set. Widening is a thrown error, not a warning.

### The `null` vs `[]` distinction

This one has bitten this codebase already:

| Value | Means |
|---|---|
| `null` | **Unrestricted.** A root agent that can hand down anything |
| `[]` | **Restricted to nothing.** This step may do nothing at all |
| `["read:x"]` | Restricted to exactly what is listed |

They used to collapse to the same thing, so a caller checking `length === 0`
picked one meaning and got whichever was wrong. A tool-less child step resolved
to *unrestricted* — meaning it could run shell commands. Now they are distinct
types and the tests cover it.

## 2.7 Budgets — atomic reservations

`apps/api/src/services/budgets/`.

The rule: **a step reserves its estimate before it runs**, then settles the real
cost afterwards. A step that would exceed the ceiling is refused *before* it
bills.

```ts
const reserved = await reserveBudget(scope, estimate);
// runs only if reserved
const actual = await runStep();
// settle(actual - estimate), or release on failure
```

### Why it is a Lua script

The check and the increment must be **one atomic operation**. Two round trips
is a race: ten concurrent steps each read "under budget", all ten proceed, and
the cap is ten times over.

`services/budgets/lua.ts` does it in Redis itself:

```lua
for i = 1, n do
  local spent = tonumber(redis.call('GET', KEYS[i]) or '0') or 0
  if spent + estimate > limit and hardBlock == 1 then
    return 0                      -- refuse, nothing was written
  end
end

for i = 1, n do
  redis.call('INCRBY', KEYS[i], estimate)   -- all reserved together
end
return 1
```

Redis executes a script atomically, so no other client interleaves between the
check and the increment. Any correct implementation needs this — a Redis
transaction, a Postgres advisory lock, or a Lua script.

## 2.8 The worker

`apps/api/src/worker.ts` consumes one BullMQ queue named `layerflow` and
dispatches by job name:

```ts
export const DEFAULT_QUEUE = "layerflow";

export type JobName =
  | "agent" | "orchestrate" | "compare" | "embeddings"
  | "memory-extract" | "usage-rollup" | "budget-alerts"
  | "weekly-digest" | "rescue" | "agent-maintenance" | ...
```

The **HTTP route only enqueues.** A multi-agent graph can take minutes; nobody
should hold a request open for that.

### Why the worker has no healthcheck

The image's healthcheck probes `:8787`, which the worker never listens on — so
it reported `unhealthy` forever while working perfectly. Disabling it is more
honest than leaving a check that lies.

This has a cost: `docker ps` says `Up`, which proves nothing. Check the logs:

```bash
docker logs --tail 50 lf-worker
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

## 2.9 Business agents — pure on purpose

`apps/api/src/services/business/`.

| Agent | Does |
|---|---|
| `html-extract` | title, headings, meta, links, word count |
| `seo-audit` | measures real signals from a real fetch |
| `site-compare` | diffs two sites on those signals |

**All three are pure and deterministic** — no model call. Same input, same
output, always. That makes them testable, cheap, and safe to run on a URL a
user typed in.

Blueprints compose them into pipelines:

```
seo-content:  seo_analyst → researcher → content_writer → approver
```

`blueprints.ts` calls `assertBlueprintIsAttenuated` — a blueprint can never
grant a permission the caller does not hold, and it cannot declare a
customer-visible step without the approval gate.

## 2.10 Environment validation happens once, at boot

`src/config/env.ts` parses every variable with Zod. A missing or malformed
value **crashes at startup with a precise message**, rather than surfacing as a
500 in production at 3am.

The sign-in page catches `Invalid environment configuration` and returns **503**,
not 500 — a misconfiguration is not a bug.

This is why `PORT` and `HOSTNAME` must be overridden in `compose.vps.yml`;
see Chapter 4.

---

# Chapter 3 — The database

## 3.1 What it is

| | |
|---|---|
| Database | **Postgres** on **Neon** (us-east-1, serverless) |
| Driver | **`pg`** 8 — a real connection pool |
| ORM | **Drizzle 0.45** |
| Migrations | **33 hand-written `.sql` files** |
| Vector | **pgvector** (1536-dim, HNSW index) |

## 3.2 Why Neon and not a local Postgres

- The box is **shared**, 2 vCPUs, already loaded.
- Neon gives **branching**: a copy-on-write database per Git branch, free when
  idle. Try a migration against a branch, not production.
- The pool is managed — no `VACUUM`, no connection-limit tuning at 2am.

## 3.3 Why Drizzle and not Prisma

Prisma hides the SQL and generates a client. Drizzle keeps SQL visible and
generates types.

For a product whose selling point is *an auditable record of what happened*,
being able to read the actual query matters. When you need a window function you
write it.

```ts
// Drizzle: you can see the SQL
const spent = await db
  .select({ total: sum(usage.costMicros) })
  .from(usage)
  .where(eq(usage.workspaceId, workspaceId));
```

## 3.4 The connection pool

`apps/api/src/db/client.ts`:

```ts
export const pool = new pg.Pool({
  connectionString: getEnv().DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 15_000,
  idleTimeoutMillis: 20_000,   // below Neon's server-side drop
  keepAlive: true,
});

pool.on("error", (err) => { /* an idle client error must not crash the process */ });
```

Two things are not decorative:

- **`idleTimeoutMillis: 20_000`** — below Neon's server-side idle drop. A socket
  that dies while idle and is then handed a query poisons the pool.
- **`pool.on("error")`** — an unhandled `error` event on a pool **crashes the
  process**. Neon will drop idle connections; that must not take the API down.

## 3.5 The 89 tables

24 schema modules under `apps/api/src/db/schema/`:

| Module | Tables | Holds |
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
| remaining 13 | 19 | memory, runs, sync, learning, files, email, rescue, terminal, autosubmit, waitlist |

### The tenancy spine

Almost everything hangs off `workspace_id`:

```
users ──▶ workspace_members ──▶ workspaces
              │                      │
              │                      ├── projects ──▶ folders
              │                      ├── jobs ──▶ job_agents ──▶ job_steps
              │                      ├── budgets ──▶ budget_scopes
              │                      └── usage_ledger
              └── invitations
```

**Every table in the hot path has `workspace_id`.** That is what makes
`WHERE workspace_id = ?` a reliable tenant filter — and why §2.5's rule is not
optional.

## 3.6 IDs are text, not integers

Ids are `text`, generated by Postgres (`gen_random_uuid()`), not `serial`.

- An integer id leaks how many rows you have.
- Uuids can be generated anywhere — the CLI can create a record offline and
  sync it.
- Multi-tenant routing stays simple; nothing has to guess a shard.

## 3.7 Money is integer micro-dollars

**Never store money as a float.**

```ts
costMicros: bigint("cost_micros", { mode: "number" })   // 1_000_000 = $1.00
```

`0.1 + 0.2 !== 0.3` in IEEE 754. Over a million ledger rows the drift is real
and it is always in the direction that loses money. Store an integer count of
micro-dollars and format at the edge.

## 3.8 Vectors

`memory.ts` stores 1536-dimension embeddings with an **HNSW** index:

```ts
embedding: vector("embedding", { dimensions: 1536 }).notNull(),
index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
```

HNSW is a graph index — near-neighbour search without scanning the table. On a
brute-force scan this query gets slow exactly when the feature is popular.

## 3.9 Migrations — and the debt here

```bash
pnpm --filter @layerflow/api db:migrate
```

**Migrations do not run automatically.** Deliberately — one that runs inside a
deploy can take the site down at the worst moment.

### `db:generate` is broken

The drizzle snapshot chain **skips 0021–0031**, so the generator emits a
migration containing `CREATE TABLE` for the *entire* schema. Run it against a
live database and it fails immediately.

So migrations are **hand-written**: forward-only, applied manually, with a
journal entry in `apps/api/drizzle/meta/_journal.json`. See
`0032_job_approvals.sql` for the pattern — idempotent, with `DO $$` guards
around foreign keys so a re-run is safe.

**This is real debt.** It should be fixed properly. Until then, do not run
`db:generate`.

### Writing a migration

```sql
-- 0033_thing.sql
CREATE TABLE IF NOT EXISTS thing (
  id          text PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS thing_workspace_idx ON thing (workspace_id);
```

Rules: `IF NOT EXISTS` everywhere, `ON DELETE CASCADE` for tenant-scoped rows,
always index `workspace_id`, then add the journal entry.

## 3.10 Testing against a real database

Tests use **PGlite** — a real Postgres compiled to WASM, running in-process,
with pgvector.

```ts
// this is real Postgres semantics
await db.insert(jobs).values({ workspaceId }).returning();
```

An in-memory fake would not have caught the budget reservation race, would not
enforce foreign keys, and would not run your window function. PGlite costs
milliseconds and behaves like the real thing.

---

# Chapter 4 — Infrastructure and deployment

## 4.1 The target

One VPS. `rohit@72.60.99.68`, Ubuntu 24.04, **2 shared vCPUs**, 7.8 GB RAM.

**The box is shared with other people's apps.** That is not a footnote — it
dictates the whole deployment approach:

- Never `docker system prune -a`.
- Never touch a container without an `lf-` prefix.
- Never build images here.
- Host port 3000 belongs to someone else.

## 4.2 The containers

| Container | Image | Port | CPU | Mem |
|---|---|---|---|---|
| `lf-web` | `layerflow/web:latest` | `127.0.0.1:3200` | 1.0 | 768 MB |
| `lf-api` | `layerflow/api:latest` | `127.0.0.1:3100` | 1.0 | 512 MB |
| `lf-worker` | `layerflow/worker:latest` | none | 0.5 | 384 MB |
| `lf-redis` | `redis:7-alpine` | none | — | 384 MB |

**Both app ports bind loopback only.** If the proxy config is ever wrong, the
failure is "the site is down" — never "the site is up but unprotected". Fail
closed.

## 4.3 Caddy

TLS termination and routing, one host per block.

```
layerflow.dev     →  127.0.0.1:3200   (everything, no path split)
api.layerflow.dev →  127.0.0.1:3100   (direct API)
```

Why Caddy and not nginx: **it obtains and renews certificates on its own**. On a
shared box that is the difference between a five-minute setup and a certbot cron
that silently stops working.

### `flush_interval -1` is not optional

```caddy
reverse_proxy 127.0.0.1:3200 {
    flush_interval -1
}
```

Without it Caddy buffers the whole response, and token-by-token streaming
arrives as one lump at the end — which looks exactly like a broken backend.

### The no-sudo problem

`rohit` has **no sudo**, and `/etc/caddy/Caddyfile` is root-owned. So the route
is applied through Caddy's **admin API** on `127.0.0.1:2019`:

```bash
python3 infra/apply-caddy-route.py     # idempotent, no sudo
```

**Admin API changes are runtime-only and vanish on a Caddy restart.** That is
why `infra/install-caddy-cron.sh` exists — a cron job that re-applies the route
every 5 minutes.

This is a workaround for a borrowed server. On a box you own, append
`infra/Caddyfile.layerflow` to the Caddyfile and **delete the cron**.

## 4.4 Redis configuration

```yaml
command: ["redis-server", "--appendonly", "yes",
          "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
```

| Flag | Why |
|---|---|
| `appendonly yes` | The queue survives a restart. Without it every reboot drops pending agent runs and in-flight budget reservations. |
| `noeviction` | A full Redis errors loudly instead of silently discarding a queued job. Dropping a job is worse than failing the write. |
| `256mb` | Redis must never be the reason the box runs out of memory. |

## 4.5 The two env overrides that are not optional

```yaml
# compose.vps.yml, on lf-web
environment:
  PORT: "3000"
  HOSTNAME: "0.0.0.0"
```

These override the shared `.env`, and `environment` beats `env_file` — that
ordering is load-bearing.

**`PORT`.** The shared `.env` sets `PORT=8787` for the API. A Next standalone
server that inherits it listens on 8787 instead of 3000 — so the container
starts, reports healthy, and Caddy gets connection-refused on the port it is
proxying. **Healthy and broken simultaneously.**

**`HOSTNAME`.** Next's standalone server binds to `$HOSTNAME`, and Docker sets
that to the container ID. It then listens on one interface only, so a loopback
healthcheck fails and the container reports unhealthy while serving traffic
perfectly.

## 4.6 Building images

```bash
docker build -f apps/api/Dockerfile -t layerflow/api:latest .
docker build -f apps/web/Dockerfile -t layerflow/web:latest .
```

Both are multi-stage on `node:22-slim`. The API runtime ends at
`CMD ["node", "apps/api/dist/index.js"]`; the web uses Next's `standalone` output
at `CMD ["node", "apps/web/server.js"]`.

### Why CI builds and the VPS only pulls

This was tried the other way and it took the box down. A Next production build
saturated the shared CPUs — **load average 21 on 2 vCPUs** — and froze it for
minutes, taking other people's services with it.

`.github/workflows/docker.yml` builds on every push to `main` and pushes to
`ghcr.io/rohit94r/`:

```
layerflow-api    API + BullMQ worker
layerflow-web    Next.js frontend
layerflow-lf     the Go CLI
```

The VPS pulls a finished image, which costs seconds.

## 4.7 Deploying

```bash
pnpm deploy:vps                    # everything
pnpm deploy:vps -- --web-only
pnpm deploy:vps -- --api-only
pnpm deploy:vps -- --migrate       # migrations first
```

The script: preflight → build → `docker save | gzip | ssh | docker load` →
restart → **verify, exiting non-zero on failure**.

That last step is the point. A deploy script that prints "done" and leaves a
crashed container is worse than no deploy script.

**There is no auto-deploy workflow.** Push, wait for green, run the deploy.
Wiring one needs `VPS_HOST`, `VPS_USER` and `VPS_SSH_KEY` repo secrets, using a
dedicated deploy key rather than a personal one.

## 4.8 Verifying

```bash
pnpm check:vps
```

Port checks miss everything that matters. The real one:

```bash
cd apps/api && npx tsx scripts/smoke-product.ts
```

13 checks — signs up for real, creates a chat, creates a job, reads the
timeline, composes a blueprint, runs a real SEO audit against example.com, and
**confirms a second user cannot read the first user's job**.

This is what caught the unapplied-migrations bug that every port check reported
as healthy.

## 4.9 When it breaks

| Symptom | Cause |
|---|---|
| Site loads, every API call 401s | `BETTER_AUTH_URL` ≠ `WEB_URL`, or secrets differ between containers |
| Every request 500s | **Migrations not applied** |
| Web healthy, Caddy connection refused | The `PORT` override is missing |
| Web "unhealthy" but serving fine | The `HOSTNAME` override is missing |
| Worker silent, jobs never run | Its healthcheck is disabled — read the logs |
| `/api/auth/*` 404s | Caddy is splitting `/api/*` instead of sending all to Next |
| 502s under load | Memory. `docker stats` first |

```bash
ssh lf-vps
docker ps --filter name=lf-
docker stats --no-stream
docker logs --tail 100 lf-api
docker compose -f docker-compose.vps.yml restart lf-api
```

## 4.10 Deploy gaps, stated plainly

| Gap | Effect |
|---|---|
| No auto-deploy | A green build does not ship |
| Migrations manual | **Already caused an outage** — 0023–0032 sat unapplied for weeks |
| `www.layerflow.dev` → Vercel | The `www` host does not reach this box |
| Caddy route not in the Caddyfile | A restart drops the route until cron re-applies it |
| No release tags | No clean rollback point |

---

# Chapter 5 — The whole system on one page

## 5.1 Every technology, and what it is for

| Layer | Technology | Why this one |
|---|---|---|
| **Language** | TypeScript 5.7 | One type system across client and server |
| | Go 1.25 | The CLI ships as a static binary that starts instantly |
| **Frontend** | Next.js 16 | App Router, SSR, and it can host the API in-process |
| | React 19 | Concurrent rendering, server components |
| | Tailwind 4 | No CSS files; tokens make dark mode automatic |
| | Framer Motion 11 | Animation without a physics engine |
| | Geist | Font used across the product |
| **Backend** | Hono 4 | Small, typed, streams well |
| | tsup | Fast esbuild bundling to `dist/` |
| | BullMQ 5 + ioredis 5 | Retries, scheduling, delayed jobs |
| | Zod 4 | Validation that infers types |
| | Pino 10 | Structured JSON logs |
| | Sentry | Error tracking and traces |
| **Database** | Postgres + Neon | Branching per Git branch; pooled; serverless |
| | Drizzle 0.45 | SQL you can read, types you can trust |
| | pgvector | Embeddings with an HNSW index |
| **Queue/cache** | Redis 7 | Durable queue, atomic budget counters |
| **Infra** | Docker | Four containers from two builds |
| | Caddy | Automatic TLS |
| | GitHub Actions | Builds images to GHCR |
| **Tooling** | pnpm 10.32 | Workspaces; npm cannot read this config |
| | Vitest | Fast, ESM-native, same runner for web and API |
| | PGlite | Real Postgres in-process for tests |
| | Playwright | e2e |
| | Go CLI: Cobra, Bubble Tea, Lip Gloss, SQLite, go-keyring | TUI, commands, local storage, OS keychain |

## 5.2 Commands

```bash
pnpm install          # always pnpm — npm cannot read pnpm-workspace.yaml
pnpm dev              # web + api + worker together

pnpm typecheck        # all 4 workspace projects
pnpm lint
pnpm test:api         # 374 tests — needs Postgres + Redis
pnpm test             # 11 web unit tests
pnpm test:e2e
pnpm clean

pnpm --filter @layerflow/api test      # note: filter BEFORE command
cd terminal && go build ./... && go test ./...

pnpm deploy:vps
pnpm check:vps
```

> `pnpm --filter <pkg> <command>`. The reverse order re-enters the root script
> and recurses until the process limit.

## 5.3 Local development

```bash
docker compose up -d                    # Postgres + Redis
pnpm --filter @layerflow/api db:migrate
pnpm dev
```

Without Docker:

```bash
initdb -D /tmp/lf-pg
pg_ctl -D /tmp/lf-pg -o "-p 5432" -l /tmp/lf-pg.log start
redis-server --daemonize yes --port 6379 --dir /tmp
```

Copy `apps/api/.env.example` → `apps/api/.env`. It will not work without a real
`BETTER_AUTH_SECRET`; the API returns 503 rather than starting with a default,
which is deliberate.

## 5.4 Where things are

| Question | File |
|---|---|
| What an agent may do | `apps/api/src/services/jobs/permissions.ts` |
| How a budget is reserved | `apps/api/src/services/budgets/` |
| Human approval | `apps/api/src/services/jobs/approvals.ts` |
| Blueprints | `apps/api/src/services/business/blueprints.ts` |
| Auth and tenancy | `apps/api/src/middleware/auth.ts` |
| Every env var | `apps/api/src/config/env.ts` |
| Next → Hono bridge | `apps/web/app/api/[[...route]]/route.ts` |
| Tables | `apps/api/src/db/schema/` |
| Worker entry | `apps/api/src/worker.ts` |
| Containers | `infra/compose.vps.yml` |
| Deploy script | `scripts/deploy-vps.sh` |
| Health check | `scripts/check-vps.sh` |
| Product smoke | `apps/api/scripts/smoke-product.ts` |

## 5.5 The five things to remember

1. **One origin.** Next serves the API in-process. Never split `/api/*` back out.
2. **A child agent may only narrow permissions.** `null` is unrestricted; `[]` is
   nothing.
3. **Budgets reserve before they spend**, atomically, in a Lua script.
4. **Migrations are manual and forward-only.** `db:generate` is broken.
5. **CI builds; the VPS only pulls.** Building on the shared box froze it.

---

## Related

| | |
|---|---|
| [`../DEPLOYMENT.md`](../DEPLOYMENT.md) | The same stack as an operations reference |
| [`../../infra/README.md`](../../infra/README.md) | Box access, DNS, secrets — the runbook |
| [`../STATUS.md`](../STATUS.md) | What is built, verified, and still broken |
| [`../SECURITY.md`](../SECURITY.md) | Auth, key encryption, SSRF, tenant isolation |
| [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) | The repo map |
| [`github-learn.md`](github-learn.md) | `gh`, `git`, and the tools worth installing |
