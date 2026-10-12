# 02 — Hono

**Read this when:** you are adding an endpoint, changing a route's auth, or
wondering why a request reached the wrong handler. It explains the framework the
API is built on, why this repo chose it over Express, and the house conventions
you have to follow for your route file to fit in.

Versions in this file, read from the installed packages:

| Package | `package.json` range | Installed |
|---|---|---|
| `hono` | `^4.12.30` | 4.13.13 |
| `@hono/node-server` | `^2.0.10` | 2.1.4 |
| `zod` | `^4.4.3` | — |

---

## What a web framework actually does

Strip away the marketing and a framework does four jobs. Everything else is
configuration.

| Job | Raw `node:http` | With a framework |
|---|---|---|
| **Routing** | you write `if (url === ...)` yourself | register `app.get("/path", handler)` |
| **Parsing** | you concatenate `req` chunks to read a body | `await c.req.json()` |
| **Middleware** | you hand-roll an array and hope everyone calls through | `app.use(mw)` with `await next()` |
| **Responses** | `res.writeHead(...)` + `res.end(...)` | `return c.json(obj, 201)` |

The fourth one is the subtle one, and it is what makes Hono different: in most
Node frameworks a handler **writes to** the response. In Hono a handler
**returns** a value. That single difference is what makes middleware,
composition, and multi-runtime support possible.

---

## Web standard `Request` / `Response`

This is the part to understand before anything else, and it is not a detail.

Hono does not use Node's `IncomingMessage` / `ServerResponse`. Its handler
signature is:

```ts
type Handler = (request: Request, env, ctx) => Response | Promise<Response>
```

Those are the **Web platform** types — the same ones `fetch()` gives you in the
browser, standardised by WHATWG and implemented by Cloudflare Workers, Deno,
Bun, Vercel Edge, and Node 18+.

### Why that matters, concretely, in this repo

Because Hono's core is a pure function, the same app can be hosted two
different ways with **zero changes to any route**.

**Standalone, on Node** — `apps/api/src/index.ts`:

```ts
import { serve } from "@hono/node-server";
const app = createApp();
const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "::" });
```

`serve()` adapts Node's HTTP server to the Web interface. That is the entire
adapter.

**In-process, inside Next.js** — `apps/web/app/api/[[...route]]/route.ts`:

```ts
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function handler(request: Request) {
  try {
    return await handleHonoRequest(request);
  } catch (err) { /* ... */ }
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
```

and `apps/web/lib/server/hono-app.ts`:

```ts
let appPromise: Promise<HonoFetchApp> | null = null;

export function getHonoApp(): Promise<HonoFetchApp> {
  if (!appPromise) {
    appPromise = (async () => {
      ensureLocalAuthEnv();
      ensureVercelAuthEnv();
      const { createApp } = await import("@layerflow/api/src/app");
      return createApp();
    })();
  }
  return appPromise;
}

export async function handleHonoRequest(request: Request): Promise<Response> {
  const app = await getHonoApp();
  return app.fetch(request);
}
```

`app.fetch(request)` — no Node HTTP server, no listener, no port. The same
Hono app the CLI talks to on `:8787` is also serving the browser on `:3000`,
in a completely different process.

**Express cannot do that.** Express is built on Node's `req`/`res` objects, and
its middleware signature is `(req, res, next)` with `res` mutable and `next` a
callback. There is no pure function to hand to a different host. That
architectural property — not benchmark numbers — is why the repo uses Hono, and
it is why [00 — Start here](../00-start-here.md) can say "one origin" and mean
it.

### The one thing Hono's abstraction cannot express

WebSockets. A WebSocket stops being HTTP at the 101 response, so it cannot be a
`fetch` handler. The repo reaches past the framework for that:

```ts
import("./routes/ws/ws").then(({ setupWsServer }) => {
  setupWsServer(server);
```

Good abstractions have edges, and this is one.

---

## Installing, and the smallest possible app

```bash
pnpm --filter @layerflow/api add hono @hono/node-server
```

A complete Hono app is:

```ts
import { Hono } from "hono";

const app = new Hono();

app.get("/", (c) => c.json({ hello: "world" }));

export default app;
```

Adding the Node server is one more line. In this repo it lives in
`src/index.ts`, and the app is built by a **function**, not a module-level
constant:

```ts
/** Build the Hono app (separate from the server so tests can call it directly). */
export function createApp(): Hono<AppEnv> {
  const env = getEnv();
  const app = new Hono<AppEnv>();
  // ...
  registerRoutes(app);
  return app;
}
```

That comment is load-bearing. Returning a function means the app can be built
more than once in one process — which is exactly what the test suite does
(`const { createApp } = await import("../app"); return { app: createApp() }`)
and what lets a test reset global state between cases.

---

## Routing, using real routes

### Static segments

```ts
// apps/api/src/routes/chat/chat.ts
chatRouter.get("/keys-health", async (c) => {
  const providers = await chatKeyHealthSnapshot(c.get("workspaceId"));
  const response: ChatKeysHealthResponse = { providers };
  return c.json(response);
});
```

Mounted on `/api/chat`, that is `GET /api/chat/keys-health`.

### Parameters

A segment beginning with `:` captures into the path.

```ts
chatRouter.get("/:id", async (c) => {
  const workspaceId = c.get("workspaceId");
  const result = await getChatSession(workspaceId, c.req.param("id"));
  if (!result) throw new AppError(404, "not_found", "Chat session not found");
  const response: GetChatSessionResponse = result;
  return c.json(response);
});
```

Read back with `c.req.param("id")`. Parameter names are **yours**, not derived —
the same router also has `:jobId`:

```ts
jobsRouter.get("/:jobId", async (c) => { /* ... c.req.param("jobId") ... */ });
```

And several params in one path:

```ts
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

### Wildcards

A `*` matches the rest of the path. Used for middleware scope:

```ts
// app.ts
app.use("/api/*", (c, next) =>
  c.req.path.startsWith("/api/files/") ? fileBodyLimit(c, next) : jsonBodyLimit(c, next),
);
app.use("/v1/*", jsonBodyLimit);

app.use("/api/*", timeout(120_000));
app.use("/v1/*", timeout(120_000));
```

and inside a router:

```ts
// routes/waitlist/waitlist.ts
waitlistRouter.use(
  "*",
  rateLimit({ requestsPerMinute: 10, keyFn: (c) => `waitlist:${clientIp(c) ?? "anonymous"}` }),
);
```

Note the Hono/Express difference: the path and the handlers are **separate
arguments**. `router.use("*", mw)` is Express's single-callback signature;
Hono's is `router.use(path, ...middleware)`.

### Optional segments

**Hono has no optional-parameter syntax.** There is no `/posts/:id?`. This is a
known and deliberate limitation of the path grammar.

How the repo handles "maybe there is an id": register the literal route and the
parameterised route separately.

```ts
chatRouter.get("/", listSessions);        // GET /api/chat
chatRouter.get("/:id", getOneSession);    // GET /api/chat/:id
```

That is why `chatRouter` has both a `GET /` and a `GET /:id` — they are not
overloads, they are two different URLs.

### Route order matters

Hono matches in **registration order**, first match wins. Two real examples in
this repo, both with the comment in place:

```ts
// routes/jobs/jobs.ts
// GET /api/jobs/active — most recent open job, for the terminal hand-off.
// MUST stay above "/:jobId": Hono matches in registration order, so a
// ":jobId" route registered first would swallow the literal "active".
jobsRouter.get("/active", async (c) => { /* ... */ });
```

```ts
// routes/index.ts
// Registered BEFORE jobsRouter, and before its siblings, so the literal
// "/active" and "/approvals" segments are matched before ":jobId" can
// swallow them. Hono matches in registration order.
app.route("/api/jobs", orchestrationRouter);
app.route("/api/jobs", approvalsRouter);
app.route("/api/jobs", jobsRouter);
```

And within `agentsRouter`, `/templates` is registered above `/:id`
(`routes/agents/agents.ts` lines 287 and 355). The file has no comment saying
so — it is a live landmine, and if you add a literal route, add it above the
wildcard.

### Constrained parameters

Hono also accepts an inline pattern: `/:id{[0-9]+}`. **This repo does not use
it.** Every parameter is a bare `:name`, and narrowing is done by validating the
value with Zod and throwing a typed error. Grepping `apps/api/src` for
`zValidator` or `validator(` returns **zero matches** — do not go looking for a
pattern that is not here.

---

## Handlers and `Context`

A handler receives one argument, `c`, the Hono `Context`. It bundles the
request, the response being built, and a per-request variable store.

### `c.req` — reading the request

| Call | Returns | Used in this repo |
|---|---|---|
| `c.req.path` | the path | `c.req.path.startsWith("/api/files/")` |
| `c.req.method` | `"GET"` | `if (c.req.method === "POST")` |
| `c.req.param("id")` | a path parameter | every `/:id` route |
| `c.req.query()` | the parsed query string as an object | `listChatSessionsQuerySchema.parse(c.req.query())` |
| `c.req.header("x-lf-workspace")` | a header, or `undefined` | workspace switching |
| `await c.req.json()` | the parsed body | `sendChatMessageRequestSchema.parse(await c.req.json())` |
| `c.req.raw` | the underlying `Request` | `c.req.raw.signal`, `c.req.raw.headers` |

`c.req.raw` is the escape hatch, and it is not a convenience — it is how the
code reaches things Hono does not model. Two real uses:

```ts
// Better Auth owns its own Request/Response pair, so it gets the raw one.
app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

// Client disconnect detection during a stream.
const signal = c.req.raw.signal;
```

### `c.json`, `c.text`, `c.status`, `c.header`

```ts
// 200 by default
return c.json(response);

// explicit status as the second argument
return c.json(response, 201);
return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);

// text
return c.text("...");        // c.text() is real; no route in this repo uses it

// c.status() exists in Hono 4, but this repo's house style is
// c.json(body, code) — every route passes the status inline.

// headers are set on the context and applied when the Response is built
c.header("x-request-id", id);
c.header("Retry-After", String(Math.max(1, retryAfter)));
```

`c.header()` must be called **before** the response is created. After you
`return`, the `Response` is immutable. `requestId` middleware therefore sets it
before `await next()`:

```ts
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = c.req.header("x-request-id") ?? randomUUID();
  c.set("requestId", id);
  c.header("x-request-id", id);

  const start = Date.now();
  await next();
  logger.info(
    { requestId: id, method: c.req.method, path: c.req.path,
      status: c.res.status, durationMs: Date.now() - start },
    "request",
  );
};
```

Two things in nine lines worth noticing:

1. `c.set(...)` then `c.header(...)` then `await next()` — the header is
   guaranteed to be on the response even if the handler throws, because the
   error handler runs inside the `next()` chain.
2. `c.res.status` is readable **after** `next()`. That is how one middleware
   logs the status of a response produced by a handler that ran downstream.

### `c.get` / `c.set` — the per-request variable store

```ts
c.set("requestId", id);
c.get("workspaceId");
```

These read and write a store that lives for exactly one request and is not
shared between requests. It is the middleware-to-handler channel.

In Node with Express this would be `req.user = user` or `res.locals`. In Hono
there is no mutation of the request, so it is a deliberate, separate namespace.

---

## `AppEnv` — typing the variable store

An untyped `c.get("workspaceId")` returns `any`. This repo eliminates that
possibility at the type level. The entire declaration is
`apps/api/src/types.ts`:

```ts
/** Hono context variables available after the middleware chain. */
export type AppEnv = {
  Variables: {
    /** Set by requestId middleware on every request. */
    requestId: string;
    /** Set by requireAuth. Empty string when authenticated via API key only. */
    userId: string;
    /** Active workspace for the session user or API key. */
    workspaceId: string;
    /** Set by requireApiKey for /v1/* traffic. */
    apiKeyId?: string;
    /** Optional project binding from the API key. */
    apiKeyProjectId?: string | null;
  };
};
```

The contract is worth reading closely, because it encodes two authentication
schemes in one type:

| Key | Required? | Meaning |
|---|---|---|
| `requestId` | yes | every request |
| `userId` | yes | a **session user** — but `""` when the caller used an API key |
| `workspaceId` | yes | **always** present — it is the tenancy boundary |
| `apiKeyId` | optional | only for `/v1/*` |
| `apiKeyProjectId` | optional | only if the key is bound to a project |

`workspaceId` being **non-optional** is the important bit. Every query in
`services/` is scoped by it, and making it impossible to forget is better than
writing a comment reminding you.

`userId` being `""` rather than `undefined` for API-key callers is a
deliberate choice: it forces downstream code to ask "is there a human here?"
rather than crashing on a missing field.

You then pass it to every router:

```ts
export const chatRouter = new Hono<AppEnv>();
export const jobsRouter = new Hono<AppEnv>();
export const runsRouter = new Hono<AppEnv>();
export const gatewayRouter = new Hono<AppEnv>();
export const waitlistRouter = new Hono<AppEnv>();
```

and to the app itself:

```ts
export function createApp(): Hono<AppEnv> {
  const env = getEnv();
  const app = new Hono<AppEnv>();
```

and to every middleware:

```ts
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => { /* ... */ };
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => { /* ... */ };
```

If you forget the parameter anywhere, `c.get("workspaceId")` becomes `any` and
you lose the guarantee for that one file. There is no lint rule enforcing it.
Pass it.

### How `requireAuth` populates it

`apps/api/src/middleware/auth.ts`, the real thing:

```ts
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) {
    throw new AppError(401, "unauthorized", "Sign in required");
  }

  // Active workspace: a caller may select one explicitly with X-LF-Workspace;
  // otherwise it's the oldest membership (the default workspace). A workspace
  // switcher in the UI can set this header; unknown/foreign IDs are ignored.
  const requestedWorkspace = c.req.header("x-lf-workspace");
  const membership = requestedWorkspace
    ? await db.query.workspaceMembers.findFirst({
        where: (m, { and, eq }) =>
          and(eq(m.userId, session.user.id), eq(m.workspaceId, requestedWorkspace)),
      })
    : await db.query.workspaceMembers.findFirst({
        where: (m, { eq }) => eq(m.userId, session.user.id),
        orderBy: (m, { asc }) => [asc(m.createdAt)],
      });

  // Self-heal: if the after-signup hook failed, onboard on first API call.
  const workspaceId = membership?.workspaceId ?? (await onboardNewUser(session.user));

  c.set("userId", session.user.id);
  c.set("workspaceId", workspaceId);

  await rateLimit({
    requestsPerMinute: DEFAULT_USER_RPM,
    keyFn: (ctx) => String(ctx.get("userId") ?? ""),
  })(c, next);
};
```

Four decisions here that a beginner would get wrong:

1. **It throws, it does not `return c.json(...)`.** Throwing lets
   `app.onError` produce the one error shape. A middleware that returned a
   response directly would produce a *second* error shape.
2. **The requested workspace is validated against the user's memberships.**
   "unknown/foreign IDs are ignored" — the header is a hint, not authority. A
   query filtering on `userId AND workspaceId` is what stops a workspace
   switcher from being a tenant-isolation hole.
3. **It self-heals.** A failed signup hook means no membership; rather than 500,
   it creates one. First request after signup succeeds.
4. **It applies the global rate limit last**, by calling the middleware
   *function* rather than registering it. Rate limiting happens **after** you
   know who the caller is, so the key can be `userId` rather than IP.

Compare `requireApiKey` (`middleware/api-key-auth.ts`), the other producer of
the same variables:

```ts
c.set("userId", "");
c.set("workspaceId", key.workspaceId);
c.set("apiKeyId", key.id);
c.set("apiKeyProjectId", key.projectId);

// Fire-and-forget last-used stamp
void touchApiKeyLastUsed(key.id);
```

Same variable names, same shape, one code path downstream. That is the entire
point of the `AppEnv` declaration.

---

## Middleware

### What it is

A middleware is `(c, next) => Promise<void>`. It runs code **before** the
handler and, by calling `await next()`, lets the handler run. Code after
`await next()` runs on the way back out — that is where response logging and
metrics belong.

```ts
// before
const start = Date.now();
await next();
// after
logger.info({ status: c.res.status, durationMs: Date.now() - start }, "request");
```

### Two ways to register

| | `app.use(...)` | `router.use(...)` |
|---|---|---|
| Scope | the app it is called on | every request entering that router |
| Path arg | yes | yes |
| Mounting | the app is the root | mounted later with `app.route(prefix, router)` |

`app.use` is for cross-cutting concerns that must apply everywhere. `router.use`
is for the router's own policy. This repo uses both, deliberately:

```ts
// app.ts — global, applies to everything
app.use(requestId);
app.use(secureHeaders({ /* ... */ }));
app.use("*", cors({ /* ... */ }));

// chat.ts — this router's policy
chatRouter.use(requireAuth);
chatRouter.use("/:id/messages", rateLimit({ requestsPerMinute: 30, keyFn: (c) => String(c.get("userId")) }));
```

That second line is a nice subtlety: `chatRouter.use("/:id/messages", ...)` is a
**path-scoped** middleware inside a router. Only `POST /api/chat/:id/messages`
— the spend-generating endpoint — gets 30/min. Everything else in chat is
unthrottled by it. The comment above it says exactly that.

### Order matters, and here is the order

`app.use` calls run in registration order. From `apps/api/src/app.ts`:

| # | Line | Middleware | Purpose |
|---|---|---|---|
| 1 | `app.use(requestId)` | request ID + logging | must be first — everything downstream reads it |
| 2 | `app.use(secureHeaders({...}))` | security headers | must be early, so it applies even to errors |
| 3 | `app.use("*", cors({...}))` | CORS | before anything can reject |
| 4 | `app.use("/api/*", ...)` / `app.use("/v1/*", ...)` | body limits | before parsing |
| 5 | `app.use("/api/*", timeout(120_000))` | deadline | bounds the whole chain |
| 6 | `app.use("/api/auth/*", ...)` | auth rate limit | POSTs only |
| 7 | `app.on(["GET","POST"], "/api/auth/*", ...)` | Better Auth | owns that subtree |
| 8 | `app.get("/")`, `/health/*`, `/api/auth-config` | public routes | |
| 9 | `registerRoutes(app)` | everything else | last |

`requestId` first is not arbitrary: `handleError` reads it.

```ts
export function handleError(err: Error, c: Context) {
  const requestId = c.get("requestId") as string | undefined;
```

and the `requestId` middleware is what sets it.

### Short-circuiting: return without calling `next()`

If a middleware does not call `next()`, the chain stops there and the handler
never runs. That is the intended way to reject.

The cleanest version of this in the repo is not an early `return` — it is a
**throw**:

```ts
// middleware/api-key-auth.ts
if (!header?.startsWith("Bearer ")) {
  throw new AppError(401, "unauthorized", "Missing or invalid Authorization Bearer token");
}
```

And the conditional-dispatch version, where the middleware itself chooses which
one to run:

```ts
// app.ts
app.use("/api/auth/*", async (c, next) => {
  if (c.req.method === "POST") return authRateLimit(20)(c, next);
  return next();
});
```

GET `/api/auth/session` is free; POST `/api/auth/*` is throttled to 20/min per
IP. One line of dispatch, no early-return duplication.

### When to throw and when to return

**Throw** for errors — anything that is a failure. `handleError` turns it into
the standard JSON body.

**Return** for control flow that is not an error. A response that a
downstream function legitimately produces.

The rate limiter's catch block shows the discipline:

```ts
} catch (err) {
  if (err instanceof AppError) throw err;   // our 429 — never swallowed
  // Fail-closed in production when Redis is down ...
  if (getRedisDownMode() === "deny") {
    throw new AppError(503, "rate_limiter_unavailable", "Rate limiter unavailable (Redis down)");
  }
}
```

The `AppError` re-throw is essential. Without it, the `catch` would catch the
429 it just threw, decide Redis was fine, and let the request through — a
rate limiter that silently stops limiting.

---

## Validation

**This repo does not use Hono's `zValidator`.** Grepping `apps/api/src` for
`zValidator` or `validator(` returns nothing. Instead, every route calls
`.parse()` itself:

```ts
// body
const body = sendChatMessageRequestSchema.parse(await c.req.json());

// query string
const query = listChatSessionsQuerySchema.parse(c.req.query());

// when the body is optional
const body = createJobRequestSchema.parse(await c.req.json().catch(() => ({})));
```

The schemas come from `@layerflow/contracts` — the same definitions the
frontend validates responses against. One declaration, both sides of the wire.

`zValidator` would also work and would give you typed `c.req.valid()`. The
house style chooses otherwise for a defensible reason: with `zValidator`, a
validation failure surfaces through Hono's own error path, and you end up with
two places that shape errors. With direct `.parse()`, there is exactly one —
the global `handleError`. Fewer moving parts, one error contract.

Two patterns worth knowing:

```ts
// a body that must exist
await c.req.json()

// a body that may legitimately be absent — parse {} instead of throwing
await c.req.json().catch(() => ({}))
```

The `.catch(() => ({}))` variant appears on `POST /api/jobs` and on the
blackboard `PUT`, where every field is optional in the schema anyway. It is not
sloppiness; it is "treat an absent body as an empty one".

And the route-local schema pattern, where a schema is used exactly once:

```ts
// routes/business/business.ts
const urlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), {
    message: "Must be an http:// or https:// URL",
  });

const auditRequestSchema = z.object({ url: urlSchema });
```

---

## Error handling

Three lines in `app.ts` wire the whole error system:

```ts
app.onError(handleError);
app.notFound(handleNotFound);
app.use(requestId);
```

### The error class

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

Three fields: an HTTP status, a **machine-readable code**, and a human message.
The code is the one clients branch on:

```ts
// apps/web/lib/services/chat.ts
const json = (await res.json()) as { error?: { code?: string; message?: string } };
if (json.error?.code) code = json.error.code;
if (json.error?.message) message = json.error.message;
throw new ApiClientError(res.status, code, message);
```

Real codes you will see: `unauthorized`, `not_found`, `rate_limited`,
`validation_error`, `payload_too_large`, `internal_error`,
`rate_limiter_unavailable`, `provider_timeout`.

### The global handler

The real `handleError`, in full:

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

Read it as a ladder, most specific first:

| Branch | Becomes | Notes |
|---|---|---|
| `AppError` | its own status and code | you chose it, so it is passed through |
| `ZodError` | 400 `validation_error` | every issue joined into one readable sentence |
| `HTTPException` | its status, `http_error` | Hono's own type — used by `hono/timeout`, `bodyLimit` |
| anything else | 500 `internal_error`, generic message | logged **and** sent to Sentry |

Two decisions in that last branch matter:

**The message is generic.** `"Something went wrong"` — not `err.message`. An
unhandled error's message can contain a connection string, a SQL fragment, a
file path. It goes to the logger and to Sentry; the client gets nothing.

**It is reported before responding.** `captureException` runs on the error path,
so a bug that only manifests on a failing route still shows up in Sentry. The
`requestId` it attaches is the same one echoed in `x-request-id`, which is how
you go from a user's screenshot to a stack trace.

`ZodError` → 400 is why `.parse()` works everywhere without ceremony: the schema
throws, the global handler catches, the client gets a field-level message.

### `HTTPException`

Hono's own error type, used by its middleware. You do not normally throw it, but
you will handle it:

```ts
const jsonBodyLimit = bodyLimit({
  maxSize: JSON_BODY_LIMIT_BYTES,
  onError: () => {
    throw new AppError(413, "payload_too_large", "Request body exceeds 1 MB");
  },
});
```

Here the repo *converts* it into an `AppError` so the wire format stays uniform.
You can do the same with anything Hono throws.

### 404

```ts
/** 404 for unknown routes, in the same error shape. */
export function handleNotFound(c: Context) {
  return c.json(errorBody("not_found", `No route for ${c.req.method} ${c.req.path}`), 404);
}
```

Same shape, same place, same code. A client has one error parser, not two.

---

## Grouping routers and mounting

A router is a `Hono` instance. Making one lets you own a whole feature's
middleware, split a 500-line file, and get a readable diff.

```ts
// routes/chat/chat.ts
export const chatRouter = new Hono<AppEnv>();
```

Mount it in one place, `registerRoutes`:

```ts
export function registerRoutes(app: Hono<AppEnv>): void {
  app.route("/api/admin", adminRouter);
  app.route("/api/admin", adminSecurityRouter);
  app.route("/api/waitlist", waitlistRouter);
  app.route("/api/jobs", orchestrationRouter);
  app.route("/api/jobs", approvalsRouter);
  app.route("/api/jobs", jobsRouter);
  // ...
  app.route("/api/chat", chatRouter);
  app.route("/v1", gatewayRouter);
}
```

`app.route(prefix, router)` copies the router's routes onto the app with the
prefix prepended. The result is indistinguishable from defining them inline —
which is the point. There is no runtime cost, no proxy hop, no lost `next()`.

**Two prefixes, three routers.** `/api/jobs` is mounted three times. That is
deliberate: `orchestrationRouter` and `approvalsRouter` exist separately from
`jobsRouter` for ownership and file-size reasons, but they share one URL space.
Registration order is the only thing that keeps them from colliding, and the
comment above those three lines says so.

**One router, its own full paths.** `businessRouter` is the exception:

```ts
// Mounted on /api so the routes carry their own full path
// (/api/seo/*, /api/blueprints) — a bare "/api/business" prefix would force
// every caller to know the internal folder layout.
app.route("/api", businessRouter);
```

The folder is `routes/business/`; the URLs are `/api/seo/*` and
`/api/blueprints`. Folder layout and URL layout are allowed to disagree.

And that decision has a sharp edge, documented at length in the router itself:

```ts
/**
 * Auth is applied PER ROUTE, not with `router.use(requireAuth)`.
 *
 * This router is mounted at `/api`, and a bare `.use()` on a router applies to
 * every request that enters it. Mounting a root-authed router at the API root
 * silently put `requireAuth` in front of every other endpoint — unauthenticated
 * routes like the MCP health check started returning 401. Per-route middleware
 * keeps this router's URLs clean without leaking its guards onto its
 * neighbours.
 */
```

**Read that before mounting any router at `/api`.** A router-level `.use()` on a
root-mounted router becomes a global guard. It is the single most dangerous
Hono footgun in this codebase, and it already bit once.

---

## Streaming responses, briefly

Hono has first-class streaming. Three of the four forms are used here:

```ts
import { streamSSE } from "hono/streaming";
```

```ts
// routes/agents/agents.ts — the framework helper
agentsRouter.get("/:id/stream", async (c) => {
  const workspaceId = c.get("workspaceId");
  const agentId = c.req.param("id");
  return streamSSE(c, async (stream) => {
    for (let i = 0; i < 60; i += 1) {
      const snapshot = await progressDto(workspaceId, agentId);
      await stream.writeSSE({
        event: "progress",
        data: JSON.stringify(snapshot),
        id: `${Date.now()}`,
      });
      await stream.sleep(2_000);
    }
  });
});
```

```ts
// routes/chat/chat.ts — a hand-rolled ReadableStream
const sse = new ReadableStream({ async start(controller) { /* ... */ } });
return new Response(sse, {
  status: 200,
  headers: {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  },
});
```

Both work. The hand-rolled version is used where the handler needs control over
heartbeats, abort handling, and the client's disconnect signal — things
`streamSSE` does not expose the same way.

Full treatment: [04 — Streaming and SSE](04-streaming-and-sse.md).

---

## Testing Hono handlers with `app.request()`

Because a Hono app *is* a fetch handler, you can call it with a `Request` and
get a real `Response` back. No port, no server, no supertest.

```ts
// apps/api/src/test/jobs.test.ts
async function session(name = "Job Tester") {
  const { createTestSession } = await import("./auth");
  const { createApp } = await import("../app");
  return { app: createApp(), s: await createTestSession({ name }) };
}

it("rejects an illegal state transition and allows a legal one", async () => {
  const { app, s } = await session("Transitions");
  const headers = { cookie: s.cookie, "content-type": "application/json" };

  const created = await app.request("/api/jobs", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "State machine" }),
  });
  const { job } = (await created.json()) as any;

  // open -> running is legal
  const ok = await app.request(`/api/jobs/${job.id}/transition`, {
    method: "POST", headers,
    body: JSON.stringify({ toState: "running" }),
  });
  expect(ok.status).toBe(200);

  // completed -> running is NOT legal; a terminal state is terminal
  const bad = await app.request(`/api/jobs/${job.id}/transition`, {
    method: "POST", headers,
    body: JSON.stringify({ toState: "running" }),
  });
  expect(bad.status).toBe(409);
});
```

`app.request(path, init)` is shorthand for building a `Request` and calling
`app.fetch`. What comes back is a real `Response`, so `res.status`, `res.json()`
and `res.headers` all work normally.

Two things make this practical rather than theoretical:

**1. `createApp()` returns a function, so each test gets a fresh app.** From
`app.ts`: *"Build the Hono app (separate from the server so tests can call it
directly)."*

**2. Auth is forged at the DB level.** `apps/api/src/test/auth.ts`:

```ts
/**
 * Integration-test auth helper. Google OAuth can't run headlessly, so we
 * insert user + session rows directly and forge the signed session cookie
 * exactly the way Better Auth does (value.hmacSignature, URI-encoded).
 */

function signSessionCookie(token: string): string {
  // Mirrors better-call's signCookieValue: standard-base64 HMAC-SHA256.
  const signature = createHmac("sha256", getEnv().BETTER_AUTH_SECRET)
    .update(token)
    .digest("base64");
  return encodeURIComponent(`${token}.${signature}`);
}

export async function createTestSession(
  overrides: { name?: string; email?: string } = {},
): Promise<TestSession> {
  const userId = `user_test_${randomUUID().slice(0, 8)}`;
  // ...
  return {
    userId,
    workspaceId,
    cookie: `better-auth.session_token=${signSessionCookie(token)}`,
  };
}
```

You get back a `cookie` header value, pass it as `{ cookie: s.cookie }`, and the
**real** `requireAuth` middleware runs. The tests exercise the production auth
path, not a stub. That is only possible because the session cookie is a
deterministic HMAC of a token stored in a table.

Test files that use this: `src/test/jobs.test.ts`,
`src/test/tenant-isolation.test.ts`, `src/test/multi-model.test.ts`,
`src/test/sync.test.ts`, `src/test/gateway-budget.test.ts`,
`src/test/kill-switch.test.ts`, `src/routes/auth/device.test.ts`.

Environment comes from `src/test/setup.ts`, which sets safe defaults and —
importantly — **deletes** `DATABASE_URL`/`REDIS_URL` if they point at a
non-local host, so a stray `.env` cannot make the suite touch production:

```ts
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
for (const key of ["DATABASE_URL", "REDIS_URL"] as const) {
  const value = process.env[key];
  if (!value) continue;
  try {
    if (!LOCAL_HOSTS.has(new URL(value).hostname)) delete process.env[key];
  } catch {
    delete process.env[key];
  }
}
```

---

## Performance: why Hono is fast, and whether it matters

Routing is the hot path, so it is what Hono optimises. Read the actual default,
from the installed `hono/dist/hono.js`:

```js
this.router = options.router ?? new SmartRouter({
  routers: [new RegExpRouter(), new TrieRouter()],
});
```

| Router | Strategy | When it wins |
|---|---|---|
| **RegExpRouter** | compiles the whole route table into **one** `RegExp`, with named capture groups in priority order | most apps |
| **TrieRouter** | walks a radix tree, segment by segment | patterns RegExpRouter cannot express |

`SmartRouter` tries RegExpRouter **first**, on the first `match()` call, and
falls back to TrieRouter only if the table contains something RegExpRouter
cannot compile — it throws `UnsupportedPathError` for things like two different
patterns competing in the same position, or a `:param{...}` whose regex is not
representable. It then permanently pins the winning router.

One detail from `reg-exp-router/node.js` that explains real behaviour: the
children of each node are sorted by specificity before the regex is built —

```js
// Sort order:
// 1. literal
// 2. special pattern (e.g. :label{[0-9]+})
// 3. common label pattern (e.g. :label)
// 4. wildcard
```

Literal segments win over params, params win over wildcards. That is why
`/active` beats `/:jobId` — but note the **registration order still decides
first**; sorting only breaks ties within the compiled alternation.

**Is this fast enough here?** Yes, comfortably, and the honest framing is that
routing was never the bottleneck. This API is dominated by waiting: Postgres
queries, Redis round-trips, and above all provider API calls that take seconds.
A router is nanoseconds of regex work in front of a 20-second LLM stream.

The framework earns its place on the other three properties — portability to
Next in-process, a real error boundary, and typed context — not on speed. Do
not defend it with benchmarks; defend it with the architecture.

---

## The LayerFlow convention: `routes/` is HTTP, `services/` is logic

This is the convention to copy. It is stated in
[00 — Start here](../00-start-here.md) and enforced by reading.

**`routes/`** owns: the HTTP method, the path, auth, validation, the error you
throw, and the shape of the response. Nothing else.

**`services/`** owns: business logic, database access, provider calls, budgets,
permissions, state machines.

### The ideal route — `routes/jobs/jobs.ts`

```ts
import * as jobService from "../../services/jobs/jobs";

// GET /api/jobs — newest first, optional state/origin filter
jobsRouter.get("/", async (c) => {
  const query = listJobsQuerySchema.parse(c.req.query());
  const response: ListJobsResponse = { jobs: await jobService.listJobs(c.get("workspaceId"), query) };
  return c.json(response);
});

// GET /api/jobs/:jobId — the job plus its participants and transitions
jobsRouter.get("/:jobId", async (c) => {
  const response: JobTimelineResponse = await jobService.getJobTimeline(
    c.get("workspaceId"),
    c.req.param("jobId"),
  );
  return c.json(response);
});
```

Four lines of handler. No SQL, no business rule, no provider call. The
namespace import (`import * as jobService`) makes it obvious at a glance that
this file delegates rather than implements.

### The real route — `routes/chat/chat.ts`

```ts
chatRouter.post("/:id/switch", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { model } = switchChatModelRequestSchema.parse(await c.req.json());
  const next = model === "auto" ? null : model;
  const row = await setChatSessionModel(workspaceId, c.req.param("id"), next);
  if (!row) throw new AppError(404, "not_found", "Chat session not found");
  const extras = await sessionExtrasFor(workspaceId, row.id);
  const response: SwitchChatModelResponse = { session: toSessionDto(row, extras) };
  return c.json(response);
});
```

Notice the parts that stay in the route: validation, the `404` (a
*transport-level* answer — the resource does not exist), and DTO assembly. The
write itself — including "what does `auto` mean" and the permission check — is
inside `setChatSessionModel`.

### Why the split matters

| | Logic in `routes/` | Logic in `services/` |
|---|---|---|
| Reuse | only reachable over HTTP | callable from routes, workers, tests, the MCP server |
| Testing | needs a fake session cookie and a DB | plain function call |
| Change blast radius | a route file is a thin diff | services are where the review attention goes |
| The security invariants | easy to route around | one place, testable |

That last row is the real argument. The permission model in
`services/jobs/permissions.ts` and the budget logic in `services/budgets/` are
the product. If they can only be reached through a route handler with a session
cookie, every test needs a database. Because they are services, the tests in
`services/` are plain unit tests — and the HTTP tests are *additionally* there
to prove the wiring.

### The exception, stated honestly

`routes/chat/chat.ts` is 289 lines and `routes/gateway/router.ts` is larger
than any file in `services/`. Both are places where HTTP concerns and business
logic genuinely interleave — the gateway *is* an HTTP-facing protocol
implementation, and the chat streaming route owns the SSE protocol. The
convention still holds, it is just load-bearing there rather than automatic.

---

## Writing a new route, in order

1. **Does the schema belong in `packages/contracts`?** If the frontend reads
   it, yes. `packages/contracts` is the single definition of the wire format.
2. **Is the logic in `services/`?** Move it there first. The route should end
   up under ~15 lines.
3. **Create `routes/<feature>/<feature>.ts`** with `new Hono<AppEnv>()`.
4. **Add `router.use(requireAuth)`** — unless it is genuinely public. If it is
   public, add a comment saying so, and add a rate limit.
5. **Register it in `routes/index.ts`**, in the right order relative to any
   `:param` route sharing a prefix.
6. **Validate with `.parse()`**, throw `AppError` for 404/409, and never return
   a bare error object.
7. **Test it with `app.request()`** and `createTestSession()`.

---

## A summary to remember

| Topic | The point |
|---|---|
| Framework does four things | routing, parsing, middleware, responses |
| Hono returns, Express writes | `(c) => Response` is what makes middleware and multi-host work |
| Web `Request`/`Response` | the same app runs on `:8787` and inside Next — see `hono-app.ts` |
| WebSockets are the edge | not expressible as a `fetch` handler; `setupWsServer(server)` handles it |
| `createApp()` is a function | so tests can build a fresh app per case |
| Route shapes | `/literal`, `/:param`, `/:a/:b/c`, `/prefix/*`, `"*"` |
| No optional params in Hono | register the literal route *and* the parameterised one |
| Order = registration order | literal routes above `:param`; the repo has three comments saying so |
| `AppEnv` | pass it to `Hono`, `MiddlewareHandler` and `createApp`, or lose the types |
| `userId: ""` for API keys | forces downstream code to ask "is there a human?" |
| `c.set` before `await next()` | so the value exists for everything downstream, including errors |
| `c.get` after `await next()` | how `requestId` middleware logs the final status |
| Throw, do not return errors | keeps one error shape via `handleError` |
| Short-circuit | skip `next()` — or throw; both stop the chain |
| Re-throw `AppError` in a catch | or the rate limiter silently stops limiting |
| No `zValidator` here | `.parse()` directly; one error path, not two |
| `handleError` ladder | AppError → ZodError → HTTPException → 500 + Sentry |
| 500 message is generic | the real message goes to the logger and Sentry only |
| `app.route()` | copies routes onto the app; no runtime cost |
| Never `router.use()` on a root-mounted router | it leaks the guard onto every route |
| `app.request()` | test the real app with a forged cookie, no server |
| RegExpRouter, TrieRouter, SmartRouter | literal > param > wildcard; fallback is automatic |
| Hono's speed is not the reason to use it | portability, error boundary, typed context are |
| `routes/` = HTTP, `services/` = logic | the security invariants live in `services/` because they are testable there |

---

**Next:** [03 — API design](03-api-design.md) →

Then: [04 — Streaming and SSE](04-streaming-and-sse.md)

Runtime background: [01 — Node and HTTP](01-node-and-http.md)
