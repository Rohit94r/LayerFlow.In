# 02 — Postgres

**Read this when:** you know the SQL syntax and now want to know what Postgres
is actually doing with your query — why it chose a sequential scan, why an
index did not help, what `isolation level` means when a budget is involved, and
which guarantees this repository relies on.

---

## What Postgres gives you that simpler stores do not

| Capability | Why this product needs it |
|---|---|
| **`jsonb`** | 37 columns hold variable-shape data — webhook payloads, audit `detail`, model `capabilities` — without a schema migration per shape |
| **Arrays** | `text[]` for a participant's tool permissions: one row, read whole, always |
| **CTEs** | Named query stages; `WITH RECURSIVE` walks a job dependency graph |
| **Window functions** | Running spend totals, per-group ranking, day-over-day deltas |
| **Real MVCC** | Readers never block writers. The API's read path cannot be stalled by the rollup worker |
| **Foreign keys with cascades** | 118 `ON DELETE cascade` clauses are how tenant deletion works at all |
| **Partial & expression indexes** | A unique index that only applies to `status = 'pending'` |
| **Extensions** | `pgvector` — cosine similarity over 1536-dimension embeddings, with an HNSW index |
| **Expressions in `SET`** | `spent_micro = spent_micro + $1` as one atomic statement |

A document store gives you the first two. An in-memory store gives you neither.
The reason this product runs Postgres is items five and six: **transactions and
cascades** are what make "one budget per job" and "delete a workspace, take its
data with it" correct rather than aspirational.

---

## Schemas and `search_path` — this repo uses `public`, unqualified

A **schema** is a namespace inside a database. `public.jobs` and `analytics.jobs`
can coexist. The `search_path` setting is the list Postgres searches, in order,
when you write an unqualified name — so `SELECT * FROM jobs` resolves against
the first schema in the path that has a `jobs` table.

**Verified for this repository:**

- **No `CREATE SCHEMA` appears in any of the 33 migrations.**
- **No `search_path` is set anywhere** in `apps/api/src` or `apps/api/drizzle`.
- Every table lives in `public`. The generated FKs say so explicitly:

```sql
-- apps/api/drizzle/0032_job_approvals.sql:38
ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_job_id_jobs_id_fk"
  FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;
```

That is the default `search_path` (`"$user", public`) doing its job. Practical
consequences for you:

- You can write `SELECT * FROM jobs` in psql and it works.
- **Schema collisions are possible.** A Better Auth table and a LayerFlow table
  both named `sessions` would clash. They do not — Better Auth's tables are
  `users`, `sessions`, `accounts`, `verification_tokens`, and `sessions` here
  means the same thing.
- Migrations are unqualified (`CREATE TABLE "jobs"`), so they assume `public`.

If you ever need a second schema, the ordering matters: `search_path` is
per-session, so two apps in one database can disagree about where `users` lives.
That is most of the argument for one database per application.

---

## `jsonb` vs `json`

| | `json` | `jsonb` |
|---|---|---|
| Stored as | The exact text you sent | Decomposed binary form |
| Whitespace / key order | Preserved | Normalised — last key wins on duplicates |
| Parse cost per read | Full parse every time | Parsed once at write |
| Indexable | No | Yes, via GIN/GiST |
| Operators | Standard | Plus `?`, `?\|`, `@>`, `@@` |

`json` keeps the bytes. `jsonb` stores a parsed structure. **This repo uses
`jsonb` exclusively — there is not a single `json()` column.**

The operational difference you will notice: `jsonb` writes are slightly more
expensive (it parses and normalises) and reads are much cheaper (no re-parse,
indexable). For audit blobs that are written once and read whole, `json` would be
marginally faster. For anything you filter or index, `jsonb` is the only choice.

Real `jsonb` columns:

```ts
// apps/api/src/db/schema/jobs.ts:225 — the shared blackboard record
payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
```

```ts
// apps/api/src/db/schema/cost.ts — no, this one is a column; see tenancy.ts:97
// apps/api/src/db/schema/tenancy.ts:97 — the raw Dodo webhook body
payload: jsonb("payload"),
```

```ts
// apps/api/src/db/schema/intelligence.ts:115 — what a model can do
capabilities: jsonb("capabilities"),
```

```ts
// apps/api/src/db/schema/runs.ts:45 — per-run savings telemetry
savings: jsonb("savings"),
```

### `$type` is a promise, not a guarantee

`.$type<Record<string, unknown>>()` tells Drizzle how to type the value in
TypeScript. **Postgres does not validate it.** Nothing stops
`db.insert(t).values({ payload: { anything: [1,2,3] } })` — and nothing stops a
raw `pg` client from writing a string into that column.

The repo handles the consequence honestly. Reading `runs.savings`:

```ts
// apps/api/src/services/budgets/usage.ts:233
for (const row of runRows) {
  runActual += row.costMicro ?? 0;
  const s = row.savings;
  if (s && typeof s === "object") {                    // ← runtime check
    withSavings += 1;
    runSaved += Number((s as { costSavedMicro?: number }).costSavedMicro ?? 0);
    tokensSaved += Number((s as { tokensSaved?: number }).tokensSaved ?? 0);
  }
}
```

The `typeof s === "object"` guard is not defensive noise. The `as` on the next
line is what makes that guard necessary. **This is the correct shape for reading
jsonb in a typed codebase: check at runtime, cast once, default every field.**

### When to reach for jsonb, honestly

Use it when the shape genuinely varies and you never filter on it. Do not use
it to avoid designing a table. A jsonb column you `WHERE payload->>'model' = …`
against without a GIN index is a full scan with extra steps.

---

## Indexes, from first principles

An index is a **second copy of some columns, sorted, with a lookup structure**.
When you ask for a row by an indexed column, Postgres reads a small sorted
structure instead of the whole table.

### The trade-off, stated plainly

```
Every INSERT, UPDATE, DELETE must also update every index on that table.
```

An index is a tax paid on writes to make reads fast. 151 indexes across 89
tables is a real write cost — paid on the hot path, because `usage_ledger` is
append-only and gets indexed on three columns.

**Rule: add an index when you have a query that needs it, and you have run
`EXPLAIN` and seen it lacking one.** Not before.

### B-tree — the default

A balanced sorted tree. It answers equality (`=`) and ranges
(`<`, `>`, `BETWEEN`, `IS NULL`) efficiently. That covers roughly 95% of real
queries. Other types exist (`hash`, `gin`, `gist`, `brin`, `hnsw`) and you use
them only when the data shape demands it — as with the vector index below.

### Composite indexes and the leftmost-prefix rule

A composite index on `(a, b, c)` is sorted by `a` first, then `b` within `a`,
then `c`. It can serve:

| Query | Uses the index? |
|---|---|
| `WHERE a = 1` | yes |
| `WHERE a = 1 AND b = 2` | yes |
| `WHERE a = 1 AND b = 2 AND c = 3` | yes |
| `WHERE b = 2` | **no** — not a prefix |
| `WHERE a = 1 AND c = 3` | partially — scans `a = 1`, then filters `c` |

`b` alone is unindexed. This is the most common index mistake: an index on
`(workspace_id, state, created_at)` that someone queries with `state = 'running'`
gets a sequential scan.

Every real composite in this schema puts `workspace_id` first, for the reason in
the next section:

```ts
// apps/api/src/db/schema/jobs.ts:79
(t) => [
  index("jobs_workspace_id_idx").on(t.workspaceId),
  index("jobs_workspace_state_idx").on(t.workspaceId, t.state),
  index("jobs_workspace_created_idx").on(t.workspaceId, t.createdAt),
],
```

The third index does two jobs. Because `created_at` is the second key, it serves
the workspace-scoped date range, **and** Postgres can walk it in order for
`ORDER BY created_at` without a sort. That is an index designed from a query,
which is the right way round.

### Partial indexes — `WHERE` on the index itself

An index that only stores rows matching a condition. Small, and cannot contain
duplicates that only the filtered subset cares about.

The real one:

```ts
// apps/api/src/db/schema/jobs.ts:369
uniqueIndex("job_approvals_open_per_agent_uq")
  .on(t.jobId, t.jobAgentId)
  .where(sql`status = 'pending'`),
```

```sql
CREATE UNIQUE INDEX "job_approvals_open_per_agent_uq"
  ON "job_approvals" (job_id, job_agent_id)
  WHERE status = 'pending';
```

This enforces: **at most one pending approval per job step.** The database
guarantees it, under concurrency, permanently.

The alternative — a full unique index on `(job_id, job_agent_id)` — would forbid
a *second historical* approval on that step, forever. Which would break the
product: a step can be rejected and re-submitted.

The comment states the reasoning:

```ts
// One open decision per step. A second pending row for the same step
// would mean two people clicking approve and two things getting shipped.
```

That is the partial-index pattern in one sentence: **express the invariant that
actually holds, not the one that is merely convenient.**

### Expression indexes — `COALESCE` over a nullable column

```ts
// apps/api/src/db/schema/cost.ts:123
uniqueIndex("usage_rollups_dim_uq").on(
  t.workspaceId,
  t.day,
  sql`COALESCE(${t.projectId}, '')`,
  sql`COALESCE(${t.model}, '')`,
  sql`COALESCE(${t.apiKeyId}, '')`,
),
```

```sql
-- apps/api/drizzle/0016_rollup_usage_unique.sql, verbatim
CREATE UNIQUE INDEX "usage_rollups_dim_uq" ON "usage_rollups"
  USING btree ("workspace_id","day",COALESCE(project_id, ''),COALESCE(model, ''),COALESCE(api_key_id, ''));
```

The problem being solved, in the schema's own words:

```ts
// UNIQUE conflict target for the atomic rollup: dimension keys use COALESCE
// so NULL dims (project/model/key) dedupe correctly (NULL <> NULL in PG).
```

**In SQL, `NULL` is not equal to `NULL`** — not even to itself. So a unique
index on `(workspace_id, day, project_id, model, api_key_id)` would happily
allow two rows with all-`NULL` dimensions, which is exactly the duplicate the
rollup must prevent. Mapping `NULL` to `''` (which cannot occur in an id column)
makes NULLs comparable.

This is the textbook Postgres NULL trap appearing in production schema, and the
fix is four characters.

### Covering indexes — `INCLUDE`

`INCLUDE` adds columns to the index **without** making them part of the sort
order. Postgres can then answer `SELECT a, b FROM t WHERE a = 1` entirely from
the index — no heap read at all, called an *index-only scan*.

**This repo declares zero `INCLUDE` indexes.** All 151 are plain, composite, or
the two special cases above. Not a mistake — `INCLUDE` bloats the index and
only pays off when a specific hot query is column-starved.

### The vector index — where a non-B-tree earns its place

```ts
// apps/api/src/db/schema/memory.ts:53
index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
```

An HNSW graph over a 1536-dimension vector. A B-tree cannot order "by cosine
similarity" — it has no notion of distance. The `op("vector_cosine_ops")` opclass
tells pgvector which distance function the graph is built for. The vectors
chapter, which is not written yet, is where ingestion and hybrid search belong.

---

## `EXPLAIN` and `EXPLAIN ANALYZE` — the only honest way to judge a query

```sql
EXPLAIN SELECT ...;          -- planner's intent, costs estimated. Does NOT run it.
EXPLAIN ANALYZE SELECT ...;  -- actually runs it, shows REAL times. Rollback afterwards.
```

`EXPLAIN` on its own can be **wrong**, because the planner is working from
statistics, not measurements. `EXPLAIN ANALYZE` executes the query and reports
what happened. On a `SELECT` that is harmless; on an `UPDATE` or `DELETE`, wrap
it in a transaction you roll back:

```sql
BEGIN;
EXPLAIN ANALYZE DELETE FROM job_transitions WHERE job_id = 'job_x';
ROLLBACK;
```

### Reading a plan

The lines are nested — **indentation means the inner query ran once per row of
the outer one**. Top down:

```
Limit  (cost=… rows=50) (actual time=…)
  ->  Index Scan using jobs_workspace_state_idx on jobs  (actual time=…)
        Index Cond: (workspace_id = 'ws_abc' AND state = 'running')
        ->  Index Only Scan using jobs_workspace_created_idx  (actual time=…)
              Index Cond: ((workspace_id = 'ws_abc') AND (created_at > …))
```

The two numbers on every line matter:

- **cost=** — the planner's estimate. A unitless currency. Only comparable
  *within* one plan.
- **actual time=** — milliseconds measured. The first is rows entering, the
  second is total.

**If estimated rows and actual rows differ by an order of magnitude, stop and
fix the statistics** — the planner made the rest of the decisions on a wrong
premise. `ANALYZE table;` often fixes it; otherwise the column needs a
statistics target.

### `Seq Scan` vs `Index Scan`

```
Seq Scan on usage_ledger  (actual time=0.02..8.4 rows=1200)
```

A **sequential scan is not a bug.** It means "read every page". Postgres picks it
when it genuinely believes that is faster:

| Situation | Seq scan is correct |
|---|---|
| The table has **0–3 pages** (a `catalog` or `settings` table) | Always. An index lookup costs more than the whole table |
| The query returns **most** rows | Scanning 100% beats hopping the index 1000 times |
| **No index** covers the filter | Obviously |
| `ORDER BY` without a matching index | The scan avoids a sort entirely |
| `LIMIT` with an `ORDER BY` that the index provides | The planner uses the index to stop early |

The reasoning is arithmetic. A B-tree lookup is O(log n) but with random-access
I/O. On a 40-row table, reading all 40 rows sequentially is faster than 40 index
probes. **Small tables are supposed to be sequentially scanned.**

It only becomes a problem when `actual rows` is small but the **table** is huge:

```
Seq Scan on usage_ledger  (actual time=0.01..9800 rows=12)   -- 12 rows, 9.8 seconds
```

That means a filter with no usable index is dragging the whole table through.

### Reading your own plans

You have a real Postgres available in two ways:

```bash
# the local container
docker compose up -d
psql "postgresql://layerflow:layerflow@localhost:5432/layerflow"

# or the test database, which is a real Postgres compiled to WASM
pnpm --filter @layerflow/api test
```

Against a running database:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM ai_agent_runs
WHERE workspace_id = 'ws_abc' AND agent_id = 'agt_xyz'
ORDER BY created_at DESC LIMIT 30;
```

Read it bottom-up. Look for: `Seq Scan` on a big table, `rows=1` repeated tens
of thousands of times (a nested loop with no index on the inner side), and a
`Sort` with an external `Disk` node (it ran out of `work_mem` and spilled).

The most common root cause of all three: **a missing index, usually one whose
first column is not the one you filter on.**

---

## Why every tenant-scoped table indexes `workspace_id`

**68 of 89 tables carry a `workspace_id` column, and the index is not optional.**

The reason is not performance — it is *correctness of the plan*. Look at what
every query in the application layer looks like:

```ts
// apps/api/src/services/agents/agents.ts:359
return db.query.agentRuns.findMany({
  where: and(eq(agentRuns.agentId, agentId), eq(agentRuns.workspaceId, workspaceId)),
  orderBy: [desc(agentRuns.createdAt)],
  limit,
  offset,
});
```

If `workspace_id` is filtered on every single time, then an index that does not
lead with `workspace_id` cannot be used at all — leftmost-prefix. `agent_id`
alone would be a legal index and a useless one.

It is also a security boundary in disguise. The composite
`(workspace_id, created_at)` means the planner *cannot* use the index for a
workspace-agnostic query, because there is no such index. `usage_ledger` has one
deliberately:

```ts
// apps/api/src/db/schema/cost.ts:92
// rollupUsageForDay scans the ledger by created-at range only (no workspace filter).
index("usage_ledger_created_idx").on(t.createdAt),
```

**That is a leak of intent.** The comment says the one query in the system that
deliberately crosses tenants is the rollup worker, so that query gets its own
index. Every other access path is workspace-scoped and the index set enforces it.

68 `workspace_id` columns, 122 plain indexes, and not one of them leads with
anything else on a tenant-scoped table.

---

## Constraints

A constraint is a rule the database enforces. Application validation is a
courtesy; a constraint is a guarantee.

| Constraint | Guarantees | Present? |
|---|---|---|
| `NOT NULL` | The column always has a value | Throughout — `state`, `provider`, `model` |
| `PRIMARY KEY` | Unique **and** not null, with an index | Every table, via `idColumn(prefix)` |
| `UNIQUE` | No duplicates | 29 unique indexes |
| `FOREIGN KEY` | The referenced row exists | 118 `ON DELETE cascade` clauses |
| `CHECK` | A predicate holds | **Zero in this repo** |

### The absence of `CHECK` constraints is a real gap

There is no `CHECK` anywhere in the schema or the migrations. That means
`job_agents.status` will accept any string at the database level; the union type
is enforced by TypeScript and by the application:

```ts
// apps/api/src/db/schema/jobs.ts:135
status: text("status").$type<JobAgentStatus>().notNull().default("pending"),
```

`$type` is a compile-time claim. A bad value from a raw client, a typo in a
migration, or a future service written in another language gets in. A
`CHECK (status IN ('pending','running',…))` would make the database the
enforcement point — cheap, and available in Postgres 9.2+.

Not stated as criticism: the type system plus tests covers it today. But it is
the constraint this schema most conspicuously lacks, and it is worth knowing it
is a choice rather than an accident.

### Foreign keys and `ON DELETE`

A foreign key says *this column points at a row that must exist*. What happens
when the parent is deleted is the `ON DELETE` clause:

| Clause | Meaning |
|---|---|
| `RESTRICT` | Refuse the delete (the default) |
| `CASCADE` | Delete the children too |
| `SET NULL` | Null the child's column, keep the child |
| `SET DEFAULT` | Reset to the column default |

**This repository runs on `CASCADE`, and it is load-bearing.**

```ts
// apps/api/src/db/schema/tenancy.ts:15
ownerUserId: text("owner_user_id").notNull().references(() => users.id),
```

Note: **no `onDelete`** — so `RESTRICT`. You cannot delete a `users` row that
still owns a workspace. That is deliberate; orphaned billing identities should
not be possible.

Everything hanging off a workspace, on the other hand, cascades:

```ts
// apps/api/src/db/schema/cost.ts:20
workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
```

Delete a workspace and Postgres removes its jobs, agents, prompts, chat
sessions, ledger rows and rollups — transitively, through 118 cascade clauses,
in the correct dependency order. The alternative is a hand-written deletion
service that must remember every table and can never forget.

There are three deliberate exceptions, and the comments say why:

```ts
// apps/api/src/db/schema/cost.ts:70
// Loose references (no FK) so ledger inserts never fail on cleanup cascades.
runId: text("run_id"),
apiKeyId: text("api_key_id"),
projectId: text("project_id"),
```

```ts
// apps/api/src/db/schema/tenancy.ts:96
workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
```

```ts
// apps/api/src/db/schema/workspace.ts:87
userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
```

An **append-only financial ledger must not be blocked from recording by a
deletion elsewhere.** If `usage_ledger.job_id` had a foreign key, deleting a job
would either fail or silently destroy financial history. Losing the link is
acceptable; losing the charge is not. Same reasoning for `activity_events`:
the event survives, the actor becomes unknown.

---

## Transactions

```sql
BEGIN;
  DELETE FROM usage_rollups WHERE day = '2026-07-14';
  INSERT INTO usage_rollups VALUES (…);
COMMIT;   -- or ROLLBACK;
```

In Drizzle, a callback — the transaction commits when the callback returns and
rolls back on any throw:

```ts
// apps/api/src/services/budgets/rollup.ts:55
await db.transaction(async (tx) => {
  await tx.delete(usageRollups).where(eq(usageRollups.day, day));
  if (aggregated.length > 0) {
    await tx.insert(usageRollups).values(aggregated.map(row => ({ … })));
  }
});
```

Without the transaction there is a window between the `DELETE` and the `INSERT`
where the day has **no rollup rows at all** — and the analytics UI reads exactly
that table. With it, a concurrent reader sees the old rows or the new rows, never
nothing.

## ACID, briefly

**Atomicity** — all of it or none of it. The delete/insert pair is the example.

**Consistency** — constraints hold at commit. A transaction that would violate
a foreign key or unique index rolls back entirely. This is the guarantee that
makes `ON CONFLICT` safe.

**Isolation** — concurrent transactions do not see each other's partial work.
The *degree* of that is the isolation level; see below.

**Durability** — a committed transaction survives a crash. On commit, Postgres
has written and flushed the WAL (`pg_wal`). That write-ahead log is what makes
point-in-time recovery possible, which is half the reason to be on Neon.

### The pattern that is not a transaction

`reserveJobBudget` in `services/jobs/jobs.ts` deliberately is **not** a
read-then-write:

```ts
const [row] = await db
  .update(jobs)
  .set({ reservedMicro: sql`${jobs.reservedMicro} + ${estimate}` })
  .where(
    and(
      eq(jobs.id, jobId),
      sql`(${jobs.budgetMicro} IS NULL OR ${jobs.budgetMicro} >= ${jobs.spentMicro} + ${jobs.reservedMicro} + ${estimate})`,
    ),
  )
  .returning({ budgetMicro: jobs.budgetMicro, reservedMicro: jobs.reservedMicro, spentMicro: jobs.spentMicro });

if (!row) { … return { allowed: false, reason: "job_budget_exceeded" }; }
```

The comment explains it:

```ts
 * Deliberately a SQL compare-and-set rather than a read-then-write: the
 * remaining figure is computed in the UPDATE's WHERE clause, so twenty
 * concurrent agents cannot each read "10 left" and all claim it.
```

A single `UPDATE` is atomic: Postgres takes a row lock, evaluates the `WHERE`
against the current row, and either increments or matches nothing. Twenty
concurrent agents produce at most one success per unit of remaining budget. **No
transaction wrapper needed — one statement is already atomic.**

That `.returning()` + falsy check is the whole pattern. This is the Postgres-level
equivalent of the Redis Lua script in `services/budgets/enforce.ts`.

---

## Isolation levels and the anomalies they prevent

Postgres defaults to **`read committed`**. Each is a weaker promise plus a class
of anomaly it eliminates.

| Level | Dirty read | Non-repeatable read | Phantom | Write skew |
|---|:--:|:--:|:--:|:--:|
| `read committed` (default) | prevented | **possible** | **possible** | **possible** |
| `repeatable read` | prevented | prevented | **possible** | **possible** |
| `serializable` | prevented | prevented | prevented | prevented |

### Dirty read

Transaction B reads a row that transaction A has written but not committed, then
A rolls back. B acted on a value that never existed.

```sql
-- A: BEGIN; UPDATE budgets SET spent_micro = 999;   -- not committed
-- B: SELECT spent_micro FROM budgets;                -- sees 999
-- A: ROLLBACK;                                       -- 999 never happened
```

Prevented at every Postgres isolation level. B sees A's committed state and
nothing else.

### Non-repeatable read

B reads a row twice inside one transaction and gets different answers, because A
committed in between.

```sql
-- B: BEGIN; SELECT spent_micro;  -- 1000
-- A: UPDATE budgets SET spent_micro = 2000; COMMIT;
-- B: SELECT spent_micro;          -- 2000. B's two reads disagree.
```

Possible at `read committed` — each statement gets a fresh snapshot. Prevented
at `repeatable read`, which pins one snapshot for the whole transaction.

### Phantom

The same, but for *rows* rather than values. B re-runs a `SELECT` and new rows
appear that were not there before.

```sql
-- B: BEGIN; SELECT count(*) FROM job_approvals WHERE job_id='x';  -- 0
-- A: INSERT INTO job_approvals (job_id, …) VALUES ('x', …); COMMIT;
-- B: SELECT count(*) …                                            -- 1
```

Possible even at `repeatable read` in Postgres, because that level pins the
snapshot of each **row** as it is read, not the set of rows matching a predicate.

### Write skew — the one that actually bites

Two transactions each pass a check that is only true when the other has not
committed. Both commit. Together they violated the invariant.

The canonical example, and it is exactly this product's budget problem:

```
Budget: 100.  Remaining: 100.

T1: SELECT spent → 0. Remaining 100.
    (pauses)
T2: SELECT spent → 0. Remaining 100.
    T2: INSERT a 80-microunit charge, COMMIT.  Now spent = 80.
    T1: INSERT a 80-microunit charge, COMMIT.  Now spent = 160.  ✗ OVER BUDGET
```

Neither transaction saw the other's uncommitted write, both checks passed, and
the combined result breaks the ceiling. **No row was double-written. No
snapshot was violated. The invariant broke anyway** — which is why write skew is
the anomaly that survives `repeatable read`.

You cannot fix this with a better query. The two options are:

1. **Serializable**, which detects the conflict and aborts one transaction with
   a serialization failure; the application retries.
2. **A compare-and-set in one statement** — which is what
   `reserveJobBudget` and the `RESERVE_LUA` script do. The check and the write
   become one atomic operation, so there is no window between them.

**This repo has not set an isolation level anywhere.** It uses `read committed`
by default and handles concurrency structurally, with single-statement
compare-and-set:

```ts
// services/jobs/jobs.ts:493 — the UPDATE's WHERE re-reads the current row
.set({ reservedMicro: sql`${jobs.reservedMicro} + ${estimate}` })
.where(and(eq(jobs.id, jobId), sql`(${jobs.budgetMicro} IS NULL OR …)`))
```

That is a deliberate, correct choice for this workload: the contention is on a
single row per job, so the lock is short and serialisable's abort-and-retry
would add latency for no benefit. **Serializable is the right answer when many
transactions touch many rows with cross-row invariants. Compare-and-set is the
right answer when one row is the whole invariant.**

---

## MVCC, and why `VACUUM` exists

**Multi-Version Concurrency Control.** When you `UPDATE` a row, Postgres does
not overwrite it. It writes a **new tuple** and marks the old one dead. Readers
keep seeing whichever version was current when their snapshot was taken.

```
UPDATE jobs SET state='running' WHERE id='job_1';

heap:   [v1 state='open']   [v2 state='running']
                     ↑ dead      ↑ live
```

Consequences you should internalise:

- **Readers never block writers, and writers never block readers.** A long
  analytics scan does not stall the API's writes.
- **Each UPDATE is storage growth**, even if the row shrinks.
- **Old versions must eventually go**, or the table grows without bound and the
  planner's estimates drift.

That cleanup is `VACUUM`:

```sql
VACUUM ANALYZE jobs;   -- one-off
VACUUM FULL jobs;      -- rebuilds + takes an exclusive lock. Rare.
```

`VACUUM` marks dead tuples reusable; `ANALYZE` updates planner statistics.
**Autovacuum** runs both automatically. On Neon, managed autovacuum runs
continuously and you rarely invoke it by hand — but the reason it exists is the
same: MVCC leaves debris.

One MVCC detail that bites: a dead-but-unvacuumed row still has to be stepped
over. A table that has had millions of updates and never been vacuumed has a
bloat factor, and a query touching 10 rows may read 10,000. **High `bloat` on
`usage_ledger` is worth checking**, since it is the highest-churn table in the
system.

---

## Connection pooling

Postgres forks a backend process per connection. Ten thousand connections is ten
thousand processes and ten thousand times the memory. Connections are expensive
and must be reused.

This repo's entire pooling configuration:

```ts
// apps/api/src/db/client.ts
export const pool = new pg.Pool({
  connectionString: getEnv().DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 15_000,
  idleTimeoutMillis: 20_000,
  keepAlive: true,
});

pool.on("error", (err) => {
  logger.error({ err }, "idle pg client error");
});
```

**`max: 10` — why ten.** The comment gives the Neonspecific reasons:

```ts
/**
 * Neon pool settings: longer connect timeout for cold compute wake-ups,
 * idle timeout below Neon's server-side drop, and keepalive so half-open
 * sockets don't poison the pool. Idle client errors must be handled or
 * Node will crash the process.
 */
```

Read the numbers as four separate constraints:

| Setting | Value | Because |
|---|---|---|
| `max: 10` | 10 concurrent connections | Two processes (API + worker) × 5, against a pooled Neon endpoint that multiplexes anyway. Postgres degrades badly past a few hundred backends |
| `connectionTimeoutMillis` | 15 s | Neon's compute **suspends** when idle. The first request after a suspend pays a cold start |
| `idleTimeoutMillis` | 20 s | Sits *below* Neon's server-side idle drop, so the client closes first and never sees a server hangup |
| `keepAlive: true` | on | TCP keepalives detect half-open sockets instead of hanging forever |

**The `pool.on("error")` handler is not decoration.** An idle client in the pool
that errors with no listener emits an unhandled `'error'` event and **crashes the
Node process**. The API goes down because a database connection aged out.

### Why a serverless database changes pooling

On a long-lived VPS, one Node process holding 10 connections is exactly right —
you know how many API processes there are and multiply.

Serverless Postgres removes the connection count as a stable number. It scales
compute to zero, then wakes on demand, and you pay for compute-time not
connection-time. The usual answers:

1. **A pooled endpoint** (Neon's default). Many clients share a small number of
   real backends. `connectionString` points at it — which this repo does, and
   which is why `max: 10` is safe rather than reckless.
2. **A transaction-mode pooler** (PgBouncer `transaction` mode). The connection
   is returned after every transaction, so thousands of *concurrent* clients
   need tens of sockets. **It breaks anything session-scoped:** `SET` without
   `SET LOCAL`, advisory locks, `LISTEN`, cursors, and temp tables.
3. **A driver built for it** (`@neondatabase/serverless`, HTTP or WebSocket
   transport). This repo does **not** use it — it uses stock `pg` against a
   pooled endpoint, which is the more portable choice and costs a little latency.

---

## Row-level security: the concept, and what this repo actually does

**RLS is a Postgres feature that filters rows per-database-user, inside the
database.** You attach a policy to a table and Postgres rewrites every query:

```sql
-- teaching example: enable, then restrict
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON jobs
  USING (workspace_id = current_setting('app.workspace_id')::text);
```

The payoff is that the isolation **cannot be forgotten**. Every query in the
application — Drizzle, raw SQL, a psql session, a future service — is filtered.
One forgotten `WHERE` clause becomes a defence-in-depth layer rather than a
data breach.

**Verified for this repository:**

- Every table in every `apps/api/drizzle/meta/*_snapshot.json` snapshot carries
  `"isRLSEnabled": false`.
- There is **no `CREATE POLICY`** and **no `ENABLE ROW LEVEL SECURITY`** in any
  of the 33 migrations.
- Every foreign key is generated unqualified by role, with no
  `FORCE ROW LEVEL SECURITY` anywhere.

**So: this repo does not use RLS. Tenancy is enforced entirely by application
`WHERE` clauses.**

Which means the guarantee is only as strong as the discipline:

```ts
// the pattern, repeated on every tenant-scoped query
.where(and(eq(agentRuns.agentId, agentId), eq(agentRuns.workspaceId, workspaceId)))
```

One omitted `eq(…workspaceId…)` and the tenant boundary is gone, with no
database-level backstop. The defence in place is:

1. **Index shape** — the composite indexes lead with `workspace_id`, so the
   planner has no fast path for a workspace-agnostic query.
2. **Tests** — `apps/api/src/test/security-hardening.test.ts` and
   `hardening.test.ts` probe cross-tenant access.
3. **Code review** — every single query is three lines and the pattern is
   visible.

That is a real defence, and it is what most production applications do. But it
is worth stating the trade plainly: **RLS would move this invariant from
"everyone remembers" to "the database guarantees it"**, at the cost of a
non-superuser role per tenant-scope and `SET LOCAL app.workspace_id` in every
transaction. For a codebase where tenancy is the product's core promise, that
is a change worth considering — not one to assume has been made.

---

## Extensions

An extension adds types, functions and operators to Postgres. In this repo,
exactly one:

```sql
-- apps/api/drizzle/0000_naive_lady_vermin.sql, line 2 — the first statement
-- Enable pgvector before any table uses the vector type.
CREATE EXTENSION IF NOT EXISTS vector;
```

`IF NOT EXISTS` makes it re-runnable, which is why it is in migration `0000`
rather than a later one — nothing can reference `vector` before that line.

What pgvector adds: a `vector(n)` column type, distance operators
(`<->`, `<=>`, `<#>`) and index access methods. The schema uses the cosine
operator class:

```ts
// apps/api/src/db/schema/memory.ts:45
embedding: vector("embedding", { dimensions: 1536 }).notNull(),
```

```ts
// apps/api/src/db/schema/memory.ts:53
index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
```

and the query side:

```ts
// apps/api/src/services/memory/embed.ts:104
const distance = cosineDistance(memoryEmbeddings.embedding, opts.vector);
```

`cosineDistance` is an alias for `embedding <=> $1`, and `orderBy(asc(distance))`
means "most similar first". `1 - distance` becomes a 0..1 score. HNSW makes that
ordering an index walk rather than a full scan. The other half — ingestion,
hybrids, and why embeddings and keyword search are both needed — is the subject
of the vectors chapter, which is not written yet.

Note the defensive shape around it:

```ts
} catch (err) {
  logger.warn({ err }, "pgvector similarity query failed; skipping semantic results");
  return { hits: [], ok: false };
}
```

**Semantic search degrades to "no semantic results", never to an error page.**
That is the right failure mode for an optional feature, and it is also why the
test suite runs PGlite with the `pglite-pgvector` build: the tests exercise the
real operator, so this path is not dead code in CI.

Other extensions worth knowing exist and are **not** installed here: `pg_trgm`
(for indexed `ILIKE '%…%'`), `citext` (case-insensitive text), `postgis` (geo).
If a query pattern in this repo ever gets slow, `pg_trgm` is the first thing
to try for the `ILIKE` searches in `services/search/keyword.ts`.

---

## A summary to remember

| Concept | The one thing |
|---|---|
| Why Postgres | MVCC, transactions, FK cascades, pgvector. Not `jsonb` alone |
| Schemas | Everything is `public`. No `CREATE SCHEMA`, no `search_path` |
| `jsonb` | Parsed, indexable, normalises duplicates. 37 columns here, 0 `json` |
| `.$type` | A compile-time claim. Still check at runtime — `usage.ts:233` does |
| Index cost | Every write maintains every index. 151 of them |
| Composite index | Leftmost-prefix. Must lead with the column you filter on |
| Partial index | `WHERE status='pending'` — enforce the invariant that actually holds |
| Expression index | `COALESCE(col,'')` to make `NULL` dedupe. See `usage_rollups_dim_uq` |
| `EXPLAIN ANALYZE` | Estimates lie until it runs. Compare `cost=` to `actual time=` |
| `Seq Scan` | Correct on small tables. Only bad when it returns few rows slowly |
| `workspace_id` index | 68 tables. Not for speed — for planner correctness |
| `CASCADE` | 118 clauses. Deleting a workspace deletes its world |
| `SET NULL` | On the ledger and activity events: lose the link, not the record |
| No `CHECK` constraints | A real gap. `$type` is not enforcement |
| Transactions | Callback form. Delete+insert in `rollup.ts:55` must be atomic |
| Compare-and-set | One atomic `UPDATE … WHERE <check>` beats read-then-write. `jobs.ts:493` |
| `read committed` | The default. Non-repeatable reads and phantoms are possible |
| Write skew | Both checks pass, invariant breaks. `repeatable read` does **not** stop it |
| MVCC | `UPDATE` writes a new tuple. Old ones need `VACUUM` |
| Pooling | `max: 10` because Neon is pooled. `pool.on("error")` prevents a crash |
| Serverless pooling | Transaction mode breaks session state. This repo uses a pooled endpoint |
| RLS | **Not used here.** `isRLSEnabled: false` everywhere; app `WHERE` clauses enforce it |
| Extensions | `CREATE EXTENSION IF NOT EXISTS vector` in `0000`. One, and it is first |

---

**Next:** back to the [Chapter 4 index](README.md).

Or go to Chapter 5 — Infrastructure, which is not written yet either.
