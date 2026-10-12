# 05 — Redis

**Read this when:** you are about to add a cache, a counter, or anything that
feels like "this should be in memory", and you need to know what Redis actually
guarantees, what it silently does not, and why this repository runs it with
`appendonly yes` and `noeviction` and treats it as *derived* state.

Every example is lifted from this repository or marked *teaching example*.

---

## What Redis is

**An in-memory key-value store.** That is the whole thing. Data lives in RAM,
which is why it is fast, and RAM is what you lose on a hard power cut unless you
have configured otherwise.

```
Postgres                              Redis
────────────                          ─────
rows and columns                      opaque byte strings (mostly)
joins, indexes, constraints            none of that
transactions, ACID                    single commands are atomic; scripts too
disk, WAL, PITR                       RAM (+ optional AOF/RDB)
scales by adding disk                  scales by adding a node (or not)
tens of ms, milliseconds               hundreds of microseconds
```

**Redis is not a database, and the moment you forget that, you will design
something that loses money.** It has no joins, no schema, no referential
integrity, and — unless you configure it — no durability and no upper bound on
its own size.

What it buys: a command is a round trip to a process that never touches a disk.
A `GET` on a warm key is roughly 50–200 µs on a local socket. The equivalent
indexed `SELECT` on Postgres is 1–20 ms plus a network hop. That 50× difference
is the whole reason a budget check on every model call is not a `SELECT`.

What it costs: the things in the table above.

### Where it sits in this product

From [Chapter 4 README](README.md):

> **Postgres is the source of truth. Redis holds state that can be thrown away
> and rebuilt from Postgres.**

| | Authoritative (Postgres) | Derived (Redis) |
|---|---|---|
| Holds | `usage_ledger`, `budgets`, `jobs`, every tenant row | Live budget counters, BullMQ state, rate-limit buckets, rolling latency lists |
| Loss means | Data loss | A slower request, or a job retried |
| Recovery | Backups / PITR | `reconcileBudgets()` and the rollup worker |

**Verified Redis usage in `apps/api/src`:**

| Concern | File |
|---|---|
| Live budget counters (atomic reserve/adjust) | `services/budgets/enforce.ts`, `services/budgets/lua.ts` |
| BullMQ queue (one queue, 14 job names) | `jobs/queues.ts`, `redis/client.ts` |
| Exact response cache | `cache/exact.ts` |
| Rolling provider latency (a list) | `services/chat/health.ts` |
| Rate limiting (fixed window) | `middleware/rate-limit.ts`, `middleware/auth-rate-limit.ts` |
| Gateway kill switch (fixed window) | `gateway/kill-switch.ts` |
| Demo quotas | `services/demo/demo-limits.ts` |

That is the complete list. Everything else is Postgres.

---

## Data structures

Redis is not just a hash map. The data structure you pick determines what you
can do to it, and picking the wrong one is the most common Redis mistake.

| Type | Commands | What it is | Used here? |
|---|---|---|---|
| **String** | `GET` `SET` `INCR` `INCRBY` `DECR` | bytes, and atomic integer ops | **yes** — budget counters, cache values, rate-limit counts |
| **Hash** | `HSET` `HGET` `HGETALL` `HDEL` | field→value map inside one key | **yes** — budget reservations |
| **List** | `LPUSH` `RPUSH` `LRANGE` `LPOP` `LTRIM` | ordered, push/pop | **yes** — rolling latency window |
| **Set** | `SADD` `SREM` `SISMEMBER` `SMEMBERS` | unordered unique members | no (app code) |
| **Sorted set** | `ZADD` `ZRANGE` `ZREVRANGE` `ZRANGEBYSCORE` | unique members with a score | no (app code) |
| **Hash** (stream) | `XADD` `XREAD` `XACK` | append-only log with consumer groups | no |
| **Stream** | as above | durable message log | no |

**BullMQ uses sets and hashes internally** — you are not choosing those, the
library is. Your own code uses three: strings, hashes, lists.

### Strings, used for counters

```ts
// apps/api/src/middleware/rate-limit.ts:48
const minute = Math.floor(Date.now() / 60_000);
const key = `ratelimit:${id}:${minute}`;

const count = await withTimeout(redis.incr(key), 800);
if (count === 1) await withTimeout(redis.expire(key, 70), 800);
if (count > rpm) {
  const retryAfter = 60 - Math.floor((Date.now() % 60_000) / 1000);
  c.header("Retry-After", String(Math.max(1, retryAfter)));
  throw new AppError(429, "rate_limited", `Rate limit exceeded (${rpm} requests/minute)`);
}
```

This is the canonical Redis rate limiter and every line of it is load-bearing:

- **The key contains the window** (`…:${minute}`), so windows never collide and
  never need clearing.
- **`INCR` is atomic.** Twenty simultaneous requests each increment; none is
  lost. A `GET`-then-`SET` would lose all but one.
- **`if (count === 1)` sets the TTL only once**, on the request that created the
  key. Setting it on every request would slide the window forever and no
  request would ever be allowed.
- **70 seconds, not 60**, because `EXPIRE` must outlive the window or a key can
  be evicted while its window is still current.

Note the fail-closed behaviour, which is the same principle as the budget
engine:

```ts
// apps/api/src/middleware/rate-limit.ts:62
} catch (err) {
  if (err instanceof AppError) throw err;
  // Fail-closed in production when Redis is down: block the request so an
  // outage cannot silently bypass all rate limits. In dev/test the default
  // is "allow" so local CI without Redis still exercises the code path.
  if (getRedisDownMode() === "deny") { … throw new AppError(503, "rate_limiter_unavailable", …); }
}
```

A rate limiter that fails **open** is not a rate limiter.

### Hashes, used for the reservation record

```ts
// apps/api/src/services/budgets/enforce.ts:200
async function storeReservation(client: Redis, reservation: BudgetReservation): Promise<void> {
  const key = reservationKey(reservation.reservationId);
  await client
    .multi()
    .hset(key, {
      workspaceId: reservation.workspaceId,
      projectId: reservation.projectId ?? "",
      apiKeyId: reservation.apiKeyId ?? "",
      estimateMicro: String(reservation.estimateMicro),
      period: reservation.period,
      day: reservation.day,
      keys: JSON.stringify(reservation.keys),
    })
    .expire(key, 60 * 60) // 1h safety TTL
    .exec();
}
```

Why a hash and not a JSON string: you can `HGET key estimateMicro` without
fetching and parsing everything. Why `""` and not `null`: Redis has no null, and
a hash field must be a string. Note `keys` is JSON-encoded because a Redis value
is bytes — arrays go in as strings and come out parsed:

```ts
// apps/api/src/services/budgets/enforce.ts:231
keys: JSON.parse(raw.keys) as string[],
```

The reservation *is* the record of what to undo later, and the **1-hour TTL** is
its safety net: a process that dies between reserve and settle leaks at most one
hour of one reservation, which reconciliation then heals.

### Lists, used for a rolling window

```ts
// apps/api/src/services/chat/health.ts:34
const LATENCY_WINDOW = 10; // keep last N observations

export async function recordProviderLatency(workspaceId, provider, latencyMs) {
  if (latencyMs < 0) return;
  try {
    const key = latencyKey(workspaceId, provider);
    await redis.lpush(key, String(latencyMs));
    await redis.ltrim(key, 0, LATENCY_WINDOW - 1);
    // Expire after 24h so stale data doesn't accumulate
    await redis.expire(key, 86400);
  } catch {
    // best-effort; latency is a nice-to-have
  }
}
```

```ts
// apps/api/src/services/chat/health.ts:54
export async function averageProviderLatency(workspaceId, provider) {
  try {
    const key = latencyKey(workspaceId, provider);
    const values = await redis.lrange(key, 0, LATENCY_WINDOW - 1);
    if (values.length < 3) return null; // need at least 3 samples
    const nums = values.map(Number).filter((n) => !isNaN(n));
    if (nums.length === 0) return null;
    return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  } catch {
    return null;
  }
}
```

`LPUSH` + `LTRIM` is a bounded rolling window. **Sorted sets are the more
famous answer** (`ZADD` with a timestamp, `ZRANGEBYSCORE` for "the last hour")
and they are better when you need to *query by time*. For "the last N
observations", a trimmed list is one round trip instead of two and is exactly
right. `LPUSH` puts the newest at the head, so `LRANGE 0 9` is newest-first and
`LTRIM 0 9` keeps exactly those and drops the rest.

The `if (values.length < 3) return null` guard is the kind of thing you only get
right once: **a rolling average over one sample is not an average.** Returning
`null` lets the caller distinguish "no data" from "0 ms".

---

## The three commands you cannot skip

### `GET` / `SET`

```ts
// apps/api/src/cache/exact.ts:42
return await client.get(cacheRedisKey(workspaceId, keyHash));

// apps/api/src/cache/exact.ts:57
await client.set(cacheRedisKey(workspaceId, keyHash), responseBody, "EX", ttlSeconds);
```

`"EX", ttlSeconds` sets an expiry **in the same round trip**. `SET` then
`EXPIRE` is two round trips and leaves a window where the key has no TTL — a key
with no TTL is a key that lives forever, and on a 256 MB Redis that is how you
run out of memory.

### `INCR` / `INCRBY`

Atomic on the server. `INCR` on a non-integer value is an error, so the key must
hold a decimal string. The budget counters are exactly that:

```ts
// apps/api/src/services/budgets/enforce.ts:551
await client.set(key, String(spentMicro));
```

### `EXPIRE` / `TTL`

`EXPIRE` sets a lifetime in seconds; `TTL` reads the remaining lifetime (or `-1`
for "no expiry", `-2` for "no key"). Every key written by application code in
this repo has one: 70 s for rate limits, 3600 s for reservations, 86400 s for
latency, and the cache TTL from config.

**Rule: if you did not set a TTL, you have a leak.**

---

## Persistence: RDB vs AOF

Redis can persist, and by default on `redis:7` it does both — but **this
repository runs it in a specific, deliberate configuration**:

```yaml
# infra/compose.vps.yml
redis:
  image: redis:7-alpine
  container_name: lf-redis
  restart: unless-stopped
  # appendonly so a queue survives a restart. Without it every reboot drops
  # pending agent runs and in-flight budget reservations.
  command: ["redis-server", "--appendonly", "yes", "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
  volumes:
    - lf-redisdata:/data
```

(The local dev container in the root `docker-compose.yml` sets none of these
flags — it is a throwaway Redis for tests.)

### RDB — snapshots

Redis periodically forks the process and writes the whole dataset to a compact
binary file.

- **Pro:** tiny, fast to load, the format is portable.
- **Con:** everything since the last snapshot is gone. Default cadence is
  "save when 1000+ keys changed and at least 60 s since the last save" — so you
  lose up to a minute of writes, plus whatever a crash took.

### AOF — the append-only log

Redis appends every **write command** to a file, exactly as received, and
replays it on startup.

- **Pro:** durability down to the `appendfsync` setting.
- **Con:** the file grows; it is rewritten periodically.

| `appendfsync` | Durability | Cost |
|---|---|---|
| `always` | survives a power cut | one `fsync` per write — brutal |
| `everysec` | loses at most ~1 s of writes | one `fsync` per second. **The usual choice** |
| `no` | OS decides | fast, can lose seconds |

### Why `appendonly yes` here — exactly

The `appendfsync` setting is not specified, so it is the default `everysec`.

**A queued job is not reconstructible.** `reconcileBudgets()` can rebuild the
counters — Postgres has every ledger row. There is no way to rebuild "agent run
#4,812 was enqueued at 14:03 and has not started". With RDB-only, a `docker
restart` at the wrong moment silently discards pending agent runs, and the
product's promise — *a record of every call* — loses its beginning.

And an in-flight reservation is a claim on money that must survive the process
that made it. Losing it means a workspace's spend silently reverts downwards for
an hour until the rollup worker recomputes from the ledger — which is safe here,
precisely *because* Postgres is authoritative. If Redis were authoritative, that
hour of lost state would be a real hole.

`docs/DEPLOYMENT.md` states it as a rule: **"queue state and budget
reservations are worthless one second after a restart"** — no, the opposite:

> **Why local and not Upstash:** queue state and budget reservations are
> worthless one second after a restart, and a serverless Redis with eviction is
> the wrong tool for a reservation that must hold. Everything LayerFlow keeps in
> Redis must be reconstructible from Postgres, but reconstructible-on-demand is
> not the same as durable.

That sentence is the whole design in one line. **Reconstructible ≠ durable.**
Redis here is reconstructible *and* durable, and only the second one requires
`appendonly yes` and a named volume (`layerflow_lf-redisdata`).

---

## Eviction: `noeviction` is the correct choice here

When Redis reaches `maxmemory` it must decide what to do. The policy decides.

| Policy | Behaviour | Right when |
|---|---|---|
| `noeviction` | **Write commands return an error.** Reads still work. | **This repo.** Redis holds state that must hold |
| `allkeys-lru` | Silently evicts any key, LRU first | A pure cache where a miss is just a slow request |
| `volatile-lru` | Evicts only keys *with* a TTL, LRU first | A cache where you never want to evict pinned data |
| `allkeys-random` | Evicts a random key | You only care about "don't crash" |
| `volatile-ttl` | Evicts whatever expires soonest | Short-lived keys only |

### Why `noeviction` is load-bearing, not cautious

The default Redis policy is `noeviction`, and for this workload it is the only
defensible answer.

**Under `allkeys-lru`, a queued job is a cache entry.** BullMQ does not mark its
job keys as cold. Under memory pressure Redis would evict a job from the `wait`
list — and the job never runs, never fails, never retries. Nobody is notified.
It simply does not happen. A user submits an agent run, gets a job id back, and
the id points at nothing forever.

`docs/DEPLOYMENT.md`:

> **`noeviction`** — a full Redis errors loudly instead of silently discarding a
> job. Evicting a queued job is worse than failing the write.

**This is the same principle as `mode: "number"` on money, inverted.** Money
gets `noeviction` too, in a different sense: money is `bigint` integer
micro-dollars so a value cannot be rounded away. Money gets loud failure so
nothing is silently lost.

Under `noeviction`, what happens when Redis is full is exactly what should
happen: `SET` returns `OOM`. And the application has a defined answer:

```ts
// apps/api/src/services/budgets/enforce.ts:117
throw new AppError(
  503,
  "budget_unavailable",
  `Budget enforcement unavailable (Redis down): ${err instanceof Error ? err.message : "unknown"}`,
);
```

**A 503 you can alert on beats a 200 with a silently dropped job.**

### The difference from a cache, stated precisely

`cache/exact.ts` swallows errors, because a cache miss is a normal outcome:

```ts
// apps/api/src/cache/exact.ts:58
} catch {
  // Cache is best-effort — never fail the request.
}
```

Two behaviours, same store, opposite policies, and the reason is *which data
it is*. The cache is an optimisation; the counter is an invariant. A single
`noeviction` policy is safe for both because the cache can only ever be
**written back into**, never read as the truth.

---

## `maxmemory 256mb`, and the box

```yaml
mem_limit: 384m
command: ["redis-server", "--appendonly", "yes", "--maxmemory", "256mb", …]
```

Two different numbers and they are doing different jobs. `mem_limit` is Docker's
cgroup cap — the hard ceiling, and the thing the OOM killer uses. `--maxmemory`
is Redis's own accounting of its dataset, which it uses to decide when the
policy applies. Redis's memory overhead (allocator fragmentation, the AOF
buffer, client buffers) means `maxmemory` must sit **below** `mem_limit`, and
256 MB against 384 MB is that margin.

The reason for a cap at all is in `docs/DEPLOYMENT.md`:

> **256mb cap** — Redis must never be the reason the box runs out of memory.

**The box:** one VPS, `rohit@72.60.99.68`, Ubuntu 24.04, **2 shared vCPUs,
7.8 GB RAM** — and it is *shared with other people's applications*.

```yaml
# infra/compose.vps.yml — the memory budget for everything LayerFlow owns
web:    mem_limit: 768m   mem_reservation: 384m   cpus: 1.0
api:    mem_limit: 512m   mem_reservation: 256m   cpus: 1.0
worker: mem_limit: 384m   mem_reservation: 192m   cpus: 0.5
redis:  mem_limit: 384m                            (no reservation)
```

That is about **2 GB of limits on a 7.8 GB box**. If Redis were allowed to grow
to, say, 2 GB, it would eat a quarter of the machine and push someone else's
application into the OOM killer. It is not a tenant; it is a guest with a hard
ceiling.

`docs/DEPLOYMENT.md` also records why the box must stay quiet: a Next.js
production build on this VPS took load average to **21** and froze it. Which is
why images are built in CI and the server only ever pulls, and why the worker
runs with `--max-old-space-size=256`:

```yaml
command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

---

## Pub/Sub — does this repo use it?

**No.** Verified: there is no `publish()`, `subscribe()`, `psubscribe()`, or
`duplicate()` call anywhere in `apps/api/src`.

The concept, briefly, so you know what you are missing: `PUBLISH channel
message` delivers to every client currently subscribed, and to **nobody** if
there are none. Messages are not stored. There is no queue, no offset, no
replay — a subscriber that connects late has missed everything, permanently.

That makes Pub/Sub correct only for things that are genuinely ephemeral
("the deploy finished", "this cache key was invalidated"). It is the wrong tool
for anything that must happen, and in this repo **the queue is BullMQ**, which
persists in lists, retries with backoff, and survives a restart.

If you ever need cache invalidation across processes here, the honest options
are: a version counter in the cache key (`cache:exact:${ws}:${v}:${hash}`, `v`
from `INCR` on write), or a `DEL` on write. Both are simple, both are correct,
and neither is Pub/Sub.

---

## Lua scripting — the most important section in this chapter

### The problem

Redis executes commands **one at a time**, atomically. But your budget check is
two operations: *read the counter* and *increment the counter*. Between them,
another client can run.

The naive version, in pseudo-code, with a monthly limit of $10 and a spent of
$9.99:

```
  Request A                                    Request B
  ─────────────────────────────────────────    ─────────────────────────────────────────
  GET budget:ws:monthly:2026-07  → 9990000     GET budget:ws:monthly:2026-07  → 9990000
  9990000 + 50000 ≤ 10000000 ? YES              9990000 + 50000 ≤ 10000000 ? YES
  INCRBY … 50000  → 10040000                     INCRBY … 50000  → 10090000
                                                ← now at 10.09× the limit
```

**Both requests were individually correct. Together they broke the ceiling.**
This is *write skew* — the anomaly from
[02 — Postgres](02-postgres.md) — reproduced verbatim, in a store with no
transactions.

A `MULTI`/`EXEC` does not fix it either. Redis transactions do not return
intermediate values to the client, so you cannot read the counter *inside* the
transaction and branch on it. `MULTI` gives you atomicity of the block, not
conditional execution.

**The fix: make the check and the increment one indivisible operation.**

### `EVAL` and atomicity

`EVAL script numkeys key1 key2 … arg1 arg2 …` uploads a Lua script and runs it
server-side. Two properties:

1. **Atomic.** Redis runs the script to completion before any other client
   command is serviced. No other command can interleave with any line of it.
2. **The script can read what it just wrote**, because it is ordinary Lua
   executing against ordinary Redis calls.

Property 2 is the one people miss. The script does not need a round trip to
decide anything — `redis.call('GET', k)` returns to the Lua interpreter, which
computes, which then calls `INCRBY`. From the outside it is one indivisible
step.

### `RESERVE_LUA`, line by line

`apps/api/src/services/budgets/lua.ts`, the whole file:

```ts
/**
 * Atomic budget reservation / adjustment Lua scripts.
 *
 * Counters store spent micro-dollars. Reservation INCRBYs the estimate up-front;
 * settle adjusts by (actual - estimate); release subtracts the estimate.
 */

/**
 * KEYS = counter keys
 * ARGV[1] = estimate (integer)
 * ARGV[2] = hardBlock (1|0)
 * ARGV[3..] = limit per key (-1 = unlimited / skip check)
 *
 * Returns:
 *   1 = reserved
 *   0 = budget_exceeded (hardBlock and would exceed)
 */
export const RESERVE_LUA = `
local estimate = tonumber(ARGV[1])
local hardBlock = tonumber(ARGV[2])
local n = #KEYS

for i = 1, n do
  local limit = tonumber(ARGV[2 + i])
  if limit ~= nil and limit >= 0 then
    local spent = tonumber(redis.call('GET', KEYS[i]) or '0') or 0
    if spent + estimate > limit and hardBlock == 1 then
      return 0
    end
  end
end

for i = 1, n do
  redis.call('INCRBY', KEYS[i], estimate)
end
return 1
`;

/**
 * KEYS = counter keys
 * ARGV[1] = delta (integer, may be negative)
 */
export const ADJUST_LUA = `
local delta = tonumber(ARGV[1])
for i = 1, #KEYS do
  local next = (tonumber(redis.call('GET', KEYS[i]) or '0') or 0) + delta
  if next < 0 then next = 0 end
  redis.call('SET', KEYS[i], next)
end
return 1
`;
```

Line by line:

| Line | What it does |
|---|---|
| `local estimate = tonumber(ARGV[1])` | Redis passes all arguments as **strings**. `tonumber` converts. `nil` if it is not numeric |
| `local hardBlock = tonumber(ARGV[2])` | `1` or `0`, as a number so `== 1` works |
| `local n = #KEYS` | The **length operator** on the `KEYS` table. This is how the script handles "one counter or four" without knowing in advance |
| `for i = 1, n do` | Loop 1: **check every counter before touching any of them** |
| `local limit = tonumber(ARGV[2 + i])` | The limits are passed positionally after `hardBlock`. `ARGV[3]` for `i = 1` |
| `if limit ~= nil and limit >= 0` | `-1` means "unlimited, skip the check". A workspace with no daily cap contributes no daily key |
| `tonumber(redis.call('GET', KEYS[i]) or '0')` | **The counter is the estimate when it is missing.** `GET` on an absent key returns `false` in Lua, so `or '0'` supplies the zero |
| `or 0` | Second guard: if `tonumber` got something non-numeric it returns `nil`, and arithmetic on `nil` is a runtime error. A missing counter must not be a 500 |
| `if spent + estimate > limit and hardBlock == 1` | **This is the whole invariant.** Would this push *any* counter past *its own* limit? |
| `return 0` | Bail out **before incrementing anything** |
| `for i = 1, n do … INCRBY … end` | Loop 2: increment every counter |
| `return 1` | Reserved |

### The race, concretely, with the real keys

The keys, from `services/budgets/redis-keys.ts`:

```ts
export function monthlyKey(workspaceId: string, period: string): string {
  return `budget:${workspaceId}:monthly:${period}`;
}
export function dailyKey(workspaceId: string, day: string): string {
  return `budget:${workspaceId}:daily:${day}`;
}
export function projectMonthlyKey(workspaceId: string, projectId: string, period: string): string {
  return `budget:${workspaceId}:project:${projectId}:monthly:${period}`;
}
export function apiKeyMonthlyKey(workspaceId: string, apiKeyId: string, period: string): string {
  return `budget:${workspaceId}:apikey:${apiKeyId}:monthly:${period}`;
}
export function reservationKey(reservationId: string): string {
  return `budget:rsv:${reservationId}`;
}
export function currentPeriod(date = new Date()): string { return date.toISOString().slice(0, 7); }
export function currentDay(date = new Date()): string { return date.toISOString().slice(0, 10); }
```

`2026-07`, workspace `ws_abc`, monthly limit `10000000`, spent `9990000`, project
limit `2000000`, project spent `1990000`. Both clients reserve `50000`.

**Two round trips — what a naive implementation does:**

```
t=0    A: EVAL → running, has checked monthly (9990000+50000 > 10000000? no)…
t=0    A: EVAL → increments monthly to 10040000, project to 2040000. returns 1.
       ↳ A was ALLOWED. It broke both limits. Nothing checked the project cap.
```

Actually with *two separate EVAL calls* (one GET, one INCRBY) across four keys
it is worse:

```
Client A:  GET monthly → 9990000      Client B:  GET monthly → 9990000
          GET project → 1990000                   GET project → 1990000
          both pass                                both pass
          INCRBY monthly 50000                    INCRBY monthly 50000
          INCRBY project 50000                    INCRBY project 50000
          ── monthly 10090000 (190% of limit) ──   ── project 2490000 (124%) ──
```

**One `RESERVE_LUA` — what actually happens:**

```
Client A:  EVAL RESERVE_LUA 4 <monthly> <daily> <project> <apikey> 50000 1 10000000 -1 2000000 -1
Client B:  EVAL RESERVE_LUA 4 …                                        ← cannot start yet

A: KEYS=4, n=4
A: i=1  limit=10000000  spent=9990000  9990000+50000=10040000 > 10000000 → return 0
A: returns 0. Nothing was incremented.

B: now runs, from the unchanged state. Same answer: return 0.
```

**Both refused. The counters are still `9990000` and `1990000`.** Neither
request ever observed a partial update, because no partial update exists.

Two things this gets right that a hand-rolled lock does not:

- **It is all-or-nothing across four counters.** If the project cap would be
  breached, the monthly counter is not touched either. The two loops exist
  precisely for this: *check all, then mutate all.*
- **There is no lock to leak.** No `SET NX`, no expiry to get wrong, no
  "process died holding the lock". Redis runs the script or it doesn't.

### Calling it

```ts
// apps/api/src/services/budgets/enforce.ts:279
const keys = specs.map((s) => s.key);
const argv = [
  String(estimateMicro),
  hardBlock ? "1" : "0",
  ...specs.map((s) => String(s.limitMicro)),
];

let result: number;
try {
  result = (await client.eval(RESERVE_LUA, keys.length, ...keys, ...argv)) as number;
} catch (err) {
  if (hardBlock) {
    throw new AppError(
      503,
      "budget_unavailable",
      `Budget enforcement unavailable (Redis error): ${err instanceof Error ? err.message : "unknown"}`,
    );
  }
  result = 1;
}

if (result === 0) {
  throw new AppError(
    402,
    "budget_exceeded",
    "Hard budget exceeded — this call would push spend past the configured limit",
  );
}
```

Read the argument order carefully — **`numkeys` is a separate positional
argument, not a `KEYS`-counting convention**:

```
eval(script, numkeys, key1 … keyN, arg1 … argM)
                     ^^^^^^^      ^^^^        ^^^^
                     4             4 keys    6 argv values
```

Redis uses `numkeys` to decide where `KEYS` ends and `ARGV` begins. Getting it
wrong produces a script that reads your keys as arguments. This is the one
mechanical detail in the whole file and it is easy to get wrong.

Note also `result = 1` in the catch when `hardBlock` is false — **soft budgets
fail open**, deliberately: a workspace that has opted out of hard blocking
should not have its API break because Redis hiccuped. The comment at line 54
says exactly this: *"Fallback when Redis is down and hardBlock=false (soft
budgets)."* And with `hardBlock: true`, the failure direction flips to a 503 —
**fail closed**, because an unbudgeted call is a real cost.

### Two counters for the same money — the job pool

A reservation can touch two different pools: the workspace's monthly/daily
counters (Redis) and a job's shared pool (Postgres). The job pool is a
per-lifetime total, not a per-period counter, so it does not belong in Redis:

```ts
// apps/api/src/services/budgets/enforce.ts:312
// Rule 2: optionally claim the same amount from a job's shared pool, in the
// same pass. The job claim lives in Postgres (not Redis) because job
// budgets are per-job totals rather than per-period counters.
if (input.jobId) {
  const { reserveJobBudget } = await import("../jobs/jobs");
  const claim = await reserveJobBudget(input.jobId, estimateMicro);
  if (!claim.allowed) {
    // Roll the Redis reservation back before failing, or the workspace cap
    // pays for a call the job pool refused.
    try {
      await client.eval(
        ADJUST_LUA,
        keys.length,
        ...keys,
        ...specs.map((s) => String(s.limitMicro)),
        String(-estimateMicro),
      );
    } catch {
      // Best effort — the reservation TTL will expire it.
    }
    throw new AppError(402, "job_budget_exceeded", `This job has exhausted its budget (…`);
  }
  reservation.jobReservedMicro = estimateMicro;
  reservation.jobId = input.jobId;
}
```

**There is a bug in that rollback, and it is worth showing you because it is the
kind of thing hand-written atomicity produces.**

`ADJUST_LUA` reads `ARGV[1]` as its delta:

```lua
local delta = tonumber(ARGV[1])
```

But the call above passes the **limit** strings first:

```ts
...keys,                                     // KEYS
...specs.map((s) => String(s.limitMicro)),    // ARGV[1] ← the monthly limit, 10000000
String(-estimateMicro),                      // ARGV[6]
```

So `delta` becomes `10000000` — the **monthly limit** — and the script
**increases** every counter by that amount instead of decreasing it by the
estimate. The intended refund is, in the common case, an *increase* to the
spend.

Compare the two correct call sites, which pass the delta first and nothing else:

```ts
// settle — apps/api/src/services/budgets/enforce.ts:364
await client.eval(ADJUST_LUA, reservation.keys.length, ...reservation.keys, String(delta));

// release — apps/api/src/services/budgets/enforce.ts:453
await client.eval(
  ADJUST_LUA,
  reservation.keys.length,
  ...reservation.keys,
  String(-reservation.estimateMicro),
);
```

The error is contained: it only fires on the `job_budget_exceeded` path, it is
wrapped in `try/catch`, and `reconcileBudgets()` will eventually recompute the
counters from the ledger and heal it. It is also invisible without reading the
Lua and the call site side by side — which is the argument for keeping both in
one file.

### `ADJUST_LUA` — settle and release

The three operations on a reservation:

```
  RESERVE   +estimate     spend the worst case up-front, before the call
  SETTLE    +(actual − estimate)   correct the estimate to what it really cost
  RELEASE   −estimate     the call never happened; give it all back
```

Settle, with the correction logic:

```ts
// apps/api/src/services/budgets/enforce.ts:359
const delta = actualMicro - reservation.estimateMicro;
if (reservation.keys.length > 0) {
  try {
    await ensureRedis(client);
    if (delta !== 0) {
      await client.eval(ADJUST_LUA, reservation.keys.length, ...reservation.keys, String(delta));
    }
    await client.del(reservationKey(input.reservationId));
  } catch {
    // Ledger write still proceeds — reconciliation can heal Redis later.
  }
}
```

`delta !== 0` skips a pointless write when the estimate was exact. And note the
ordering: **the Redis correction is best-effort and the Postgres ledger write is
not.** If Redis is down during settle, the money is still recorded
durably; only the fast-path counter is stale, and the rollup worker fixes it an
hour later. That is the authoritative/derived split paying out.

Release gives the whole estimate back:

```ts
// apps/api/src/services/budgets/enforce.ts:450
if (reservation.keys.length > 0 && reservation.estimateMicro > 0) {
  try {
    await ensureRedis(client);
    await client.eval(ADJUST_LUA, reservation.keys.length, ...reservation.keys, String(-reservation.estimateMicro));
    await client.del(reservationKey(input.reservationId));
  } catch {
    // best-effort
  }
}
```

And the Postgres half of release, which the comment explains:

```ts
// apps/api/src/services/budgets/enforce.ts:427
// A job-level claim is held in Postgres, not Redis. Returning it is one
// statement, and it must happen even when the request-level reservation was
// already cleaned up — otherwise a failed attempt permanently shrinks the
// job's budget.
if (input.jobId && input.jobReservedMicro) {
  const { releaseJobBudget } = await import("../jobs/jobs");
  await releaseJobBudget(input.jobId, input.jobReservedMicro);
}
```

### `ADJUST_LUA`'s floor, and one subtlety

```lua
local next = (tonumber(redis.call('GET', KEYS[i]) or '0') or 0) + delta
if next < 0 then next = 0 end
redis.call('SET', KEYS[i], next)
```

Two things:

1. **`next < 0` clamps at zero.** Spend counters are never negative. A
   double-release cannot manufacture budget out of nothing; it can only give
   back budget that exists. **Fail safe, in the direction that costs the
   customer.**
2. **`SET` is used, not `INCRBY`**, because the script already read the current
   value. It is doing read-modify-write — which is safe *only* because the
   whole script is atomic. If you copied this logic into TypeScript it would be
   the exact race this entire section is about.

`next` is also a Lua keyword-free local name but shadows nothing — worth knowing
that in Lua `next` is a **standard library function** (`next(table)`). Local
variables shadow globals, so it works, but naming it `updated` would be clearer.
Not worth a migration.

---

## `MULTI`/`EXEC` and `WATCH` — and why a script is simpler here

```lua
-- teaching example — the optimistic-locking form
WATCH budget:ws_abc:monthly:2026-07
spent = redis.call('GET', 'budget:ws_abc:monthly:2026-07')
if spent + estimate > limit then
  redis.call('UNWATCH'); return 0
end
MULTI
redis.call('INCRBY', 'budget:ws_abc:monthly:2026-07', estimate)
EXEC
```

`WATCH` marks keys; if **any** of them changes before `EXEC`, `EXEC` returns
`nil` and you retry. That is real optimistic locking and it works — but it has
three costs:

- **`MULTI`/`EXEC` returns no intermediate values**, so any decision must be made
  before the `MULTI`. All the branching has to happen in the client.
- **`WATCH` is connection-scoped.** A pooled client can be handed to a different
  request between `WATCH` and `EXEC`, and the watch evaporates.
- **The retry loop is yours to write**, correctly, including what happens on the
  10th failure.

A Lua script has none of these problems: one round trip, one atomic step, no
retry logic, no connection affinity. **For check-then-act on Redis, a script is
almost always the right answer.** `MULTI`/`EXEC` is for batching independent
commands, which is exactly what `storeReservation` uses it for:

```ts
// apps/api/src/services/budgets/enforce.ts:203
await client.multi().hset(key, { /* … */ }).expire(key, 60 * 60).exec();
```

---

## BullMQ's Redis structures

BullMQ stores everything in Redis, under keys prefixed **`bull:`**, and this
repo's queue is named `layerflow`, so the keys are `bull:layerflow:*`.

| Key | Type | Holds |
|---|---|---|
| `bull:layerflow:wait` | **list** | Job ids waiting to be picked up. `RPUSH` to enqueue, `BLPOP` to claim |
| `bull:layerflow:active` | **set** | Job ids currently being processed |
| `bull:layerflow:delayed` | **sorted set** | Job ids scored by their due timestamp. `ZRANGEBYSCORE` finds the ones due now |
| `bull:layerflow:completed` | **zset** | Finished jobs, trimmed by `removeOnComplete: { count: 1_000 }` |
| `bull:layerflow:failed` | **zset** | Failed jobs, trimmed by `removeOnFail: { count: 5_000 }` |
| `bull:layerflow:repeat` | zset | Job scheduler definitions |
| `bull:layerflow:<jobId>` | **hash** | The job's own data, attempts, timestamps |
| `bull:layerflow:<jobId>:logs` | list | Per-attempt logs |

**Why a sorted set for delayed jobs** is the neat one: a delayed job is a job
plus a due time, and "what is due now" is `ZRANGEBYSCORE delayed -inf <now>` —
one index lookup. A list would mean scanning and comparing in your code. **Pick
the structure whose native operation is the query you actually run.**

The queue definition:

```ts
// apps/api/src/jobs/queues.ts
export const DEFAULT_QUEUE = "layerflow";

export async function enqueue<T extends object>(name: JobName, payload: T): Promise<string> {
  const job = await getQueue().add(name, payload, {
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: { count: 1_000 },
    removeOnFail: { count: 5_000 },
  });
  return job.id ?? "";
}
```

`attempts: 3` with exponential backoff is why `embeddings-backfill` exists as a
*second* layer — a job that exhausted all three attempts is gone, and only a
database query can notice a memory that never got a vector. See
[06 — Vectors and search](06-vectors-and-search.md).

### The two-client requirement

```ts
// apps/api/src/redis/client.ts
/**
 * Shared Redis client for budgets, rate limits, and caching.
 * BullMQ gets its own connections (it requires maxRetriesPerRequest: null).
 */
export const redis = new Redis(getEnv().REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  retryStrategy(times: number) {
    const delay = Math.min(500 * 2 ** Math.min(times, 6), 30_000);
    if (times > 120) {
      // ~25 minutes of attempts; stop retrying and surface a fatal error.
      return null;
    }
    return delay;
  },
  enableOfflineQueue: true,
});

redis.on("error", (err) => {
  // Without a listener, ioredis emits an unhandled 'error' event and crashes
  // the process on the first connection failure. Log and keep serving —
  // callers already fall back when Redis is unavailable.
  logger.error({ err: err?.message ?? err }, "redis connection error");
});

/** Fresh connection with BullMQ-compatible settings. */
export function createBullConnection(): Redis {
  return new Redis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
}
```

Four decisions, each with a comment:

- **`maxRetriesPerRequest: 2`** for application traffic, **`null`** for BullMQ.
  `null` means "retry forever", which is what BullMQ's blocking commands need —
  a `BRPOPLPUSH` that gives up mid-wait corrupts the queue's handoff. The
  application side cannot do that, because a caller waiting 25 minutes for a
  budget check is worse than a 503.
- **`retryStrategy` caps at ~25 minutes** instead of ioredis's default of
  unbounded exponential backoff. A dead Redis cannot keep the process spinning
  and emitting connection errors forever.
- **`enableOfflineQueue: true`** so a cold start's *first* command waits for the
  connection rather than rejecting with *"Stream isn't writeable"* → 500. The
  comment records the exact incident.
- **The `error` listener is mandatory.** Without one, Node treats an unhandled
  `'error'` event as fatal and the process dies. This is the same requirement as
  `pool.on("error")` on the Postgres pool.

---

## Distributed locks

The canonical single-node lock:

```ts
// teaching example
const token = randomUUID();
const ok = await redis.set("lock:ws_abc:migrate", token, "PX", 30_000, "NX");
if (ok !== "OK") return false;              // someone else holds it
try {
  await doWork();
} finally {
  // only delete if we still own it
  const current = await redis.get("lock:ws_abc:migrate");
  if (current === token) await redis.del("lock:ws_abc:migrate");
}
```

- **`SET key value NX PX 30000`** is one atomic command: "set only if absent,
  expiring in 30 s". `SETNX` + `EXPIRE` as two commands leaves a window where
  the lock exists with no expiry, and a crashed holder wedges it forever.
- **The token matters.** Without it, `DEL` can delete *someone else's* lock if
  yours already expired. Compare-then-delete narrows the race; the fully correct
  form is a compare-and-delete Lua script, because that is the same
  check-then-act problem as `RESERVE_LUA` — and a `GET` followed by a `DEL` is
  two round trips with a window in them.

### The Redlock debate, honestly

Martin Kleppmann's 2016 critique is the standard reference: if you take `N`
independent Redis masters, acquire the lock on all of them, and only succeed if
a majority agree, you get a lock that tolerates a master failing mid-acquisition
— at the cost of assuming clocks do not drift and that a paused GC pause is
bounded.

The consensus since has largely been that **for a single Redis primary, Redlock
over N masters buys you little and costs you clock assumptions you cannot
verify.** Two alternatives, both widely preferred:

- **A fencing token.** The lock returns a monotonically increasing number; every
  write to the protected resource carries it and the resource rejects a stale
  one. This is how ZooKeeper and etcd do it, and it is correct without any clock
  assumption.
- **Just use Postgres.** `SELECT … FOR UPDATE` or an advisory lock
  (`pg_advisory_lock`) is already durable, already has the right failure
  semantics, and you already have a Postgres connection.

**This repository does not implement a distributed lock anywhere.** Verified: no
`SET … NX`/`PX` usage in `apps/api/src`. Where mutual exclusion is needed it
uses a single atomic statement — `reserveJobBudget`'s compare-and-set in
Postgres, `RESERVE_LUA` in Redis. **When your invariant is one key, atomicise
the key; do not build a lock.**

---

## Caching patterns

| Pattern | How | Failure mode |
|---|---|---|
| **Cache-aside** | Read cache → miss → read DB → write cache. *This repo* | Stale until the TTL expires |
| **Write-through** | Write cache and DB together | A cache failure now fails the write |
| **Cache invalidation** | Delete or version-bump on write | The hard part; get it wrong and you serve stale forever |

`cache/exact.ts` is textbook cache-aside:

```ts
// apps/api/src/cache/exact.ts:14
/**
 * Stable hash of model + messages + selected params. Never crosses workspaces —
 * the Redis key always includes workspaceId.
 */
export function hashExactCacheKey(input: {
  model: string; messages: unknown; temperature?: number; top_p?: number;
  max_tokens?: number; max_completion_tokens?: number; stop?: unknown;
}): string {
  const payload = JSON.stringify({
    model: input.model,
    messages: input.messages,
    temperature: input.temperature ?? null,
    top_p: input.top_p ?? null,
    max_tokens: input.max_tokens ?? null,
    max_completion_tokens: input.max_completion_tokens ?? null,
    stop: input.stop ?? null,
  });
  return createHash("sha256").update(payload).digest("hex");
}
```

Four things to copy:

1. **`JSON.stringify` with an explicit field list and `?? null`.** Two requests
   that differ only by `{top_p: undefined}` vs `{top_p: null}` must hash the
   same. Without the explicit `?? null`, `JSON.stringify` **omits** `undefined`
   keys, producing two different hashes for the same request.
2. **Stable key order** — the object literal is in a fixed order, so the string
   is deterministic. `JSON.stringify` preserves insertion order.
3. **`workspaceId` is in the key, not the hash:**
   ```ts
   // apps/api/src/cache/exact.ts:6
   function cacheRedisKey(workspaceId: string, keyHash: string): string {
     return `cache:exact:${workspaceId}:${keyHash}`;
   }
   ```
   The comment says *"Never crosses workspaces."* Two customers asking the same
   model the same question must never get each other's responses, and the
   cheapest place to guarantee that is the key itself.
4. **A TTL on every write**, from config, never a literal in the call:
   ```ts
   await client.set(cacheRedisKey(workspaceId, keyHash), responseBody, "EX", ttlSeconds);
   ```

And the error policy, which is the whole reason cache-aside is safe:

```ts
// read
} catch {
  return null;      // null = miss
}
// write
} catch {
  // Cache is best-effort — never fail the request.
}
```

**A cache must be safe to lose completely.** Both operations are wrapped, both
fail to "miss", and nothing about the request path changes. The Postgres
equivalent is in the schema: `cache_entries` records `hits` and `saved_micro`
and is itself reconstructible — it is a ledger of savings, not the savings
themselves.

Note the schema comment on the table:

```ts
// apps/api/src/db/schema/gateway.ts:129
/** Exact + semantic response cache. Never shared across workspaces. */
export const cacheEntries = pgTable("cache_entries", { /* … */ });
```

The semantic half has a `vector("embedding", { dimensions: 1536 })` column and
an HNSW index. That is [Chapter 4.6](06-vectors-and-search.md).

---

## Why local Redis, not Upstash

The decision, from `docs/STATUS.md`:

> **Redis local, not Upstash.** Queue and budget state are worthless a second
> after a restart. Serverless Redis with eviction is the wrong tool for a
> reservation that must hold.

And from `infra/compose.vps.yml`:

```
# WHY REDIS IS ON THE BOX AND POSTGRES IS NOT
#
# Redis holds queues and in-flight budget reservations — state that is
# worthless a second after a restart. Self-hosting it removes a network hop
# on every job dispatch and a paid dependency for a 6-user test.
#
# Postgres holds the actual product. Neon gives us backups, point-in-time
# restore and failover for free, and losing it would mean losing the company.
# That asymmetry is the whole reason the two are treated differently.
```

### The four arguments

**1. Lua latency is the product.** `RESERVE_LUA` runs on **every model call**.
Over a network hop to a managed region, that is a round trip to another
datacenter per model call. On localhost it is a socket write and a read.

**2. `EVAL` semantics are the contract.** Budget enforcement assumes the script
runs to completion without interleaving and that `maxmemory-policy noeviction`
is in force. On a serverless Redis those are the provider's configuration, not
yours.

**3. `noeviction` is not universally available.** Managed serverless Redis
commonly defaults to evicting keys, because for a cache that is the right
default. This repo needs it the other way.

**4. It is one container and one volume.** `redis:7-alpine`, 384 MB limit,
`layerflow_lf-redisdata`. On a box that already runs three containers, that is
not a burden — and the 6-user scale makes a paid managed plan indefensible.

### The honest counter-arguments

| Against | Reality |
|---|---|
| **One box = one Redis = one point of failure** | `docs/STATUS.md` already says *"One worker, one box. No redundancy."* Accepted for now. A restart drops in-flight jobs; BullMQ retries them |
| **You operate it** | `restart: unless-stopped`, a healthcheck (`redis-cli ping`), and a `mem_limit`. Three lines of compose |
| **No TLS** | Traffic is over a Docker bridge network (`layerflow_lf-net`), loopback to the host. There is nothing to encrypt on that path |
| **A managed Redis would be more available** | True, and it would also change the eviction policy under you. For a 6-user product, determinism beats availability |

**The decision rule:** if the correctness of the fast path depends on a
guarantee, self-host it. If it only affects speed, buy it. Every guarantee in
this chapter — atomic scripts, `noeviction`, `appendonly` — is load-bearing,
and all three are configuration flags a third party owns in the managed case.

---

## A summary to remember

| Thing | The one thing |
|---|---|
| What Redis is | An in-memory key-value store. Not a database |
| The trade | ~50× faster reads; no joins, no constraints, no durability unless configured |
| This repo's split | Postgres is authoritative. Redis is **derived** — reconstructible, and also durable |
| Structures used | String (counters, cache), Hash (reservations), List (latency). Sets/ZSets only via BullMQ |
| `INCR` is atomic | The whole rate limiter is `INCR` + `if (count === 1) EXPIRE` |
| `if (count === 1)` | Set the TTL once. Every time = a window that never closes |
| Why not a sorted set | For "last N", a trimmed list is one round trip. ZSets win when you query by *time* |
| Every key needs a TTL | `if you did not set a TTL, you have a leak` |
| RDB vs AOF | RDB = periodic snapshot, loses a minute. AOF = every write, replays on boot |
| `appendonly yes` | A queued agent run is **not reconstructible**. No snapshot can bring it back |
| Reconstructible ≠ durable | The phrase from `docs/DEPLOYMENT.md`. This repo wants both |
| `appendfsync` | Unspecified here → `everysec`. Loses ≤1 s of writes |
| **`noeviction`** | Under `allkeys-lru` BullMQ would evict a queued job. **Silently. Forever** |
| Why it beats failing | A 503 you can alert on beats a 200 with a dropped job |
| `maxmemory 256mb` vs `mem_limit 384m` | Redis's own accounting vs Docker's cgroup cap. The former must sit below |
| Why 256 MB | 7.8 GB shared box, ~2 GB of limits. *Redis must never be the reason the box runs out* |
| Pub/Sub | **Not used here.** No `publish`/`subscribe` anywhere. BullMQ persists; Pub/Sub forgets |
| Pub/Sub's fatal flaw | No storage. A late subscriber missed everything, permanently |
| **`EVAL` is atomic** | The script can read what it wrote. Check and increment in one indivisible step |
| `MULTI`/`EXEC` does not help | Returns no intermediate values — you cannot branch on a read inside it |
| `RESERVE_LUA` structure | **Check every counter, then mutate every counter.** All-or-nothing across four keys |
| The race it prevents | Two clients both read "9990000 of 10000000 left", both pass, both spend |
| `ARGV[2+i]` | Limits are positional after `hardBlock`. `-1` = unlimited |
| `tonumber(GET(k) or '0') or 0` | A missing or corrupt counter must never be a 500 |
| `numkeys` | `eval(script, numkeys, ...keys, ...argv)`. Redis splits `KEYS` from `ARGV` on it |
| Fail direction | `hardBlock: true` → 503 when Redis is down (fail **closed**). `false` → allow (soft) |
| `ADJUST_LUA` settles | `+(actual − estimate)`, skipped when `delta === 0` |
| `ADJUST_LUA` releases | `−estimate`. Clamps at 0 — a double release cannot mint budget |
| Ledger outranks Redis | Settle's Redis fix is `try/catch`; the Postgres ledger write is not |
| **A bug worth reading** | `enforce.ts:322` passes the *limits* as `ARGV` to `ADJUST_LUA`. Contained, and healed by reconciliation |
| Lock | `SET k token NX PX ttl`, then compare-token before `DEL`. `SETNX`+`EXPIRE` wedges on a crash |
| Redlock | The debate is real. **Not used here.** One key → atomicise the key |
| BullMQ keys | `bull:layerflow:*`. `wait` list, `active` set, `delayed` **zset** scored by due time |
| Cache-aside | Read → miss → DB → write. Safe **only** if losing the cache is harmless |
| Hash the request | `JSON.stringify` with explicit `?? null` — `undefined` keys are omitted, not nulled |
| Workspace in the key | `cache:exact:${workspaceId}:${hash}`. Never let a cache cross tenants |
| Two ioredis clients | `maxRetriesPerRequest: 2` for the app, `null` for BullMQ. Never share them |
| The `error` listener | Mandatory. Node dies on an unhandled `'error'` event |
| Why local, not Upstash | `EVAL` latency, `noeviction`, and `appendonly` are all configuration a vendor owns |
| The rule | If the fast path's correctness depends on a guarantee, self-host it |

---

**Next:** [06 — Vectors and search](06-vectors-and-search.md) →

1536 dimensions, an HNSW graph, and a backfill job whose scheduler has been
deliberately removed.
