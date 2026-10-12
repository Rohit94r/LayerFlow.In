# 08 — Observability

**Read this when:** something is wrong on the box and you need to work out
*which* of the four containers is lying — or you want an honest answer to "what
do we actually monitor?", which is **logs on stdout and two shell scripts, and
nothing else**.

> **The headline finding, before anything else.** This repository has **no
> metrics pipeline, no metrics dashboard, no uptime monitor and no operational
> alerting.** There is no `prom-client`, no OpenTelemetry, no StatsD, no
> Datadog — a grep for all of them across every `package.json` returns nothing.
> What exists is: **structured logs** (Pino in the API, `log/slog` in the CLI),
> **an optional Sentry integration that is almost certainly not turned on**,
> **four health endpoints**, and **two verification scripts a human runs by hand**.
> That is the whole story, and pretending otherwise is how you spend an afternoon
> on the wrong container.

| | Status in this repo |
|---|---|
| **Logs** | ✅ Structured JSON via Pino. 139 `logger.*` call sites in `apps/api/src` |
| **Correlation ID** | ✅ `x-request-id` / `requestId`, minted in middleware, echoed in the response, attached to errors |
| **Error reporting** | ⚠️ Sentry, fully implemented and tested — **no evidence `SENTRY_DSN` is set on the box** |
| **Metrics / dashboards / uptime / alerting** | ❌ **None.** No client library, no endpoint, no storage, nothing pings the site on a schedule |
| **Tracing** | ⚠️ Sentry `tracesSampleRate` only — no manual spans, no distributed context |
| **Health checks** | ✅ `/health/live`, `/health/ready`, `/health` (API), `/health` on `:9091` (worker), `/api/lf-health` (Next), Docker `HEALTHCHECK` × 3 |
| **The actual answer** | `scripts/check-vps.sh` and `apps/api/scripts/smoke-product.ts`, run by a human |

---

## Observability vs monitoring

**Monitoring** is what you do when you already know the questions. You decide up
front which numbers matter, you instrument them, you alert when they cross a line
you chose. It is a checklist.

**Observability** is the property of being able to answer *unforeseen* questions
about a running system. You have not decided in advance what will go wrong; you
have instrumented the system so that whatever went wrong is *reconstructable
after the fact*.

| | Monitoring | Observability |
|---|---|---|
| Question it answers | "Is this known metric within its known bounds?" | "What happened to this specific request?" |
| Set up | Days. You design the queries. | An afternoon for signals; the *questions* keep arriving forever |
| Handles | Known failure modes | **Unknown** failure modes |
| Built from | Dashboards, thresholds, alerts | High-cardinality logs, traces, tags you group by after the fact |

The practical consequence here: **LayerFlow has monitoring-shaped tooling (health
checks, a verification script) and observability-shaped logs (structured fields
plus a request ID), but nothing that would let you investigate a problem you had
not previously thought of.** With Pino's fields plus `requestId`, you can
reconstruct one request end to end — that is the real observability asset. All the
rest is a checklist someone maintains.

## The three pillars

| Pillar | Question | "Where is the flight that left at 14:02?" |
|---|---|---|
| **Logs** | *What happened?* Discrete events with context | "User `u_412` hit `POST /api/chat` and got 500" |
| **Metrics** | *How is it going?* Aggregates over time | "Error rate for `/api/chat` rose from 0.2% to 14% at 14:00" |
| **Traces** | *Where did the time go?* Across components | "Of 8 s, 6.2 s went to the Anthropic adapter" |

**Metrics tell you *that* something is wrong** — cheap, aggregatable,
low-cardinality, always on; a metric has no identity, only a label set. **Logs
tell you *what* happened to a specific thing** — expensive, high-cardinality,
filtered on demand; a log line has an identity, a request ID. **Traces tell you
*why it was slow*, across process boundaries** — a set of spans sharing a trace
ID, each with a parent, a start and a duration.

The workflow: metric crosses a threshold → *which request IDs?* → log lines for
those IDs → trace for the slowest. **Metrics page you, logs diagnose you, traces
explain you.**

---

# Logs

## Structured logging with Pino

This is the entire logger. Ten lines:

```typescript
// apps/api/src/config/logger.ts — the whole file
import pino from "pino";

const isDev = process.env.NODE_ENV !== "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  // Never log credentials, even by accident.
  redact: ["req.headers.authorization", "req.headers.cookie", "*.apiKey", "*.ciphertext"],
  transport: isDev ? { target: "pino-pretty", options: { colorize: true } } : undefined,
});
```

**`level`** is the only knob — there is no per-module control. **`redact`**
strips four paths before serialisation; the `*.` prefix is a wildcard, so
`*.apiKey` hits `apiKey` at any depth. It is a **deny-list**, and deny-lists
fail open — see [what must never be logged](#what-must-never-be-logged).
**`transport` is dev only**: `pino-pretty` colourises locally, and in production it
is `undefined` so you get raw NDJSON on stdout, which is what a log shipper
wants. **Stdout, not a file** — on the VPS, `docker logs lf-api` *is* the log
store; nothing in the repo writes a rotating log for the API. The **CLI** does,
separately: `terminal/internal/log/logger.go` writes JSON to
`~/.local/share/layerflow/logs/lf.log` (50 MB, 5 backups).

## Why interpolated strings are unsearchable

```typescript
// ❌ Unsearchable. To find failures for one user you must run a regex with a
// capture group across free text. You cannot group by "status" — there is none.
logger.info(`chat ${chatId} failed for user ${userId} after ${ms}ms: ${err.message}`);

// ✅ Queryable. One line, fields a database can index.
logger.info({ requestId, method, path, status, durationMs }, "request");
```

The second form answers `SELECT path, count(*) … WHERE status >= 500 AND
requestId = $1 GROUP BY path` with no full-text index. **The rule: the first
argument is data, the second is a stable message string. Never put a variable in
the message.** Every call site in this repo follows it:

```typescript
// apps/api/src/middleware/app-error.ts:40
logger.error({ err, requestId, path: c.req.path }, "unhandled error");
// apps/api/src/worker.ts:70
logger.info({ jobId: job.id, name: job.name }, "job completed");
// apps/api/src/jobs/processors/budget-alerts.ts:15
logger.info({ jobId: job.id, evaluated: outcomes.length, sent, deduped }, "budget alerts done");
```

`err` is the one exception and it is correct: Pino serialises an `Error` into
`{type, message, stack}` as structured data, so you can still group by message.

## The request ID: the join key

```typescript
// apps/api/src/middleware/request-id.ts — the whole file
import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { logger } from "../config/logger";
import type { AppEnv } from "../types";

/** Assigns a request ID, echoes it in x-request-id, and logs each request. */
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = c.req.header("x-request-id") ?? randomUUID();
  c.set("requestId", id);
  c.header("x-request-id", id);

  const start = Date.now();
  await next();
  logger.info(
    { requestId: id, method: c.req.method, path: c.req.path, status: c.res.status, durationMs: Date.now() - start },
    "request",
  );
};
```

It is registered first — `app.use(requestId)` in `createApp()`, before
`secureHeaders`, before CORS, before every route — so **every** request is
covered, including 404s and errors.

| Line | Why |
|---|---|
| `c.req.header("x-request-id") ?? randomUUID()` | **Trusts an inbound ID.** The `lf` CLI and the browser already know it; adopting it stitches two processes' logs into one trace with no injection risk (the value is only a log key, never rendered) |
| `c.set("requestId", id)` | Puts it on the Hono context so downstream handlers can read it — which is what `app-error.ts` does |
| `c.header("x-request-id", id)` | Echoes it so the client can quote it in a bug report. Also `exposeHeaders: ["Content-Length", "x-request-id"]` in the CORS config, so browsers can *read* it cross-origin |
| One log line after `await next()` | Method, path, status, duration. **That single line is the access log** — there is no other one |

### Tracing one request end to end, right now

1. **Get the ID.** `curl -i https://layerflow.dev/api/chat` → read `x-request-id`
   from the response. Or send your own: `curl -H 'x-request-id: lf-debug-001' …`
   and the server adopts it.
2. **Find every line.** `docker logs lf-api 2>&1 | grep 'lf-debug-001'` — one
   line, the access log.
3. **Find every error.** When it 500s, the global handler logs the same ID —
   and notably, *only* for genuinely unhandled errors:

```typescript
// apps/api/src/middleware/app-error.ts:24-43, condensed
export function handleError(err: Error, c: Context) {
  const requestId = c.get("requestId") as string | undefined;
  // ... AppError / ZodError / HTTPException → clean JSON, NO log line
  logger.error({ err, requestId, path: c.req.path }, "unhandled error");
  captureException(err, { requestId, path: c.req.path, method: c.req.method });
  return c.json(errorBody("internal_error", "Something went wrong"), 500);
}
```

That is correct log-level discipline: a 400 validation failure is not an incident.

**The honest limit:** the ID is *not* propagated as a header on outbound calls to
model providers, so you cannot follow one request into DeepSeek or Anthropic.
Propagation exists to `api.layerflow.dev` (the same app) and into the database
(`runs`, `gateway` rows, and SSE responses from the gateway router).

## Log levels, and when each is right

| Level | Use for | Real example in this repo |
|---|---|---|
| `error` | Something failed that a human probably wants to know about | `app-error.ts:40` "unhandled error"; `worker.ts:74` "job failed" |
| `warn` | Degraded but handled; the code chose to continue | `index.ts:28` "context engine init failed (non-fatal)"; `db/seed.ts:24` the `ALLOW_PROD_SEED=1` warning |
| `info` | Significant lifecycle events and one line per request | `request-id.ts:14`; `worker.ts:85` "worker started" |
| `debug` | Diagnostic detail nobody needs in production | **not used** — there is no `logger.debug` call site in `apps/api/src` |
| `fatal` | The process is about to exit | `sentry.ts:159` "uncaught exception" |

Three rules this repo follows: **a `warn` must state what the code did next**
(`"…failed (non-fatal)"` tells the reader the process is fine; `"…failed"` does
not). **Never log the same failure at two levels** — a 500 produces one `error`
line, not one in the route *and* one in the handler. And **`error` is a work
queue, not a mood**: if nobody reads it, it is `warn`.

The CLI's equivalent is the opposite default, for a good reason:

```go
// terminal/cmd/lf/main.go:14-18
// Keep the terminal clean: only surface warnings/errors by default.
// Debug/info logs (e.g. "storage opened") must never clutter the UI.
slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})))
```

A TUI and stderr share the screen. An `INFO` line corrupts the frame. So the CLI
logs `INFO` to a **file** instead — `internal/storage/storage.go:87` calls
`slog.Info("storage opened", "path", dbPath)`, which must never reach the terminal.

## What must never be logged

In order of how often it is broken: **API keys, tokens, session cookies** (a log
line is not access-controlled by default; `docker logs lf-api` is readable by
anyone who can run docker); **full request or response bodies** (they contain
prompts, user documents, whatever was pasted in); **anything a customer would be
upset to read in a bug report**; and **passwords**, even hashed ones.

### What this repo actually does

**Pino redacts four paths.** **Sentry redacts far more aggressively**, and it is
genuinely thorough — read `apps/api/src/observability/sentry.ts` before believing
the Pino list is the whole story:

```typescript
// apps/api/src/observability/sentry.ts:17-38
/** Header names whose values must never reach Sentry. */
const SENSITIVE_HEADERS = new Set([
  "authorization", "cookie", "set-cookie", "x-api-key", "x-goog-api-key", "anthropic-api-key",
]);

/** Env/field names whose values must never reach Sentry. */
const SENSITIVE_FIELD_PATTERN =
  /(api[-_]?key|apikey|secret|token|password|cookie|authorization|ciphertext|dsn|kek)/i;

/** Value shapes that look like credentials regardless of the field name. */
const SENSITIVE_VALUE_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|lf_live_[A-Za-z0-9_-]{8,}|re_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;

const REDACTED = "[redacted]";

/** Strip credential-looking substrings out of free text (messages, URLs). */
export function scrubText(text: string): string {
  return text.replace(SENSITIVE_VALUE_PATTERN, REDACTED);
}
```

Three mechanisms layered: **by header name**, **by field-name pattern at any
depth** (capped at depth 6, past which everything is `[redacted]`), and **by value
shape** so a credential pasted into a message is caught even when the field is
innocent. And bodies are deleted outright:

```typescript
// apps/api/src/observability/sentry.ts:61-72, abridged
export function scrubEvent<E extends Sentry.Event>(event: E): E {
  if (event.request) {
    // Request bodies can contain prompts and provider payloads — drop entirely.
    delete event.request.data;
    if (event.request.headers) { /* redact SENSITIVE_HEADERS */ }
    if (event.request.cookies) delete event.request.cookies;
    // ... scrub query_string and url through scrubText
  }
  if (event.message) event.message = scrubText(event.message);
  // ... exception values, extra, contexts, breadcrumbs
}
```

There is a test file asserting all of it — `sentry.test.ts` checks that
`sk-abc123def456ghi789`, `gsk_…`, `lf_live_…`, `re_…`, `AIza…` and `Bearer …` all
come out `[redacted]`, that `event.request.data` is `undefined`, and that a field
named `plain: "hello"` survives untouched. **Redaction that is not tested is
redaction that is broken.**

**Two honest gaps.** **Pino's list is much thinner than Sentry's** — if a secret
ends up in a `logger.info({ token })` call site, the Pino `redact` list will not
catch `token`, only `*.apiKey` and `*.ciphertext`. The two lists are maintained
separately; today every `logger.*` call uses fixed field names (`requestId`,
`jobId`, `err`) and no secrets, so this is latent rather than live. And **nothing
scrubs what is written to stdout** — Sentry's `beforeSend` runs for Sentry events
only, so a secret reaching `logger.info` reaches `docker logs`.

---

# Metrics

**This repo has no metrics.** No client library in any `package.json`, no
`/metrics` route, no time-series store, no dashboard. What follows is what it
*should* measure if you were adding it.

| Type | Goes | Example for this app | Where it would come from |
|---|---|---|---|
| **Counter** | Up only | `requests_total`, `jobs_failed_total`, `tokens_in_total` | One increment per event |
| **Gauge** | Up and down | `queue_depth`, `budget_spent_micro`, `active_sessions` | Set to the current value on a scrape |
| **Histogram** | Bucketed | `http_request_duration_seconds`, `provider_latency_seconds` | Observations into buckets; supports percentiles |

The distinction that matters: **you can average a counter's *rate*, never its
value.** `requests_total = 5000` means nothing; `rate(requests_total[5m]) = 12/s`
means something. Gauges are the opposite — the value is the point. **The RED
method** (Rate · Errors · Duration) is the minimum viable set for any HTTP
service; for LayerFlow it maps to requests/second per route, the fraction of
`status >= 500`, and the latency distribution. **All three fields are already
logged** on every request by `request-id.ts`, so a log-based metrics system
(Vector, Loki, Promtail) would turn them into a RED dashboard with a config file
and no code change.

But generic RED is table stakes. The numbers that would tell you whether
*LayerFlow* is working:

| Metric | Type | Why it is the one that matters | Exists today? |
|---|---|---|---|
| **Budget spend rate** | Gauge | Money. The product's core promise is a spend ceiling. `lf cost` reads exactly this field from `/usage` | Values in the DB; no time series |
| **Job failure rate** | Counter / Rate | A job is the unit of customer-visible work. A silently stuck queue is the worst failure this product can have | `worker.on("failed")` logs it — one line, no counter |
| **Queue depth** | Gauge | The leading indicator of "the worker is stuck". Depth rising while throughput is zero is the signature | The worker's own `/health` computes it |
| **Provider latency** | Histogram | The app is a proxy; its latency is the provider's plus overhead, and the histogram separates them | `FuncUsage.LatencyMs` in the CLI; nothing in the API |
| **Token spend per model** | Counter | Cost attribution; `x-layerflow-cost-saved-micro` shows it is already computed per request | Computed per request, aggregated nowhere |
| **SSE connections** | Gauge | Long-lived connections are the resource most likely to exhaust a 512 MB container | Not tracked |

The two that would catch real incidents fastest: **`queue_depth`**, because it is
the one signal that goes from "fine" to "every job silently stuck" with no error
anywhere — and it is *already computed*:

```typescript
// apps/api/src/worker.ts:35-41
try {
  const queue = getQueue();
  const jobCounts = await queue.getJobCounts("waiting", "active", "delayed");
  checks.queueDepth = (jobCounts.waiting ?? 0) + (jobCounts.active ?? 0);
} catch {
  checks.queueDepth = -1;
}
```

And **`budget_spent_micro` vs the cap**, because a gauge crossing 100% is a
*revenue* incident, not an availability one, and no uptime monitor would notice.

---

# Traces

A **span** is one timed operation: a name, a start, a duration, and a **parent**.
A **trace** is the tree of spans sharing one **trace ID**. One inbound request =
one trace; every provider call and meaningful internal function = one child span.
The trace ID propagates across process boundaries in a header (W3C
`traceparent`, or B3) — **without that propagation, a trace stops at the edge.**

## What Sentry actually configures

```typescript
// apps/api/src/observability/sentry.ts:102-138
export function initSentry(): boolean {
  if (initialized) return true;
  const env = getEnv();
  if (!env.SENTRY_DSN) return false;

  const defaultRate = env.NODE_ENV === "production" ? 0.1 : 0;
  const tracesSampleRate = Math.min(1, Math.max(0, env.SENTRY_TRACES_SAMPLE_RATE ?? defaultRate));

  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    tracesSampleRate,
    sendDefaultPii: false,          // Never send PII (IPs, cookies, auth headers)
    maxValueLength: 1_000,          // Prompts / provider payloads must not leave the box
    beforeSend(event) { return scrubEvent(event); },
    beforeSendTransaction(event) { return scrubEvent(event); },
    beforeBreadcrumb(breadcrumb) { /* scrub */ return breadcrumb; },
  });
  initialized = true;
  logger.info({ tracesSampleRate }, "sentry initialized");
  return true;
}
```

An honest inventory:

| Capability | Status |
|---|---|
| **Crash / exception reporting** | ✅ Full. `captureException` is wired into the global error handler and both BullMQ failure handlers |
| **Process-level crash capture** | ✅ `installProcessErrorHandlers()` on `uncaughtException` (flush, then `exit(1)`) and `unhandledRejection` |
| **Flush on shutdown** | ✅ Called in the `shutdown()` handler and the worker shutdown |
| **Distributed tracing** | ⚠️ **Auto-instrumentation only.** No manual `startSpan()` anywhere in `apps/api/src` |
| **Trace propagation** | ❌ **No `traceparent` handling.** The `x-request-id` you generate is *not* a Sentry trace ID and is not linked to one |
| **Sampling** | ✅ 10% of traces in production, 0% elsewhere, clamped to `[0, 1]` and overridable |
| **Profiling** | ❌ Deliberately off |

**Where it is called — three places, all correct:**

```typescript
// apps/api/src/middleware/app-error.ts:41
captureException(err, { requestId, path: c.req.path, method: c.req.method });
// apps/api/src/worker.ts:75
captureException(err, { jobId: job?.id, jobName: job?.name });
// apps/api/src/index.ts:12-13 and worker.ts:21-22 — before anything else
initSentry();
installProcessErrorHandlers();
```

The init ordering is not cosmetic: Sentry must be up before the HTTP server and
the app modules load, or an import-time throw is lost.

**Sampling is uniform, not smart.** `tracesSampleRate: 0.1` is a reasonable default
for auto-generated, low-information traces, but it does not preferentially keep
errors or slow requests — a user who hit a 503 at 03:00 was likely sampled *out*.
For a one-person product on a shared box with no dashboard that trade is
acceptable; with paying customers it would not be.

### Is it on?

**Probably not, and you should check rather than assume.** `SENTRY_DSN` is declared
optional in `config/env.ts:100`, **commented out** in `.env.example:108`,
**not mentioned** in `infra/README.md` or `docs/STATUS.md`, and asserted absent in
`config/env.test.ts:45`. If unset, `initSentry()` returns `false` and every
`captureException` call is a **no-op that returns immediately**. The integration
is fully built and entirely dormant. There is no equivalent of `lf doctor` for
the API.

---

# Health checks

## The three kinds, and why conflating them causes outages

| Kind | Question | Checks dependencies? | Used by |
|---|---|---|---|
| **Liveness** | Is the process wedged? | **No. Never.** | Container restart policy |
| **Readiness** | Should this instance receive traffic? | Yes | Load balancer, deploy gating |
| **Dependency health** | Can the service actually do its job? | Yes | Humans, dashboards, alerting |

**The rule that matters: a liveness check must never fail because a dependency is
slow.** If liveness probes Postgres and Postgres hiccups, the orchestrator kills
every instance at once and turns a 5-second database blip into a total outage with
a cold start.

## The real endpoints

`apps/api/src/app.ts` implements all three correctly:

```typescript
// apps/api/src/app.ts:150-163
// Liveness: process is up (no dependency checks — for container restarts).
app.get("/health/live", (c) => c.json({ status: "ok" }));

// Readiness: dependencies reachable (for load-balancer / deploy gating).
app.get("/health/ready", async (c) => {
  const { ok, checks } = await dependencyChecks();
  return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);
});

// Back-compat combined check (used by the smoke script).
app.get("/health", async (c) => {
  const { ok, checks } = await dependencyChecks();
  return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);
});
```

with deliberately generous, individually-budgeted dependency timeouts:

```typescript
// apps/api/src/app.ts:45-60
async function dependencyChecks(): Promise<{ ok: boolean; checks: { db: boolean; redis: boolean } }> {
  const checks = { db: false, redis: false };
  try {
    // Neon pooler can take several seconds after idle — keep this generous.
    await withTimeout(db.execute(sql`select 1`), 8_000);
    checks.db = true;
  } catch {
    // reported below
  }
  try {
    checks.redis = (await withTimeout(redis.ping(), 2_000)) === "PONG";
  } catch {
    // reported below
  }
  return { ok: checks.db && checks.redis, checks };
}
```

`8_000` for Neon and `2_000` for Redis, and the comment explains why: the Neon
pooler takes seconds to wake after idle, and a tighter budget would make the
healthcheck flap on a perfectly healthy idle database. Response shape:
`{"status":"ok","checks":{"db":true,"redis":true}}` → 200; any dependency down →
`{"status":"degraded",…}` → **503**.

## The three things people conflate

| # | Thing | Where | What it actually is | What it is NOT |
|---|---|---|---|---|
| **1** | The **Docker `HEALTHCHECK`** | `apps/api/Dockerfile:82` | `node -e "fetch('http://127.0.0.1:8787/health/live')…"` every 30 s. Sets `.State.Health`. Compose uses it for `depends_on: service_healthy` | Not an alerting system. Nothing pages you, and nothing restarts the container unless you write that policy |
| **2** | The app's **`/health` endpoint** | `app.ts:160` | The **dependency-checking** one. `check-vps.sh` calls it deliberately | Not a liveness probe — that is `/health/live` |
| **3** | **Is the worker actually consuming?** | Nowhere | Nothing. No endpoint is probed, no metric exists | — |

### Trap 1: a liveness probe that checks dependencies (this one was real)

```dockerfile
# apps/api/Dockerfile:75-83
# Liveness, deliberately — /health/live, not /health.
#
# A container healthcheck answers "should this process be restarted?". Restarting
# the API cannot fix a Neon outage, so probing the dependency-checking /health
# would only mark the container unhealthy and hide the real cause. /health/live
# reports whether the process itself is up; /health and /health/ready report
# dependencies and are what deploy gating and `pnpm check:vps` should use.
#
# NOTE: this probes the API port. The worker process does not listen on 8787,
# so when the image runs as the worker this reports unhealthy forever. The
# compose file disables the healthcheck for that reason rather than leaving a
# permanently-red status on a container that is working fine.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
```

The last comment above is the whole story of one of this box's permanent
oddities — the *worker* probing a port it never listens on.

A second, subtler bug used to sit in the same line, and **was fixed while this
chapter was written**: the probe hit `/health`, which pings Neon and Redis. So a
Neon hiccup marked `lf-api` unhealthy, and anything watching that status — a
restart policy, an operator's `depends_on` — would have killed and restarted the
API for a problem it cannot possibly fix. The endpoint `/health/live` existed
the whole time, explicitly documented in `app.ts` as being "for container
restarts", and nothing used it.

Now each endpoint has exactly one job:

| Endpoint | Checks | Used by |
|---|---|---|
| `/health/live` | nothing — is the process up | the Docker `HEALTHCHECK` |
| `/health/ready` | dependencies | deploy gating, load balancers |
| `/health` | dependencies (back-compat alias) | `scripts/check-vps.sh` |

The general rule this illustrates: **a liveness probe that checks dependencies
turns a dependency outage into a crash loop.** Keep the two questions separate.

### Trap 2: `Up` is not healthy, and the worker is unprobed

The worker runs the **same image** as the API and only overrides `command`:

```yaml
# infra/compose.vps.yml
  worker:
    image: layerflow/api:latest
    container_name: lf-worker
    command: ["node", "--max-old-space-size=256", "dist/worker.js"]
    # The image HEALTHCHECK probes 8787, which the worker never listens on, so
    # it reports unhealthy forever. Disabled rather than left lying.
    healthcheck:
      disable: true
```

Disabling is the right call — a permanently-red healthcheck is worse than none.
But it leaves a hole. The worker **does** expose a health endpoint of its own,
on its own port:

```typescript
// apps/api/src/worker.ts:24-52
// Start health server on a separate port so the worker's health is reachable
// independently of the API process.
const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT ?? 9091);
serve({ fetch: healthApp.fetch, port: HEALTH_PORT }, (info) => {
  logger.info({ port: info.port }, "worker health endpoint started");
});
```

Its handler reports Redis and queue depth (the block is quoted in
[Metrics](#metrics)) — **and nothing probes it.** No port is published in
`compose.vps.yml`, it has no `HEALTHCHECK`, and no script calls it. It is the
most useful unused signal in the repo.

And it would not tell you the thing you actually want anyway. `checks.redis` is
answered by a `redis.ping()` — but `lf-worker` sets
`depends_on: redis: condition: service_healthy`, so **by the time the process
exists, Redis was already up.** A ping succeeds forever while the BullMQ consumer
is dead, the processors are all throwing, or the queue is wedged. `queueDepth`
would catch the wedge; nothing reads it.

| State | `docker ps` | API `/health` | Worker `:9091/health` | `job failed` logs |
|---|---|---|---|---|
| Worker crashed | `Exited (…)` | ok | unreachable | none |
| **Worker alive but stuck** | **`Up`** | **ok** | `queueDepth` climbing | **none** |
| Alive, failing every job | `Up` | ok | ok, depth cycling | flooding |

Only the second row is invisible to every automated signal here — which is why
`check-vps.sh --local` greps logs:

```bash
# scripts/check-vps.sh:41-47
# ── the worker check that matters ──
# It has no healthcheck, so this is the only real signal that the BullMQ
# consumer is alive.
if ssh "$HOST" "docker logs --tail 200 lf-worker 2>&1" | grep -qiE "error|fatal|ECONNREFUSED"; then
  bad "worker logged errors — run: ssh $HOST 'docker logs --tail 50 lf-worker'"
else
  ok "worker logging cleanly"
fi
```

Its own header states the thesis: *"Checks the things a `docker ps` cannot. A
container can be "Up" for a week while the process inside it serves 500s."*

### Trap 3: `lf-health` is a *product* endpoint, not a probe

`apps/web/app/api/lf-health/route.ts` is the sign-in page's "is the backend
reachable" check. In production it tries `api.layerflow.dev/health/live` first
and, on failure, falls back to verifying that same-origin DB + auth env is wired;
it returns 200 when auth works **even if the API host is unreachable**. That is
the right behaviour for "can this user sign in?" and **the wrong behaviour for an
uptime monitor**, which needs to know whether the API answers. Do not wire an
uptime check to it.

---

# Alerts

An alert is worth sending to a human if **a human would do something different** if
it fired. That is the entire filter.

| Worth alerting | Noise | Why |
|---|---|---|
| Public endpoint returns 5xx for 5 min | CPU > 85% | See the shared-box trap below |
| `GET /health` returns 503 for 10 min | A single 502 | One bad request is a user, not an incident |
| Queue depth rising while throughput is 0 | Memory > 80% of `mem_limit` | A slow leak is an incident only at the ceiling |
| `lf-api` container `Exited` | Request rate below a threshold | Quiet is not broken |
| Disk > 90% on the box | Any log line containing `error` | A log line is not an event |
| TLS certificate expiring in < 14 days | Any WARN | WARNs include `db/seed.ts`'s `ALLOW_PROD_SEED` notice |

**Never alert on "something logged an error."** `apps/api/src` emits 139 log
lines across multiple levels; alerting on the word `error` produces more noise
than signal and gets muted within a week.

## The specific trap: this box is shared

From [the chapter README](README.md) and `infra/README.md`: **2 shared vCPUs,
7.8 GB RAM, shared with nine other people's applications.** LayerFlow's four
containers are a guest on someone else's machine.

| Alert | Verdict | Why |
|---|---|---|
| **CPU above 80%** | ❌ **Useless** | Another tenant's traffic moves the number. You would page yourself for someone else's spike, and be paged by them for yours |
| **Memory above 80% of total** | ❌ **Useless** | Same. Other tenants' processes count |
| **`docker stats` for `lf-*` only** | ✅ Meaningful | Container-scoped, so it is *your* memory |
| **Load average above 2** | ❌ **Worse than useless** | Host-wide, includes all nine other apps |
| **An `lf-*` container OOM-killed** | ✅ Meaningful | Scoped to you, and `mem_limit` is a hard ceiling |

The general rule on a shared host: **alert only on signals scoped to your own
containers, never on host-level resources.** If you need a memory alert, alert on
the container crossing its own `mem_limit` — not on the host crossing 80%. The
second shared-box trap is quieter: **never `docker restart $(docker ps -q)`** — it
will restart nine other people's production services.

## What alerting *does* exist here (and is not alerting)

`budget-alerts` is a BullMQ repeatable job, and it is a **product feature** — it
emails a workspace owner when they cross their spend threshold. Not
infrastructure alerting.

```typescript
// apps/api/src/jobs/processors/budget-alerts.ts — the whole file
/**
 * `budget-alerts` job: evaluate every workspace budget for the current
 * period and email owners at the warning (alertAtPct, default 80%) and
 * blocked (100%) thresholds. Duplicate suppression is DB-backed
 * (email_events.dedupe_key), so this can run as often as needed.
 */
export async function processBudgetAlerts(job: Job): Promise<void> {
  const outcomes = await evaluateBudgetAlerts();
  const sent = outcomes.filter((o) => o.sent).length;
  const deduped = outcomes.filter((o) => o.deduped).length;
  logger.info({ jobId: job.id, evaluated: outcomes.length, sent, deduped }, "budget alerts done");
}
```

It runs on a `*/15 * * * *` schedule (`jobs/queues.ts:72`). The three registered
schedules are `usage-rollup`, `budget-alerts` and `weekly-digest` — **all
customer-facing, all about the product's own output.** None of them will tell you
the API is down or the worker is stuck.

---

# The verification scripts ARE the observability tooling

## `scripts/check-vps.sh`

Two modes, 75 lines, and the closest thing this project has to a monitoring
system. **Public mode** makes three checks from your laptop, through Caddy, over
TLS: `https://api.layerflow.dev/health` contains `"status":"ok"`;
`https://layerflow.dev` returns 2xx/3xx; and a plain `curl` succeeds (the TLS
check — *"the thing that silently expires and nobody notices until it does"*).

**`--local` mode** makes six checks over SSH, from inside the box:

```bash
# scripts/check-vps.sh:22-51, abridged
# ── inside the box, over loopback: what the proxy actually reaches ──
ssh "$HOST" "curl -fsS --max-time 10 http://127.0.0.1:3100/health" | grep -q '"status":"ok"' \
  && ok "api responds on :3100" || bad "api not responding on :3100"

ssh "$HOST" "curl -fsS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:3200/" | grep -qE '^[23][0-9][0-9]$' \
  && ok "web responds on :3200" || bad "web not responding on :3200"

# ── containers running ──
for c in lf-api lf-worker lf-web lf-redis; do
  state="$(ssh "$HOST" "docker inspect -f '{{.State.Status}}' $c" 2>/dev/null || echo missing)"
  [ "$state" = "running" ] && ok "$c running" || bad "$c is $state"
done

# ── redis ──
ssh "$HOST" "docker exec lf-redis redis-cli ping" 2>/dev/null | grep -q PONG \
  && ok "redis responding" || bad "redis not responding"
```

(the worker log-grep is quoted in [Trap 2](#trap-2-up-is-not-healthy-and-the-worker-is-unprobed)).

Note the three-layer routing check: public URL → Caddy → loopback upstream. It
distinguishes *"the app is broken"* from *"Caddy is not routing to it"* — which
[04](04-reverse-proxy-and-tls.md) shows is a real, recurring failure mode here.
And `set -uo pipefail` with an explicit counter and `exit 1` — a CLI-shaped
linter: colourised ✓/✗, a count, a machine-readable exit code, which is exactly
the interface a cron job or CI step needs. **Nobody has put it in cron.**

## `apps/api/scripts/smoke-product.ts`

`check-vps.sh` answers "is it up?". This answers **"can a person use it?"** —
and the distinction is the file's own opening comment:

```typescript
// apps/api/scripts/smoke-product.ts:1-13
/**
 * Does the product actually work for a signed-in user?
 *
 * Everything here goes through the public URL, signs up for real, and
 * exercises the product rather than the plumbing. Unit tests say a function
 * returns the right value; this says a person can use the thing.
 *
 * Complements scripts/verify-prod.ts, which checks endpoints respond. This
 * checks they do something.
 */
const BASE = process.env.SMOKE_BASE ?? "https://layerflow.dev";
```

Thirteen checks against the real product: sign up, create and list a chat, send a
message, create a job, read its timeline, compose a blueprint, verify the approval
gate, list blueprints, run a real SEO audit, and — the one that matters most —
**prove tenant isolation:**

```typescript
// apps/api/scripts/smoke-product.ts:119-127
// ── tenant isolation: a different user must not see the job ──
const other = await fetch(`${BASE}/api/auth/sign-up/email`, { method: "POST", headers: origin, /* … */ });
const otherCookie = (other.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const leak = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: { cookie: otherCookie } });
check("job is tenant-isolated", !leak.ok, `HTTP ${leak.status}`);
```

And one check that encodes a lesson rather than a feature:

```typescript
// apps/api/scripts/smoke-product.ts:60-71
// ── send a message without a provider key configured ──
// The point is NOT that a model replies. It is that the request is handled
// and the session survives. A missing key must be a clean error, not a 500.
check("message endpoint responds without 500", mr.status !== 500, /* … */);
```

`apps/api/scripts/verify-prod.ts` is the middle tier — real sign-up through Better
Auth, real cookies, then a list of endpoints. Note the CSRF detail, because it is
the kind of thing that makes a verification script lie to you:

```typescript
// Better Auth rejects a state-changing request with no Origin. That is its
// CSRF check working correctly — a real browser always sends one, so the
// script has to as well or it is testing something no user will ever do.
const origin = { origin: BASE, "content-type": "application/json" };
```

```bash
# from the root README
cd apps/api && npx tsx scripts/smoke-product.ts       # against prod, 13 checks
cd apps/api && SMOKE_BASE=http://localhost:3200 npx tsx scripts/smoke-product.ts
```

## The honest scorecard

| Layer | Tool | Automatic? | Cost |
|---|---|---|---|
| Logs | Pino → stdout → `docker logs` | ✅ continuously | free |
| Error capture | Sentry | ✅ if `SENTRY_DSN` is set — **no evidence it is** | free |
| Liveness | `/health/live` | ⚠️ **nothing probes it** except a browser | free |
| Docker status | `HEALTHCHECK` on web/api/redis; **disabled on worker** | ✅ | free |
| Reachability | `check-vps.sh` | ❌ **manual** | free |
| Product correctness | `smoke-product.ts` | ❌ **manual** | a few cents of API spend |
| Metrics / dashboards / uptime / alerting | — | ❌ **does not exist** | — |

**The project's answer to "is it up?" is a script someone runs.** That is a
legitimate choice for one person, one box and low traffic — but the failure mode
is *"nobody looked"*. A single external cron hitting
`https://api.layerflow.dev/health` every five minutes, posting to a channel, would
change more than any other observability improvement available here.

---

# When something is wrong: the ordered sequence

Run these **in order**. Each step narrows the blast radius; do not skip ahead.

### 1. Public surface — is anything reachable at all?

```bash
./scripts/check-vps.sh
```

Fails on `api.layerflow.dev/health`, `layerflow.dev`, or TLS? Go to
[04](04-reverse-proxy-and-tls.md). On this box a 502 from Caddy almost always
means the upstream container is restarting, not that TLS or DNS is wrong — but this
script distinguishes them for you, which is why it is step one.

### 2. Are the containers up?

```bash
ssh lf-vps 'docker ps --filter name=^lf- --format "{{.Names}}  {{.Status}}"'
```

Narrow to yours — the box is shared and you do not want to be distracted by
another tenant's app.

| What you see | What it means |
|---|---|
| All four `Up` | Containers exist. The problem is *inside* one. Go to step 4 |
| One `Exited` / `Restarting` | Go to step 5 |
| One `Up (unhealthy)` on `lf-api` | `/health` is failing → **Neon or Redis**. Go to step 4 |
| Missing entirely | A deploy went wrong. `docs/DEPLOYMENT.md` |

### 3. Resource usage — scoped to your containers only

```bash
ssh lf-vps 'docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}" $(docker ps -q --filter name=^lf-)'
```

Read it against the per-container limits from `infra/compose.vps.yml` (`lf-web`
768 MB, `lf-api` 512 MB, `lf-worker` 384 MB, `lf-redis` 384 MB). **Remember:**
host CPU and memory are shared, so a high host number is not evidence about you.
Per-container numbers are. `MemUsage` pinned at exactly `mem_limit` with restarts
in the log means the kernel OOM-killed it — see
[01](01-linux-and-processes.md).

### 4. Logs, per container, newest first

```bash
ssh lf-vps 'docker logs --tail 100 lf-api 2>&1 | grep -iE "error|fatal"'
ssh lf-vps 'docker logs --tail 50 lf-worker 2>&1'   # the one that can be Up and useless
ssh lf-vps 'docker logs --tail 50 lf-web 2>&1'
ssh lf-vps 'docker logs --tail 30 lf-redis 2>&1'
```

Always prefix `lf-`. Start with the worker: `check-vps.sh` only greps the last 200
lines for `error|fatal|ECONNREFUSED`, so if it says *"worker logging cleanly"* but
jobs are not completing, read them yourself:

```bash
ssh lf-vps 'docker logs --tail 500 lf-worker 2>&1 | grep -E "job (completed|failed)" | tail -20'
```

No `job completed` lines **and** no `job failed` lines means **the consumer is not
processing anything** — the exact state every other signal here reports as healthy.
A recurring cause, since `depends_on: redis: condition: service_healthy` is set:
if the worker started before Redis was truly ready you get `ECONNREFUSED` in the
logs and a container that stays up and does nothing.

### 5. The containers' own upstreams, from inside the box

```bash
ssh lf-vps 'curl -fsS --max-time 10 http://127.0.0.1:3100/health'
ssh lf-vps 'curl -fsS --max-time 10 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3200/'
ssh lf-vps 'docker exec lf-redis redis-cli ping'
```

`/health` on `:3100` returns `checks.db` and `checks.redis` booleans — that tells
you *which* dependency, which the API's own logs may not have made obvious. And
try the worker's unprobed endpoint from inside the container network:

```bash
ssh lf-vps 'docker exec lf-worker node -e "fetch(\"http://127.0.0.1:9091/health\").then(r=>r.text()).then(console.log)"'
```

`queueDepth: -1` means the queue could not be queried. A large, growing
`queueDepth` with no completions is a wedged worker.

### 6. Correlate one request

If the symptom is "one user got a 500", get the ID and pull every line:

```bash
curl -i -H 'x-request-id: lf-debug-001' https://layerflow.dev/api/chat
ssh lf-vps 'docker logs lf-api 2>&1 | grep lf-debug-001'
```

The response's `x-request-id` header is the one to grep for if you did not set
your own.

### 7. Does the product actually work?

```bash
cd apps/api && npx tsx scripts/smoke-product.ts
```

Reaches into real code paths: signup, chat, jobs, blueprints, tenant isolation. If
it passes but a user reports a problem, the bug is in a path this script does not
cover. For endpoint-only verification (faster, shallower), use
`npx tsx scripts/verify-prod.ts`.

---

## A summary to remember

| | |
|---|---|
| **Monitoring vs observability** | Monitoring = the questions you anticipated. Observability = reconstructing unforeseen ones. Structured logs + an ID give you the second |
| **Three pillars** | Logs = *what*. Metrics = *how bad*. Traces = *why slow* |
| **The whole logger is 10 lines** | Pino, `LOG_LEVEL ?? "info"`, 4 redact paths, `pino-pretty` in dev only, stdout not a file |
| **Data first, message second** | `logger.info({ requestId, status, durationMs }, "request")` — never interpolate a variable into the message |
| **Request ID is the join key** | `request-id.ts`: adopts inbound `x-request-id` or mints a UUID, stores it on the context, echoes it, logs one line per request |
| **`/health/live` is the liveness probe** | **Nothing automated uses it.** Only the sign-in page |
| **`/health` and `/health/ready` check deps** | Neon 8 s, Redis 2 s — chosen because the Neon pooler is slow to wake |
| **A liveness probe must never check a dependency** | Otherwise one slow DB restarts every instance at once |
| **The Docker HEALTHCHECK probes `/health`** | So a Neon blip marks `lf-api` unhealthy. The Dockerfile comment only warns about the worker, not this |
| **The worker's healthcheck is disabled** | Because the image probes `:8787`, which the worker never listens on |
| **The worker publishes `/health` on `:9091`** | Reports Redis + `queueDepth`. **No port published, no probe, no script calls it.** Best unused signal in the repo |
| **`Up` proves nothing** | A BullMQ consumer can be alive, unprobed, and processing zero jobs |
| **3 distinct things people conflate** | ① Docker `HEALTHCHECK` (status only) ② app `/health` (deps) ③ *is the worker consuming* (nothing checks) |
| **`/api/lf-health` is a product endpoint** | Returns 200 when auth works even if the API host is down. Never wire an uptime check to it |
| **Never alert on CPU or memory** | 2 shared vCPUs, shared with nine other apps. Scope to `lf-*` containers or the numbers are noise |
| **Never alert on "a log line contains error"** | 139 log call sites across levels. Alert on outcomes, not on text |
| **`budget-alerts` is not alerting** | A product feature: emails customers about *their* spend, every 15 min |
| **Sentry is thorough and dormant** | 10% sampling in prod, `sendDefaultPii: false`, scrubbed `beforeSend`. **`SENTRY_DSN` is commented out in `.env.example`; no evidence it is set on the box** |
| **Sentry redaction is 3 layers** | Header names, field-name regex at any depth (capped at 6), value-shape regex (`sk-`, `lf_live_`, `Bearer …`). Tested in `sentry.test.ts` |
| **Pino's redact list is thinner** | 4 paths. A `token` field in a `logger.*` call is not caught. No deny-list covers stdout |
| **No metrics anywhere** | No `prom-client`, no OpenTelemetry. But `status` + `durationMs` are already logged — log-based metrics would need no code change |
| **What to measure for THIS app** | Budget spend vs cap, job failure rate, **queue depth**, provider latency histogram, tokens per model |
| **The runbook** | `check-vps.sh` → `docker ps --filter name=^lf-` → `docker stats` on `lf-*` → per-container `docker logs` (worker first) → loopback `curl` → grep your `x-request-id` → `smoke-product.ts` |
| **The actual observability story** | Structured logs with a join key, health endpoints, and two scripts a human runs. **No dashboard, no uptime monitor, no alerting** |

---

**Next:** back to [README.md](README.md) — the chapter index, the shared box, and
the four environment truths.

## Related

[README.md](README.md) · [01-linux-and-processes.md](01-linux-and-processes.md) ·
[02-docker.md](02-docker.md) · [03-docker-compose.md](03-docker-compose.md) ·
[04-reverse-proxy-and-tls.md](04-reverse-proxy-and-tls.md) ·
[05-ci-cd.md](05-ci-cd.md) · [07-go.md](07-go.md) ·
[../03-backend/README.md](../03-backend/README.md) ·
[../03-backend/07-security.md](../03-backend/07-security.md) ·
[../../STATUS.md](../../STATUS.md) · [../../SECURITY.md](../../SECURITY.md) ·
[../../../infra/README.md](../../../infra/README.md)
