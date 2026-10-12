# 01 — SQL fundamentals

**Read this when:** you can write TypeScript but have not used SQL seriously, and
you are about to read `apps/api/src/services/` — where most of the product's
actual behaviour lives inside query builders.

Every example is either lifted from this repository or marked *teaching
example*. Where the repo does something the way this chapter says not to, that
is called out explicitly.

---

## What a database actually is

A database is a program that stores bytes on disk and will not let two
concurrent callers corrupt them. That is the whole product. Everything else —
tables, indexes, transactions — is in service of that promise.

The mental model most programmers need:

```
┌──────────────────────────── database ─────────────────────────────┐
│  schema (a namespace, default: "public")                          │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │ table: jobs          ← named set of columns + constraints     │  │
│  │ ┌────────────────────────────────────────────────────────┐   │  │
│  │ │ row  │ job_k3v9… │ ws_abc │ running │ 4_200_000 │ …  │   │  │  │
│  │ │ row  │ job_m2p7… │ ws_abc │ open    │      null │ …  │   │  │  │
│  │ │ row  │ job_z91c… │ ws_def │ failed  │  880_000 │ …  │   │  │  │
│  │ └────────────────────────────────────────────────────────┘   │  │
│  └──────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────┘
```

- **Table** — a named shape. Columns have fixed types.
- **Row** — one fact. In Postgres a row is physically independent of every other
  row; there is no "row 5" you can point at.
- **Column** — one attribute, with a declared type.
- **Schema** — a namespace of tables. See [02 — Postgres](02-postgres.md).

There is no ordering guarantee without `ORDER BY`. None. Every example that
matters here has one.

---

## Data types, and why the choice is permanent

### `text` — the default for identifiers and prose

Postgres `text` is the workhorse. It is not "a string type", it is *the* string
type — `varchar(n)` is a `text` with a length check bolted on.

This repo uses `text` for **every primary key**:

```ts
// apps/api/src/db/schema/_helpers.ts
export function idColumn(prefix: string) {
  return text("id").primaryKey().$defaultFn(() => createId(prefix));
}
```

which emits `"id" text PRIMARY KEY NOT NULL` and the value is `job_k3v9x2mq…`.

Why not a UUID? A native `uuid` column is 16 bytes binary and gives you
`gen_random_uuid()` for free. A prefixed text id is ~22 bytes, costs more to
index, but is **self-describing in a log line**: `ws_abc123` tells you it is a
workspace at a glance, before you have opened the table. That is a real
trade, and this repo made it deliberately. There are zero `uuid()` declarations
in the schema.

### `integer` — 32-bit signed, max ≈ 2.1 billion

```ts
inputTokens: integer("input_tokens").notNull().default(0),
position: integer("position").notNull().default(0),
```

Fine for counts, positions, HTTP status codes, percentages. Token counts fit
comfortably.

### `bigint` — 64-bit signed, max ≈ 9.2 × 10^18

```ts
/** Money column: integer MICRO-DOLLARS ($1 = 1_000_000), never floats.
 *  bigint because monthly workspace spend can exceed int4 range. */
export function microDollars(name: string) {
  return bigint(name, { mode: "number" });
}
```

Money is `bigint` for the same reason a counter that will be incremented for a
year is `bigint`: it is cheap insurance and costs one extra byte.

`mode: "number"` is the important part. By default Drizzle returns a
JavaScript `bigint`, which breaks every arithmetic operator. With
`mode: "number"` you get a plain `number` — convenient, and safe as long as the
value stays under 2^53-1 ≈ 9.0 × 10^15 micro-dollars (~$9 trillion).

### `numeric` — exact decimal, arbitrary precision

The textbook answer for money. It does not exist in this schema. See
[Chapter 4 README](README.md) for why `bigint` micro-dollars was chosen instead.

### `boolean` — true / false / null

```ts
autoSwitch: boolean("auto_switch").notNull().default(true),
requiresApproval: boolean("requires_approval").notNull().default(false),
```

### `timestamp` vs `timestamptz` — the confusion that costs a day

This is the most consequential type choice, and the names make it worse.

- `timestamp` (no tz) stores **wall-clock time with no reference point**.
  `2026-07-14 09:00:00` is meaningless until you know whose 09:00 it was.
- `timestamptz` stores a **point on the timeline** — internally UTC. When you
  read it back, Postgres renders it in the session's `TimeZone`.

```ts
createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
```

Every timestamp in this repo is `timestamptz`. Every single one.

The dangerous part: **`timestamptz` does not store the timezone you typed.** It
normalises to UTC; display conversion happens at read time. So `created_at` from
two servers in different regions compare correctly — that is the point — but the
string you see is not the string you wrote.

The rule this repo follows: **store UTC, format in the client.**

```ts
// apps/api/src/services/budgets/usage.ts:16
const to = now.toISOString().slice(0, 10);          // UTC day, always
```

`toISOString()` is UTC by specification. A user's "spend today" means their
midnight, which may be a different day in UTC — and billing must not depend on
where the user sits. Learning that later and retro-fitting it across a ledger is
a data migration.

### `jsonb`, arrays, and `date`

```ts
detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
permissions: text("permissions").array().notNull().default([]),
day: date("day").notNull(),                          // usage_rollups — no time part
```

37 jsonb columns and 5 array columns exist across the schema. Both are the right
tool when the shape genuinely varies and you never filter on it. Both are the
wrong tool when they dodge designing a table — see
[02 — Postgres](02-postgres.md) for the cost.

### Quick reference

| Type | Use for | Trap |
|---|---|---|
| `text` | Names, ids, prose, enums stored as text | No length limit by default |
| `integer` | Counts, positions, percentages | Overflows at 2.1 billion |
| `bigint` | Money in micros, lifetime counters | Returns JS `bigint` unless `mode: "number"` |
| `numeric` | Exact decimals | Slower; unused here |
| `boolean` | True/false flags | Three states, not two |
| `timestamptz` | **Every** instant | Stores UTC, renders locally |
| `date` | Calendar days, no time | `day` in `usage_rollups` is one |
| `jsonb` | Variable-shape blobs | No schema, no referential integrity |
| `text[]` | Short whole-list reads | Cannot use b-tree for containment |

---

## NULL and three-valued logic

`NULL` means **"no value"** — not zero, not `false`, not `''`. The distinction
matters because SQL has **three** truth values, not two.

```sql
-- teaching example
SELECT NULL = NULL;      -- NULL   (not TRUE, not FALSE)
SELECT NULL = 1;        -- NULL
SELECT 1 = 1;           -- TRUE
SELECT NULL AND FALSE;  -- FALSE  ← short-circuit rescues us
SELECT NULL AND TRUE;   -- NULL
SELECT NULL OR TRUE;    -- TRUE
SELECT NULL OR FALSE;   -- NULL
```

The logic is ordinary, with a third value:

| | `FALSE` | `TRUE` | `NULL` |
|---|---|---|---|
| `AND FALSE` | FALSE | FALSE | **FALSE** |
| `AND TRUE` | FALSE | TRUE | **NULL** |
| `OR TRUE` | TRUE | TRUE | **TRUE** |
| `OR FALSE` | FALSE | TRUE | **NULL** |

### The bug everyone hits once

```sql
SELECT * FROM jobs WHERE parent_agent_id = NULL;   -- ✗ ZERO ROWS. Always.
SELECT * FROM jobs WHERE parent_agent_id IS NULL;  -- ✓
```

Why: `NULL` means unknown, and "unknown = unknown" is unknown, not true. `WHERE`
keeps only rows where the condition is **definitely true**.

`IS NULL` is not sugar. It is the only way to ask the question, and it is the
one operator whose three-valued logic is one-valued.

**Three consequences you will actually hit in this codebase:**

1. **`COUNT(col)` ignores NULLs; `COUNT(*)` does not.**

   ```sql
   -- teaching example
   SELECT count(*) AS rows,       -- every row
          count(project_id) AS keyed  -- only rows where project_id is set
   FROM usage_ledger;
   ```

   This is why you will see `count(*)::int` and not `count(x)` in every
   aggregate in `apps/api/src/services/`.

2. **`NULL = NULL` is NULL, so `NULL <> NULL` is *not* true.** A standard SQL
   join or dedupe that compares two nullable columns will not match them.

3. **`NOT IN` with a NULL in the list returns nothing.** This one is a genuine
   production footgun:

   ```sql
   SELECT * FROM t WHERE x NOT IN (1, 2, NULL);   -- ✗ ZERO ROWS, forever
   ```

   `x <> 1 AND x <> 2 AND x <> NULL` — the last term is never TRUE, so nothing
   survives. Use `NOT EXISTS` or `COALESCE` instead.

The real nullable-column pattern here is in `jobs`:

```ts
blockedReason: text("blocked_reason"),   // null unless status is "blocked"
```

and it is queried with `isNull`, never `= null`:

```ts
// apps/api/src/services/memory/embed.ts:162
.where(isNull(memoryEmbeddings.memoryId))
```

`IS NOT NULL` is also valid SQL, and is the right spelling for "has this been
done yet".

---

## SELECT, WHERE, ORDER BY, LIMIT/OFFSET

The clauses run in **this order**, no matter how you write them. You cannot
`WHERE` on an alias you defined in `SELECT`, because filtering happens before
projection.

```sql
SELECT  column, expression AS alias
FROM    table
WHERE   row filter          -- 1. drop rows
GROUP BY ...                -- 2. collapse into groups
HAVING   group filter       -- 3. drop groups
ORDER BY ...                -- 4. sort
LIMIT n OFFSET m            -- 5. slice
```

Real, from `apps/api/src/services/jobs/jobs.ts`:

```ts
export async function listAgentRuns(
  workspaceId: string,
  agentId: string,
  limit = 30,
  offset = 0,
) {
  return db.query.agentRuns.findMany({
    where: and(eq(agentRuns.agentId, agentId), eq(agentRuns.workspaceId, workspaceId)),
    orderBy: [desc(agentRuns.createdAt)],
    limit,
    offset,
  });
}
```

emits roughly

```sql
SELECT * FROM ai_agent_runs
WHERE agent_id = $1 AND workspace_id = $2
ORDER BY created_at DESC
LIMIT 30 OFFSET 0;
```

Three things to notice. `orderBy` exists, so the result is stable. `limit` and
`offset` are bound as **parameters**, never interpolated. And `workspaceId` is
in the `WHERE` — that is the tenancy filter, and every single query in this repo
carries one.

**`OFFSET` is O(n).** `OFFSET 100000` makes Postgres generate and throw away
100,000 rows. For deep pagination, keyset pagination is the correct shape:

```sql
-- teaching example: page by (created_at, id) instead of by offset
WHERE (created_at, id) < ($1, $2)
ORDER BY created_at DESC, id DESC
LIMIT 30;
```

The `id` tiebreaker matters: `created_at` alone is not unique, and without it
rows can be skipped or repeated across pages.

---

## Filtering

### Comparison

`=  <>  <  <=  >  >=` — plus `<>` for "not equal" (`!=` works in Postgres but
`<>` is standard). And `IS DISTINCT FROM`, which is the NULL-safe comparison:

```sql
-- teaching example
WHERE parent_agent_id IS DISTINCT FROM NULL   -- "is not null", NULL-safe
```

### AND / OR / NOT, and the precedence bug

**`AND` binds tighter than `OR`.** This is arithmetic precedence, exactly like
`*` before `+`, and it causes the same class of bug.

```sql
-- teaching example: you want running OR blocked jobs for ws_abc
WHERE workspace_id = 'ws_abc' AND state = 'running' OR state = 'blocked'
--   parses as:  (workspace_id = 'ws_abc' AND state = 'running')
--            OR (state = 'blocked')
-- → leaks EVERY workspace's blocked jobs
```

That is a cross-tenant data leak, and it is one pair of parentheses away from
production. The fix is not optional:

```sql
WHERE workspace_id = 'ws_abc' AND (state = 'running' OR state = 'blocked')
```

**Rule: parenthesise any mixed `AND`/`OR` even when it is obvious.** `NOT` binds
tightest of all, so `NOT a = b` parses as `NOT (a = b)`, not `(NOT a) = b`.

The real `OR` usage in this repo, correctly bracketed:

```ts
// apps/api/src/services/search/keyword.ts:45
or(
  ilike(prompts.title, pattern),
  ilike(prompts.description, pattern),
  ilike(promptVersions.body, pattern),
)
```

composed with `and(eq(prompts.workspaceId, opts.workspaceId), …)` — and the
`or(...)` *is* the parenthesised argument. `and()`/`or()` in Drizzle take
variadic arguments, so the bracketing is structural rather than something you
have to remember.

### `IN`

```ts
// apps/api/src/services/memory/embed.ts:140
.where((m, { inArray }) => inArray(m.id, ids))
```

```sql
WHERE id IN ($1, $2, $3)
```

Use `IN` for membership in a **list of values**. Do not use `IN` with a subquery
you meant to write as a join — you almost always want the join.

### `BETWEEN`

```sql
-- teaching example: a UTC day, half-open so adjacent days never double-count
WHERE day BETWEEN '2026-07-01' AND '2026-07-31'
```

`BETWEEN` is **inclusive on both ends**, which is the bug. Two adjacent ranges
overlap on the boundary row. This repo avoids it by using explicit half-open
comparisons on timestamps:

```ts
// apps/api/src/services/budgets/rollup.ts:47
.where(and(gte(usageLedger.createdAt, start), lt(usageLedger.createdAt, end)))
```

`>= start AND < end` never overlaps and never gaps. That is the pattern to copy.
There is no `between()` call anywhere in this repo, and that is why.

### `LIKE` / `ILIKE`

`LIKE` is case-sensitive, `ILIKE` is not.

```sql
WHERE title LIKE '%refactor%'       -- case-sensitive
WHERE title ILIKE '%refactor%'      -- case-insensitive
```

`%` = any run of characters, `_` = exactly one.

The trap: `ILIKE '%x%'` **cannot use a b-tree index**, on any version of
Postgres. It is a full scan with a filter. Fine on a few thousand rows, a
liability on a few million. The real solution is a trigram index (`pg_trgm`) or
a full-text index. This repo has neither, and says so:

```ts
// apps/api/src/services/search/keyword.ts:11
 * Keyword search over prompts, sessions, memories, files, and agent runs
 * using Postgres ILIKE.
 * No special indexes required — works on Docker Postgres and the PGlite
 * test database.
```

That is a deliberate trade: correctness and portability over scale, with the
limit stated in the comment rather than discovered in production.

And the wildcard-stripping defence, which is a real one:

```ts
// apps/api/src/services/search/keyword.ts:236
export function escapeIlike(query: string): string {
  return query.replace(/[%_]/g, "");
}
```

Without it, a user typing `%` gets every row. With it, `%` is a literal
character. Note the value is still **bound as a parameter** — the escaping is
about wildcard semantics, not injection.

---

## Aggregates and GROUP BY

An aggregate collapses many rows into one number: `COUNT`, `SUM`, `AVG`,
`MIN`, `MAX`, `string_agg`.

The one rule: **every column in `SELECT` that is not inside an aggregate must
appear in `GROUP BY`.** Postgres enforces this. It is not bureaucracy — it is
the database refusing to pick a value from an arbitrary row in the group.

### The real one

`services/budgets/rollup.ts` — this recomputes a whole day of usage from the
immutable ledger.

```ts
const aggregated = await db
  .select({
    workspaceId: usageLedger.workspaceId,
    projectId: usageLedger.projectId,
    model: usageLedger.model,
    apiKeyId: usageLedger.apiKeyId,
    requests: sql<string>`count(*)::text`,
    inputTokens: sql<string>`coalesce(sum(${usageLedger.inputTokens}), 0)::text`,
    outputTokens: sql<string>`coalesce(sum(${usageLedger.outputTokens}), 0)::text`,
    costMicro: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)::text`,
  })
  .from(usageLedger)
  .where(and(gte(usageLedger.createdAt, start), lt(usageLedger.createdAt, end)))
  .groupBy(
    usageLedger.workspaceId,
    usageLedger.projectId,
    usageLedger.model,
    usageLedger.apiKeyId,
  );
```

```sql
SELECT workspace_id, project_id, model, api_key_id,
       count(*)                        AS requests,
       coalesce(sum(input_tokens), 0)  AS input_tokens,
       coalesce(sum(output_tokens), 0) AS output_tokens,
       coalesce(sum(cost_micro), 0)    AS cost_micro
FROM usage_ledger
WHERE created_at >= $1 AND created_at < $2
GROUP BY workspace_id, project_id, model, api_key_id;
```

Four dimensions, all four in `GROUP BY`. Each `::text` cast is there so the
`bigint` sum comes back as a string the driver will not mangle, then gets
`Number()`-ed in TypeScript. `coalesce(..., 0)` is because `SUM` over an empty
set is `NULL` — the same NULL problem as above, in aggregate clothing.

A simpler real one, `services/chat/store.ts`:

```ts
.select({
  sessionId: aiChatMessages.sessionId,
  messageCount: sql<number>`count(*)`,
  costMicro: sql<number>`coalesce(sum(${aiChatMessages.costMicro}), 0)`,
})
.from(aiChatMessages)
.where(inArray(aiChatMessages.sessionId, sessionIds))
.groupBy(aiChatMessages.sessionId);
```

One grouped query for N sessions instead of N queries. That is the point of
`GROUP BY` in an application: not reporting, but collapsing a round trip.

### `HAVING` — why not `WHERE`

`WHERE` filters **rows** before grouping. `HAVING` filters **groups** after.

```sql
-- teaching example
SELECT workspace_id, sum(cost_micro) AS total
FROM usage_ledger
WHERE created_at >= '2026-07-01'        -- only July rows feed the groups
GROUP BY workspace_id
HAVING sum(cost_micro) > 10_000_000;    -- only groups over $10 survive
```

You **cannot** write that second condition in `WHERE` — `cost_micro` is a single
row's value there, and the group does not exist yet.

Rule of thumb: **`WHERE` narrows what goes in, `HAVING` narrows what comes
out.** Use `WHERE` whenever you can; `HAVING` cannot use an index and runs after
all the work.

---

## Joins

A join combines two tables by matching a column. `LEFT JOIN` keeps all rows from
the left, `INNER JOIN` keeps only matches.

```
orders                 customers
┌────────────┐         ┌────────────┐
│ id │ cust  │         │ id │ name  │
├────────────┤         ├────────────┤
│  1│   2    │◄────────┤  2 │ Ada    │   match
│  2│   2    │◄────────┤            │
│  3│   9    │──X─────►│  (no 9)    │   no match
│  4│   7    │◄────────┤  7 │ Lin    │
└────────────┘         └────────────┘
```

```
INNER JOIN  →  orders 1, 2, 4        (order 3 dropped)
LEFT JOIN   →  orders 1, 2, 3, 4     (order 3 kept, customer columns NULL)
RIGHT JOIN  →  same as LEFT, reversed
FULL JOIN   →  every row from both, matched where possible
```

### A real LEFT JOIN — the anti-join pattern

`services/memory/embed.ts:157`, finding memories that have no embedding:

```ts
export async function findUnembeddedMemories(limit = 500): Promise<Array<{ id: string; workspaceId: string }>> {
  const rows = await db
    .select({ id: memories.id, workspaceId: memories.workspaceId })
    .from(memories)
    .leftJoin(memoryEmbeddings, eq(memoryEmbeddings.memoryId, memories.id))
    .where(isNull(memoryEmbeddings.memoryId))
    .limit(limit);
  return rows;
}
```

```sql
SELECT memories.id, memories.workspace_id
FROM memories
LEFT JOIN memory_embeddings ON memory_embeddings.memory_id = memories.id
WHERE memory_embeddings.memory_id IS NULL;
```

The trick: a `LEFT JOIN` keeps every left row and fills the right columns with
`NULL` when there is no match. `WHERE <right key> IS NULL` then keeps *only* the
non-matches. This is **the** SQL idiom for "things that should exist but don't",
and the `IS NULL` is mandatory — `= NULL` would return nothing at all.

### A real LEFT JOIN — optional related data

`services/search/keyword.ts:39`, searching across a prompt's *current version*:

```ts
const promptRows = await db
  .select({
    id: prompts.id,
    title: prompts.title,
    updatedAt: prompts.updatedAt,
    body: promptVersions.body,          // ← from the joined table
  })
  .from(prompts)
  .leftJoin(promptVersions, eq(promptVersions.id, prompts.currentVersionId))
  .where(
    and(
      eq(prompts.workspaceId, opts.workspaceId),
      isNull(prompts.archivedAt),
      or(
        ilike(prompts.title, pattern),
        ilike(prompts.description, pattern),
        ilike(promptVersions.body, pattern),
      ),
    ),
  )
  .orderBy(desc(prompts.updatedAt))
  .limit(opts.limit);
```

`LEFT` not `INNER`, because a prompt with no current version must still appear
in results if its *title* matches. With `INNER`, those rows vanish and the search
silently under-reports. `archivedAt` is also `IS NULL` — soft delete is
`IS NULL`, never `archived_at = false`.

### A real INNER JOIN

`services/admin/analytics.ts:66`, recent logins:

```ts
db
  .select({ id: sessions.id, email: users.email, name: users.name })
  .from(sessions)
  .innerJoin(users, eq(sessions.userId, users.id))
  .orderBy(desc(sessions.createdAt))
  .limit(50);
```

Here `INNER` is correct: a session row whose user is gone is unrenderable. And a
`sessions.user_id` FK with `ON DELETE cascade` means that cannot happen, so the
join can only ever match — which is exactly why `INNER` is the safe default when
a foreign key guarantees referential integrity.

The other joins in the repo:

| File | Join |
|---|---|
| `services/collections.ts:79` | `innerJoin(prompts, …)` |
| `services/prompts/clone.ts:35` | `innerJoin(collections, …)` |
| `services/email/notifications.ts:67` | `innerJoin(users, eq(users.id, workspaces.ownerUserId))` |

That is **7 joins in the entire application layer**. Most "relation" work here is
done with a grouped aggregate instead (`sessionExtras`) or a correlated subquery
(`agentUsage`). Not a rule — just the shape this codebase has.

### Join fan-out — the trap

Joins multiply rows. Two aggregates over a joined pair silently double:

```sql
-- teaching example: BROKEN
SELECT o.id, sum(i.amount), sum(p.total)
FROM orders o
JOIN invoices i ON i.order_id = o.id
JOIN payments p ON p.order_id = o.id
GROUP BY o.id;                    -- 3 invoices × 2 payments = 6 rows summed
```

Fix: aggregate in subqueries first, then join the single-row results. Or use
`count(DISTINCT o.id)`. **If a number looks too big, check for fan-out before
you check the arithmetic.**

---

## DISTINCT, and when it hides a bug

```sql
SELECT DISTINCT workspace_id FROM usage_ledger;   -- the 47 workspaces that spent
```

`DISTINCT` deduplicates the whole selected row. In Drizzle: `.selectDistinct()`.

It is also the most common way to paper over a real problem:

```ts
// teaching example — the tell
const rows = await db.select({ id: prompts.id }).from(prompts);
// …you now have 400 rows and there are 120 prompts.
// you add .selectDistinct() and "fix" it.
```

You did not fix it. You hid the join fan-out. The honest options are
`GROUP BY`, `DISTINCT ON`, or fixing the join.

`SELECT DISTINCT` also has a real cost: it forces a sort or hash over every
selected column. On a wide table that is expensive, and the planner often
prefers a sequential scan over an index scan because of it.

**This repo contains zero `DISTINCT` calls in the application layer.** When it
wants uniqueness it uses a unique index — which is enforced by the database
rather than requested per query.

---

## Subqueries vs CTEs

Both let you build a query in stages. A subquery is a query inside another:

```sql
-- teaching example: workspace IDs that have spent money
SELECT name FROM workspaces
WHERE id IN (
  SELECT workspace_id FROM usage_ledger WHERE cost_micro > 0
);
```

A **CTE** (`WITH`) names a stage and then refers to it by name:

```sql
WITH spend AS (
  SELECT workspace_id, sum(cost_micro) AS total
  FROM usage_ledger
  GROUP BY workspace_id
)
SELECT w.name, s.total
FROM workspaces w
JOIN spend s ON s.workspace_id = w.id
ORDER BY s.total DESC;
```

Prefer CTEs when the query is more than a screen long, when the same stage is
referenced twice, or when the steps read like sentences. In Postgres 12+ a
non-recursive `WITH` is inlined into the main query by the planner, so `WITH`
costs nothing for readability.

**There are zero `WITH` clauses in this repository.** The equivalent work is
done in two steps in TypeScript — which is easier to test, and easier to
instrument. That is a real style choice, not an oversight.

### The subquery that *is* real: `agentUsage`

`services/agents/agents.ts:321` answers "how many runs, how much spend, and what
happened last time" per agent, in one round trip:

```ts
const rows = await db
  .select({
    agentId: agentRuns.agentId,
    runCount: sql<number>`count(*)::int`,
    totalCostMicro: sql<number>`coalesce(sum(cost_micro), 0)::int`,
    lastRunStatus: sql<string | null>`(
      SELECT status FROM ai_agent_runs last_r
      WHERE last_r.agent_id = ai_agent_runs.agent_id
        AND last_r.workspace_id = ai_agent_runs.workspace_id
      ORDER BY last_r.created_at DESC, last_r.id DESC
      LIMIT 1
    )`,
  })
  .from(agentRuns)
  .where(eq(agentRuns.workspaceId, workspaceId))
  .groupBy(agentRuns.agentId);
```

```sql
SELECT agent_id,
       count(*)::int AS run_count,
       coalesce(sum(cost_micro), 0)::int AS total_cost_micro,
       ( SELECT status FROM ai_agent_runs last_r
         WHERE last_r.agent_id = ai_agent_runs.agent_id
           AND last_r.workspace_id = ai_agent_runs.workspace_id
         ORDER BY last_r.created_at DESC, last_r.id DESC
         LIMIT 1 ) AS last_run_status
FROM ai_agent_runs
WHERE workspace_id = $1
GROUP BY agent_id;
```

That inner query is a **correlated subquery**: it references the outer row, so
it runs once per group. Postgres will usually turn it into a lateral join
internally. The `, id DESC` tiebreaker is the same keyset-pagination discipline
as before — `created_at` alone can tie.

This is also the exact query a window function was invented for. Hold that
thought.

---

## Window functions

**This repository currently uses zero window functions.** Not because they are
unnecessary, but because the queries are small enough that the alternative —
a correlated subquery, as above — is clear enough. You should still learn them:
they are the most valuable thing in SQL and the reason SQL has an `ORDER BY` you
can use *inside* an aggregate query.

### The idea

`GROUP BY` collapses rows. A **window function** does not — every input row
survives, and the window function is computed over a named *window* of related
rows.

```sql
function() OVER (PARTITION BY a ORDER BY b)
           └─ rows are grouped into partitions by `a`
                 └─ within each partition, ordered by `b`
```

The window has its own `ORDER BY`. That is the whole difference, and it is what
unlocks "compare each row to its neighbours".

### `ROW_NUMBER()` — the one you will use most

```sql
-- teaching example: most recent run per agent
SELECT * FROM (
  SELECT r.*,
         row_number() OVER (PARTITION BY agent_id ORDER BY created_at DESC, id DESC) AS rn
  FROM ai_agent_runs r
) t
WHERE t.rn = 1;
```

The wrapper is mandatory: you cannot `WHERE row_number() = 1` in the same
`SELECT`, because `WHERE` runs before window functions are computed.

Applied to the real `agentUsage` query, `lastRunStatus` becomes:

```sql
first_value(status) OVER (PARTITION BY agent_id ORDER BY created_at DESC, id DESC)
```

with the whole thing wrapped so you can filter `rn = 1`. Which is more words,
and faster on a large table, and it is why the repo has not needed it yet.
Honest trade.

### `RANK()` and `DENSE_RANK()`

```sql
-- teaching example
SELECT model, cost_micro,
       rank()         OVER (ORDER BY cost_micro DESC) AS rnk,   -- 1,2,2,4
       dense_rank()   OVER (ORDER BY cost_micro DESC) AS drnk,  -- 1,2,2,3
       row_number()   OVER (ORDER BY cost_micro DESC) AS rn     -- 1,2,3,4
FROM usage_rollups;
```

Ties: `ROW_NUMBER` breaks them arbitrarily (and **non-deterministically** —
add a tiebreaker or you get different answers on different days). `RANK` gives
the same number to ties and skips. `DENSE_RANK` gives the same number and does
not skip. For a "top models by spend" panel, `DENSE_RANK` is usually what you
meant.

### `LAG()` / `LEAD()` — row-to-row comparison

```sql
-- teaching example: day-over-day spend change
SELECT day, cost_micro,
       lag(cost_micro)  OVER w AS prev_day,
       lead(cost_micro) OVER w AS next_day,
       cost_micro - lag(cost_micro) OVER w AS delta
FROM usage_rollups
WINDOW w AS (PARTITION BY workspace_id ORDER BY day)
```

`WINDOW w AS (...)` names the window once instead of repeating it — worth using
the moment you have three of them.

A real use in this codebase's spirit, applied to the rollup:

```sql
-- teaching example: cumulative monthly spend, straight from the ledger
SELECT created_at,
       sum(cost_micro) OVER (
         PARTITION BY workspace_id
         ORDER BY created_at
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS running_total_micro
FROM usage_ledger;
```

That last clause matters. The default window frame is `RANGE BETWEEN UNBOUNDED
PRECEDING AND CURRENT ROW`, which with ties in `ORDER BY` lumps **all** tied rows
together and gives them the same running total. `ROWS` forces one row at a time.
Any running-total query needs `ROWS`, always.

### The pattern this repo would use one

The most valuable thing you can build with window functions is a running total,
and this repo has a natural candidate: the monthly spend number in the budget
UI. Today it is read from a Redis counter (`budget:{ws}:monthly:{period}`) and
reconciled from a `SUM`. `SUM(...) OVER (PARTITION BY workspace_id ORDER BY
created_at ROWS ...)` over `usage_ledger` gives the same curve directly from the
immutable source — at a real scan cost, which is exactly why the pre-aggregated
`usage_rollups` table exists. Both are legitimate; knowing the difference is
the skill.

---

## Upsert: INSERT … ON CONFLICT

An upsert is "insert this row, or update it if it is already there" — in **one
atomic statement**. It is the correct answer to almost every "did we already do
this?" question, because check-then-act has a gap between the two halves.

### The real one: provider key health

`services/chat/health.ts:93`:

```ts
export async function markKeyHealthy(id: KeyHealthIdentity): Promise<void> {
  await db
    .insert(providerKeyHealth)
    .values({
      workspaceId: id.workspaceId,
      provider: id.provider,
      keyId: id.keyId,
      keyHint: id.keyHint,
      status: "healthy",
      consecutiveFailures: 0,
      lastStatusCode: null,
      lastErrorCode: null,
      lastErrorAt: null,
      cooldownUntil: null,
    })
    .onConflictDoUpdate({
      target: [
        providerKeyHealth.workspaceId,
        providerKeyHealth.provider,
        providerKeyHealth.keyHint,
      ],
      set: {
        keyId: id.keyId,
        status: "healthy",
        consecutiveFailures: 0,
        lastStatusCode: null,
        lastErrorCode: null,
        lastErrorAt: null,
        cooldownUntil: null,
      },
    });
}
```

```sql
INSERT INTO provider_key_health
  (workspace_id, provider, key_id, key_hint, status, consecutive_failures, …)
VALUES ($1, $2, $3, $4, 'healthy', 0, …)
ON CONFLICT (workspace_id, provider, key_hint) DO UPDATE
SET key_id = $3, status = 'healthy', consecutive_failures = 0, …;
```

**`target` must match a unique index.** And it does:

```ts
// apps/api/src/db/schema/chat.ts:107
uniqueIndex("provider_key_health_workspace_key_hint_uq").on(t.workspaceId, t.provider, t.keyHint),
```

Three details that make this correct:

1. **The row might not exist.** First call for a key: insert. Subsequent calls:
   update. One statement handles both — no read, no race.
2. **`set` must be explicit.** `DO UPDATE SET key_hint = EXCLUDED.key_hint` is
   the common lazy form and it is almost always wrong; it rewrites every column
   from the proposed row, including ones the caller did not intend to change.
   Here `status` is derived from an HTTP status code, so the code owns the whole
   update.
3. **The `keyHint` is the identity, not `keyId`.** Platform keys have
   `keyId = null`, and `NULL` never matches in a unique index. `keyHint` is
   `"platform:<provider>"` for those — see the comment on `providerKeyHealth`:
   *"Platform env keys have keyId = null and keyHint = 'platform:<provider>'."*

### `DO NOTHING` — the other half

```ts
// apps/api/src/services/email/notifications.ts:40
.onConflictDoNothing({ target: emailEvents.dedupeKey })
```

```sql
INSERT INTO email_events (…, dedupe_key) VALUES (…)
ON CONFLICT (dedupe_key) DO NOTHING;
```

The row is inserted if it is new; otherwise nothing happens and **no error is
raised**. Used wherever "did we already send this?" is the question. The
comment on the waitlist route says it plainly:

```ts
// onConflictDoNothing: re-subscribing returns success, not a 500.
```

One pattern worth copying, from `services/budgets/enforce.ts:135`:

```ts
const [created] = await db.insert(budgets).values({…}).onConflictDoNothing().returning();
row = created ?? (await db.query.budgets.findFirst({ where: … }));
```

`.returning()` gives you the row if the insert won. If `created` is undefined
you lost the race, and you re-read. **That is still correct** because both
branches converge on the same value — unlike a bare read-then-write.

---

## DELETE without WHERE

```sql
DELETE FROM jobs;              -- every job. every audit trail. every cost record.
```

There is no undo. `TRUNCATE` is faster and equally final.

This repo's defence is structural: every destructive call passes an explicit
`eq(...workspaceId, workspaceId)`, and `.returning()` is used to learn whether
anything matched:

```ts
// apps/api/src/services/agents/agents.ts:313
export async function deleteAgent(workspaceId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(agents)
    .where(and(eq(agents.id, id), eq(agents.workspaceId, workspaceId)))
    .returning({ id: agents.id });
  return rows.length > 0;
}
```

Two things to copy. The `workspace_id` in the `WHERE` is what stops
`deleteAgent(ws_A, id_B)` from deleting another tenant's agent. And
`.returning()` converts a silent no-op into a boolean the route can 404 on.

The one place that intentionally deletes a lot, `services/budgets/rollup.ts:56`,
wraps it in a transaction so the delete and the re-insert are one unit:

```ts
await db.transaction(async (tx) => {
  await tx.delete(usageRollups).where(eq(usageRollups.day, day));
  if (aggregated.length > 0) { await tx.insert(usageRollups).values(…); }
});
```

---

## Parameterised queries, and why string interpolation is injection

```sql
-- ✗ INJECTION. `; DROP TABLE jobs; --` is data, and data is code here.
db.execute(`SELECT * FROM jobs WHERE title = '${userInput}'`);

-- ✓ The value is data. It can never be parsed as SQL.
db.execute(sql`SELECT * FROM jobs WHERE title = ${userInput}`);
```

When you interpolate, the database has no way to tell your SQL from the user's
text — it is all one string, parsed as one program. Parameters are sent on a
**separate channel** in the wire protocol. The planner sees a query template
with holes; the values are substituted after parsing, and a value can never
change the parse. That is the whole defence, and it is why the "escape your
quotes" advice fails: there are a dozen ways to break out, and the next one
gets invented.

This repo never interpolates. Even the raw-SQL escapes use tagged templates:

```ts
// apps/api/src/routes/sync/sync.ts:79
const result = await db.execute<{ max: number }>(
  sql`SELECT COALESCE(MAX(sequence), 0)::int AS max FROM sync_operations WHERE workspace_id = ${workspaceId}`,
);
```

`sql`…`` is a tag, not a string. `sql\`…${x}…\`` produces an object carrying the
SQL text and the bound parameters separately. Calling `sql()` on a plain string
would produce nothing useful — the type system enforces the tag form.

Two extra benefits of the same mechanism:

- **Prepared statements get cached**, so a hot query is parsed once.
- **Type checking.** `eq(agentRuns.workspaceId, workspaceId)` will not compile
  if `workspaceId` is not a `string` — it takes the column type. An f-string
  would happily interpolate a `Date`.

The one thing parameters do **not** do: make `ORDER BY ${columnName}` or a
table name safe. Identifiers cannot be bound as parameters. Those must come
from a hardcoded allowlist, never from user input.

---

## A summary to remember

| Concept | The one thing |
|---|---|
| No `ORDER BY`, no order | Postgres never promises row order. Always sort |
| `timestamp` vs `timestamptz` | Store UTC with tz; every timestamp here is `timestamptz` |
| `NULL` | Three-valued logic. `= NULL` never matches; use `IS NULL` |
| `SUM` of nothing | `NULL`. Always wrap aggregates in `coalesce(…, 0)` |
| `NOT IN` + a NULL | Returns zero rows, forever |
| `AND` beats `OR` | Parenthesise mixed logic — a missed bracket is a tenant leak |
| `BETWEEN` | Inclusive both ends. Prefer `>= start AND < end` |
| `ILIKE '%x%'` | Full scan. No b-tree can serve it |
| `GROUP BY` | Every non-aggregated column must be in it |
| `HAVING` | Filters groups; `WHERE` filters rows. Prefer `WHERE` |
| `LEFT JOIN … IS NULL` | The idiom for "rows that should exist but don't" |
| Join fan-out | Multiplies rows and silently inflates aggregates |
| `DISTINCT` | Usually hiding a bug. Use a unique index instead |
| Window functions | `OVER (PARTITION BY … ORDER BY …)` — rows survive, the frame is named |
| `row_number()` | Needs a wrapping subquery; add a tiebreaker or it is non-deterministic |
| Running totals | Always `ROWS BETWEEN`, not the default `RANGE` |
| `ON CONFLICT` | Atomic insert-or-update. `target` must match a unique index |
| `DO NOTHING` | "Have I already done this?" without a 500 |
| `DELETE` | Always a `WHERE`. Include `workspace_id`. Use `.returning()` |
| Parameters | Tagged `sql\`…${x}…\`` — values never reach the parser |

---

**Next:** [02 — Postgres](02-postgres.md) →
