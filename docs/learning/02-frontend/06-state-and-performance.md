# 06 — State and performance

**Read this when:** you are deciding *where a piece of state should live*, or
you have reached for `useMemo` and are not sure whether it helped.

---

## The state taxonomy

Four kinds of state, four different homes. Most React codebases go wrong by
treating them as one kind.

| Kind | What it is | Where it belongs | Real example in this repo |
|---|---|---|---|
| **Server state** | Anything the API knows and you do not | The server. Fetch per render, or per mount | `jobs/page.tsx` does `await jobsService.list({ limit: 50 })` in a Server Component |
| **URL state** | Which view you are looking at; shareable and bookmarkable | The query string | `SignInForm` reads `?next=` so the post-login destination survives a shared link |
| **Client state** | Things only this browser knows | `useState` in the component that owns it | `mode`, `loading`, `error`, `apiUp` in `SignInForm` |
| **Form state** | What the user is typing | The component that renders the form | `email`, `password` in `SignInForm`; `title`, `body` in `AddMemoryForm` |

Form state is a special case of client state, listed separately because it has
its own rules (see [05](05-forms-and-validation.md)). Server and URL state are
the two that people get wrong.

### Server state should live on the server

**Verified: there is no global store in this repo.** No Redux, no Zustand, no
Jotai, no MobX. Grep over `apps/web/package.json`, `lib/`, and `components/`
finds nothing, and there is exactly one `createContext` call in the whole web
app — `AuthProvider`, which holds the signed-in user.

The reason is not asceticism. **Server state is a cache you would have to
invalidate**, and this app has no cache layer to invalidate it with. If a
store held the job list, then: a job started by the CLI would be stale; a budget
updated by the worker would be stale; a second tab would disagree with the
first. You would need subscriptions, revalidation, or a `router.refresh()`
after every mutation — and you would be rebuilding, badly, the thing Next and
the database already do for you.

So server state is read one of two ways:

**In a Server Component**, per request, with no client cache at all:

```tsx
// apps/web/app/(dashboard)/jobs/page.tsx
export default async function JobsPage() {
  const { jobs } = await jobsService.list({ limit: 50 });
  if (jobs.length === 0) {
    return <EmptyState icon={<Layers className="h-6 w-6" />} title="No jobs yet" description="…" />;
  }
  const totalSpent = jobs.reduce((sum, j) => sum + j.spentMicro, 0);
  const active = jobs.filter((j) => j.state === "running" || j.state === "open").length;
  // …
}
```

Fresh, per-request, because `(dashboard)/layout.tsx` is `force-dynamic`.

**In a client island**, fetched on mount, held in `useState`, discarded on
unmount:

```tsx
// apps/web/components/features/chat/chat-client.tsx
const [sessions, setSessions] = useState<ChatSession[]>([]);

useEffect(() => {
  let ignore = false;
  void (async () => {
    try {
      const res = await chatService.list({ limit: 50 });
      if (!ignore) setSessions(res.sessions);
    } catch { /* keep stale list */ }
    // …
  })();
  return () => { ignore = true; };
}, []);
```

That `useState` **is** the cache, and its lifetime is the component's lifetime.
When you navigate away, it is garbage-collected. There is nothing to invalidate
because there is nothing stale — the next mount refetches.

### When a store *is* right

Honestly stated, because "no store" should be a decision, not a religion:

| Situation | Why a store wins |
|---|---|
| The same data is needed by many distant, simultaneously-mounted components | Without a store you fetch N times or thread props through N levels |
| Data must survive a route change without refetching | A layout's provider outlives its pages |
| Optimistic updates with rollback across many subscribers | Hand-rolled concurrency logic is genuinely hard |
| Offline-first with a write queue | Needs a real persistence layer, not `useState` |

None of those apply here today. The one place it *could* apply is the command
palette, which needs the nav structure — but that is static configuration from
`lib/config/navigation.ts`, not server state, so it lives in a module constant.

---

## URL as state

Anything a user might want to share, bookmark, or return to with the back button
belongs in the URL.

**In a Server Component** — `searchParams` is a Promise:

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
type PageProps = {
  searchParams: Promise<{ next?: string | string[] }>;
};

export default async function SignInPage({ searchParams }: PageProps) {
  const { next } = await searchParams;
  // …
}
```

**In a Client Component** — `useSearchParams`:

```tsx
// apps/web/components/auth/SignInForm.tsx
import { useSearchParams } from "next/navigation";

const searchParams = useSearchParams();
const next = searchParams.get("next") || "/home";
```

`?next=` is the canonical example. `AuthGuard` sends an unauthenticated visitor
to `/sign-in?next=%2Fjobs`; the form redirects them to `/jobs` afterwards.
**The destination lives in the URL, so it survives a shared link, a refresh,
and a back-button press.** If it lived in component state, refreshing would
lose it.

### The cost: `useSearchParams` requires Suspense

A component calling `useSearchParams()` opts into client-side rendering, and
Next refuses to prerender the subtree without a boundary:

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
<Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-bg">
  <p className="text-sm text-muted">Loading…</p>
</div>}>
  <SignInForm />
</Suspense>
```

Remove the `<Suspense>` and the build fails. That is a design tension worth
knowing: **URL state in a client component costs you a Suspense boundary.**

The alternative, when you only need to *write* to the URL, is the router:

```tsx
// apps/web/components/features/home/quick-search.tsx
function onSubmit(e: FormEvent) {
  e.preventDefault();
  const q = query.trim();
  if (!q || pending) return;
  setPending(true);
  router.push(`/search?q=${encodeURIComponent(q)}`);
}
```

`router.push` writes to the URL *and* triggers a navigation, so the destination
page (a Server Component) fetches its own data. No `useSearchParams` in the
submitting component, no Suspense needed there.

### Reading the path without a Server Component

```tsx
// apps/web/components/layout/sidebar-nav.tsx
import { usePathname } from "next/navigation";

export function SidebarNav({ expanded, onNavigate }: { expanded: boolean; onNavigate?: () => void }) {
  const pathname = usePathname();

  const isActive = (href: string) =>
    href === "/home" ? pathname === "/home" : pathname.startsWith(href);
```

and it marks the active link for assistive technology:

```tsx
<Link
  href={item.href}
  aria-current={active ? "page" : undefined}
  // …
>
```

`aria-current="page"` is what tells a screen reader which link you are on. The
colour change alone does not.

---

## Context vs a state library

Context is enough when: the value changes rarely, few things need it, and it is
roughly constant for a subtree's lifetime.

```tsx
// apps/web/lib/providers/auth-provider.tsx
const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { data, isPending, refetch } = useSession();

  const user = data?.user == null ? null : mapUser({
    id: data.user.id,
    name: data.user.name,
    email: data.user.email,
    image: data.user.image ?? null,
    createdAt: typeof data.user.createdAt === "string"
      ? data.user.createdAt
      : new Date(data.user.createdAt).toISOString(),
  });

  const signOut = useCallback(async () => {
    await authSignOut();
    refetch();
  }, [refetch]);

  const value = useMemo<AuthContextValue>(
    () => ({ user, isPending, isAuthenticated: Boolean(user), signOut, refetch }),
    [user, isPending, signOut, refetch],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
```

**The three things that make this correct, all of which are missing from most
Context examples:**

1. **`useMemo` on the value.** Without it, `{ user, … }` is a new object every
   render, `Object.is` says "changed", and *every* consumer re-renders on
   every provider render. This is the single most common Context bug.
2. **`useCallback` on `signOut`.** Same reason — it is in the value object.
3. **A throwing consumer hook.** Using `useAuth()` outside the provider fails
   at the point of the bug with a message that names it.

**Who consumes it:** `AuthGuard`, `Topbar`, `MobileNav`, `settings-client.tsx`.
Four components, all of which are already interactive islands, and the value
changes only when the session changes. Context is genuinely sufficient.

### The re-render problem, and the three ways out

Context has **no selector**. When the provider's value changes identity, every
consumer re-renders, however deep and however unrelated.

| Approach | When it is right |
|---|---|
| Split into two contexts — a stable one and a hot one | Two kinds of value with very different change rates |
| Pass it down as props | Two levels, and verbosity is cheaper than re-renders |
| A store with selectors | Many independent subscribers to a large, frequently-changing value |
| **Do nothing** | **Few consumers, infrequent changes — the common case** |

The trap is reaching for a store to fix a Context problem you do not have.
Before adding one, answer: *how many components read this, and how often does
it change?* "Four, and when the user signs in" needs no library.

There is a second Context-shaped thing in this repo that deliberately is *not*
Context — the theme. It uses a `window` event instead:

```tsx
// apps/web/components/ui/theme-provider.tsx
useEffect(() => {
  applyTheme(resolveInitialTheme());
  const onToggle = () => applyTheme(resolveInitialTheme());
  window.addEventListener(THEME_EVENT, onToggle);
  return () => window.removeEventListener(THEME_EVENT, onToggle);
}, []);
```

Because the state of interest is **the DOM** — `document.documentElement`'s class
list — the DOM is already the single source of truth. A Context would have been
a second copy that could disagree with the first.

---

## React transitions — every real usage in this repo

**Verified: `startTransition` appears in exactly two files. `useTransition` and
`useDeferredValue` appear nowhere.**

### Usage 1 and 2 — the marketing hero

```tsx
// apps/web/components/marketing/Hero.tsx
import { useState, useEffect, useRef, startTransition } from "react";

export default function Hero() {
  const [copiedInstall, setCopiedInstall] = useState(false);
  const [os, setOs] = useState<"mac" | "windows" | "other">("mac");
  const heroRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const ua = navigator.userAgent;
    const detected = /Windows/i.test(ua) ? "windows" : /Mac/i.test(ua) ? "mac" : "other";
    startTransition(() => {
      setOs(detected);
    });
  }, []);

  const installCommand =
    os === "windows"
      ? 'powershell -ExecutionPolicy Bypass -c "irm https://layerflow.dev/install.ps1 | iex"'
      : "curl -fsSL https://layerflow.dev/install | bash";
```

**What problem this solves.** The hero renders `curl -fsSL …` on the server and
`powershell …` on Windows. The OS is only knowable in the browser, so the
update necessarily happens after hydration. Without `startTransition` this
update is a **blocking** transition: React must finish whatever it is currently
rendering — the whole hero, with its six animated background layers — before it
can apply it.

`startTransition` marks the update as **non-urgent**. React keeps the current
UI on screen and swaps when it is ready. The install command changes from the
curl line to the PowerShell line a few milliseconds later, and nothing hitches.

### Usage 3 and 4 — switching chat sessions

```tsx
// apps/web/components/features/chat/chat-client.tsx
import { startTransition, useCallback, useEffect, useRef, useState } from "react";

// Load the active session whenever the route id changes.
useEffect(() => {
  if (!sessionId) {
    startTransition(() => {
      setActive(null);
      setMessages([]);
      setLoading(false);
    });
    return;
  }
  let cancelled = false;
  startTransition(() => {
    setLoading(true);
  });
  chatService
    .get(sessionId)
    .then((res) => {
      if (cancelled) return;
      setActive(res.session);
      setMessages(res.messages.map(toUi));
      // …
    })
    .catch(() => {
      if (!cancelled) router.push("/chat");
    })
    .finally(() => {
      if (!cancelled) setLoading(false);
    });
  return () => {
    cancelled = true;
  };
}, [sessionId, router]);
```

**What problem this solves.** `setMessages(res.messages.map(toUi))` replaces
the entire message list — potentially hundreds of `MessageBubble`s. Without a
transition, React blocks on that: the input stops responding until the new thread
is rendered. With `startTransition`, the previous thread stays interactive while
the new one is prepared.

The `setLoading(true)` is inside a transition too, which reads backwards — you
*want* a spinner to appear immediately. The reason it is safe: `setLoading` is
cheap and affects a small subtree, so React applies it without meaningful delay
regardless of its transition flag. Marking it costs nothing and keeps the
intent uniform.

Note the pairing: `startTransition` for the *big* update, plain `setState` for
the *small* one. That is the rule —

> Wrap the expensive update. Leave the cheap ones alone.

### When to reach for a transition

| Situation | Yes? |
|---|---|
| A filter or tab switch that re-renders a large list | Yes |
| A state change that only affects one small element | No — it adds work |
| Anything in the middle of a streaming render | No — you are already in a render |
| As a substitute for memoisation | **No.** It hides jank; it does not remove the work |

### `useDeferredValue` — the other half, not used here

`useDeferredValue(value)` keeps the old value on screen while the new one is
computing. It is for a *derived render*, where you cannot wrap the state update
because the input is uncontrolled or the value comes from outside.

This repo needs that shape in one place — the search box — and solves it with a
hand-rolled debounce instead:

```tsx
// apps/web/app/(dashboard)/search/page.tsx
export default function SearchPage() {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [results, setResults] = useState<SearchResults>(EMPTY);
  // …
  const busy = debounced.trim() !== query.trim();

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), 180);
    return () => window.clearTimeout(t);
  }, [query]);

  useEffect(() => {
    let alive = true;
    searchService
      .search(debounced)
      .then((r) => {
        if (alive) {
          setError(null);
          setResults(r);
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setResults(EMPTY);
          setError(err instanceof Error ? err.message : "Search is unavailable right now.");
        }
      });
    return () => { alive = false; };
  }, [debounced, retryKey]);
```

`useDeferredValue` would have handled the *rendering* of a stale result while
the new one computed. It would **not** have prevented the network request per
keystroke — that needs a debounce regardless. This page does the debounce
(180 ms), which gives the render deferral as a side effect.

And `busy` is a nice touch: it tells the UI that what you typed and what is
displayed are currently different, so it can show that it is catching up.

The `alive` flag is the same race guard as `ignore`, named differently. It is
essential here: a user typing `l`, `a`, `ye`, `yer` fires four overlapping
searches, and without it they can resolve out of order — showing results for
`l` after results for `layer`.

---

## Re-render cost, honestly

**React re-renders a component when: it is mounted, its state changes, its
props change, or its context value's identity changes.** That is the whole list.

The cost per re-render:

| Step | Cost |
|---|---|
| Call your function | Usually microseconds. Cheap |
| Build the returned elements | Cheap, but proportional to the tree |
| Diff against the previous tree | Proportional to the tree |
| Touch the DOM | **Only for what actually differs** |

So "React re-renders the whole component" is true and usually **not** the
problem. The problem is when the *diff* is large — a thousand list rows — or
when your function body does something expensive.

**The cost is in the tree size, not in the re-render itself.** A component with
ten children re-rendering is not a problem. A list of 500 rows re-rendering on
every keystroke of a filter input is.

That reframes the whole optimisation conversation:

> Do not ask "how do I stop this component re-rendering?" Ask "is this
> component's render cheap, and is its subtree small?"

---

## `memo`, `useMemo`, `useCallback`

### The honest default

**The default answer is "rarely".** Not "never" — rarely.

`memo` is a bail-out: it skips re-rendering a component when its props are
shallowly equal. It costs a shallow comparison of every prop on every render,
and it only helps if the parent would otherwise re-render that child.

**`memo` cannot be defeated.** Verified: `React.memo` appears nowhere in
`apps/web`. Neither does `useDeferredValue` or `useTransition`.

### `useMemo` — cache a computed value

```tsx
const value = useMemo(() => expensive(a, b), [a, b]);
```

**Helps** when the computation is genuinely expensive *and* the inputs are
usually unchanged: sorting thousands of rows, parsing a large JSON payload,
computing a layout over hundreds of nodes.

**Is noise** when: the computation is a property lookup; the result is used
only inside the same component that computed it (nothing is being skipped); or
you are wrapping something that already runs in microseconds. `useMemo` has its
own dependency array, stored and compared every render. Wrapping fifty cheap
functions in fifty `useMemo`s can make a component slower.

**Verified usage in this repo:** `useMemo` appears in exactly two places —
`AuthProvider` (where it is load-bearing, see above) and
`agents/[id]/page.tsx` (where I have not read enough to assess it; treat it as
unexamined).

### `useCallback` — cache a function identity

```tsx
const fn = useCallback((x) => a + x, [a]);
```

**Helps in exactly one situation:** you pass the function to a `memo`'d child,
and the child's prop comparison needs a stable identity.

That is *the whole justification*. Without a `memo`'d child downstream, the
identity of your handler is unobservable — `onClick={fn}` re-renders the same
DOM whether `fn` is new or old.

This repo uses it in three legitimate ways:

1. **In `AuthProvider`**, because `signOut` is in a memo'd context value.
2. **In `useCopy`**, returning stable actions to the caller:

```tsx
// apps/web/lib/hooks/use-copy.ts
const reset = useCallback(() => {
  if (timer.current) clearTimeout(timer.current);
  setCopied(false);
}, []);

const copy = useCallback(async (text: string) => {
  await navigator.clipboard.writeText(text);
  setCopied(true);
  if (timer.current) clearTimeout(timer.current);
  timer.current = setTimeout(() => setCopied(false), timeoutMs);
}, [timeoutMs]);

return { copied, copy, reset };
```

Returning a *new* `copy` function on every render would make every consumer's
`useEffect([copy])` re-run. `useCallback` makes the returned object stable apart
from `copied`.

3. **In `chat-client.tsx`**, for handlers passed to memo-free children —
which is case (1)'s cousin, and honest but not strictly required:

```tsx
const refreshSessions = useCallback(async () => {
  try {
    const res = await chatService.list({ limit: 50 });
    setSessions(res.sessions);
  } catch {
    /* keep the stale list */
  }
}, []);

useEffect(() => { /* … */ }, []);   // ← mounts once, reads refreshSessions
```

This one is defensible for a different reason: it documents that the function
does not close over changing values, and it is stable enough to be called from
`onEvent` deep inside a stream handler.

### The summary

| Optimisation | Default | Use when |
|---|---|---|
| `memo` | Never | You have measured a large subtree re-rendering, and `startTransition` was not enough |
| `useMemo` | Rarely | The computation is measurably expensive and inputs rarely change |
| `useCallback` | Only for a `memo`'s child, or a value in a Context object | Not "the function is defined in render" |
| `startTransition` | When a big update makes the UI unresponsive | Which is what this repo does instead of `memo` |
| Splitting state | When one state change re-renders more than it should | Two independent booleans should not be one enum |

---

## Lists and pagination

### Rendering volume

The single biggest lever on list performance is **how many rows you render**.
This repo caps at 50 everywhere:

```tsx
// apps/web/app/(dashboard)/jobs/page.tsx
const { jobs } = await jobsService.list({ limit: 50 });
```

```tsx
// apps/web/components/features/chat/chat-client.tsx
const res = await chatService.list({ limit: 50 });
```

```tsx
// apps/web/components/features/terminal/terminal-repl.tsx
void chatService.list({ limit: 10 }).then(/* … */);
```

The services support offset-based pagination:

```ts
// apps/web/lib/services/chat.ts
list: async (opts: { q?: string; limit?: number; offset?: number } = {}) =>
  apiFetch<ListChatSessionsResponse>(
    "/api/chat",
    { query: { q: opts.q, limit: opts.limit, offset: opts.offset } },
    listChatSessionsResponseSchema,
  ),
```

and the shared query schema enforces the range on the server:

```ts
// packages/contracts/src/common.ts
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
```

`max(100)` is a hard ceiling enforced by the same schema the API validates with.
A client cannot ask for a million rows.

**Virtualisation** (rendering only what is visible) is the next step and is
**not used here** — no `react-window`, no `react-virtual`, no dependency at all.
At 50 rows, it would be premature; it becomes necessary around a thousand.

### Keys, again

Covered in [01](01-react.md), but it belongs here too because it is the most
common source of list slowness *and* of list bugs. `key={post.slug}`,
`key={r.id}`, `key={tab.id}`, `key={item.href}` — every list in this repo keys
on stable identity.

---

## Code splitting

**Verified: `next/dynamic` is not used anywhere in `apps/web`.** Nor is
`React.lazy`.

That is not an oversight; it is a consequence of the Server Component default.
**A Server Component's code does not go to the browser at all**, so splitting
it is meaningless. The 250-line blog post page ships as HTML and zero
JavaScript. `components/ui/table.tsx`, `skeleton.tsx`, `panel.tsx`,
`empty-state.tsx`, `badge.tsx`, `progress.tsx`, and `kbd.tsx` likewise — they
have no `"use client"` directive, so they are not in the client bundle either.

What *is* in the bundle is the set of client islands: `app-shell.tsx`,
`chat-client.tsx`, `terminal-repl.tsx`, `sign-in-form.tsx`, and everything under
`components/layout/`. And Next splits those per route automatically, so opening
`/blog/xyz` does not download `terminal-repl.tsx`.

**Where dynamic import *would* earn its place:** a heavy island that most
visitors never reach. `terminal-repl.tsx` is 1513 lines including a markdown
renderer, a code-block component with copy, and a slash-command processor —
none of which the other 22 dashboard pages need.

```tsx
// NOT in this repo — illustrative
import dynamic from "next/dynamic";
const TerminalRepl = dynamic(() => import("@/components/features/terminal/terminal-repl")
  .then((m) => m.TerminalRepl), { ssr: false, loading: () => <Skeleton className="h-[640px]" /> });
```

The honest assessment: the page is `/terminal`, which nobody reaches by accident.
It is lazy-loaded by the route split already. `next/dynamic` would buy a little
more and cost a loading state and a `ssr: false` (which is wrong — this
component has no server-only dependency and renders fine on the server). Leave
it alone unless a measurement says otherwise.

**One real dynamic import in the repo, and it is not about the UI:**

```ts
// apps/web/lib/api/client.ts
const { cookies } = await import("next/headers");
```

```ts
// apps/web/lib/server/hono-app.ts
const { createApp } = await import("@layerflow/api/src/app");
```

Both keep server-only code out of client bundles. `getServerCookieHeader` is
called from services that *are* imported by client components, so a static
`import { cookies } from "next/headers"` would either break the build or drag a
server module into the browser. The dynamic import is the mechanism. See
[02](02-nextjs-app-router.md).

---

## Bundle analysis

**Verified: `@next/bundle-analyzer` is not in `apps/web/package.json` and not
configured in `next.config.mjs`.** There is no `ANALYZE` script either.

That means the only honest ways to see what ships are:

1. **Run `pnpm --filter @layerflow/web build` and read the route table.** Next
   prints the First Load JS per route. That is the fastest signal: if
   `/blog/[slug]` shows a small number and `/terminal` shows a large one, the
   split is working.
2. **View source → Sources in DevTools.** Which chunks a page actually pulled.
3. **The Network tab, filtering by JS.** Same answer, with timings.

I have not run a production build for this file, so I will not quote bundle
sizes. What I *can* tell you structurally is what keeps them small:

| Technique | Where |
|---|---|
| Server Components by default | Every page that is not `"use client"` |
| `"use client"` on the smallest component | `chat/page.tsx` is 5 lines; `chat-client.tsx` is the island |
| No `"use client"` on presentational `ui/` components | `table`, `skeleton`, `empty-state`, `panel`, `badge`, `progress`, `kbd` |
| No global store library | Every dependency you add ships |
| No `cva`, no `clsx`, no `tailwind-merge` | `cn()` is 14 lines in `lib/utils.ts` |
| Icons behind one module | `components/ui/icons.tsx` re-exports named icons from `@hugeicons/*` so a tree-shaken import pulls one symbol |
| `removeConsole` in production | Smaller and quieter production bundles |

That last row deserves a note. `components/ui/icons.tsx` is a factory:

```tsx
// apps/web/components/ui/icons.tsx
import { HugeiconsIcon } from "@hugeicons/react";
import type { IconSvgElement } from "@hugeicons/react";
import * as H from "@hugeicons/core-free-icons";
import type { ComponentType, SVGProps } from "react";

export type IconProps = Partial<SVGProps<SVGSVGElement>> & {
  size?: number | string;
  strokeWidth?: number;
};

export type LucideIcon = ComponentType<IconProps>;

function createIcon(icon: IconSvgElement): LucideIcon {
  return function Icon({ size, strokeWidth, ...props }: IconProps) {
    return <HugeiconsIcon icon={icon} size={size} strokeWidth={strokeWidth} {...props} />;
  };
}

export const Menu = createIcon(H.Menu01Icon);
export const X = createIcon(H.Cancel01Icon);
// … ~90 more
```

`import * as H` plus named re-exports is what lets a bundler tree-shake: only
the icons a component actually references survive. The local type is still
called `LucideIcon`, which is a historical artefact worth knowing about so you
do not go looking for a Lucide dependency.

---

## Images

`next.config.mjs` sets:

```js
images: {
  formats: ["image/avif", "image/webp"],
},
```

and there is **no `remotePatterns` and no custom `loader`** — verified. That
means remote images are not optimised; only local ones under `public/` are.

The one place that matters uses `next/image`:

```tsx
// apps/web/components/ui/logo.tsx
import Image from "next/image";

export function Logo({ className, size = 28 }: { className?: string; size?: number }) {
  return (
    <Image
      src="/logo.png"
      alt="LayerFlow"
      width={size}
      height={size}
      className={cn("shrink-0", className)}
    />
  );
}

export function Wordmark({ className, withTagline = false }: { className?: string; withTagline?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Logo size={26} />
      {/* … */}
    </span>
  );
}
```

`width` and `height` are required, and that is the point: they let Next compute
the aspect ratio and reserve the space, so the page does not shift when the
image loads. Omitting them is the most common `next/image` mistake, and the most
common cause of a layout that jumps.

The blog post hero does **not** use it:

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
{/* eslint-disable-next-line @next/next/no-img-element */}
<img
  src={coverImageFor(post)}
  alt={`${post.title} — LayerFlow blog illustration`}
  className="h-52 w-full object-cover sm:h-72"
/>
```

That is a deliberate, flagged exception — the covers are remote URLs from
`public/images/doodles/`, and adding a `remotePatterns` entry for them was not
worth the optimisation (they are small SVGs). The suppression is honest: it says
"I know this violates the default and I have a reason."

`Logo` is also the only `next/image` usage that matters for performance, because
it is the logo — on every page, above the fold. Blog covers are below the fold
and already sized by CSS.

---

## Common performance mistakes

### 1. Effects instead of derived state

```tsx
// ✗ two renders, plus a frame with the wrong value on screen
const [total, setTotal] = useState(0);
useEffect(() => { setTotal(a + b); }, [a, b]);

// ✓ one render, always correct
const total = a + b;
```

The rule: if a value can be computed from other values during render, compute
it. If it needs `useEffect`, it is synchronising with something outside React.

This repo has one genuinely necessary derived-state effect — the theme, because
`localStorage` does not exist on the server — and it carries an explicit
suppression saying so. See [01](01-react.md).

### 2. Unstable keys

```tsx
{items.map((item, i) => <Row key={i} item={item} />)}   // ✗
{items.map((item) => <Row key={item.id} item={item} />)} // ✓
```

Both a correctness bug (input focus follows the index) and a performance one
(React cannot skip anything, because everything "changed").

### 3. Objects and arrays created in render

```tsx
// ✗ new identity every render
<Child style={{ padding: 8 }} data={{ a: 1 }} />          // if Child is memo'd

// ✓ stable identity
const style = useMemo(() => ({ padding: 8 }), []);
```

**Only matters when something downstream compares identity** — a `memo`'d
child, a `useEffect` dependency, or a Context value. If nothing compares it, the
object literal costs a few nanoseconds and nothing else.

The `AuthProvider` case is the one place it matters, and it uses `useMemo`.

### 4. Effects with the wrong dependency array

```tsx
useEffect(() => { load(); }, []);                    // mount only
useEffect(() => { load(); }, [id]);                 // when id changes
useEffect(() => { load(); });                       // EVERY render — a bug
```

That last form is almost never what anyone means. If you have written it and
cannot immediately explain why it is right, it is not right.

### 5. Effects used as event handlers

```tsx
// ✗ runs on mount, not on click
useEffect(() => { if (submitted) doThing(); }, [submitted]);

// ✓ runs on click
<button onClick={() => doThing()}>Save</button>
```

An effect reacts to *state changing*. A click is not a state change — it is an
event. If you modelled "was clicked" as state, the effect will also fire when
the component remounts with that state set.

### 6. Fetching on every render

```tsx
// ✗ an infinite loop
function Component() {
  const [data, setData] = useState(null);
  useEffect(() => { fetchData().then(setData); });   // no array
}
```

The missing dependency array. Every fetch sets state, every state change
re-runs the effect, forever.

### 7. Copying `node_modules` of a concern into state

If two components need the same server data, the fix is not a store holding a
duplicate of it. The fix is to fetch it in a Server Component and pass it down
as props, or to fetch it once at the right level. Duplicated server state is
duplicated *staleness*.

---

## A performance checklist for this codebase

1. **Is it Server Component-shaped?** Adding `"use client"` is the most
   expensive decision you make on a file.
2. **How many rows?** 50 is the ceiling in practice; 100 is the hard cap in
   the schema.
3. **Does one state change re-render more than it should?** Split the state.
4. **Is the expensive update wrapped in `startTransition`?** That is this
   repo's answer to jank, in preference to `memo`.
5. **Is there a `useMemo`/`useCallback` with no measured reason?** Delete it
   and re-measure.
6. **Are the keys stable identities?** Not indices.
7. **Did a client fetch bypass `apiFetch`?** Then you lost Zod validation,
   `credentials: "include"`, and query-parameter handling.
8. **Did you add a dependency?** Every one ships to the browser. `cn()` is
   fourteen lines because of that.

---

## A summary to remember

| Concept | The one line |
|---|---|
| Four kinds of state | Server → the server; URL → the query string; client → `useState`; form → the form's component |
| No global store | Verified. `useState` in an island is the cache; its lifetime is the component's |
| Why no store | Server state is a cache you would have to invalidate, with nothing to invalidate it with |
| When a store is right | Many distant simultaneous consumers, data that must survive navigation, real optimistic rollback, offline-first |
| URL state | `?next=` survives sharing, refresh, and back. Costs a `<Suspense>` boundary if read via `useSearchParams` |
| Open redirects | Validate the target server-side; `//` and backslash are the ones people forget |
| Context is enough | Few consumers, infrequent change. `useMemo` the value or every consumer re-renders |
| The Context bug | An unmemoised `{ user, … }` makes every consumer re-render on every provider render |
| The theme is not Context | The source of truth is the DOM; `window` events are the right channel |
| `startTransition` — Hero | OS detection should not block the hero's first paint |
| `startTransition` — chat | A 500-bubble message swap should not freeze the input |
| The rule | Wrap the expensive update; leave the cheap ones alone |
| `useDeferredValue` | Not used. The search page debounces (180 ms), which gets the render deferral free |
| Re-render cost | Proportional to the subtree, not to the render. Ask about tree size, not render count |
| `memo` | Verified unused. `startTransition` is this repo's answer |
| `useMemo` | Rarely. Measurably expensive computation, rarely-changing inputs |
| `useCallback` | Only for a `memo`'s child or a value in a Context object |
| Code splitting | `next/dynamic` unused. Server Components already ship nothing; Next splits per route |
| Bundle analysis | No analyzer installed. Read the build's route table |
| `cn()` | 14 hand-written lines instead of three dependencies — every dependency ships |
| Icons | One module of named re-exports so the bundler can tree-shake |
| `next/image` | `width`/`height` required — they reserve space and stop the layout jumping |
| Pagination | `limit` capped at 50 here, 100 in the shared schema. No virtualisation; not needed yet |
| Optimise by shrinking | Fewer rows beats more `memo` |

---

**Next:** back to the [chapter index](README.md), or
[Start here](../00-start-here.md) if you want the whole system again.
