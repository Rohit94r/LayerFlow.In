# 03 — Rendering and data

**Read this when:** you need to know where a piece of data should be fetched,
why a page is re-rendering, or how the app streams tokens from a model to the
screen.

---

## Three ways data reaches a page

| Path | Where it runs | Who calls it | Cost to the browser | Use when |
|---|---|---|---|---|
| **Server component fetch** | Next's Node process | The page function | None — the data is baked into the HTML | The data is needed for first paint and is the same for everyone at that moment |
| **Client-side fetch** | The browser | An effect, in a client island | One HTTP request after hydration | The data is per-user and interactive, or depends on client state |
| **Server Action** | Next's Node process | A `<form>` or an imported function | A POST | Mutations from a form, ideally with progressive enhancement |

### Server Actions: the honest answer for this repo

**There are no Server Actions in `apps/web`.** Grep for `"use server"` across
`app/`, `components/`, and `lib/` returns nothing. Every mutation is a client
component calling the API through `apiFetch`.

```tsx
// apps/web/app/(dashboard)/settings/settings-client.tsx
async function saveProfile() {
  if (!name.trim()) return;
  setSaving(true);
  setSaveError(null);
  setSaved(null);
  try {
    await apiFetch(
      "/api/profiles/me",
      { method: "PATCH", body: { displayName: name.trim() } },
      profileResponseSchema,
    );
    setSaved("Profile saved");
    window.setTimeout(() => setSaved(null), 1800);
  } catch {
    setSaveError("Could not save your profile. Try again.");
  } finally {
    setSaving(false);
  }
}
```

**Why that is a defensible choice here, not just an omission.** Server Actions
would need their own error shape, their own validation path, and their own
client-side wiring for pending states. This repo already has all three — a
typed error class, Zod schemas, and a loading boolean per component. Adding a
second mutation mechanism for the sake of it would double the surface for the
same behaviour.

What you give up: **progressive enhancement**. A Server Action in a `<form
action={…}>` works without JavaScript. `apiFetch` in an `onClick` does not. If
you ever add a form that must work before hydration, Server Actions are the
tool — and [05](05-forms-and-validation.md) covers the trade-off.

---

## Fetching in a server component

The page function is `async`. You `await` your service directly — there is no
`getServerSideProps`, no request object to thread.

```tsx
// apps/web/app/(dashboard)/workspace/page.tsx
export default async function WorkspacePage() {
  const [projects, timeline, learnings, domains] = await Promise.all([
    workspaceService.listProjects(),
    workspaceService.listTimeline(),
    workspaceService.listLearnings(),
    workspaceService.listDomains(),
  ]);

  return (
    <Suspense fallback={<Skeleton className="h-64 w-full rounded-2xl" />}>
      <WorkspaceClient projects={projects} timeline={timeline} learnings={learnings} domains={domains} />
    </Suspense>
  );
}
```

`Promise.all` matters here. Four sequential awaits would be four round trips to
the database; four parallel ones are one round trip's latency. The dashboard
home page does the same, and handles partial failure:

```tsx
// apps/web/app/(dashboard)/home/page.tsx (excerpt)
async function listRecentRuns(limit = 5): Promise<Run[] | null> {
  try {
    const headers = await getServerCookieHeader();
    const res = await apiFetch("/api/runs",
      { query: { limit }, ...(headers.Cookie ? { headers } : {}) },
      listRunsResponseSchema);
    return res.runs;
  } catch {
    return null;
  }
}
```

`null` rather than a throw: one failed panel must not take down the whole
dashboard. A dashboard where the "recent runs" strip is missing is useful; one
that 500s is not.

### The cookie problem, and the solution

A server component fetching on behalf of a logged-in user must forward the
session cookie. That is what `getServerCookieHeader` is for — see
[02](02-nextjs-app-router.md) for the full source. The service layer wraps it:

```ts
// apps/web/lib/services/workspace.ts
/** Fetches with the session cookie forwarded when running in RSC. */
async function authedFetch<T>(path: string, schema?: z.ZodType<T>): Promise<T> {
  const headers = await getServerCookieHeader();
  return apiFetch<T>(path, { ...(headers.Cookie ? { headers } : {}) }, schema);
}
```

Because the server-side base URL is the web host itself, the forwarded cookie
is the same cookie the browser sent — no second credential, no token exchange.

---

## Fetching from the browser

A client component cannot read `cookies()`. It has to let the browser attach
the cookie, which `apiFetch` does with `credentials: "include"`:

```ts
// apps/web/lib/api/client.ts
const res = await fetch(buildUrl(path, query), {
  method,
  headers,
  body: body !== undefined ? JSON.stringify(body) : undefined,
  credentials: "include",
  signal,
});
```

Same-origin, so this is a normal cookie request with no CORS handshake and no
preflight. (A `Content-Type: application/json` header *would* trigger a
preflight if the origin were different — another reason the single-origin design
is not just about cookies.)

The mount-time fetch pattern, from `chat-client.tsx`:

```tsx
const refreshSessions = useCallback(async () => {
  try {
    const res = await chatService.list({ limit: 50 });
    setSessions(res.sessions);
  } catch {
    /* keep the stale list */
  }
}, []);

useEffect(() => {
  let ignore = false;
  void (async () => {
    try {
      const res = await chatService.list({ limit: 50 });
      if (!ignore) setSessions(res.sessions);
    } catch {
      /* keep stale list */
    }
    // ...
  })();
  return () => { ignore = true; };
}, []);
```

Note the deliberate difference between the two: `refreshSessions` is a
re-usable callback with no guard (the caller decides when it is safe), and the
mount effect has the `ignore` guard (because the component can unmount
mid-flight). The distinction is not ceremony — a refresh triggered by a user
action should always apply; a mount effect must not apply after unmount.

---

## Caching in this Next version

**This is the part most blog posts get wrong, so read it carefully.**

Historically, `fetch` inside a Server Component was cached by default. From
**Next 15 onwards, `fetch` is not cached by default**, and GET Route Handlers
are not cached by default either. Caching is now something you opt into.

The installed version here is Next 16.4.0 (`^16.2.10` declared). What that
means in practice for this codebase:

| Mechanism | Used here? | Where |
|---|---|---|
| `export const revalidate = 3600` | Yes | 4 files: three blog pages + `sitemap.ts` |
| `export const dynamic = "force-dynamic"` | Yes | 11 files: the dashboard layout, sign-in page, and all 7 route handlers |
| `fetch(url, { cache: … })` | **No** | Zero occurrences in `app/` |
| `fetch(url, { next: { revalidate } })` | **No** | Zero occurrences |
| `"use cache"` | **No** | Zero occurrences |
| `cacheTag` / `cacheLife` | **No** | Zero occurrences |
| `unstable_cache` | **No** | Zero occurrences |
| `cacheComponents` in `next.config` | **No** | Not in the config |

The absence is the finding. **This app does not use Next's fetch cache at all.**
Every page is either explicitly dynamic (`force-dynamic`, behind auth) or
explicitly ISR (`revalidate = 3600`, for public marketing content whose
underlying data is TypeScript modules in the repo). There is no third category
where the default matters, because nothing is left to a default.

Why it is like this, and it is a real reason:

1. **Every dashboard page depends on a session cookie.** Caching any of them
   would serve one user's data to another. `force-dynamic` is not a
   performance pessimism; it is a correctness requirement.
2. **The dashboard fetches through `apiFetch`, not through Next's patched
   `fetch`.** `apiFetch` sends `credentials: "include"` and a
   `Content-Type` header, and it is called from inside route handlers and
   services as often as from pages. Next's data cache is designed around the
   patched `fetch`; a plain call from a service module is just an HTTP request
   that this app makes to itself.
3. **The blog's data is in the repo.** It changes when the repo changes, which
   is when `next build` runs. The `revalidate = 3600` there is not about the
   database — it is about scheduled posts, which is explained in the file.

### The `fetch` options, for when you do need them

| Option | Effect |
|---|---|
| `cache: "no-store"` | Never read from or write to the cache. Always fresh |
| `cache: "force-cache"` | Always use the cache; fetch only if absent |
| `next: { revalidate: 3600 }` | ISR: serve stale, revalidate in the background |
| `next: { tags: ["jobs"] }` | Tag the entry so you can invalidate it by tag |

Two real examples from the codebase — both **not** using Next's fetch cache, but
showing the intent:

```ts
// apps/web/lib/api/config.ts — a health probe that must never be stale
export async function pingApi(timeoutMs = 8_000): Promise<ApiHealthResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("/api/lf-health", {
      method: "GET",
      signal: controller.signal,
      cache: "no-store",
    });
    // ...
  } finally {
    clearTimeout(timer);
  }
}
```

```ts
// apps/web/app/api/lf-health/route.ts — same intent, one layer down
const res = await fetch(`${base}/health/live`, {
  method: "GET",
  signal: controller.signal,
  cache: "no-store",
});
```

Both say "this answer is worthless if it is old". That is `cache: "no-store"` on
a route handler, which is the correct place to express it when you are already
`force-dynamic`.

---

## Suspense and `loading.tsx`

### `loading.tsx` — the automatic boundary

`loading.tsx` wraps a segment in Suspense automatically. Next streams the
fallback immediately and the real content when it resolves.

```tsx
// apps/web/app/(dashboard)/loading.tsx
import { Skeleton } from "@/components/ui/skeleton";

export default function DashboardLoading() {
  return (
    <div className="space-y-8" aria-busy="true">
      <div className="space-y-2">
        <Skeleton className="h-6 w-56" />
        <Skeleton className="h-3 w-96 max-w-full" />
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 rounded-2xl" />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-40 rounded-2xl" />
        ))}
      </div>
    </div>
  );
}
```

`aria-busy="true"` is a small accessibility detail that belongs in every
loading state — it tells assistive technology the region is still settling.
The skeletons mirror the shape of the real content, which is the whole point of
a skeleton over a spinner: the layout does not jump when the data arrives.

**Caveat worth knowing:** because `(dashboard)/layout.tsx` is
`force-dynamic`, the initial HTML *is* the skeleton and the dashboard content
streams in afterwards. You can see this in the payload dump: the dev build's
flight data arrives as incremental `self.__next_f.push` script chunks rather
than one complete document.

### Explicit `<Suspense>`

For finer control — wrap only the slow part, so the fast part paints now:

```tsx
// apps/web/app/(dashboard)/workspace/page.tsx
return (
  <Suspense fallback={<Skeleton className="h-64 w-full rounded-2xl" />}>
    <WorkspaceClient projects={projects} timeline={timeline} learnings={learnings} domains={domains} />
  </Suspense>
);
```

```tsx
// apps/web/app/(marketing)/blog/page.tsx
<Suspense fallback={<div className="mb-8 h-20 animate-pulse rounded-xl bg-surface-2" />}>
  <BlogFilters categories={categories} tags={tags} />
</Suspense>
```

And on the sign-in page, for a different reason — `useSearchParams` opts a
component into client-side rendering, and the page must be wrapped or Next
refuses to prerender it:

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
<Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-bg">
  <p className="text-sm text-muted">Loading…</p>
</div>}>
  <SignInForm />
</Suspense>
```

`SignInForm` calls `useSearchParams()` to read the `?next=` parameter. That hook
requires a Suspense boundary during prerendering. The boundary is not
decoration — it is a requirement, and its absence is a build error.

---

## Error boundaries: `error.tsx` vs `not-found.tsx`

These catch different things and are not interchangeable.

| File | Catches | Receives | Client component? |
|---|---|---|---|
| `error.tsx` | An **error thrown during render or in an effect** in that segment | `{ error, reset }` | **Must be** |
| `not-found.tsx` | `notFound()` called in a segment, or a URL with no match | Nothing | No |

```tsx
// apps/web/app/(dashboard)/error.tsx
"use client";

import { ErrorState } from "@/components/ui/error-state";

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="py-16">
      <ErrorState
        title="This view hit an error"
        description={error.message || "Something went wrong while loading this page. Try again."}
        onRetry={reset}
      />
    </div>
  );
}
```

`"use client"` is **mandatory** — the `reset` callback can only be passed to a
client component. This is the single exception to "add the directive to the
smallest component": a client boundary is structurally required.

`reset()` re-renders the segment without a full page reload. That is why the
error boundary sits at the `(dashboard)` level: one file covers 23 pages, and
`reset` re-runs the page's data fetch rather than reloading the whole app.

`digest` in the error type is Next's server-side identifier, which correlates a
user-reported crash with a server log entry. It is deliberately not shown to
the user — `error.message` is.

`not-found.tsx`:

```tsx
// apps/web/app/not-found.tsx
export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-bg px-4">
      <div className="text-center">
        <p className="text-[96px] font-bold leading-none text-brand">404</p>
        <h1 className="mt-6 text-xl font-semibold text-ink">Page not found</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          The page you were looking for doesn&apos;t exist or has been moved.
        </p>
        <Link href="/" className="mt-8 inline-flex items-center gap-2 rounded-xl bg-brand px-5 py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-90">
          Go home
        </Link>
      </div>
    </div>
  );
}
```

There is exactly one, at the root, so it catches unmatched URLs anywhere. Pages
call it explicitly:

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
const post = getPublishedPostBySlug(slug);
if (!post) notFound();
```

`notFound()` throws a control-flow signal, not an error. If you caught it in
`error.tsx` you would render "Something went wrong" for a perfectly ordinary
missing page.

**Distinguishing 404 from 500 in the browser matters** for SEO and for user
comfort. A 404 says "this never existed"; an error page that says "try again"
should only be shown for something that might succeed next time.

---

## `error.tsx` versus a component-level `ErrorState`

For *expected* failures — a fetch that failed while the app is running, where a
full-page error boundary is far too blunt — the repo uses a component:

```tsx
// apps/web/components/ui/error-state.tsx
"use client";

/** Error state — shown when a data fetch fails. */
export function ErrorState({
  title = "Something went wrong",
  description,
  onRetry,
}: {
  title?: string;
  description?: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div role="alert" className={cn(
      "flex flex-col items-center justify-center rounded-2xl border border-crimson/20 bg-crimson/[0.04] px-6 py-16 text-center",
      className,
    )}>
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-crimson/20 bg-crimson/[0.08] text-crimson">
        <AlertTriangle className="h-5 w-5" />
      </div>
      <h3 className="mt-4 text-sm font-semibold text-ink">{title}</h3>
      {description ? <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">{description}</p> : null}
      {onRetry ? (
        <Button variant="outline" size="sm" className="mt-5" onClick={onRetry}>Try again</Button>
      ) : null}
    </div>
  );
}
```

`role="alert"` makes a screen reader announce it the moment it appears.
`ErrorState` is a *view*; `error.tsx` is a *mechanism*. They compose:

| Situation | Use |
|---|---|
| The page component threw during render | `error.tsx` |
| A panel's fetch failed after the page rendered | `<ErrorState>` |
| A list has no items | `<EmptyState>` |
| A page is loading | `loading.tsx` or `<Skeleton>` |

Those four states — loading, empty, error, loaded — are the complete set for
any data view. The repo has a component for each, and they share the same
visual vocabulary (same radius, same border, same icon slot), which is why the
app looks coherent.

---

## Streaming: SSE, not polling, when the server is talking

The chat stream is the one place where the server pushes.

```ts
// apps/web/lib/services/chat.ts
export async function streamChatMessage(input: {
  sessionId: string;
  content: string;
  model?: string;
  autoSwitch?: boolean;
  signal?: AbortSignal;
  onEvent: (event: ChatEvent) => void;
}): Promise<void> {
  const { sessionId, content, model, autoSwitch, signal, onEvent } = input;

  const res = await fetch(`${getApiBaseUrl()}/api/chat/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ content, model, autoSwitch }),
    credentials: "include",
    signal,
  });

  if (!res.ok) {
    // parse the JSON error body into an ApiClientError
  }
  if (!res.body) throw new ApiClientError(0, "no_stream", "No response stream from the server");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const chunk = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return;
        try {
          onEvent(JSON.parse(data) as ChatEvent);
        } catch { /* ignore malformed frame */ }
      }
    }
  }
}
```

The `buffer` accumulation is not defensive padding — **SSE frames can be split
across TCP reads.** A network boundary can land in the middle of `\n\n`. If
you parsed per-chunk you would intermittently throw on half a JSON object.
Buffer until the separator, then drain. `[DONE]` is the terminator.

The consumer side is a state machine over discriminated events:

```tsx
// apps/web/components/features/chat/chat-client.tsx (excerpt)
const onEvent = (event: ChatEvent) => {
  switch (event.type) {
    case "start": /* fill in model, provider, keyHint */ break;
    case "delta": applyDelta(event.text); break;
    case "switched": switchedFrom = { fromModel, toModel, reason }; break;
    case "done": {
      const done = toUi(event.message);
      setLastReply({ userText: text, text: event.message.content });
      setMessages((prev) => [...prev.filter((m) => m.id !== placeholderId), { ...done, switchedFrom }]);
      setStream(null);
      void refreshSessions();
      break;
    }
    case "error": /* … */ break;
  }
};
```

Switching on `event.type` narrows `event` automatically — the discriminated-union
technique from [Chapter 1.3](../01-typescript/03-narrowing-and-guards.md). A
new event type added in `packages/contracts` makes this `switch` stop
typechecking until it is handled. That is the property worth paying for.

The optimistic placeholder is the second trick: insert an empty assistant
message with a client-generated id, stream into it, then on `done` replace it
with the server's record.

```tsx
const placeholderId = `local-ai-${Date.now()}`;
setMessages((prev) => [...prev.filter((m) => m.id !== placeholderId), uiUser, uiPlaceholder]);
```

Because the key is stable across the whole lifecycle, React reuses that DOM
node — the user never sees the bubble appear, fill, and swap.

---

## Polling, and why it is right for jobs

Jobs run in a BullMQ worker for minutes. The browser has to learn when they
finish. This repo polls:

```tsx
// apps/web/components/features/jobs/blackboard-panel.tsx
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

/**
 * True while a job is still doing something worth polling for.
 *
 * `blocked` is deliberately NOT active. It means the job is stopped waiting on
 * a person, and it may stay that way for an hour — polling every four seconds
 * for an hour is pure battery and bandwidth for a state that only changes when
 * somebody clicks a button. The approval panel handles its own refresh.
 *
 * Treating `blocked` as active was a bug: a job waiting on a human could
 * never stop its own timer.
 */
export function isActive(state: string | undefined): boolean {
  return !!state && !TERMINAL_STATES.has(state) && state !== "blocked";
}
```

```tsx
useEffect(() => {
  if (!isStillActive(latest.current, fallbackActive)) return;

  const id = setInterval(() => {
    // Re-check through the ref: a stale closure would keep the timer alive
    // after the job reached a terminal state.
    if (!isStillActive(latest.current, fallbackActive)) {
      clearInterval(id);
      return;
    }
    load();
  }, intervalMs);

  return () => clearInterval(id);
}, [isStillActive, fallbackActive, intervalMs, load]);
```

**Why polling and not SSE here**, when the app already streams chat over SSE:

| | Polling (jobs) | SSE (chat) |
|---|---|---|
| Who produces the data | A **worker** in a separate process, writing to Redis and Postgres | The HTTP request's own response |
| The client holds a connection open | Would need one per job view, for minutes, through a proxy | One, tied to a request the user initiated |
| Durability | The work survives a page reload; state lives in the database | The stream dies with the connection |
| Viewer count | Many tabs, many people, often zero — a job runs unattended | Exactly one viewer, actively watching |
| Failure mode | A missed poll is harmless; the next one catches up | A dropped stream loses the answer entirely |
| Latency that matters | Seconds-to-minutes (a human approves when they approve) | Sub-second (tokens should appear as they are generated) |

A job's natural cadence is "someone goes and clicks approve". Polling every
four seconds for an hour to notice that is waste. And the hook is written to
stop the moment the job goes quiet — including the `blocked` case, which was
literally a bug once.

**The same principle drives the interval choices elsewhere:**

```tsx
// apps/web/components/features/terminal/terminal-repl.tsx — a live timer, 5 Hz
useEffect(() => {
  if (!running) return;
  const tick = () => setElapsed((performance.now() - startedAt) / 1000);
  tick();
  const iv = setInterval(tick, 200);
  return () => clearInterval(iv);
}, [running, startedAt]);
```

```tsx
// apps/web/components/layout/topbar.tsx — a notification count, 30 s
void poll();
const interval = setInterval(() => void poll(), 30_000);
return () => clearInterval(interval);
```

```tsx
// apps/web/components/features/terminal/remote-control-panel.tsx — a live command log, 3 s
const t = setInterval(() => void load(), 3000);
```

And one that gives up explicitly rather than polling forever:

```tsx
// apps/web/components/features/chat/rescue-dialog.tsx
const POLL_INTERVAL_MS = 2_500;
const POLL_TIMEOUT_MS = 150_000;

const deadline = Date.now() + POLL_TIMEOUT_MS;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  if (cancelledRef.current) return;
  const dto = await rescueService.getRescueReport(created.id);
  if (!dto) continue;
  if (dto.status === "completed") { setReport(dto); setPhase("report"); return; }
  if (dto.status === "failed") { setError(dto.errorMessage ?? "…"); setPhase("paste"); return; }
}
setError("This rescue is taking longer than expected. Please try again.");
```

Two and a half minutes, then a user-facing failure. A poll loop with no
deadline is a small denial-of-service against your own API.

---

## The API client

`apps/web/lib/api/client.ts` is the single door every browser→API call goes
through. Four things to understand about it.

### 1. Errors are a typed class, not a string

```ts
export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: ApiError | null;

  constructor(status: number, code: string, message: string, body: ApiError | null = null) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.body = body;
  }

  get isUnauthorized(): boolean {
    return this.status === 401 || this.code === "unauthorized";
  }

  get isBudgetExceeded(): boolean {
    return this.status === 402 || this.code === "budget_exceeded";
  }
}
```

Each getter checks **both** the HTTP status and the error code. That is
deliberate: a proxy can rewrite the status, and an API can return a
domain-specific code with a generic status. Either signal is enough.

`isBudgetExceeded` is the product's whole reason for existing. **402 Payment
Required** is a legitimate HTTP status precisely for this: the request was
valid, you are authenticated, and there is a hard ceiling in front of you. The
frontend can then say something specific rather than "request failed".

The `body` carries the parsed error, and the shape is a Zod schema shared with
the server:

```ts
// packages/contracts/src/common.ts
/** Standard JSON error shape returned by the API for every error. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
```

### 2. Responses are validated against that same schema

```ts
const json: unknown = await res.json();
if (schema) {
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiClientError(500, "invalid_response",
      `Unexpected API response shape for ${path}`);
  }
  return parsed.data;
}
return json as T;
```

`json as T` at the bottom is a lie the type system believes. Passing a schema
makes it a checked claim instead. Every service in `lib/services/` passes one:

```ts
// apps/web/lib/services/chat.ts
list: async (opts: { q?: string; limit?: number; offset?: number } = {}) =>
  apiFetch<ListChatSessionsResponse>(
    "/api/chat",
    { query: { q: opts.q, limit: opts.limit, offset: opts.offset } },
    listChatSessionsResponseSchema,
  ),
```

The benefit is not "catching a bug at the boundary". It is that a contract
change becomes a **runtime error with a named path** instead of `undefined` two
components later.

### 3. Error bodies are parsed leniently

```ts
async function parseError(res: Response): Promise<ApiClientError> {
  let body: ApiError | null = null;
  let message = res.statusText || `Request failed (${res.status})`;
  let code = `http_${res.status}`;
  try {
    const json: unknown = await res.json();
    const parsed = apiErrorSchema.safeParse(json);
    if (parsed.success) {
      body = parsed.data;
      message = parsed.data.error.message;
      code = parsed.data.error.code;
    }
  } catch {
    // non-JSON error body
  }
  return new ApiClientError(res.status, code, message, body);
}
```

If the error body is not the expected shape — an HTML 502 page from the proxy,
say — you still get a usable error with `http_502`, not a secondary parse
crash. Always fall back; never let error handling throw.

### 4. Query parameters are serialised in one place

```ts
function buildUrl(path: string, query?: ApiRequestOptions["query"]): string {
  const base = getApiBaseUrl();
  const url = new URL(path.startsWith("http") ? path : `${base}${path.startsWith("/") ? path : `/${path}`}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}
```

`undefined`, `null`, and `""` are **dropped, not sent**. That matters for
`searchParams.get()` on the server, and it keeps a conditional filter out of
the URL entirely when it is unset.

### How the browser reaches the app

One origin, always. `getApiBaseUrl()` returns `window.location.origin` in the
browser and the same host on the server, so the URL a client component builds
and the URL a server component builds are the same origin:

```ts
const res = await fetch(buildUrl(path, query), {
  method,
  headers: { Accept: "application/json", ...(extra as Record<string, string>) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
  credentials: "include",
  signal,
});
```

Every browser→API call in the app, in full:

| | |
|---|---|
| Base URL | `window.location.origin` |
| Credentials | `include` |
| CORS | none — same origin |
| Cookies | first-party, `SameSite` is not a cross-site question |
| Response validation | Zod schema from `@layerflow/contracts`, optional but used everywhere |
| Errors | `ApiClientError` with `status`, `code`, `body` |

---

## Optimistic updates

There is no `useOptimistic` in this repo. Optimistic updates are done by hand,
in two places, and both are worth reading.

**Streaming chat** — the placeholder described above. Insert an empty assistant
message, fill it as deltas arrive, replace it on `done`.

**Deleting a session** — no optimistic removal at all. The mutation is awaited,
then the router navigates away and the list is refetched. That is correct here:
the item you are deleting is the thing you are currently looking at, and the
list is on a different screen after the navigation.

```tsx
// apps/web/components/features/chat/chat-client.tsx
async function deleteSession() {
  if (!sessionId) return;
  try {
    await chatService.archive(sessionId);
  } catch {
    /* ignore */
  }
  setConfirmDelete(false);
  router.push("/chat");
  void refreshSessions();
}
```

The `catch` that ignores is a deliberate choice, not an oversight: the user is
leaving the page regardless, and showing an error for a mutation whose result
they will never see is noise. The delete is also confirmed first:

```tsx
<Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this chat?">
```

**When hand-rolling is right here:** the mutations that matter are streaming
(where "optimistic" means "show a bubble immediately", and the server then
replaces it with the truth) and settings-style writes that return a fresh
record. Neither benefits from a concurrent-state library, and both need server
reconciliation anyway.

---

## A summary to remember

| Concept | The one line |
|---|---|
| Server component fetch | `async` page function, `await` the service, ships no JS |
| `Promise.all` for independent calls | Four sequential awaits are four round trips |
| Forward the cookie | `getServerCookieHeader()` — server components have no automatic cookie |
| Client fetch | `credentials: "include"`, same origin, no CORS |
| No Server Actions here | Every mutation is `apiFetch`; verified — zero `"use server"` |
| Caching in this repo | `force-dynamic` (11 files) or `revalidate = 3600` (4 files); **zero** fetch-cache options, `"use cache"`, or `unstable_cache` |
| `loading.tsx` | Automatic Suspense; mirror the real shape, set `aria-busy` |
| Explicit `<Suspense>` | Wrap only the slow part; also **required** around `useSearchParams` |
| `error.tsx` | Must be a client component; gets `{ error, reset }`; covers 23 pages at once |
| `not-found.tsx` | From `notFound()` or an unmatched URL; a soft control signal, not an error |
| Four states | loading / empty / error / loaded — one component for each |
| SSE | Buffer until `\n\n`; TCP can split a frame; switch on the discriminated union |
| Polling for jobs | The producer is a worker, viewers are passive, latency is human-scale — and stop on terminal states |
| Poll deadlines | A poll loop with no timeout is a self-inflicted DoS |
| `ApiClientError` | Typed; `isUnauthorized` / `isBudgetExceeded` check status **and** code |
| Response validation | Pass the contract schema; `json as T` is an unchecked claim |
| Lenient error parsing | A non-JSON error body must not crash your error handler |
| Query params | `undefined`/`null`/`""` are dropped, not sent |
| Optimistic updates | Hand-rolled here: a placeholder bubble and a refetch-on-failure delete |

---

**Next:** [04 — Tailwind and the design system](04-tailwind-and-design-system.md) →
