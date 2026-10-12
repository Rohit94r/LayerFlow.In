# 04 — Migrations

**Read this when:** you are about to change a table, and you need to know that
`db:generate` is broken in this repository, that migrations are hand-written
SQL, that they are forward-only, and that they are deliberately **not** part of
the deploy path. Read this one twice — it is the chapter with the incident in it.

Every example is lifted from this repository or marked *teaching example*.

---

## What a schema migration is

A migration is **one ordered, immutable change to the shape of the database,
stored as a file and applied in order, exactly once, ever.**

Three properties make it a migration rather than "a script someone ran":

| Property | Why it matters |
|---|---|
| **Ordered** | There is a sequence. 0024 ran before 0025, on every environment, forever |
| **Immutable** | Once applied, the file never changes. Editing 0012 after production ran it means production and local now disagree permanently |
| **Recorded** | The database itself remembers which ones ran, in a table Drizzle calls `__drizzle_migrations` |

Immutability is the load-bearing one. It is what makes "the database is at
version 32" a sentence with a meaning, and it is why the `git revert` of a bad
migration is not a thing — you write a *new* one.

Version-controlled, because a database is state you cannot reconstruct from the
code. Ten people, one staging database, one production database, and a laptop
that has been offline for a week all have to converge. Files in git are the only
thing that makes convergence possible.

---

## This repository: 33 hand-written `.sql` files

```
apps/api/drizzle/
├── 0000_naive_lady_vermin.sql   ← the big one: 56 tables, all the indexes
├── 0001_equal_cobalt_man.sql
├── 0002_glorious_mister_fear.sql
├── 0003_token_savings.sql       ← hand-written, no snapshot
├── …
├── 0018_rag_indexes.sql
├── 0020_brave_starhawk.sql      ← the last drizzle-kit–generated migration
├── 0021_gateway_direct.sql      ← hand-written. Everything below is too.
├── …
└── 0032_job_approvals.sql       ← 46 lines, DO $$ FK guards, a journal entry
```

**33 files, tags `0000` through `0032`.** 89 tables, 24 modules. The naming is
drizzle-kit's (`0000_naive_lady_vermin`) for 0000–0020 and descriptive
(`0024_jobs`, `0027_job_blackboard`, `0031_job_agent_position`) for the
hand-written ones. The descriptive names are strictly better and you should
keep using them.

---

## THE BROKEN TOOL

### The headline

```json
// apps/api/package.json
"db:generate": "drizzle-kit generate",
"db:migrate": "drizzle-kit migrate",
"db:verify":  "tsx scripts/verify-migrations.ts",
```

**Do not run `db:generate` on this repository.** It will not fail loudly. It
will succeed, write a file, and produce a migration that fails against any
database that already has the schema — which is to say, every database that
matters.

The warning is already in three places and deserves to be in four:

- `README.md:166` — *"⚠️ `db:generate` does not currently work on this repo."*
- `ARCHITECTURE.md:167`
- `docs/STATUS.md:131` — *"`pnpm db:generate` is broken. The snapshot chain
  skips 0021–0031. Write migrations by hand."*
- `docs/DEPLOYMENT.md:217`

### The mechanism: what a snapshot chain is

`drizzle-kit generate` is a **diff engine**, not a schema compiler. It works
like this:

```
  src/db/schema/index.ts          ← the TypeScript schema (current truth)
            │
            │  diff()
            ▼
  meta/0020_snapshot.json          ← the last recorded shape of the database
            │
            │  difference
            ▼
  0033_some_name.sql              ← only what changed since 0020
```

Each migration produces a `_snapshot.json` recording the complete database
shape at that point, and each snapshot has a `prevId` pointing at the one before
it. The chain is how `generate` knows where to start. There is no way for it to
ask the live database — that would be `db:push`, which is a different and more
dangerous command.

**So: if the newest snapshot does not match the database, every difference
between them is emitted as a new migration.**

### What is actually in `meta/`

19 snapshot files exist. Read the chain:

| Snapshot | `prevId` | Tables |
|---|---|---:|
| `0000_snapshot.json` | `00000000-0000-0000-…` | 56 |
| `0001_snapshot.json` | ← 0000 | 56 |
| `0002_snapshot.json` | ← 0001 | 57 |
| `0004_snapshot.json` | ← 0002 | 58 |
| `0005` … `0015_snapshot.json` | ← chain continues | 59 → 76 |
| `0018_snapshot.json` | ← 0015 | 77 |
| `0019_snapshot.json` | ← 0018 | 79 |
| `0020_snapshot.json` | ← 0019 | **80** |

**Missing snapshots: 0003, 0016, 0017, and 0021 through 0032.**

Every one of those files was hand-written or hand-edited, and hand-writing a
migration does not produce a snapshot. The journal knows about all 33; the
snapshot chain stops at 0020.

### The symptom, precisely

The latest snapshot records a database of **80 tables**. The TypeScript schema
declares **89**. The difference is every table added by 0021–0032 — including
`jobs`, `job_agents`, `job_blackboard`, `job_handoffs`, `job_transitions`,
`job_approvals`, `waitlist_signups`, and the columns added to existing tables in
0030 and 0031.

`drizzle-kit generate` reads 0020 as "the database looks like this" and the
schema as "it should look like this", and dutifully writes the difference:

```sql
-- what db:generate EMITS (abbreviated, and never run this)
CREATE TABLE "jobs" ( … );                 -- ✗ already exists → error
CREATE TABLE "job_agents" ( … );           -- ✗ already exists → error
CREATE TABLE "job_approvals" ( … );        -- ✗ already exists → error
ALTER TABLE "job_agents" ADD COLUMN "position" integer;  -- ✗ already exists
…                                        -- …for all nine tables
```

Against a **live** database — local with real data, staging, production — the
first `CREATE TABLE` fails with `relation "jobs" already exists` and the whole
migration aborts. Against an **empty** database it would "succeed", creating
tables that migrations 0000–0020 already created. Which is the worst outcome: a
migration that silently reports success while doing the wrong thing.

**The consequence is the whole chapter:** migrations here are written by hand,
and that is not a stylistic preference. It is the only correct behaviour given a
snapshot chain that cannot be trusted.

### Fixing it (not done, and honestly not trivial)

The repair is to backfill snapshots — run `drizzle-kit generate` against a
database that is genuinely empty and reconcile, or hand-construct a
`0032_snapshot.json` by diffing `0020_snapshot.json` against the live schema.
That is real work with real risk, and nobody has done it. Until then:

> **Write the `.sql` by hand. Add the journal entry by hand. Run
> `pnpm --filter @layerflow/api db:verify`.**

---

## Reading a hand-written migration: `0032_job_approvals.sql`

The most recent migration, in full (46 lines). It is the best worked example of
the conventions in this repo.

```sql
-- Phase 6 — human approvals and resumable blocking.
--
-- Two things, and the second depends on the first:
--
--  1. `job_approvals` — a decision point a PERSON resolves. Distinct from the
--     `approver` agent role, which is just another model forming an opinion.
--
--  2. Two columns on `job_agents`:
--       requires_approval  the step must be signed off before the job continues
--       blocked_reason     why it is waiting, so the UI can say more than "blocked"
--
-- The partial unique index is the important one: at most ONE open decision per
-- step. Without it two people can approve the same draft in different tabs and
-- both decisions stand, and two things get shipped.
ALTER TABLE "job_agents" ADD COLUMN "requires_approval" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "job_agents" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "job_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"job_agent_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision_note" text,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_job_id_idx" ON "job_approvals" ("job_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_workspace_id_idx" ON "job_approvals" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_approvals_status_idx" ON "job_approvals" ("status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "job_approvals_open_per_agent_uq" ON "job_approvals" ("job_id","job_agent_id") WHERE status = 'pending';--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_job_id_jobs_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_workspace_id_workspaces_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_job_agent_id_job_agents_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT "job_approvals_job_agent_id_job_agents_id_fk" FOREIGN KEY ("job_agent_id") REFERENCES "public"."job_agents"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
```

### Convention 1 — a comment that explains *why*

The header is not decoration. It names the phase, states what the migration is
for, and — critically — calls out the one line that carries the invariant
(*"at most ONE open decision per step"*). A reviewer reading only the comment
should be able to tell whether this file is doing the right thing.

`0023_waitlist_signups.sql` and `0031_job_agent_position.sql` have no comment at
all. That is a regression, not a rule.

### Convention 2 — `--> statement-breakpoint`

Drizzle's migrator splits a file on this exact token and executes each chunk as
its own statement. `apps/api/scripts/verify-migrations.ts` reproduces the split
identically:

```ts
// apps/api/scripts/verify-migrations.ts:19-23
// Same splitting drizzle's migrator uses.
for (const statement of sql.split("--> statement-breakpoint")) {
  const trimmed = statement.trim();
  if (trimmed) await client.exec(trimmed);
}
```

Without the separator, `client.exec()` runs the whole file as one implicit
transaction — which works — but you lose per-statement granularity in errors and
you cannot put a multi-statement `DO $$` block next to anything else. **Emit the
separator after every statement.**

Note `0024_jobs.sql` puts it on its own line before the first index
(`;--> statement-breakpoint` then a newline then `CREATE INDEX`), while `0032`
puts it at the end of the line. Both split identically after `.trim()`. Be
consistent within a file.

### Convention 3 — `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`

Every hand-written migration from 0023 onward uses these:

```sql
-- apps/api/drizzle/0024_jobs.sql
CREATE TABLE IF NOT EXISTS "jobs" ( … );--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_id_idx" ON "jobs" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_state_idx" ON "jobs" ("workspace_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_workspace_created_idx" ON "jobs" ("workspace_id","created_at");
```

**Why, when a migration runs exactly once anyway:** because "exactly once" is an
assumption about *your* bookkeeping, not about the world. If the migration
transaction fails halfway — which it will, on a bad lock or a dropped
connection — Postgres rolls back and the entry is not recorded, and re-running is
the correct recovery. `IF NOT EXISTS` makes re-running safe. It is cheap
insurance against the exact class of bug this repo already lived through.

**What it does *not* protect against.** `ALTER TABLE … ADD COLUMN` has **no**
`IF NOT EXISTS` in Postgres. So:

```sql
ALTER TABLE "job_agents" ADD COLUMN "requires_approval" boolean DEFAULT false NOT NULL;
```

is not re-runnable, and a partial failure followed by a retry will fail on that
line. `0030_job_wiring.sql` and `0031_job_agent_position.sql` are entirely
`ALTER TABLE ADD COLUMN` and are consequently **not** idempotent. Be aware of
this when recovering: if a migration half-applied, you may need to comment out
the completed lines or write the remainder by hand.

### Convention 4 — the `DO $$` foreign-key guard

This is the most interesting thing in the file, and it exists in **exactly one
migration**: `0032`.

The problem: `CREATE TABLE IF NOT EXISTS "job_approvals" (…)` is safe to re-run,
but the `ALTER TABLE … ADD CONSTRAINT` that follows is not. Postgres has no
`ADD CONSTRAINT IF NOT EXISTS`, and a bare

```sql
ALTER TABLE "job_approvals"
  ADD CONSTRAINT "job_approvals_job_id_jobs_id_fk"
  FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
```

errors with `constraint … already exists` on a re-run — and worse, *aborts the
whole transaction*, so the two `CREATE INDEX IF NOT EXISTS` statements above it
roll back too.

`DO $$ … END $$;` is a **PL/pgSQL anonymous block**. It is one statement to
Postgres, and inside it you can write ordinary procedural `IF`:

```sql
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_approvals_job_id_jobs_id_fk') THEN
		ALTER TABLE "job_approvals" ADD CONSTRAINT … ;
	END IF;
	…
END $$;
```

It queries `pg_constraint` — Postgres's system catalogue of constraints, which
has a `conname` column — and only adds the constraint when that name is
absent.

**Constraint names are globally unique within a schema**, so checking by name is
sufficient. And notice the naming convention it is matching:
`job_approvals_job_id_jobs_id_fk` = `<table>_<column>_<referenced table>_fk`.
That is drizzle-kit's format, and matching it means the next hand-written
migration can check for the same names.

`$$` (two dollar signs) rather than a quoted string is required because the body
contains single quotes. Any dollar-quoted tag with a unique id works (`$lf$`);
`$$` is the convention.

### Convention 5 — the partial unique index, copied verbatim

```sql
CREATE UNIQUE INDEX IF NOT EXISTS "job_approvals_open_per_agent_uq"
  ON "job_approvals" ("job_id","job_agent_id") WHERE status = 'pending';
```

Matches the TypeScript exactly:

```ts
// apps/api/src/db/schema/jobs.ts:369
uniqueIndex("job_approvals_open_per_agent_uq")
  .on(t.jobId, t.jobAgentId)
  .where(sql`status = 'pending'`),
```

**Keep these two in sync by hand.** Nothing checks it. The migration is what
runs; the schema is what the ORM believes. If they diverge, the index you have
is the one you have.

### An honest observation about 0024–0031

Of the nine hand-written job migrations, **only 0032 declares foreign keys at
all.** `0024_jobs.sql`, `0025_job_agents.sql`, `0026_job_dependencies.sql`,
`0027_job_blackboard.sql`, `0028_job_handoffs.sql`, `0029_job_transitions.sql`
and `0030_job_wiring.sql` create columns called `job_id`, `workspace_id` and
`job_agent_id` with **no** `REFERENCES`. Only `0032_job_approvals.sql` adds its
three, inside the `DO $$` guard.

The TypeScript schema *does* declare them:

```ts
// apps/api/src/db/schema/jobs.ts:110
jobId: text("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
```

**So `db/schema/jobs.ts` and the applied migrations disagree** for six tables.
The 118 `ON DELETE cascade` clauses counted in [02 — Postgres](02-postgres.md)
and in `docs/DEPLOYMENT.md` do not, in fact, exist on `job_agents`,
`job_dependencies`, `job_blackboard`, `job_handoffs` or `job_transitions`.

Two consequences, both real:

1. Deleting a workspace will **not** cascade through those six tables. Orphaned
   `job_agents` rows with a dangling `job_id` can survive. That contradicts
   `db/schema/*.ts` and should be treated as a bug.
2. `jobs.ts:50` is the file you edit to add a foreign key; `drizzle/0033_*.sql`
   is the file that actually makes it true. They are separate.

This is the concrete cost of hand-writing, and it is worth knowing before you
rely on cascade behaviour for the job tables.

---

## `meta/_journal.json` — the format, and adding an entry by hand

```json
{
  "version": "7",
  "dialect": "postgresql",
  "entries": [
    {
      "idx": 0,
      "version": "7",
      "when": 1784380549112,
      "tag": "0000_naive_lady_vermin",
      "breakpoints": true
    }
  ]
}
```

Four fields, and what each one means:

| Field | Meaning |
|---|---|
| `idx` | Position in the sequence. Also the ordering key. Must be unique and contiguous from 0 |
| `version` | The snapshot format version. `"7"` throughout — do not change it |
| `when` | Unix epoch **milliseconds**. Used only for ordering and display |
| `tag` | The filename stem. `drizzle/0032_job_approvals.sql` must exist for `tag: "0032_job_approvals"` |
| `breakpoints` | Whether the file uses `--> statement-breakpoint`. `true` for every entry here |

The `tag` is the join to the filename, and it is the field that matters. A
journal entry with no matching `.sql` file makes `drizzle-kit migrate` fail on
every subsequent run.

### Adding one by hand

1. Write `apps/api/drizzle/0033_<descriptive_name>.sql`.
2. Append to `_journal.json`:

```json
    {
      "idx": 33,
      "version": "7",
      "when": 1790400011000,
      "tag": "0033_job_approvals_fk_backfill",
      "breakpoints": true
    }
```

3. `pnpm --filter @layerflow/api db:verify`
4. `pnpm --filter @layerflow/api db:migrate`

**On the `when` value.** The drizzle-kit-generated entries have realistic
timestamps (`1784380549112` — a real clock). Every hand-authored entry from 0016
onward has a round, obviously-synthetic number:

| Tag | `when` |
|---|---|
| `0020_brave_starhawk` | `1789813318225` |
| `0021_gateway_direct` | `1790300000000` |
| `0022_security_hardening` | `1790400000000` |
| `0023_waitlist_signups` | `1790400001000` |
| `0024_jobs` | `1790400002000` |
| … | +1000 each |
| `0032_job_approvals` | `1790400010000` |

That is a deliberate, useful convention: **the sequence is visible at a glance in
the `when` column**, and a fabricated timestamp that rounds up to the next
`idx` is obviously fine. What matters is `idx` and `tag`. `Date.now()` also
works. What is *not* fine is an `idx` that collides, because the migrator's
ordering then depends on the array order you happened to leave them in.

---

## Running migrations

```bash
pnpm --filter @layerflow/api db:migrate     # drizzle-kit migrate
```

That applies every journal entry not yet recorded in
`__drizzle_migrations`, in `idx` order, each in its own transaction, and records
a hash.

Two other scripts:

| Script | What it does |
|---|---|
| `db:verify` | Replays every migration against an **in-memory** Postgres. See below |
| `db:migrate:prod` | `tsx scripts/migrate-prod.ts` — a separate path for the live database |
| `db:seed` | `tsx src/db/seed.ts` — demo data, not schema |

Order matters in the invocation: it is `pnpm --filter <pkg> <command>`. The
reverse form re-enters the root script and recurses until the process limit (see
[00 — Start here](../00-start-here.md)).

---

## Forward-only, no down migrations, by design

**This repository has no down migrations.** There is no `DROP` in the rollback
sense, no `down/` directory, no `db:rollback`. Migration `0000` creates 56
tables and there is no file that undoes them.

### Why

**1. A down migration is a guess about data.** Undoing `ALTER TABLE … ADD COLUMN
status text` is easy: drop the column, lose the values. Undoing an `INSERT` is
not a rollback — it is a deletion, and you have to guess which rows were the
ones this migration wrote. On a table with millions of rows, the guess is wrong
for some of them. So a down migration that claims to restore the previous state
is a lie for any migration that wrote data.

**2. Forward fixes are reviewable; backward fixes are improvisation.** If 0033
is wrong, the correct action is 0034 that corrects it. That correction is in
git, reviewed, and reproducible on every environment. Ad-hoc reverse SQL typed
into `psql` on production at 2 a.m. is none of those things.

**3. The undo of a bad migration is rarely the right plan anyway.** If a column
rename is wrong, the real question is "what should this column be called and
what is in it", and the answer is a decision, not a reversal.

### When a migration is wrong

| Situation | What to do |
|---|---|
| Wrong **column type** or **missing constraint** | Write a new migration that fixes it. Do not edit the old file |
| Wrong **default** | `ALTER TABLE … ALTER COLUMN … SET DEFAULT` in a new migration |
| Column **named** wrong | Expand/contract: add the right one, backfill, drop the old one. Never `RENAME` in one step |
| Index **missing** | `CREATE INDEX IF NOT EXISTS` in a new migration |
| Index **wrong** | `DROP INDEX` + `CREATE INDEX` in a new migration |
| **Data** is wrong | A compensating migration, forward. The ledger is append-only by the same logic: *"Rows are only ever INSERTed; corrections are compensating entries."* |
| Migration **already ran** on production | Never edit it. Add a new one. The old file and the database must agree forever |
| You already **edited** one by mistake | If it has not been applied anywhere, `git checkout` the file and fix the journal. If it **has** run, you are now in the "wrong" row of this table |

One escape hatch exists and is only correct in one situation: on a **local
development database with no data you care about**, drop it and replay from
0000. `docker compose down -v` then `db:migrate`. Never on staging, never on
Neon.

---

## Why migrations are not in the deploy path — and what that cost

### The decision

From `docs/STATUS.md`:

> **Migrations never in the deploy path.** A failed migration should stop you
> before it stops the site. Keep them separate and manual until the CI step
> exists and is trusted.

And from `scripts/deploy-vps.sh`:

```bash
# ── migrate ─────────────────────────────────────────────────────────
#
# Deliberately a separate, explicit step. A migration that runs inside a
# deploy can take the site down at the worst moment and leaves no clean point
# to roll back to.

if [ "$DO_MIGRATE" = "1" ]; then
  log "Running migrations"
  ssh "$HOST" "cd '$REMOTE_DIR' && pnpm --filter @layerflow/api db:migrate"
fi
```

The flag exists (`./scripts/deploy-vps.sh --migrate`) but is **off by default**,
and `.github/workflows/ci.yml` does not call it. The CI workflow runs
`db:verify` against PGlite — which proves the SQL is *valid*, not that it was
*applied*.

**The reasoning is sound.** A migration that runs inside a deploy couples two
things that should fail independently: shipping code and changing the schema. A
DDL statement takes an `ACCESS EXCLUSIVE` lock. On a busy table that blocks
every read until it finishes. Having that happen as a side effect of "deploying"
is how a deploy takes down a site.

### The incident

From `docs/STATUS.md`, under *Known gaps*:

> **Migrations are a manual step.** Fly.io ran them on every deploy via
> `release_command`, and a failed migration aborted the deploy. The VPS has no
> equivalent, which is exactly why **0023–0032 sat unapplied for weeks and every
> request 500'd**. The fix is one step in `docker.yml` and it has not been added.

And from `ARCHITECTURE.md`:

> **This has bitten us once already.** Migrations 0023–0032 sat unapplied on
> production while the code that used them was live, and every chat and job
> request 500'd on `relation "jobs" does not exist`. After deploying code,
> check the migrations are applied. `apps/api/scripts/verify-prod.ts` exists
> because curl was not enough.

### What that failure looks like from the inside

Ten migrations unapplied. The API image is current, so:

- every authenticated request hits a route handler
- the handler touches `jobs`, `job_agents`, `waitlist_signups`, or
  `usage_ledger.job_id`
- Postgres raises `42P01: relation "jobs" does not exist`
- the error middleware turns it into a **500**

Every. Authenticated. Request. For weeks. The health check still returned ok,
because `db.execute(sql\`select 1\`)` does not touch any table:

```ts
// apps/api/src/app.ts:49
await withTimeout(db.execute(sql`select 1`), 8_000);
```

**A green health check is not a schema check.** That is the technical lesson, and
it is why `verify-prod.ts` exists — it signs up through the real Better Auth
endpoint, takes the real cookie, and then hits the endpoints that were
returning 500:

```ts
// apps/api/scripts/verify-prod.ts:57
// ── the endpoints that were returning 500 ──
for (const path of [
  "/api/models",
  "/api/provider-keys",
  "/api/chat/keys-health",
  "/api/chat?limit=10",
  "/api/jobs",
  "/api/budgets/current",
]) { … }
```

### The procedure that falls out of it

```bash
# 1. write the migration by hand
# 2. prove it applies
pnpm --filter @layerflow/api db:verify

# 3. apply it — BEFORE restarting the containers, not after
ssh "$VPS_HOST" "cd '$REMOTE_DIR' && pnpm --filter @layerflow/api db:migrate"

# 4. restart, so the new code meets the new schema
./scripts/deploy-vps.sh --api-only

# 5. do not believe a 200 from /health
DATABASE_URL=... BETTER_AUTH_SECRET=... npx tsx apps/api/scripts/verify-prod.ts
```

**Migrate first, then deploy code that needs it.** A migration that adds a table
is backward-compatible with old code. New code that reads a new table is not
backward-compatible with an old schema. The order is not negotiable.

### What is actually still missing

`docs/STATUS.md` is blunt: *"The fix is one step in `docker.yml` and it has not
been added."* There is currently **no** automated path from "code that needs a
migration" to "migration applied". Until there is, the deploy procedure above is
the entire safety system, and it depends on a human doing it.

---

## Migration safety: expand / contract

**The rule: never break a reader and a writer in the same step.** Deploys are
not atomic — old code and new schema coexist, and so do new code and old
schema, for as long as the rollback window lasts.

### Renaming a column — the four-step version

```sql
-- 0033 — EXPAND. Add the new column, nullable. Old code is unaffected:
-- it does not know the column exists.
ALTER TABLE "ai_chat_sessions" ADD COLUMN "display_name" text;

-- deploy code that WRITES both columns and READS the new one, falling back
-- to the old when the new is NULL. Old rows now start getting filled.

-- 0034 — BACKFILL, in batches. One big UPDATE on a big table is a long
-- ACCESS EXCLUSIVE lock and a lot of dead tuples.
UPDATE "ai_chat_sessions" SET "display_name" = "title" WHERE "display_name" IS NULL;

-- 0035 — CONSTRAIN. Only safe once the backfill has run everywhere and you
-- are certain nothing still writes NULL.
ALTER TABLE "ai_chat_sessions" ALTER COLUMN "display_name" SET NOT NULL;

-- deploy code that no longer touches "title"

-- 0036 — CONTRACT. Last, in its own migration, after a rollback window.
ALTER TABLE "ai_chat_sessions" DROP COLUMN "title";
```

Four migrations and two deploys. That is the correct cost of a rename, and the
reason this schema has columns named things like `budget_micro` rather than
being casually restructured.

### Adding a `NOT NULL` column to a table with rows

```sql
-- ✗ WRONG on a table with rows. There is no default to fill them with,
-- and the default would not be backfilled anyway.
ALTER TABLE "jobs" ADD COLUMN "priority" integer NOT NULL;

-- ✓ RIGHT. Three statements, in this order.
ALTER TABLE "jobs" ADD COLUMN "priority" integer;          -- nullable
UPDATE "jobs" SET "priority" = 0 WHERE "priority" IS NULL; -- backfill
ALTER TABLE "jobs" ALTER COLUMN "priority" SET DEFAULT 0 NOT NULL;  -- constrain
```

### Adding an index

`CREATE INDEX` takes a `SHARE` lock — it blocks writes but not reads — so on a
large table you want `CREATE INDEX CONCURRENTLY`. It **cannot run inside a
transaction block**, and Drizzle's migrator wraps every file in one. On Neon
(which is not enormous, and where the table is yours) the plain form is the
right call. Know the trade; do not assume it applies here.

### What to never write

| Never | Because |
|---|---|
| `DROP TABLE` in a migration that runs on a shared database | There is no down migration. That table is gone. |
| `DROP COLUMN` without a `NOT NULL`-forcing backfill first | Old code still reads it |
| `RENAME TO` / `RENAME COLUMN` in one step | Old code and new code break in opposite directions at once |
| Editing a migration that has been applied | Databases permanently diverge |
| A backfill in the same migration as the `ADD COLUMN` | One lock, held for the whole table |
| `db:generate` | See the top of this chapter |

---

## `db:verify` — what it actually checks

```bash
pnpm --filter @layerflow/api db:verify    # tsx scripts/verify-migrations.ts
```

The whole script:

```ts
/**
 * Applies every migration in ./drizzle against an in-memory WASM Postgres
 * (with pgvector). Lets you check migration SQL without Docker running:
 * `npm run db:verify`.
 */
async function main() {
  const migrationsDir = join(import.meta.dirname, "..", "drizzle");
  const journal = JSON.parse(readFileSync(join(migrationsDir, "meta", "_journal.json"), "utf8"));

  const client = new PGlite({ extensions: { vector } });

  for (const entry of journal.entries as { tag: string }[]) {
    const sql = readFileSync(join(migrationsDir, `${entry.tag}.sql`), "utf8");
    // Same splitting drizzle's migrator uses.
    for (const statement of sql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim();
      if (trimmed) await client.exec(trimmed);
    }
    console.log(`applied ${entry.tag}`);
  }

  const tables = await client.query<{ count: string }>(
    "select count(*)::text as count from information_schema.tables where table_schema = 'public'",
  );
  console.log(`OK: migrations applied cleanly (${tables.rows[0].count} tables created)`);
  await client.close();
}
```

It runs in CI (`.github/workflows/ci.yml`, step *"Verify DB migrations
(in-memory Postgres)"*), before the tests.

### What it proves

- every `tag` in the journal has a matching file that **exists and parses**
- every statement in journal order **executes without a syntax error**
- every `DO $$` block, every index, every constraint is **accepted by Postgres**
- the whole chain from 0000 lands a schema with a plausible number of tables

That is genuinely worth having and it catches the majority of typos.

### What it does not prove

| Not checked | Consequence |
|---|---|
| **The count is not asserted.** It prints the number, it does not compare it to 89 | A migration that silently fails to create a table still prints `OK` |
| **Idempotency.** Each file runs exactly once, on a fresh database | It will never catch an `ALTER TABLE ADD COLUMN` that breaks on re-run |
| **Data.** `UPDATE` statements run against zero rows | A backfill with a typo in its `WHERE` passes |
| **Existing data.** Nothing is preserved between files | A migration that drops a column other migrations still use passes |
| **Against your real Neon version.** PGlite is Postgres compiled to WASM | A statement valid in PGlite but rejected by Neon Postgres 15 will pass |
| **Performance.** No locks, no volume | `CREATE INDEX` on 10M rows passes in 4 ms |
| **That the applied database is current** | This is the gap that let 0023–0032 sit for weeks. `db:verify` is green on a repo whose production database is nine migrations behind |

That last row is the important one. **`db:verify` checks the files, not the
database.** Only `verify-prod.ts` checks the database.

---

## Testing a migration against a Neon branch before production

Neon's headline feature is **copy-on-write database branching**: a branch is a
full Postgres database that shares storage with its parent and only writes its
own pages. A branch that has never been written to costs essentially nothing, so
you can have one per git branch.

`docs/DEPLOYMENT.md` lists it as a reason to be on Neon, alongside backups and
point-in-time restore.

### The procedure

```bash
# 1. branch. Neon gives you a separate DATABASE_URL — same credentials,
#    different host, fresh from the production data at that instant.
#    Neon CLI / console: create branch "migrate-0033" from "main".

# 2. point a local process at it. Same code, same migrations, real data shape.
export DATABASE_URL="postgresql://…@ep-cool-name.aws.neon.tech/layerflow?sslmode=require"

# 3. prove the chain replays against real data, not an empty database.
pnpm --filter @layerflow/api db:verify          # syntax, fast
pnpm --filter @layerflow/api db:migrate         # against the branch, with data
```

Point 3 is the difference between a branch and PGlite. `db:verify` runs against
an **empty** database, so it cannot tell you that `0033`'s `ALTER TABLE` will
fail because a **real** row violates a constraint you just added. A Neon branch
has the real rows.

```bash
# 4. exercise the code against the branch, so the new queries actually run.
pnpm --filter @layerflow/api test

# 5. keep a copy, do not treat it as permanent
#    Neon branches expire; the parent is untouched whatever happens.
```

### The limits, stated honestly

- **A Neon branch is a copy of production, including production's problems.** If
  production is nine migrations behind, so is the branch, and `db:migrate` there
  replays 0023–0032 *and* 0033 — which is a better test than you would otherwise
  have, but not the one you planned.
- **Branching copies data, not code.** The application still runs from your
  working tree against a branch URL. That is fine locally; it does not give you
  a staging *deployment*.
- **`db:verify` remains the cheap first gate** — seconds, no branch, no
  credentials. Run it always; run the branch when the migration touches data or
  a large table.

---

## A summary to remember

| Thing | The one thing |
|---|---|
| A migration is | Ordered, immutable, recorded. Once applied, never edited |
| This repo | 33 hand-written `.sql`, `0000`…`0032`, 89 tables |
| **`db:generate` is broken** | The snapshot chain stops at 0020. It diffs 80 tables against 89 and emits `CREATE TABLE` for tables that already exist |
| The symptom | `relation "jobs" already exists` on a live DB; silently wrong on an empty one |
| The mechanism | `generate` diffs schema vs the newest `*_snapshot.json`. Missing snapshots = missing baseline |
| Missing snapshots | 0003, 0016, 0017, 0021–0032 (19 snapshot files exist for 33 migrations) |
| The response | **Hand-write the SQL and the journal entry. Never run `db:generate`.** |
| `--> statement-breakpoint` | Drizzle's statement separator. `verify-migrations.ts` splits on the same token |
| `IF NOT EXISTS` | Makes `CREATE TABLE`/`CREATE INDEX` re-runnable. Cheap insurance against a half-applied migration |
| `ALTER TABLE ADD COLUMN` | **No `IF NOT EXISTS` in Postgres.** 0030 and 0031 are not idempotent |
| `DO $$ … END $$` | The only way to make `ADD CONSTRAINT` re-runnable. Looks up `pg_constraint` by name |
| Constraint names | `<table>_<column>_<ref table>_fk`. Check `pg_constraint.conname` |
| Journal fields | `idx`, `version: "7"`, `when` (epoch ms), `tag` (= filename stem), `breakpoints` |
| Adding an entry | New file → append `{ idx, version, when, tag, breakpoints }` → `db:verify` |
| Running | `pnpm --filter @layerflow/api db:migrate` |
| No down migrations | By design. Undoing data is a guess; forward fixes are reviewable |
| Fixing a bad migration | A **new** forward migration. Never edit an applied file |
| Not in the deploy path | Deliberate. `--migrate` exists but is off by default |
| **The incident** | 0023–0032 sat unapplied for **weeks**. Every authenticated request 500'd on `relation "jobs" does not exist` |
| Why health was green | `/health` runs `select 1`, which touches no table |
| The fix | Migrate **before** restarting containers, then run `verify-prod.ts` — curl was not enough |
| Expand/contract | Add nullable → backfill in batches → constrain → drop, over several migrations |
| Never | `DROP TABLE`, one-step `RENAME`, `db:generate`, editing an applied file |
| `db:verify` proves | Every file exists, parses, and executes in order |
| `db:verify` misses | Idempotency, real data, Neon-vs-PGlite differences, **and whether prod is current** |
| Neon branches | Copy-on-write, near-free when idle. Replay against *real rows* — the one thing PGlite cannot do |

---

**Next:** [05 — Redis](05-redis.md) →

Where the budget invariant actually lives, and why the answer is a Lua script
rather than two round trips.
