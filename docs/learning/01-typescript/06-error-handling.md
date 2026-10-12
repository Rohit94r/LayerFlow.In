# 06 — Error handling

**Read this when:** you are writing an endpoint, and you want errors that are
typed, mappable to HTTP status codes, and impossible to typo.

---

## The shape of an error in this codebase

An error is **data**, not a string. The code identifies it, and the HTTP layer
maps it to a status.

```ts
type ErrorCode =
  | "provider_empty_output"
  | "budget_exceeded"
  | "permission_escalation"
  | "unauthorized"
  | "internal_error"
  | "api_misconfigured";
```

That lives in `packages/contracts` so the web client and the API agree.

### Why a union and not `new Error("budget_exceeded")`

```ts
// ✗ nothing stops a typo
throw new Error("budget_exceeded");   // note the 'd'
// the client sees code "budget_exceded" and falls through to a generic 500

// ✓ the switch must handle it, and assertNever catches a new one
throw new Error("budget_exceeded");
```

Compare with a plain string, where a typo is invisible to every tool.

---

## `catch` gives you `unknown` — narrow it

```ts
try {
  await createJob(input);
} catch (err) {
  if (err instanceof Error) {
    log.error({ msg: err.message }, "create failed");
  } else {
    log.error({ thrown: String(err) }, "non-Error thrown");
  }
}
```

**Never write `catch (err: any)`.** You will eventually catch a thrown string,
a rejected promise carrying a plain object, or `undefined`, and then call a
method that does not exist.

### Narrowing to a known shape

```ts
interface HttpError extends Error {
  status: number;
  code: string;
  body?: unknown;
}

function isHttpError(e: unknown): e is HttpError {
  return e instanceof Error && typeof (e as HttpError).status === "number";
}
```

Or use a class, which is usually cleaner:

```ts
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

if (err instanceof HttpError) { /* status and code are known */ }
```

### A real example from this repo

`apps/web/app/api/[[...route]]/route.ts` narrows the *message* to change the
status code:

```ts
const message = err instanceof Error ? err.message : "API failed";
// Env misconfig on first import surfaces clearly instead of an opaque 500.
const status = /Invalid environment configuration/i.test(message) ? 503 : 500;
return Response.json({ error: { code: ..., message } }, { status });
```

`instanceof Error` narrows `unknown`. The regex then narrows the message, which
is what turns a 500 into a **503** — a misconfiguration is not a server bug and
should not look like one.

---

## Zod: `parse` vs `safeParse`

The main decision on every input boundary.

### `parse` — throw on failure

```ts
const input = CreateJob.parse(await c.req.json());
```

Throws a `ZodError`. The API's error handler turns it into a **400** with
field-level detail.

Use it when invalid input is a **client mistake** and you want the request to
fail loudly.

### `safeParse` — get a result back

```ts
const result = CreateJob.safeParse(body);

if (!result.success) {
  return c.json({ error: { code: "validation_error", issues: result.error.issues } }, 400);
}

const input = result.data;   // fully typed
```

Use it when you need to **handle** the failure specifically — for example,
returning a partial success, or distinguishing "the user typed a bad email"
from "the database is down".

### Where each belongs

| Situation | Use |
|---|---|
| Request body, query, params | `parse`, let the handler produce 400 |
| A third-party response you do not control | `safeParse`, then decide what to do |
| Env vars at boot | `parse` — a missing one should crash immediately |
| An optional external config | `safeParse` with a sensible fallback |

---

## Result types instead of exceptions

Exceptions are invisible in the type system — a function that can throw does not
say so. When you want the failure in the signature:

```ts
type Result<T, E = Error> =
  | { ok: true;  value: T }
  | { ok: false; error: E };

function parseBudget(raw: string): Result<number> {
  const n = Number(raw);
  if (Number.isNaN(n)) return { ok: false, error: new Error("not a number") };
  return { ok: true, value: n };
}

const result = parseBudget(raw);
if (!result.ok) {
  log.warn(result.error.message);   // the compiler made you check
  return;
}
result.value;   // number — narrowed
```

**When to use it:** expected failures that a caller must handle — a provider
being down, a key being expired, a budget being exceeded. Those are not
exceptions, they are outcomes.

**When not to use it:** genuinely exceptional conditions — a bug, a corrupted
database. Those should throw, because nothing sensible can continue.

### This codebase uses this pattern for budgets

Budget reservation is an **expected** outcome ("this job is over its ceiling"),
not an exceptional one. A caller has to do something with the result either
way, so it belongs in the signature.

---

## The discriminated error union

Combining both ideas — errors as data, enforced by the type system:

```ts
type JobError =
  | { kind: "over_budget";   spent: number; limit: number }
  | { kind: "no_permission"; missing: string[] }
  | { kind: "invalid_input"; issues: string[] };

function runJob(): { ok: true; job: Job } | { ok: false; error: JobError } {
  ...
}
```

The caller must handle all three. The pattern match gives full type safety:

```ts
switch (result.error.kind) {
  case "over_budget":
    notify(`Spent ${spent} of ${limit}`);
    break;
  case "no_permission":
    log.warn({ missing }, "permission escalation refused");
    break;
  case "invalid_input":
    return c.json({ issues }, 400);
}
```

Each branch has the right fields typed, because the `kind` discriminated it.

---

## Custom error classes — and extending `Error` properly

```ts
class BudgetExceededError extends Error {
  constructor(readonly spent: number, readonly limit: number) {
    super(`Budget exceeded: ${spent} > ${limit}`);
    this.name = "BudgetExceededError";
  }
}
```

### The ES5 trap

If you target ES5, extending `Error` breaks `instanceof` — TypeScript's
downlevel emit does not fix up the prototype chain. This repo targets **ES2022**
(API) and **ES2021** (web), so it works natively. If you ever target ES5, set
`Object.setPrototypeOf(this, BudgetExceededError.prototype)` in the constructor.

### Always set `this.name`

Without it, stack traces and logs show `"Error"` for every subclass and you
cannot tell them apart in production logs.

---

## Never swallow an error

```ts
// ✗ silently lost
try { await save(); } catch {}

// ✓ if you truly must continue
try {
  await save();
} catch (err) {
  log.error({ err }, "save failed — continuing");
}
```

An empty `catch` block is a lie. If you genuinely want to ignore something, say
why in the block:

```ts
try {
  await analytics.track(event);   // analytics must never break a request
} catch {
  // deliberately ignored: telemetry failures must not fail the request
}
```

Now a reader knows it is on purpose.

---

## Errors at system boundaries

Translate errors when crossing a boundary. Do not let a library's error type
escape into your API.

```ts
// ✗ leaking the driver
try {
  return await db.insert(jobs).values(data).returning();
} catch (e) {
  throw e;   // the client sees pg's unique-violation message
}

// ✓ translate
try {
  return await db.insert(jobs).values(data).returning();
} catch (e) {
  if (e instanceof DrizzleError && e.code === "23505") {
    throw new HttpError(409, "already_exists", "A job with that title exists");
  }
  throw new HttpError(500, "internal_error", "Could not create job");
}
```

The client gets a stable contract. The `pg` error code is an implementation
detail that can change.

---

## `cause` — preserve the original

```ts
throw new HttpError(500, "internal_error", "Could not create job", { cause: e });
```

ES2022 supports `cause` on the `Error` constructor. The original is kept for
logs without leaking it to the client.

---

## Logging errors — structure, not strings

```ts
// ✗ unsearchable
log.error(`failed to create job ${jobId} for ${workspaceId}: ${e.message}`);

// ✓ queryable
log.error({ err: e, jobId, workspaceId }, "failed to create job");
```

Pino writes JSON. Structured fields can be filtered and aggregated; an
interpolated string can only be read by a human. This matters the first time
you need to count failures across a week.

---

## A summary to remember

| Situation | Do this |
|---|---|
| Anything from outside your program | `unknown`, then narrow with `instanceof` |
| Identifying an error | A union of codes, not a string |
| Request validation | `schema.parse`, let the handler return 400 |
| Third-party data | `safeParse`, then decide |
| An expected failure | Result type in the return signature |
| A cross-layer translation | Map to your own error type; do not leak the library's |
| Ignoring something | Empty `catch` with a comment saying why |
| Logging | Structured fields, not interpolated strings |
| Preserving context | `{ cause: original }` |

---

**Next:** [07 — Async and promises](07-async-and-promises.md) →
