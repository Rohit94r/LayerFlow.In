# Chapter 4 — Data

**Read this when:** you are about to add a table, change a query, add an index,
or debug why something is slow — and you want to know which of the two stores
(Postgres or Redis) owns the truth before you touch it.

---

## Files in this chapter

| File | Covers |
|---|---|
| [01 — SQL fundamentals](01-sql-fundamentals.md) | Tables, types, NULL, filtering, aggregates, joins, subqueries, window functions, upserts, parameterisation |
| [02 — Postgres](02-postgres.md) | jsonb, indexes, `EXPLAIN`, constraints, transactions, isolation levels, MVCC, pooling, extensions |

Not written yet, and referenced from `docs/learning/README.md`: Drizzle ORM,
migrations, Redis, vectors and search. Until they exist, read the source —
`apps/api/src/db/`, `apps/api/src/services/budgets/`,
`apps/api/src/services/memory/embed.ts`.

---

## The data stack, with real versions

From `apps/api/package.json` and `docker-compose.yml`.

| Piece | Version | Why |
|---|---|---|
| **Postgres** | `pg` `^8.22.0` (client) | Standard Postgres wire protocol. No Neon-specific driver, so the same code runs locally and in prod |
| | Postgres 16 locally (`pgvector/pgvector:pg16`) | The image that ships pgvector, so local and prod match |
| | Postgres 15 in prod (Neon, us-east-1) | Serverless, no process to supervise on the shared box |
| **pgvector** | via `pgvector/pgvector` image | `CREATE EXTENSION IF NOT EXISTS vector` in `drizzle/0000_naive_lady_vermin.sql` |
| **Drizzle ORM** | `drizzle-orm` `^0.45.2`, `drizzle-kit` `^0.31.10` | SQL you can read, types you can trust. The schema is TS; the migrations are plain `.sql` |
| **Redis** | `redis:7` container, `ioredis` `^5.11.1` | Live counters and the BullMQ queue. Not a cache of record |
| **BullMQ** | `^5.80.8` | Retries, delayed jobs, cron. Shares the Redis instance |
| **PGlite** | `@electric-sql/pglite` `^0.5.4` + `pglite-pgvector` | A real Postgres compiled to WASM, run **inside the test process** |
| **Schema** | 24 modules, **89 tables**, 33 SQL migrations | — |
| **Indexes** | 122 plain + 29 unique = **151** | — |
| **Workspace-scoped tables** | **68** carry a `workspace_id` | Tenancy is the single most repeated constraint in the schema |

Local dev, `docker compose up -d` from the repo root: Postgres on `localhost:5432`
and Redis on `localhost:6379`, credentials `layerflow` / `layerflow` / `layerflow`.

---

## The critical design decision: authoritative vs derived

**Postgres is the source of truth. Redis holds state that can be thrown away and
rebuilt from Postgres.**

| | Authoritative (Postgres) | Derived (Redis) |
|---|---|---|
| Holds | `usage_ledger`, `budgets`, `jobs`, `job_agents`, every tenant row | Live budget counters, BullMQ job state, rate-limit buckets, rolling latency lists |
| Loss means | Data loss | A slower request, or a job retried |
| Recovery | Backups / PITR | `reconcileBudgets()` and the rollup worker |
| Durability | Durable, transactionally consistent | Best-effort; may be lost on eviction or restart |

The split exists because the two workloads are genuinely different. A budget
check happens on **every** model call and must be a single atomic operation; a
`SELECT` then `UPDATE` in Postgres is two round trips with a gap between them
where twenty concurrent agents all read the same remaining figure. That is
exactly the bug [invariant 2](../00-start-here.md) exists to prevent.

So the live counter lives in Redis and the check-plus-increment is one Lua
script (`client.eval(RESERVE_LUA, …)` in `services/budgets/enforce.ts`).
Meanwhile the immutable record of what was actually spent is an append-only
table:

```ts
// apps/api/src/db/schema/cost.ts — "Immutable financial ledger"
export const usageLedger = pgTable("usage_ledger", { … });
```

Redis intentionally runs slightly *ahead* of the ledger while calls are in
flight (that is what a reservation is). So reconciliation does not demand exact
equality — it uses a tolerance, then heals:

```ts
// apps/api/src/services/budgets/rollup.ts:114
const tolerance = options?.toleranceMicro ?? 50_000; // $0.05
```

**Why the separation matters.** Because Redis is derived, a total Redis loss is
an outage of the *fast path*, not a data-integrity event. `rollupUsageForDay()`
recomputes a whole UTC day from the ledger and `REPLACES` the derived rows, so
running it twice is identical to running it once — it is idempotent and
self-healing. If Redis were authoritative, a flush would mean recomputing
invoices from nothing.

---

## Money is integer micro-dollars, never a float

Every money column in this repo comes from one helper:

```ts
// apps/api/src/db/schema/_helpers.ts
/**
 * Money column: integer MICRO-DOLLARS ($1 = 1_000_000), never floats.
 * bigint because monthly workspace spend can exceed int4 range.
 */
export function microDollars(name: string) {
  return bigint(name, { mode: "number" });
}
```

`$1 = 1_000_000`. So `budget_micro = 10_000_000` is a $10 monthly ceiling, and
`cost_micro = 1_250` is $0.00125.

**Why not `float` or `double precision`:** binary floating point cannot
represent 0.1 exactly. Summing 0.1 a hundred times gives
`9.999999999999998`. Multiply that by a million and your invoice is wrong by
cents, and — worse — the error is *non-associative*, so `a+b+c` and `c+b+a`
differ. Money has no rounding policy at the storage layer, only at display.

**Why not `numeric(18,6)`:** it is exact and it is the textbook answer. But
`bigint` of micro-dollars gives you exact arithmetic with integer math the
database is genuinely fast at, and it makes the unit explicit in the column
*name* (`cost_micro`, `budget_micro`, `saved_micro`). `numeric` is used **nowhere
in this schema** — zero `numeric(` declarations across all 89 tables.

**Two consequences to know.** `mode: "number"` means Drizzle hands the value to
you as a JavaScript `number`, not a `bigint`, so the ceiling is 2^53-1 ≈ 9.0e15
micro-dollars ≈ **$9 trillion**. Fine for a per-workspace budget; not fine for a
lifetime aggregate. And arithmetic stays in SQL when it matters — you never
`SELECT` a row and add to it in TypeScript:

```ts
// apps/api/src/services/jobs/jobs.ts:410
.set({ costMicro: sql`${jobAgents.costMicro} + ${costMicro}` })
```

---

## The schema module table

`apps/api/src/db/schema/`. Counts are `= pgTable(` declarations, verified.

| Module | Tables | What lives there |
|---|---:|---|
| `agents.ts` | 13 | Agents, runs, tool calls, schedules, approvals, versions |
| `community.ts` | 8 | Shared prompts, ratings, comments |
| `prompts.ts` | 7 | Prompts, versions, tags, variables, collections |
| `jobs.ts` | 7 | `jobs`, `job_agents`, `job_dependencies`, `job_blackboard`, `job_handoffs`, `job_transitions`, `job_approvals` |
| `intelligence.ts` | 7 | Analyses, recommendations, routing rules, pricing, performance, savings insights |
| `tenancy.ts` | 6 | `workspaces`, members, invitations, subscriptions, billing events, entitlements |
| `gateway.ts` | 6 | Provider keys, BYOK vault, gateway call records |
| `auth.ts` | 4 | Better Auth: `users`, `sessions`, accounts, verification tokens |
| `cost.ts` | 4 | `budgets`, `budget_scopes`, `usage_ledger`, `usage_rollups` |
| `learning.ts` | 4 | Lessons, paths, progress |
| `workspace.ts` | 4 | `domains`, `projects`, `folders`, `activity_events` |
| `chat.ts` | 3 | Sessions, messages, provider key health |
| `runs.ts` | 3 | Runs, models, savings telemetry |
| `autosubmit.ts` | 2 | Auto-submit rules |
| `memory.ts` | 2 | `memories`, `memory_embeddings` (pgvector) |
| `sessions.ts` | 2 | Prompt sessions and their messages |
| `sync.ts` | 2 | CLI sync devices and operations |
| `email.ts` | 1 | Email send events (dedupe key) |
| `files.ts` | 1 | Uploaded files |
| `rescue.ts` | 1 | Imported chat rescue reports |
| `terminal.ts` | 1 | Terminal device pairing |
| `waitlist.ts` | 1 | Waitlist signups |
| `_helpers.ts` / `index.ts` | 0 | `idColumn`, `timestamps`, `microDollars`; the single import surface |
| **Total** | **89** | |

Two conventions you will see in every file:

```ts
id: idColumn("job"),   // "job_k3v9x…" — 16 random bytes, prefixed, text
```

```ts
createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
```

There are **zero `uuid()` and zero `numeric()` columns** in the schema. IDs are
prefixed text so a log line tells you what it is; timestamps are `timestamptz`
so nothing is stored in server-local time.

---

## Why Neon, and why local Redis

**Postgres on Neon (us-east-1).** `infra/compose.vps.yml` is explicit: the VPS is
shared, 2 vCPUs, already loaded, and a second database on that box is a trap.
Neon gives backups, point-in-time restore, and **database branching** — a copy of
production a git branch can point at. The trade is a pooled, serverless
connection, which is why `client.ts` is tuned the way it is (see
[02 — Postgres](02-postgres.md)).

**Local Redis, not Upstash.** The queue and the budget counters need to be
*right*, not merely reachable. A self-hosted `redis:7` next to the worker means
Lua scripts execute with no network hop between the API and the counter, and
BullMQ gets exactly the semantics its library assumes. When the network drops,
the correct behaviour is "the API is down", not "the budget check silently
disagreed with the ledger". The cost is one container and a volume.

Redis is configured to fail *loudly but survivably*: `retryStrategy` gives up
after ~25 minutes instead of retrying forever, and `ensureRedis()` in
`services/budgets/enforce.ts` throws `503 budget_unavailable` rather than
letting a call through unbudgeted.

---

## Where to look

| Question | File |
|---|---|
| Connection pool config | `apps/api/src/db/client.ts` |
| Every table | `apps/api/src/db/schema/` |
| Migration SQL | `apps/api/drizzle/0000…0032_*.sql` |
| The real GROUP BY | `apps/api/src/services/budgets/rollup.ts` |
| Atomic budget reserve | `apps/api/src/services/jobs/jobs.ts` (`reserveJobBudget`) |
| Redis budget engine | `apps/api/src/services/budgets/enforce.ts` |
| Reconciliation | `apps/api/src/services/budgets/rollup.ts` (`reconcileBudgets`) |
| Vector search | `apps/api/src/services/memory/embed.ts` |
| Local infra | `docker-compose.yml` |

---

## A summary to remember

| Decision | Rule |
|---|---|
| **Authoritative** | Postgres. Every fact that must survive is in Postgres |
| **Derived** | Redis: live counters, BullMQ state, rate limits, latency lists |
| **Why** | Redis loss is an outage of the fast path, not a data-integrity event |
| **Reconciliation** | Redis runs slightly ahead (reservations); heal with a tolerance, not equality |
| **Rollups** | `rollupUsageForDay` deletes and reinserts a day in one transaction — idempotent, run it as often as you like |
| **Money** | Integer micro-dollars in `bigint`. `$1 = 1_000_000`. Never a float |
| **Why not float** | 0.1 is not representable in binary; addition is not associative, so the total depends on row order |
| **Why not `numeric`** | Exact, but slower. Also: zero `numeric` columns in the schema |
| **The `mode: "number"` trap** | Micro-dollars stay safe to ~$9 trillion (2^53). Beyond that, `bigint` mode |
| **IDs** | Prefixed `text` (`job_k3v9x…`), never `uuid` — self-describing in a log line |
| **Timestamps** | `timestamptz` everywhere, stored UTC, bucketed with `toISOString()` |
| **Tenancy** | `workspace_id` on 68 of 89 tables, indexed first on every composite. App `WHERE` clauses; **no RLS** |
| **Destructive FKs** | `ON DELETE cascade` (118 clauses) on everything hanging off a workspace |
| **Loose references** | `usage_ledger` and `activity_events` have no FK — never lose a financial record to a cascade |
| **Partial index** | `job_approvals_open_per_agent_uq WHERE status='pending'` — one open decision per step, enforced by the database |
| **Expression index** | `usage_rollups_dim_uq` uses `COALESCE(col,'')` because `NULL ≠ NULL` in SQL |
| **Why Neon** | Shared 2-vCPU box. Backups, PITR, and database branching per git branch |
| **Why local Redis** | Lua scripts with no network hop; the queue needs real semantics, not reachability |

---

**Next:** [01 — SQL fundamentals](01-sql-fundamentals.md) →
