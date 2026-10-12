# 03 — API design

**Read this when:** you are adding an endpoint, changing a response shape, or
deciding between `PATCH` and `PUT`. It covers the rules this API actually
follows — URLs as nouns, status codes as a contract, Zod schemas as the single
definition of the wire format — and the three places where the rules were broken
on purpose, because those are the interesting ones.

Versions in this file, read from the installed packages in
`apps/api/node_modules`:

| Package | `package.json` range | Installed |
|---|---|---|
| `zod` | `^4.4.3` | 4.6.5 |
| `hono` | `^4.12.30` | 4.13.13 |
| `@hono/node-server` | `^2.0.10` | 2.1.4 |
| `better-auth` | `^1.6.23` | 1.7.7 |

Framework context is in [02 — Hono](02-hono.md). This file does not repeat it.

---

## What an API is

An API is a promise about shapes. The implementation is replaceable; the
promise is not.

Concretely: a frontend written in March must keep working in November, against
a backend that was rewritten twice in between. That only holds if three things
are frozen:

| Frozen thing | Where it is frozen here |
|---|---|
| The URL space | `apps/api/src/routes/`, registered in `routes/index.ts` |
| The JSON shapes | `packages/contracts/src/*.ts` (Zod schemas) |
| The error shape | `middleware/app-error.ts`, mirrored in `contracts/src/common.ts` |

**The contract matters more than the implementation** because the contract is
what you cannot change without breaking someone. A refactor of
`services/jobs/orchestrator.ts` is invisible. Renaming a response field is a
breaking change that ships to every client at once.

### Why one schema, not two

`packages/contracts` is the single definition of the wire format, and it is a
*runtime* schema as well as a compile-time type:

```ts
// packages/contracts/src/job.ts
export const createJobRequestSchema = z.object({
  title: z.string().trim().max(200).optional(),
  objective: z.string().trim().max(10_000).optional(),
  origin: z.enum(JOB_ORIGINS).default("chat"),
  /** Micro-dollar ceiling for the whole job. Enforced atomically. */
  budgetMicro: z.number().int().positive().max(10_000_000_000).optional(),
});
export type CreateJobRequest = z.infer<typeof createJobRequestSchema>;
```

One definition gives you four things at once:

1. **Runtime validation** at the boundary — `.parse()` rejects the request.
2. **A compile-time type** — `z.infer` derives `CreateJobRequest` from the
   schema, so the type cannot drift from the validator.
3. **Documentation** — the schema *is* the docs; it cannot go stale.
4. **A shared import** — `apps/api` and `apps/web` both depend on
   `@layerflow/contracts`, so a rename is a typecheck error in both.

The failure mode this prevents is the classic one: a hand-written TypeScript
interface that says `title?: string`, and a validator that quietly allows an
empty string. With Zod there is nowhere for the two to disagree.

Note `.trim()` in the schema — it **mutates the parsed value**, not just the
type. `"  hello  "` becomes `"hello"` before it reaches the service. That is
validation, not formatting, and it is why the service layer never re-checks.

---

## URL design: resources as nouns

A URL names a **thing**. The HTTP method says what you want done to it. Putting
a verb in the URL breaks that, because you end up with `/createJob` and
`/deleteJob` and now you have to invent conventions for "get one".

Real routes from `routes/jobs/jobs.ts`:

| Method | URL | Noun |
|---|---|---|
| `GET` | `/api/jobs` | the collection of jobs |
| `POST` | `/api/jobs` | create one in the collection |
| `GET` | `/api/jobs/:jobId` | one job |
| `POST` | `/api/jobs/:jobId/transition` | a **transition**, sub-resource of a job |
| `GET` | `/api/jobs/:jobId/blackboard` | the job's blackboard |
| `PUT` | `/api/jobs/:jobId/blackboard/:key` | one blackboard key |
| `POST` | `/api/jobs/:jobId/agents` | a participant, sub-resource |
| `PUT` | `/api/jobs/:jobId/agents/:participantId/permissions` | that participant's permissions |
| `POST` | `/api/jobs/:jobId/handoffs` | a handoff |
| `POST` | `/api/jobs/:jobId/dependencies` | a dependency edge |

Read the third row pair carefully. `transition` is a noun — it is a row in the
`job_transitions` table, an append-only audit record. `POST` is right because it
*creates* that row. The URL is not "do a transition"; the URL is "here is the
transitions collection for this job".

The same pattern holds for approvals, in `routes/jobs/approvals.ts`:

```ts
approvalsRouter.get("/:jobId/approvals", auth, async (c) => { /* ... */ });

approvalsRouter.post("/:jobId/approvals/:approvalId/decide", auth, decideLimit, async (c) => {
  // ...
});
```

`decide` is the one genuinely verb-ish segment in this API. It exists because
the alternative was worse: `POST /approvals/:id` with a `decision` in the body
is less readable at a glance in a log, and the status code differs between
approve and reject paths anyway. When the noun route would need a body field to
disambiguate two different operations, a verb segment is the lesser evil.

### The ordering trap

Literal segments must be registered before parameter segments. Hono matches in
registration order:

```ts
// routes/index.ts
// Registered BEFORE jobsRouter, and before its siblings, so the literal
// "/active" and "/approvals" segments are matched before ":jobId" can
// swallow them. Hono matches in registration order.
app.route("/api/jobs", orchestrationRouter);
app.route("/api/jobs", approvalsRouter);
app.route("/api/jobs", jobsRouter);
```

And inside `jobsRouter` itself:

```ts
// GET /api/jobs/active — most recent open job, for the terminal hand-off.
// MUST stay above "/:jobId": Hono matches in registration order, so a
// ":jobId" route registered first would swallow the literal "active".
jobsRouter.get("/active", async (c) => { /* ... */ });

// GET /api/jobs/:jobId — the job plus its participants and transitions
jobsRouter.get("/:jobId", async (c) => { /* ... */ });
```

Get this wrong and `GET /api/jobs/active` returns `404` with
`{ error: { code: "job_not_found", message: "No job active" } }` — a 404 that
looks like a data problem and is actually a routing problem. That exact
confusion is why the comment exists.

---

## HTTP methods

| Method | Meaning | Safe | Idempotent | Used here for |
|---|---|---|---|---|
| `GET` | read | yes | yes | every list and read |
| `POST` | create / non-trivial action | no | no | job creation, transitions, messages |
| `PUT` | replace a resource **entirely** | no | **yes** | permissions set, blackboard key, budget config |
| `PATCH` | update **some** fields | no | no | rename a chat, toggle auto-switch |
| `DELETE` | remove (or revoke) | no | yes | revoke a key, delete a memory |

"Safe" means it changes nothing. "Idempotent" means doing it twice leaves the
same state as doing it once. Those are different properties and the difference
is what makes a retry safe.

### `PATCH` vs `PUT` — the real distinction in this codebase

`PUT` here always means *replace the whole thing*:

```ts
// PUT /api/jobs/:jobId/agents/:participantId/permissions
// The permission-attenuation endpoint. A child may only narrow; widening is
// a 403 naming exactly which permissions were refused.
jobsRouter.put("/:jobId/agents/:participantId/permissions", async (c) => {
  const body = setPermissionsRequestSchema.parse(await c.req.json());
  const permissions = await assertCanNarrow(
    c.req.param("jobId"),
    c.req.param("participantId"),
    body.permissions,
  );
  return c.json({ permissions });
});
```

The body is `{ permissions: [...] }` and that array becomes the participant's
entire set. Omit a permission and it is gone. There is no `add` / `remove`
patching.

`PATCH` means *change some fields, leave the rest*:

```ts
// PATCH /api/chat/:id — rename the conversation title
chatRouter.patch("/:id", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { title } = renameChatSessionRequestSchema.parse(await c.req.json());
  const row = await renameChatSession(workspaceId, c.req.param("id"), title);
  // ...
});
```

Rename the title; the model, the messages, the auto-switch flag are all
untouched. If you sent `model` in that body it would be ignored, not applied.

**The test to apply:** if omitting a field from the body should *clear* it,
that is `PUT`. If omitting a field should *leave it alone*, that is `PATCH`.
Getting it backwards is a silent data-loss bug, not a loud one.

### `DELETE` that does not delete

Revocation, not deletion. The row stays; a timestamp is set:

```ts
// DELETE /api/keys/:id
apiKeysRouter.delete("/:id", async (c) => {
  await revokeWorkspaceApiKey(c.get("workspaceId"), c.req.param("id"));
  const response: DeleteApiKeyResponse = { id: c.req.param("id"), revoked: true };
  return c.json(response);
});
```

```ts
// apps/api/src/services/keys/api-keys.ts
export async function revokeWorkspaceApiKey(workspaceId: string, keyId: string): Promise<ApiKey> {
  const [row] = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
    .returning();
  if (!row) throw new AppError(404, "not_found", "API key not found");
  return toApiKeyDto(row);
}
```

Why: `api_keys.key_hash` is referenced by `usage_ledger` rows. Deleting the row
would either cascade away the billing history or fail the foreign key. And the
response body tells the truth — `revoked: true`, not `deleted: true`.

Every read filters `isNull(revokedAt)`, so a revoked key is invisible to
`findApiKeyBySecret` and stops authenticating:

```ts
export async function findApiKeyBySecret(secret: string) {
  const keyHash = hashApiKey(secret);
  return db.query.apiKeys.findFirst({
    where: (k, { and, eq, isNull }) => and(eq(k.keyHash, keyHash), isNull(k.revokedAt)),
  });
}
```

---

## Status codes — the real set

Counts are from `grep -rhoE "new AppError\(\s*[0-9]{3}"` across
`apps/api/src`:

| Code | Count | Meaning in this API |
|---|---|---|
| `200` | default | success |
| `201` | 29 explicit `c.json(x, 201)` | a resource was created |
| `202` | 5 explicit | accepted, work happens on the worker |
| `400` | 36 | validation failed, or the caller's fault (bad body, illegal state) |
| `401` | 10 | no session / no valid API key |
| `402` | 3 | budget exceeded — payment required, used deliberately |
| `403` | 14 | authenticated but not allowed |
| `404` | 120 | not found, **or** not yours |
| `409` | 13 | conflict: already decided, already running, illegal transition |
| `410` | 1 | gone: an expired invitation |
| `413` | 3 | payload too large |
| `429` | 1 | rate limited |
| `500` | 15 | unhandled — logged and sent to Sentry, never leaked |
| `502` | 3 | upstream provider failed |
| `503` | 6 | a dependency is down (Redis, billing not configured) |

Three of these are worth explaining because they are not obvious.

### `402` for budgets

`402 Payment Required` is semantically about money, and a budget cap *is* about
money. From `services/budgets/enforce.ts`:

```ts
if (result === 0) {
  throw new AppError(
    402,
    "budget_exceeded",
    "Hard budget exceeded — this call would push spend past the configured limit",
  );
}
```

A `429` would say "slow down". A `403` would say "not allowed". Neither tells
the caller what to do. `402` says: this is a billing decision, and it is
recoverable by raising the cap.

### `409` for state-machine violations

Not a `400`, because the request was well-formed. The job is in a state that
does not permit the move:

```ts
// apps/api/src/services/jobs/jobs.ts
/** Legal moves. Anything else is a 409, not a silent no-op. */
const ALLOWED_TRANSITIONS: Record<JobState, JobState[]> = {
  open: ["running", "blocked", "cancelled"],
  running: ["blocked", "completed", "failed", "cancelled"],
  blocked: ["running", "cancelled", "failed"],
  completed: [],
  failed: [],
  cancelled: [],
};

// ...
if (!ALLOWED_TRANSITIONS[current.state as JobState].includes(toState)) {
  throw new AppError(
    409,
    "invalid_job_transition",
    `A job in "${current.state}" cannot move to "${toState}".`,
  );
}
```

And `409` again for a concurrent decision on the same approval — a
compare-and-set on `status = 'pending'`:

```ts
// apps/api/src/services/jobs/approvals.ts
if (!row) {
  throw new AppError(
    409,
    "approval_already_decided",
    "This approval has already been decided. Reload to see the decision.",
  );
}
```

Two people clicking approve at the same moment produce **one** decision, and the
second gets a `409` instead of silently overwriting the first. A partial unique
index enforces the same thing at the database level:

```ts
// apps/api/src/db/schema/jobs.ts
uniqueIndex("job_approvals_open_per_agent_uq")
  .on(t.jobId, t.jobAgentId)
  .where(sql`status = 'pending'`),
```

### `404` instead of `403` for other tenants' resources

This one is a deliberate information leak *reduction*. See
[06 — Auth and tenancy](06-auth-and-tenancy.md) for the full argument. Short
version: `404` says "this does not exist for you", which is true. `403` would
say "this exists but is not yours" — and that is free reconnaissance for anyone
enumerating ids.

```ts
// apps/api/src/services/jobs/jobs.ts
export async function getJob(workspaceId: string, jobId: string): Promise<JobDto> {
  const row = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
  });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
  return toJobDto(row);
}
```

There is no branch that returns `403`. The workspace filter is in the `WHERE`
clause, so a foreign job is simply not found.

### `202` for "queued, not done"

```ts
// routes/jobs/orchestration.ts
try {
  await enqueue("orchestrate", { workspaceId, jobId, userId: ..., cwd: ... });
  return c.json({ queued: true, jobId }, 202);
} catch {
  // No worker available. Running inline beats leaving a job that looks
  // started and never dispatches — the exact failure the audit flagged.
  const report = await orchestrate(workspaceId, jobId, { run });
  return c.json({ report, ranInline: true, reason: "queue unavailable" });
}
```

`202 Accepted` means "I have it, it is not done, go poll". `200` would be a lie.
The catch is honest engineering: if there is no worker, running inline is better
than returning a job that looks started and never runs.

---

## The response envelope

Every response body is a JSON object with a named key. Never a bare array, never
a bare scalar.

```ts
// GET /api/jobs — newest first, optional state/origin filter
jobsRouter.get("/", async (c) => {
  const query = listJobsQuerySchema.parse(c.req.query());
  const response: ListJobsResponse = { jobs: await jobService.listJobs(c.get("workspaceId"), query) };
  return c.json(response);
});

// POST /api/jobs — open a job from chat, terminal, agents or the API
jobsRouter.post("/", async (c) => {
  const body = createJobRequestSchema.parse(await c.req.json().catch(() => ({})));
  const job = await jobService.createJob(c.get("workspaceId"), c.get("userId"), body);
  const response: JobResponse = { job };
  return c.json(response, 201);
});
```

`{ jobs: [...] }` and `{ job }`. The plural/singular pairing is the convention:

| Endpoint | Body |
|---|---|
| `GET /api/jobs` | `{ jobs: JobDto[] }` |
| `POST /api/jobs` | `{ job: JobDto }` |
| `GET /api/jobs/:jobId` | `{ job, budget, approvals, blackboard, agents, transitions }` |
| `GET /api/jobs/:jobId/approvals` | `{ approvals, pending }` |
| `GET /api/keys` | `{ keys: ApiKey[] }` |
| `POST /api/keys` | `{ key, secret }` |
| `GET /api/blueprints` | `{ blueprints: [...] }` |

### Why the envelope rather than a bare array

Three reasons, in increasing order of how much they matter.

1. **Forward compatibility.** Adding a field to a response is a non-breaking
   change *only* if there is an object to add it to. `{ jobs, nextCursor }`
   costs nothing; changing `JobDto[]` to something else breaks every client.

2. **The response type is declared, not inferred.** Look at the pattern:

   ```ts
   const response: ListJobsResponse = { jobs: await jobService.listJobs(...) };
   return c.json(response);
   ```

   The local is annotated with a contract type. The compiler now checks that
   the service's return value actually matches the wire shape. Without the
   annotation, `listJobs` could return `JobRow[]` (snake_case, `Date` objects)
   and TypeScript would be perfectly happy — the mistake would only surface as
   `{ jobs: [{ "budget_micro": 100, "created_at": 2026-01-01T… }] }` in
   production. **This annotation is the cheapest bug in the repo to add and one
   of the highest-value.**

3. **Metadata has somewhere to live.** `pending` in the approvals response, or
   `nextCursor` in a list, or `queued` in a `202`.

---

## The error shape

One shape, everywhere, produced by a single handler:

```json
{ "error": { "code": "job_not_found", "message": "No job job_abc" } }
```

Declared once in `packages/contracts/src/common.ts`:

```ts
/** Standard JSON error shape returned by the API for every error. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
```

And produced once, in `apps/api/src/middleware/app-error.ts`:

```ts
function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Global error handler — every error becomes { error: { code, message } }. */
export function handleError(err: Error, c: Context) {
  const requestId = c.get("requestId") as string | undefined;

  if (err instanceof AppError) {
    return c.json(errorBody(err.code, err.message), err.status);
  }
  if (err instanceof ZodError) {
    const message = err.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; ");
    return c.json(errorBody("validation_error", message), 400);
  }
  if (err instanceof HTTPException) {
    return c.json(errorBody("http_error", err.message), err.status as ContentfulStatusCode);
  }

  logger.error({ err, requestId, path: c.req.path }, "unhandled error");
  captureException(err, { requestId, path: c.req.path, method: c.req.method });
  return c.json(errorBody("internal_error", "Something went wrong"), 500);
}
```

Four things to notice.

| Detail | Why it is that way |
|---|---|
| Ladder, not a chain of ifs | `AppError` → `ZodError` → `HTTPException` → catch-all. Order matters; the most specific wins. |
| Zod errors become `400 validation_error` automatically | You never write validation error handling in a route. The `.parse()` call is enough. |
| Field path in the message | `title: Too small: expected string to have >=1 characters` is actionable. |
| `500` returns `"Something went wrong"` | The real message goes to the logger and Sentry. Never to the client. |

The `AppError` class is the throw-side of the contract:

```ts
/** Throw anywhere in a route; the global handler turns it into a JSON error. */
export class AppError extends Error {
  constructor(
    public status: ContentfulStatusCode,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
```

Routes **throw** errors; they never return them. Returning `{ error: … }` with a
200 status is how error shapes get lost.

### `handleNotFound` uses the same shape

```ts
/** 404 for unknown routes, in the same error shape. */
export function handleNotFound(c: Context) {
  return c.json(errorBody("not_found", `No route for ${c.req.method} ${c.req.path}`), 404);
}
```

An unrouted request is indistinguishable, to a client, from any other `404`.

---

## Idempotency

**Definition:** an operation is idempotent if performing it twice has the same
effect as performing it once.

**Why it matters:** networks retry. A `POST` that times out is ambiguous — did
the server process it, or did it die before? The client cannot tell, so a
correct client retries. If the operation is not idempotent, the retry doubles
the effect.

### What this repo actually does — truthfully

**There is no generic `Idempotency-Key` header handling anywhere in this API.**
`grep -rn "idempotency-key"` across `apps/api/src` finds exactly one hit, and it
is an *outbound* header, not an inbound one:

```ts
// apps/api/src/services/email/resend.ts
... (input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
```

That is LayerFlow telling *Resend* not to send the same email twice. It does not
protect inbound `POST`s.

So how does this API avoid double effects? Not with a generic mechanism —
with **per-operation natural keys**. Four different techniques, each chosen for
the specific failure:

| Operation | Technique | Where |
|---|---|---|
| Billing webhooks | unique `event_id`, insert-claim with `onConflictDoNothing` | `services/billing/dodo.ts` |
| CLI sync push | client-generated `op_id` is the primary key | `db/schema/sync.ts` |
| Approval decisions | compare-and-set on `status = 'pending'` | `services/jobs/approvals.ts` |
| Outbound emails | unique `dedupe_key` like `budget-alert:ws_x:2026-07:80` | `db/schema/email.ts` |
| Scheduled jobs | `upsertJobScheduler` keyed by scheduler id | `jobs/queues.ts` |

The webhook one is worth reading, because "check then insert" is the classic
racy pattern:

```ts
// apps/api/src/services/billing/dodo.ts
// Idempotency: claim the event id first so concurrent Dodo retries can't
// both pass the check-then-apply window (atomic via the primary key).
const claimed = await db
  .insert(billingEvents)
  .values({ eventId, type, workspaceId: resolveWorkspaceId(event), payload: JSON.parse(rawBody) })
  .onConflictDoNothing({ target: billingEvents.eventId })
  .returning({ eventId: billingEvents.eventId });
if (claimed.length === 0) return { eventId, type, deduplicated: true };

try {
  await applyWebhookEvent(event); // throws → 500 → Dodo retries
} catch (err) {
  // Release the claim so a retry can re-apply the event.
  await db.delete(billingEvents).where(eq(billingEvents.eventId, eventId)).catch(() => {});
  throw err;
}
```

The claim is the primary key insert, so it is atomic. Note also the rollback:
if applying fails, the claim is **released**, so Dodo's retry is not silently
swallowed. Dedup that never releases is a bug that looks like idempotency.

**What is not protected:** `POST /api/jobs` called twice with the same body
creates two jobs. That is acceptable here because the body has no natural key
and a duplicate job is cheap and visible. It would not be acceptable for
`POST /v1/chat/completions`, which spends money — and that path *is* protected,
by budget reservation rather than by deduplication. See
[05 — Background jobs](05-background-jobs.md) for why that is the right shape.

### If you add an endpoint that needs it

The pattern to copy: require the caller to supply the natural key, make it the
primary or a unique column, and insert with `onConflictDoNothing`. Do not build
a generic idempotency store until you have three endpoints that need one.

---

## Pagination

### What this API does — truthfully

**Offset-based, almost everywhere.** The shared schema is in
`packages/contracts/src/common.ts`:

```ts
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
```

And the jobs list repeats the same two fields in its own schema:

```ts
// packages/contracts/src/job.ts
export const listJobsQuerySchema = z.object({
  state: z.enum(JOB_STATES).optional(),
  origin: z.enum(JOB_ORIGINS).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
```

…applied like this:

```ts
// apps/api/src/services/jobs/jobs.ts
const rows = await db
  .select()
  .from(jobs)
  .where(and(...conditions))
  .orderBy(desc(jobs.createdAt))
  .limit(parsed.limit)
  .offset(parsed.offset);
```

`z.coerce.number()` is the part that matters: query strings arrive as text, and
without coercion `c.req.query("limit")` would be `"10"` not `10`. The `.max(100)`
is a hard cap — a client asking for a million rows gets 100.

The same `limit`/`offset` pair appears in twelve contract files: `chat.ts`,
`session.ts`, `run.ts`, `common.ts`, `notifications.ts`, `folder.ts`,
`prompt.ts`, `activity.ts`, `job.ts`, `project.ts`, `agent.ts`, `memory.ts`,
`rescue.ts`.

### One cursor endpoint

`routes/autosubmit.ts` is the exception, and it shows what cursor pagination
looks like:

```ts
const cursor = c.req.query("cursor");
const whereCursor = cursor
  ? and(
      eq(formSubmissions.workspaceId, workspaceId),
      eq(formSubmissions.userId, userId),
      lt(formSubmissions.createdAt, new Date(cursor as string)),
    )
  : and(eq(formSubmissions.workspaceId, workspaceId), eq(formSubmissions.userId, userId));

const rows = await db.select().from(formSubmissions).where(whereCursor)
  .orderBy(desc(formSubmissions.createdAt))
  .limit(51);

const hasMore = rows.length === 51;
const history = hasMore ? rows.slice(0, 50) : rows;
const nextCursor = hasMore ? history[history.length - 1].createdAt.toISOString() : null;

return c.json({ history, nextCursor, total: history.length });
```

Note the **limit 51, fetch 50** trick: fetching one extra row is how you know
whether there *is* a next page without a second `COUNT(*)`.

### Offset vs cursor — when it matters

| | Offset (`?offset=50`) | Cursor (`?cursor=<sortKey>`) |
|---|---|---|
| Page N cost | grows with N | constant |
| Rows inserted while paging | rows shift; you skip or repeat | none |
| Random page access | yes | no |
| Leaks total size | no | no |

Offset is fine when the list is small, stable, and users jump around — jobs,
prompts, memories. Cursor is required when rows are appended faster than they
are read (a live feed) or when you page deep (`autosubmit/history`).

Both share one weakness: neither works with a mutable sort key. If you order by
`createdAt` and two rows share a timestamp, offset pagination can skip one.
That is why participants are ordered by a stored `position` column instead:

```ts
// apps/api/src/services/jobs/jobs.ts
// Stored composition order, not createdAt — participants added in the
// same millisecond share a timestamp and the pipeline came back shuffled.
.orderBy(jobAgents.position),
```

---

## Rate limiting

`apps/api/src/middleware/rate-limit.ts`. Fixed-window, Redis `INCR`, per
minute. The whole algorithm is short enough to read in full:

```ts
export function rateLimit(options: RateLimitOptions): MiddlewareHandler<AppEnv> {
  const rpm = Math.max(1, options.requestsPerMinute);

  return async (c, next) => {
    const id =
      options.keyFn?.(c) ??
      (c.get("apiKeyId") as string | undefined) ??
      (c.get("workspaceId") as string | undefined);

    if (!id) {
      await next();
      return;
    }

    const minute = Math.floor(Date.now() / 60_000);
    const key = `ratelimit:${id}:${minute}`;

    try {
      if (redis.status !== "ready") {
        await withTimeout(redis.connect().catch(() => undefined), 800);
      }
      const count = await withTimeout(redis.incr(key), 800);
      if (count === 1) await withTimeout(redis.expire(key, 70), 800);
      if (count > rpm) {
        const retryAfter = 60 - Math.floor((Date.now() % 60_000) / 1000);
        c.header("Retry-After", String(Math.max(1, retryAfter)));
        throw new AppError(429, "rate_limited", `Rate limit exceeded (${rpm} requests/minute)`);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Fail-closed in production when Redis is down: block the request so an
      // outage cannot silently bypass all rate limits. In dev/test the default
      // is "allow" so local CI without Redis still exercises the code path.
      if (getRedisDownMode() === "deny") {
        logger.error({ err: err instanceof Error ? err.message : err }, "redis down — fail-closed rate limit");
        throw new AppError(503, "rate_limiter_unavailable", "Rate limiter unavailable (Redis down)");
      }
    }

    await next();
  };
}
```

Four design decisions, each load-bearing:

| Decision | Why |
|---|---|
| **Fixed window** (`Math.floor(Date.now()/60000)`) | One Redis key per minute, expires on its own. No sliding-window bookkeeping. Cost: a client can send `rpm` requests at 11:59:59 and `rpm` more at 12:00:00. Acceptable for abuse control. |
| **Key includes the minute** | Self-expiring. No cleanup job. |
| **`expire` only on first increment** | `count === 1` — otherwise every request extends the TTL and a steady stream never lets the key die. |
| **Retry `AppError` before the catch** | A `429` thrown inside the `try` must not be swallowed by the Redis-down branch. `if (err instanceof AppError) throw err` is the line that makes that safe. |

### `withTimeout` — a dead Redis cannot hang the request

```ts
/** Race with a timeout so a dead Redis can't hang the request forever. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`redis timed out after ${ms}ms`)), ms),
    ),
  ]);
}
```

Without this, `redis.incr()` on a black-holed connection blocks forever and the
request never completes. 800 ms is the budget.

### Which limit applies where

| Scope | rpm | Where |
|---|---|---|
| Authenticated `/api/*` | 600 | `middleware/auth.ts`, applied inside `requireAuth` |
| Auth credential POSTs | 20 per IP | `middleware/auth-rate-limit.ts`, mounted in `app.ts` |
| `/v1/*` gateway | 60 | `gateway/router.ts` |
| All of `/api/jobs` | 120 | `routes/jobs/jobs.ts` |
| `/api/jobs/:jobId/start` | 5 | `routes/jobs/orchestration.ts` |
| Approval decisions | 30 | `routes/jobs/approvals.ts` |
| `/api/seo/*` | 20 | `routes/business/business.ts` |
| Waitlist (public) | 10 per IP | `routes/waitlist/waitlist.ts` |

The pattern is that **spending money gets a tighter limit than reading**. Five
req/min on `/start` because each one can cost a full model run. Sixty on
`/v1/chat/completions` because each one costs money too, but the CLI needs to
batch.

### Keying: what identifies the caller

```ts
const id =
  options.keyFn?.(c) ??
  (c.get("apiKeyId") as string | undefined) ??
  (c.get("workspaceId") as string | undefined);

if (!id) {
  await next();   // no identity — no limit
  return;
}
```

Three fallbacks, and the third one matters: if there is no api key and no
workspace (an unauthenticated route), the limit is **skipped entirely** and the
request passes. That is why the public waitlist must pass an explicit `keyFn`:

```ts
// routes/waitlist/waitlist.ts
waitlistRouter.use("*", rateLimit({
  requestsPerMinute: 10,
  // Anonymous visitor: scope by client IP, falling back to a shared key
  // so a proxy without a forwarded IP still cannot be used to hammer us.
  keyFn: (c) => `waitlist:${clientIp(c) ?? "anonymous"}`,
}));
```

---

## Versioning

### What `/v1` actually is here

`/v1` in this repo is **not** an API version. It is a protocol marker for the
OpenAI-compatible gateway, chosen so that `curl` against LayerFlow looks like
`curl` against OpenAI:

```ts
// apps/api/src/routes/index.ts
app.route("/v1", gatewayRouter);
```

The gateway returns OpenAI-shaped JSON so an existing OpenAI client needs no
changes:

```ts
const completion = {
  id: `chatcmpl_${requestId}`,
  object: "chat.completion",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, message: { role: "assistant", content: result.content, ... }, finish_reason: ... }],
  usage: { prompt_tokens, completion_tokens, total_tokens },
  layerflow_savings: savings,
};
```

`object: "chat.completion"` and `usage.prompt_tokens` are not LayerFlow naming —
they are the compatibility contract. The one addition (`layerflow_savings`) is
additive: an OpenAI client ignores unknown fields.

There is a **second, unrelated** `/v1` namespace:

```ts
app.route("/api/v1/sync", syncRouter);
app.route("/api/v1/terminal", terminalRouter);
app.route("/api/v1/auth", deviceAuthRouter);
```

That one versions the **CLI device protocol**, not the HTTP API. Two different
`v1`s in one codebase. Both are deliberate; do not confuse them.

### What versioning is actually for

Versioning is a promise: *everything under `/v1` will keep working for the life
of v1.* Three decisions follow from that:

| Decision | Consequence |
|---|---|
| Never remove a field from a v1 response | Deprecate by adding a new field, or ship `/v2`. |
| Never change a field's type | `budgetMicro: number` cannot become `budget: string`. |
| Never change the meaning of a code | `job_not_found` stays `job_not_found`; add `job_archived` instead. |

### What this API does instead of versioning

There is no `/v2`. The strategy is **additive evolution plus natural keys**:

| Change | How it is made compatible |
|---|---|
| New response field | Added. Clients ignore unknown keys. |
| New enum value | `JOB_STATES` gained `cancelled` and `failed`. A client with a `switch` would break — this is the real cost, and it is accepted. |
| New endpoint | Added. Nothing to break. |
| Changed meaning | Refused. New endpoint or new field. |

The forward-compatible parts are handled well. The enum one is a genuine sharp
edge: `JobStateWire` is a union, so adding a member is a *source-level*
breaking change for an exhaustive `switch` in the frontend, even though it is
wire-compatible for everyone else. The codebase accepts this and uses the
TypeScript compiler to find the exhaustive switches (see
[1.3 — Narrowing and guards](../01-typescript/03-narrowing-and-guards.md) on
discriminated unions).

---

## The house rules, collected

The rules that a new endpoint in this repo must follow, all visible in the code
above:

1. **URL is a noun.** If you need a verb, find the row it creates and name
   *that*.
2. **Register literal paths before `:param` paths**, in both
   `routes/index.ts` and the individual router.
3. **Schema in `packages/contracts`** if the frontend reads it. `.parse()` at
   the boundary, `z.infer` for the type.
4. **Annotate the response** with a contract type before returning it.
5. **Wrap collections in a named key.** `{ jobs }`, not `JobDto[]`.
6. **Throw `AppError`**, never return an error. Never throw a bare `Error` from
   a route that a client can reach.
7. **`requireAuth` unless it is genuinely public** — and if it is public, say so
   in a comment and add a rate limit.
8. **A `PUT` replaces; a `PATCH` merges.** Test with "does omitting a field
   clear it?"
9. **No mutation in a `GET`.**
10. **Pick the status code deliberately.** `409` for state conflicts, `402` for
    money, `404` for "not yours".

---

## A summary to remember

| Topic | The point |
|---|---|
| Contract vs implementation | the contract is the only thing you cannot change without breaking someone |
| One schema, two jobs | Zod validates at runtime *and* infers the type; they cannot drift |
| `z.coerce` | query strings arrive as text — `?limit=10` is `"10"` |
| `.trim()` in a schema | validation that mutates; the service never re-checks |
| URL is a noun | `/transition` is a row in `job_transitions`, so `POST` is correct |
| Literal before `:param` | Hono matches in registration order; `/active` must be above `/:jobId` |
| GET / POST / PUT / PATCH / DELETE | safe · create · replace-all · merge-some · revoke-or-delete |
| PATCH vs PUT test | omit a field: clears it → PUT, leaves it → PATCH |
| `DELETE` = revoke here | `revokedAt` set; row kept; every read filters `isNull(revokedAt)` |
| `201` | 29 explicit uses — a resource was created |
| `202` | accepted, work is on the worker; poll for the result |
| `402` | budget exceeded; it is a money decision, not a throttle |
| `409` | state-machine violation, or a lost compare-and-set |
| `404` not `403` | other tenants' rows are "not found", which leaks nothing |
| `410` | gone — an expired invitation |
| `413` | over the body limit (1 MB JSON, 25 MB files) |
| `429` + `Retry-After` | rate limited; the header says when to come back |
| `500` is generic | real message goes to the logger and Sentry, never the client |
| Error shape | `{ error: { code, message } }` — one shape, one handler |
| `handleError` ladder | AppError → ZodError → HTTPException → 500 + Sentry |
| `ZodError` → 400 | automatic; you never write validation error handling |
| Response envelope | `{ jobs }`, `{ job }` — named key, never a bare array |
| Annotate the response | `const response: ListJobsResponse = {...}` is the cheap bug-catcher |
| Idempotency: no generic key | no inbound `Idempotency-Key` anywhere; per-operation natural keys instead |
| Claim-then-apply | `onConflictDoNothing` on a unique key, and **release on failure** |
| Pagination is offset | `limit` (max 100, default 50) + `offset`, in 13 contract files |
| Fetch `limit + 1` | how you know there is a next page without a `COUNT` |
| Order by stored `position` | two rows in the same millisecond break `createdAt` ordering |
| Rate limit: fixed window | key `ratelimit:{id}:{minute}`, `INCR`, `EXPIRE` only on first |
| Fail closed on Redis down | `503` in production, allow in dev — see `getRedisDownMode()` |
| `withTimeout(…, 800)` | a dead Redis must not hang the request |
| No identity → no limit | unauthenticated routes need an explicit `keyFn` or they pass |
| `/v1` | the gateway's OpenAI-compatibility marker, **not** an API version |
| `/api/v1/*` | versions the CLI **device protocol** — a different `v1` |
| Compatibility strategy | additive fields + natural keys, not `/v2` |
| Enum growth | wire-compatible, source-breaking for exhaustive switches |
| The house split | `routes/` = HTTP; `services/` = logic. Security invariants live in `services/`. |

---

**Next:** [04 — Streaming and SSE](04-streaming-and-sse.md) →
then [05 — Background jobs](05-background-jobs.md)

Framework context: [02 — Hono](02-hono.md) ·
Runtime context: [01 — Node and HTTP](01-node-and-http.md) ·
Types: [1.3 — Narrowing and guards](../01-typescript/03-narrowing-and-guards.md)
