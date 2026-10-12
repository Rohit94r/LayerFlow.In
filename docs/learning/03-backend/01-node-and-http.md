# 01 — Node and HTTP

**Read this when:** you are about to change anything under `apps/api/src`, and
you want to know what the runtime underneath it is actually doing — what the
event loop is, why blocking it is fatal, why this repo is ESM, and what happens
between a socket arriving and a handler returning.

Everything here is grounded in this repository: `apps/api/src/index.ts`,
`apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/tsup.config.ts`,
`apps/api/Dockerfile`, and `apps/api/src/config/env.ts`.

If promises and `await` already make sense to you, skip the first four sections.
The parts specific to *this* codebase start at
[Modules](#modules-esm-vs-commonjs).

---

## What Node actually is

Node is four things glued together. Knowing which piece is responsible for a
behaviour explains most surprising Node behaviour.

| Piece | What it is | What it owns |
|---|---|---|
| **V8** | Google's JavaScript engine (same one Chrome uses) | Running your code, the heap, the GC |
| **libuv** | A C event loop + a cross-platform async I/O layer | Timers, sockets, DNS, the threadpool |
| **Node core** | `fs`, `net`, `http`, `crypto`, `zlib`, … implemented in JS on top of the above | The standard library |
| **npm/pnpm** | Package management, not runtime | Nothing at runtime |

The single most important consequence: **JavaScript runs on one thread.**
Everything else — every socket, every timer, every other HTTP request — is
cooperating with that one thread. Your request handler does not "run in
parallel with" the database driver; it takes turns.

This repo pins the version in three places that must agree:

| Where | Value |
|---|---|
| `apps/api/Dockerfile` (builder and runtime) | `FROM node:22-slim` |
| `apps/api/tsup.config.ts` | `target: "node22"` |
| root `package.json` `engines.node` | `">=20"` |

`tsup`'s `target: "node22"` is the one that decides whether the *output* may use
syntax Node 22 supports. `engines.node` is the floor a developer needs locally.

---

## The event loop, concretely

[Chapter 1.7](../01-typescript/07-async-and-promises.md) covered the ordering
rule: **microtasks drain completely before the next macrotask**. This is the
machine underneath that rule.

libuv runs a fixed set of phases, over and over:

| # | Phase | What runs here |
|---|---|---|
| 1 | **timers** | `setTimeout` / `setInterval` callbacks whose deadline has passed |
| 2 | **pending callbacks** | deferred I/O callbacks (mostly TCP connect/write errors) |
| 3 | **idle, prepare** | internal — this is libuv's own bookkeeping |
| 4 | **poll** | new I/O events: incoming socket data, a connection arriving |
| 5 | **check** | `setImmediate` callbacks |
| 6 | **close callbacks** | `socket.on("close")` and friends |

Two details make it click:

**`poll` is where your HTTP requests actually arrive.** When a request comes in,
libuv's poll phase reports the readable socket, and Node's HTTP parser turns bytes
into a request object and calls your handler. That handler runs *synchronously
until its first `await`*.

**`process.nextTick` and promise microtasks run between every phase**, not
inside one. `nextTick` has priority over promise microtasks; both run to
completion before libuv advances to the next phase. That is why a `while` loop
containing only `await Promise.resolve()` starves the loop forever — it never
reaches a phase boundary where I/O can be serviced.

### Why CPU work blocks everything

There is no preemption. While your handler is running JavaScript, the event loop
is not running. A single request that spends 400 ms parsing a large HTML
document delays *every other request in the process* by 400 ms — not its own,
everyone's.

This repo's answer is architectural rather than clever:

- Agent steps, SEO parsing, memory extraction and rollups live in the BullMQ
  **worker** (`apps/api/src/worker.ts`), a separate process. See
  [05 — Background jobs](05-background-jobs.md).
- Request handlers are supposed to be thin. See
  [02 — Hono](02-hono.md), in the section on the LayerFlow convention.

What you should never write in a handler here: a tight loop over thousands of
rows, a synchronous regex over a megabyte of HTML, or a busy `while`. If it is
CPU-bound and user-visible, it belongs behind a queue.

---

## libuv and the threadpool

libuv needs real OS threads for work that cannot be done by "noticing a
descriptor became readable" — reading a file's *contents* cannot be discovered
by `poll`, because the kernel already knows where the bytes are and nobody has
to wait for new ones.

So libuv runs a **fixed threadpool**, 4 threads by default, configurable with
`UV_THREADPOOL_SIZE`. Operations that go to it:

| Operation | Note |
|---|---|
| `fs.readFile`, `fs.writeFile`, `fs.stat` | the *data* call, not `fs.open` |
| DNS lookups (`dns.lookup`, and undici's resolver) | |
| zlib (gzip / deflate) | used by Caddy-adjacent compression, and by anything zipping |
| `crypto.randomBytes`, `crypto.pbkdf2`, `crypto.scrypt` | the **async** forms |
| `crypto.createHash().digest()` on large inputs | large inputs only |

### The trap: `node:crypto` is synchronous here

Every crypto call in `apps/api/src/services/crypto.ts` is the **synchronous**
form:

```ts
export function hashApiKey(apiKey: string): string {
  return createHmac("sha256", kek()).update(apiKey).digest("hex");
}
```

That runs on the main thread. It is the *correct* choice here, and the reason
matters:

- the input is an API key — a few dozen bytes
- the key is an AES-256 KEK decoded once per call
- the output is 64 hex characters

Sub-millisecond, thousands of times a minute. Synchronous is correct because the
work is *small*. If the same call processed a 50 MB file it would block every
request in the process for hundreds of milliseconds, and the fix would be a
worker, not a different crypto function.

The other crypto use in the codebase is equally cheap:

```ts
// middleware/request-id.ts
const id = c.req.header("x-request-id") ?? randomUUID();
```

`randomUUID()` is synchronous and non-blocking.

**The rule:** synchronous work is fine when it is *bounded*. It is not fine when
it is *unbounded*, and the difference is a size, not an API name.

---

## Modules: ESM vs CommonJS

### The `"type"` field

`apps/api/package.json` line 6:

```json
"type": "module",
```

That one field decides, for every `.js` file in the package, whether Node parses
it as ESM or CommonJS. With `"type": "module"`, `require()` and `__dirname` do
not exist; `import` and `import.meta` do.

`apps/api/tsconfig.json` agrees:

```json
"target": "ES2022",
"module": "ESNext",
"moduleResolution": "bundler",
"strict": true,
"noEmit": true
```

`noEmit: true` is worth pausing on: **the API's typecheck does not produce
JavaScript.** Type checking and bundling are two separate commands
(`typecheck` and `build`) that run the compiler and tsup respectively. The
`Dockerfile` only runs the build.

`moduleResolution: "bundler"` is the honest setting for a project that is
*bundled* by tsup — it lets you write `../../services/jobs/jobs` without a file
extension, which is why you see extensionless relative imports throughout
`apps/api/src`. Node's real ESM resolver would reject those; tsup rewrites them.

### Top-level await

`apps/api/src/index.ts` starts like this:

```ts
import "./db/prefer-ipv4";
import { getEnv } from "./config/env";
import {
  flushSentry,
  initSentry,
  installProcessErrorHandlers,
} from "./observability/sentry";

const env = getEnv(); // fails fast with a clear message if env is invalid

// Sentry must initialize before the HTTP server and app modules load.
initSentry();
installProcessErrorHandlers();
```

The order is the whole point of that file. Three constraints:

1. `db/prefer-ipv4` must run **first**, before anything resolves DNS. It calls
   `dns.setDefaultResultOrder("ipv4first")` because Neon publishes AAAA records
   and some networks fail IPv6 routing, which surfaced as Better Auth 500s.
2. `getEnv()` validates the environment **before** anything reads it, so a
   misconfigured deploy dies at boot with a readable list of what is missing,
   not at the first request.
3. Sentry initialises **before** the app module loads, so errors thrown while
   the route tree is being built are captured.

ESM gives you a way to enforce that statically: **all `import` statements are
hoisted and evaluated before any other statement runs.** So you cannot just write
`initSentry()` at the top and expect it to have run before `import "./app"`.

This is exactly why the next block uses a dynamic import:

```ts
const [{ serve }, { createApp }, { logger }] = await Promise.all([
  import("@hono/node-server"),
  import("./app"),
  import("./config/logger"),
]);

const app = createApp();
```

`await import(...)` is **not** hoisted. It is an ordinary expression, evaluated
where it appears. That is what lets Sentry be ready first.

### Dynamic import is a tool, not a style

Every dynamic import in `apps/api/src/index.ts` has a reason:

```ts
// Register context providers. Failure must not be fatal — chat, agents and
// terminal all still work without the search/memory providers.
import("./services/context/engine").catch((err) => {
  logger.warn({ err }, "context engine init failed (non-fatal)");
});
```

```ts
// WebSockets are optional capability. A failure here must not stop the API.
import("./routes/ws/ws").then(({ setupWsServer }) => {
  setupWsServer(server);
  logger.info("WebSocket upgrade handler attached");
}).catch((err) => {
  logger.warn({ err }, "WebSocket setup failed (non-fatal)");
});
```

```ts
// Only needed while shutting down — do not pay for it at boot.
const [{ pool }, { redis }, { closeQueues }] = await Promise.all([
  import("./db/client"),
  import("./redis/client"),
  import("./jobs/queues"),
]);
```

Three different reasons: optional dependency, deliberate non-fatal failure, and
startup cost. A fourth reason appears in `services/jobs/jobs.ts` — **breaking a
circular import**. ESM's live bindings make most cycles work, but a cycle where
module A reads a binding from B at module-evaluation time does not.

### `__dirname` vs `import.meta.url`

`__dirname` is a CommonJS global. In an ESM file it does not exist and referring
to it throws at runtime.

| | CommonJS | ESM |
|---|---|---|
| Current directory | `__dirname` | `path.dirname(fileURLToPath(import.meta.url))` |
| This file's URL | `__filename` | `import.meta.url` |
| Module format | `require` / `module.exports` | `import` / `export` |

The idiom, spelled out:

```ts
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
```

You will search this codebase and find **no** `import.meta.url` and **no**
`__dirname` under `apps/api/src`. There is nothing that needs the module's own
location — every path here is resolved from `process.env` or from an explicit
argument. The one `__dirname` in the repo is
`apps/web/vitest.config.ts`, which is a config file, not shipped code.

---

## The HTTP request lifecycle

Here is the path a request takes, with the real entry point at the bottom.

```
1. TCP accept            kernel accepts, fd created
2. socket readable       poll phase fires for the new fd
3. HTTP parser           llhttp (C++) turns bytes into method/path/headers
4. IncomingMessage       Node object → Headers → Web Request
5. your handler          runs sync until its first await
6. response written      status line + headers, then body (or a stream)
7. keep-alive            same socket serves the next request, or closes
```

Step 4→5 is the seam this repo cares about, and it is deliberately tiny.
`apps/api/src/index.ts`:

```ts
const server = serve(
  { fetch: app.fetch, port: env.PORT, hostname: "::" },
  (info) => {
    logger.info(
      `LayerFlow API listening on http://127.0.0.1:${info.port} (also localhost)`,
    );
  },
);
```

`@hono/node-server`'s `serve()` takes a **Web-standard `fetch` handler** and
returns a Node `http.Server`. That is the entire adapter. `hostname: "::"` is
deliberate — the comment above it explains that macOS browsers resolve
`localhost` to `::1` first, and an IPv4-only bind made the sign-in page
falsely report "API offline".

### The port

`PORT` defaults to `8787`, from the schema:

```ts
PORT: z.coerce.number().int().positive().default(8787),
```

and `apps/api/Dockerfile` pins the same:

```dockerfile
ENV NODE_ENV=production
ENV PORT=8787
...
EXPOSE 8787
```

So the answer is **8787**, declared in three places that must not drift: the Zod
default, the image's `ENV`, and `EXPOSE`.

### `server` is a real Node server — which matters

`serve()` returns the `http.Server`, and the repo attaches a second thing to it:

```ts
// Hono's serve() callback returns a Node.js HTTP server. We attach the
// WebSocket upgrade listener to handle /api/ws connections. The
// `setupWsServer` function intercepts the `upgrade` event, validates
// the WebSocket key, and bridges events to connected clients.
import("./routes/ws/ws").then(({ setupWsServer }) => {
  setupWsServer(server);
```

Hono models only HTTP. A WebSocket is an HTTP request with
`Upgrade: websocket` that stops being HTTP at the moment the 101 is returned.
There is no way to express that as a `fetch(Request): Response`, so Hono's
abstraction cannot hold it — and the repo reaches past the framework to the
Node server object to add it. That is the correct trade, and it is a good
illustration of where the abstraction boundary actually sits.

### Why a framework at all

`node:http` gives you `req`/`res` objects with `req.url`, `req.method`,
`res.writeHead`, `res.end`. It gives you **no** router, **no** body parsing,
**no** middleware chain, **no** error boundary, and **no** way to have a handler
be a `Response` value. Every project rebuilds those. This repo has ~45 route
files, a global error handler, CORS, security headers, body-size limits, a
request deadline, rate limiting and two auth systems. Rebuilding that on
`node:http` is weeks of code that would be identical to every other project.

---

## Buffer vs string vs Uint8Array, and encoding

Three representations, and the confusion between them is a classic source of
mojibake bugs.

| Type | What it is | Where |
|---|---|---|
| `string` | UTF-16 code units in V8 | all your business logic |
| `Uint8Array` | raw bytes — the Web-standard binary type | `ReadableStream` chunks, `fetch` bodies |
| `Buffer` | a `Uint8Array` subclass with Node conveniences | `node:crypto`, `node:fs` |

A `Buffer` **is** a `Uint8Array`. That is why you can pass one straight into a
Web `ReadableStream`. What `Buffer` adds: `.toString("utf8")`, `Buffer.concat`,
`Buffer.from(hex)`, and the `.subarray` you see in `services/crypto.ts`:

```ts
const raw = Buffer.from(encoded, "base64");
const iv = raw.subarray(0, IV_LENGTH);
const authTag = raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
const ciphertext = raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
```

### Encoding is always stated, never assumed

UTF-8 is the wire default for JSON and for HTTP bodies. When bytes become
text, the conversion has to be named. Both ends of this repo's SSE path do it
explicitly:

Server, in every streaming route:

```ts
const encoder = new TextEncoder();
...
controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
```

Client, in `apps/web/lib/services/chat.ts`:

```ts
const decoder = new TextDecoder();
...
buffer += decoder.decode(value, { stream: true });
```

The `{ stream: true }` argument is the part people miss. It tells the decoder
that **this chunk may end in the middle of a multi-byte character** — a UTF-8
code point can be up to 4 bytes and TCP gives you no guarantee where the
boundaries fall. Without it, a character split across two chunks decodes to
garbage. The same flag appears in the server-side SSE parser,
`services/ai/providers/sse.ts`.

---

## Streams

### Why they exist

Streaming is not an optimisation; it is the only option when the response size
is not known in advance. A chat reply, an agent progress feed, a proxied model
stream — none of them has a length when the handler returns.

The alternative — accumulate into a string and return it at the end — costs
memory proportional to the response and makes the user wait for all of it.

### The three kinds

| Kind | Has | Purpose |
|---|---|---|
| **Readable** | a source of bytes | something you can read from |
| **Writable** | a sink for bytes | something you can write to |
| **Transform** | both | read from the input, write to the output |

`Readable` → `Transform` → `Transform` → `Writable` is a pipeline. Chaining them
is backpressure for free.

### Node streams vs Web streams

Node has had streams since forever; the Web platform added
`ReadableStream`/`WritableStream`/`TransformStream` later. They are **not** the
same and Node does not silently convert.

| | Node | Web |
|---|---|---|
| Readable | `stream.Readable`, `pipe()`, `.on("data")` | `ReadableStream`, `.getReader()`, `.pipeTo()` |
| Duplex/Transform | `stream.Transform` | `TransformStream` |
| Error propagation | `'error'` events | the stream *throws* on `read()` |

Hono uses the **Web** ones. Every streaming route in `apps/api/src` is a
`ReadableStream`:

```ts
const sse = new ReadableStream({
  async start(controller) { /* ... */ },
});

return new Response(sse, { status: 200, headers: { /* ... */ } });
```

That is not an accident of style — see
[02 — Hono](02-hono.md). The same choice is what
lets the identical handler run inside Next.js with no Node HTTP server at all.
See [02 — Hono](02-hono.md) for the full argument.

### Backpressure

Backpressure is the mechanism that stops a fast producer from overwhelming a
slow consumer. In Web streams, `desiredSize` on the controller is the signal: a
negative value means "you are ahead; wait".

In practice in this repo, backpressure is handled by simply **not producing
faster than the provider does**. The provider stream drives the writes:

```ts
await runChatMessage({
  workspaceId, sessionId, content: body.content,
  onEvent: (e: ChatRunEvent) => {
    const event = toSseEvent(e);
    if (event) emit(event);
  },
});
```

`emit` is synchronous — `controller.enqueue` — and it is only called from
inside `onEvent`, which the service awaits. So the write rate is exactly the
provider's token rate. There is no unbounded buffer to apply backpressure to.

Where backpressure genuinely bites is **inside a proxy**, and that is
[04 — Streaming and SSE](04-streaming-and-sse.md).

---

## `process.env` and validating it at boot

### What `process.env` is

A plain object on the `process` global, populated from the real environment at
startup. Reading it is synchronous and free. In a container the values come
from `ENV` lines in the Dockerfile and whatever the orchestrator injects.

Locally, `apps/api/src/config/env.ts` line 1 is:

```ts
import "dotenv/config";
```

`dotenv/config` is a side-effecting import: it reads `.env` and merges it into
`process.env`. It must be the **first** import in the file so nothing observes
an unpopulated environment.

### Why validate at boot

The failure mode without validation is brutal and delayed: `process.env.X` is
`undefined`, you do arithmetic on it, you get `NaN`, you put it in a SQL
parameter, and three days later a query is mysteriously empty. The error
surfaces nowhere near the cause.

So the whole environment is declared once, as a schema, and validated before
the server listens:

```ts
export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8787),

  // Database + cache
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  // Auth
  BETTER_AUTH_SECRET: z.string().min(16, "must be at least 16 chars (use `openssl rand -hex 32`)"),
  BETTER_AUTH_URL: z.url(),
  ...
  // Crypto: 32-byte key as 64 hex chars, used for BYOK encryption + API key HMAC
  PROVIDER_KEYS_KEK: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex chars (use `openssl rand -hex 32`)"),
  ...
  PROVIDER_FIRST_DELTA_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
  ...
});
```

Read the annotations, because they are the design:

| Annotation | What it buys |
|---|---|
| `z.string().min(1)` | a missing var is a boot failure, not an empty string |
| `z.coerce.number()` | `PORT=8787` (a string) becomes the number `8787` |
| `.default(8787)` | an unset optional var still has a usable value |
| `z.url()` | a malformed base URL is caught at boot |
| `.min(16, "must be at least 16 chars (use \`openssl rand -hex 32\`)")` | the message is **how to fix it** |
| `.optional()` | genuinely optional services (Stripe, Resend, Sentry, R2) do not block a local dev boot |

The last row matters. A schema where everything is required makes local
development hostile; the schema distinguishes *required infrastructure*
(`DATABASE_URL`, `REDIS_URL`, `PROVIDER_KEYS_KEK`) from *optional integrations*.

The failure path is the part worth copying:

```ts
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration:\n${issues}\n` +
        `Copy apps/api/.env.example to apps/api/.env and fill in the values.`,
    );
  }
  return result.data;
}
```

Every problem listed at once, not one per restart. And the final line tells you
the next action.

`parseEnv` takes a record rather than reading `process.env` directly — that is a
**test seam**. `apps/api/src/config/env.test.ts` feeds it fake values without
mutating global state.

### Memoised, with an explicit reset

```ts
let cached: Env | undefined;

/** Validated env singleton. First call validates process.env and fails fast. */
export function getEnv(): Env {
  if (!cached) cached = parseEnv(process.env);
  return cached;
}

/** Test seam — clears the memo so the next getEnv() re-validates process.env. */
export function __resetEnvForTests(): void {
  cached = undefined;
}
```

`getEnv()` is called from dozens of modules. Re-parsing on every call would be
wasteful and — worse — would mean a test cannot change a variable. The reset
function is the escape hatch.

### Not everything goes through `getEnv()`

Two deliberate exceptions, both verified in the source:

```ts
// config/logger.ts — must work before/without env validation
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: ["req.headers.authorization", "req.headers.cookie", "*.apiKey", "*.ciphertext"],
  ...
});

// services/ai/providers/watchdog.ts — reads the three provider timeouts directly
function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1_000 ? n : undefined;
}
```

The logger needs to work even when the environment is invalid — it is how you
report that it is invalid. The watchdog reads `process.env` because a *missing*
timeout must degrade to a default rather than throw; see
[04 — Streaming and SSE](04-streaming-and-sse.md#timeouts-specific-to-streams).

---

## Graceful shutdown

A container gets `SIGTERM` and then, eventually, `SIGKILL`. What you do in that
window is the difference between "zero dropped requests" and "a few users see
their chat cut off".

This repo handles it. The whole implementation, from `apps/api/src/index.ts`:

```ts
/**
 * Graceful shutdown: stop accepting connections, then close DB/Redis and
 * flush Sentry. Kubernetes/Fly send SIGTERM before killing the container.
 */
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");

  const forceExit = setTimeout(() => {
    logger.warn("shutdown timed out — forcing exit");
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  await new Promise<void>((resolve) => server.close(() => resolve()));

  const [{ pool }, { redis }, { closeQueues }] = await Promise.all([
    import("./db/client"),
    import("./redis/client"),
    import("./jobs/queues"),
  ]);
  await Promise.allSettled([
    pool.end(),
    redis.quit().catch(() => redis.disconnect()),
    closeQueues(),
    flushSentry(),
  ]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
```

Five details that are all load-bearing:

| Line | Why |
|---|---|
| `if (shuttingDown) return;` | `SIGINT` and `SIGTERM` can both arrive. Without the guard, two shutdowns race to `process.exit`. |
| `forceExit.unref()` | An `unref`'d timer does **not** keep the event loop alive. Without this, the 10 s timer would itself hold the process open after everything else finished. |
| `server.close(cb)` | Stops *accepting* new connections, then the callback fires when existing ones finish. That callback **is** the drain. |
| `allSettled` for cleanup | One failing resource must not prevent the others closing. `Promise.all` would reject on the first and leak the rest. |
| `redis.quit().catch(() => redis.disconnect())` | `quit()` is the graceful command; `disconnect()` is the hammer for when it is already dead. |

**What this does *not* do**, stated plainly: it does not track in-flight
requests itself, and it does not distinguish streaming responses from ordinary
ones. It relies entirely on `server.close()`'s drain semantics. That is a
reasonable trade at this scale, but it means a shutdown that lands mid-chat will
wait for the whole SSE stream to finish, bounded by the 10 s force-exit. Note
also that no `closeAllConnections()` / `closeIdleConnections()` call is made —
those are available on `http.Server` in Node 18.2+ and would be the way to
bound that window deliberately. If you add them, you are changing real
behaviour; do it knowingly.

---

## tsx vs tsup — two different jobs

From `apps/api/package.json`:

```json
"scripts": {
  "dev": "tsx watch src/index.ts",
  "build": "tsup",
  "start": "node dist/index.js",
  "worker": "tsx watch src/worker.ts",
  "typecheck": "tsc --noEmit",
  "test": "vitest run"
}
```

| | `tsx` | `tsup` |
|---|---|---|
| What it is | A runner that strips types on the fly (esbuild) | A **bundler** — esbuild under a Rollup-compatible API |
| Output | nothing; code runs from `src/` | `dist/index.js`, `dist/worker.js` |
| Used by | `pnpm dev`, `pnpm dev:worker`, and the one-off `db:seed` / `smoke` scripts | `pnpm build`, and therefore the Docker image |
| Cost | a transform per file on each start | one pass, then plain `node` |

`tsx watch` additionally **restarts on file change**, which is why
`dev`/`worker` use it and `start` does not.

### Why tsup for production

```ts
export default defineConfig({
  entry: ["src/index.ts", "src/worker.ts"],
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // Workspace packages ship TS source, so they must be bundled (not left external).
  noExternal: ["@layerflow/contracts", "@layerflow/model-registry"],
});
```

Two entries, because one image runs **both** processes:

```dockerfile
# Default command runs the API; the worker overrides this in compose.vps.yml.
CMD ["node", "apps/api/dist/index.js"]
```

`format: ["esm"]` matches `"type": "module"` — getting this wrong produces a
`ReferenceError: require is not defined` or `exports is not defined` at boot and
nothing else.

`noExternal` is the line that needs a comment to understand. `@layerflow/*`
workspace packages ship **TypeScript source**, not compiled JavaScript. Left as
externals, `node dist/index.js` would try to `import` a `.ts` file at runtime and
fail. Bundling inlines them, so the image needs only `dist/`.

`sourcemap: true` is what makes a stack trace from the container point at real
TypeScript lines.

---

## Where the port, the process, and the runtime come together

```
apps/api/Dockerfile     node:22-slim, ENV PORT=8787, EXPOSE 8787
  └─ CMD node apps/api/dist/index.js
       └─ tsup output, ESM, node22
            └─ index.ts
                 ├─ import "./db/prefer-ipv4"      (DNS order, before anything)
                 ├─ getEnv()                        (validates, or exits)
                 ├─ initSentry()
                 ├─ await import("@hono/node-server")
                 ├─ await import("./app")           → createApp()
                 └─ serve({ fetch: app.fetch, port: env.PORT, hostname: "::" })
                      ├─ SIGTERM → server.close() → drain → pool.end() → exit(0)
                      └─ upgrade event → WebSocket server
```

---

## A summary to remember

| Topic | The point |
|---|---|
| Node = V8 + libuv + core | One JS thread; everything else takes turns |
| Loop phases | timers → pending → poll → check → close; microtasks drain between phases |
| `poll` phase | where HTTP requests actually arrive |
| CPU work | blocks **every** concurrent request — move it to the worker |
| Threadpool | fs data, DNS, zlib, async crypto; default 4, `UV_THREADPOOL_SIZE` |
| `node:crypto` here | synchronous — correct, because inputs are a few dozen bytes |
| `"type": "module"` | ESM only; `require`/`__dirname` do not exist |
| `import` is hoisted | why `index.ts` must use `await import()` after `initSentry()` |
| `await import()` | for optional deps, non-fatal failures, startup cost, import cycles |
| `__dirname` | CommonJS only; ESM uses `fileURLToPath(import.meta.url)` |
| HTTP path | socket → parser → headers → handler → response → keep-alive |
| `@hono/node-server` | `serve({ fetch })` → Node `http.Server`; bind `::` for localhost |
| Port | **8787** — Zod default, Dockerfile `ENV`, and `EXPOSE` |
| Buffer vs Uint8Array | Buffer *is* a Uint8Array; both are raw bytes |
| Encoding | `TextEncoder` / `TextDecoder` with `{ stream: true }` for split code points |
| Streams | Web streams in Hono; Node streams elsewhere; they are not interchangeable |
| Backpressure | producer is paced by the consumer — or by the provider's token rate |
| `process.env` | plain object; `import "dotenv/config"` must come first |
| Env validation | Zod schema at boot, all issues listed at once, with the fix in the message |
| Graceful shutdown | idempotent, `unref`'d force timer, `server.close()` drains, `allSettled` cleanup |
| tsx vs tsup | tsx runs TS in dev; tsup bundles to `dist/` for the image |

---

**Next:** [02 — Hono](02-hono.md) →

Back to the async foundations:
[1.7 — Async and promises](../01-typescript/07-async-and-promises.md)
