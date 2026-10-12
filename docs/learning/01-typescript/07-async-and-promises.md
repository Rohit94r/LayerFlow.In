# 07 — Async and promises

**Read this when:** you want to understand ordering, cancellation, and failure
handling in concurrent code — the things that actually cause production bugs.

---

## `await` is not blocking

This is the most common misunderstanding. `await` **yields** to the event
loop. It does not freeze the thread.

```ts
console.log("1");
await somethingSlow();
console.log("2");
```

Between 1 and 2, Node runs every other pending callback. That is how one
Node process serves hundreds of concurrent requests.

The corollary: **CPU-heavy work blocks everything.** An LLM call that does heavy
JSON transformation, or a synchronous crypto operation, stalls every other
request. In this codebase that is why SEO parsing and agent steps run in the
**worker**, not the request handler.

---

## Ordering — the part people get wrong

```ts
console.log("A");
setTimeout(() => console.log("B"), 0);
setImmediate(() => console.log("C"));
Promise.resolve().then(() => console.log("D"));
console.log("E");
```

Output is **guaranteed** `A E D` and then B/C in **non-deterministic order**.

- `A`, `E` — synchronous, immediate
- `D` — microtask; the microtask queue drains **completely before** any macrotask
- `B`, `C` — macrotasks (timers, I/O); relative order is not defined

**The rule: microtasks (promises) always run before timers and I/O.**

This matters constantly in streaming code — a microtask that never yields can
starve a macrotask.

---

## Sequential vs parallel

```ts
// sequential — total time is the SUM
const user = await fetchUser(id);
const jobs  = await fetchJobs(id);

// parallel — total time is the MAX
const [user, jobs] = await Promise.all([fetchUser(id), fetchJobs(id)]);
```

Use parallel **when the calls are independent**. Sequential is sometimes correct:

- the second call needs the first's result
- you want to fail fast and not fire the second request
- the requests must be ordered for rate limiting

### `Promise.allSettled` — when partial failure is acceptable

```ts
const results = await Promise.allSettled([auditSite(a), auditSite(b), auditSite(c)]);

for (const r of results) {
  if (r.status === "fulfilled") console.log(r.value);
  else console.warn("failed:", r.reason);
}
```

`Promise.all` rejects on the **first** failure and abandons the rest — but the
other promises keep running, and if any of them rejects later you get an
unhandled rejection.

Use `all` when all-or-nothing is right. Use `allSettled` when you want to
report which parts worked — which is exactly what a multi-site SEO audit needs.

### `Promise.race` — first one wins

```ts
const result = await Promise.race([
  fetchFromPrimary(),
  timeout(3000).then(() => { throw new Error("timeout"); }),
]);
```

Useful for implementing a timeout. Note the loser keeps running — usually fine
for a timeout.

---

## Timeouts — always, on every network call

```ts
async function fetchWithTimeout(url: string, ms = 5000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);   // always clear, or the process stays alive
  }
}
```

**`fetch` has no default timeout.** Without this, a hung provider holds the
request open until the client gives up. This codebase has explicit timeouts for
exactly this reason:

```
PROVIDER_TOTAL_TIMEOUT_MS
PROVIDER_FIRST_DELTA_TIMEOUT_MS   ← time to the *first* token
PROVIDER_STREAM_IDLE_TIMEOUT_MS   ← time between tokens after that
```

Three different timeouts for three different failures: a provider that never
starts, one that stalls mid-stream, and one that dies outright.

### The `finally` matters

`clearTimeout` in `finally`, not after the `return`. Otherwise a thrown error
leaves the timer pending and keeps the event loop alive.

### Node 18+ has `AbortSignal.timeout`

```ts
await fetch(url, { signal: AbortSignal.timeout(5000) });
```

Concise, and the timer is cleaned up automatically. For a cancellable shared
signal across several calls, use `AbortController` as above.

---

## Cancellation

`AbortController` is the standard. One controller can cancel several operations:

```ts
const controller = new AbortController();

const a = fetch(urlA, { signal: controller.signal });
const b = fetch(urlB, { signal: controller.signal });

setTimeout(() => controller.abort(), 1000);   // cancel both
```

In a server, also abort when the **client disconnects** — otherwise you keep
paying for work nobody will read:

```ts
const signal = AbortSignal.any([
  controller.signal,
  c.req.raw.signal,     // client went away
]);
```

---

## `async` returns promises — the two mistakes everyone makes

### 1. Forgetting `await`

```ts
async function save() {
  db.insert(jobs).values(data);   // ✗ not awaited — returns immediately
}
```

The function resolves before the insert finishes. If the insert fails, the
error is unhandled and the caller believes it succeeded.

```ts
async function save() {
  await db.insert(jobs).values(data);   // ✓
}
```

### 2. `forEach` with async

```ts
items.forEach(async (i) => { await process(i); });   // ✗ all fire in parallel, none awaited

for (const i of items) { await process(i); }         // ✓ sequential, in order
await Promise.all(items.map((i) => process(i)));     // ✓ parallel, all awaited
```

`forEach` ignores the returned promise entirely. This one appears in real
production code surprisingly often.

---

## Concurrent request limits

An unbounded `Promise.all` over 500 URLs opens 500 connections at once. The
target rate-limits you and your process runs out of sockets.

```ts
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const pages = await mapWithLimit(urls, 5, fetchPage);
```

Five in flight, results in the original order, one rejection propagates. This
is the shape any fan-out over external services should take.

---

## Streams and backpressure

When a response is large or indefinite, do not buffer it.

```ts
res.body.pipeTo(writable);
```

or, in a web `ReadableStream`:

```ts
const stream = new ReadableStream({
  async start(controller) {
    for await (const chunk of source) {
      controller.enqueue(chunk);
    }
    controller.close();
  },
});
```

### The failure mode that looks like a broken backend

A proxy that **buffers** the whole response turns token-by-token streaming into
one lump at the end. The user sees nothing for thirty seconds, then a wall of
text — indistinguishable from a hung backend.

That is why Caddy is configured with `flush_interval -1`:

```caddy
reverse_proxy 127.0.0.1:3200 {
    flush_interval -1
}
```

Without it, streaming appears broken.

---

## Ordering guarantees you can rely on

| Guarantee | |
|---|---|
| `await` in sequence | Strictly ordered |
| `Promise.all` | Results in **input** order, regardless of completion order |
| `Promise.allSettled` | Same |
| `Promise.race` | First to settle |
| Microtasks | All drain before the next macrotask |
| `forEach(async …)` | **No guarantee.** Use a `for…of` loop |

---

## Error propagation

```ts
// one failure rejects the whole chain
await Promise.all([a(), b(), c()]);

// handle each independently
const settled = await Promise.allSettled([a(), b(), c()]);
```

`Promise.all` rejects on the first failure, but **the other promises keep
running**. If one of them rejects later and nothing is attached, Node logs an
unhandled rejection — which in some configurations terminates the process.

If you use `Promise.all` for genuinely independent work and you do not need
all-or-nothing, `allSettled` is safer.

---

## A summary to remember

| Situation | Do |
|---|---|
| Independent calls | `Promise.all` — or `allSettled` for partial failure |
| Sequential dependency | `await` in a `for…of` loop |
| `forEach` with async | **Never.** Use `for…of` or `map` + `all` |
| Any network call | A timeout, always |
| Long-running work in a request | Move it to the worker |
| Streaming through a proxy | `flush_interval -1` on the proxy side |
| Many external calls | Limit concurrency with a worker pool |
| Client disconnected | Abort, or you pay for work nobody reads |
| Timeout cleanup | `clearTimeout` in `finally` |

---

**Chapter 1 complete.** Next:
[Chapter 2 — Frontend](../02-frontend/README.md) →
