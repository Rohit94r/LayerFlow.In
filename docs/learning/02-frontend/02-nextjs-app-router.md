# 02 — The Next.js App Router

**Read this when:** you are adding or changing a route, deciding whether a
component can be a Server Component, or trying to work out why something is
being prerendered that you expected to be dynamic.

---

## What Next.js is

React is a UI library. Next.js is a **framework** built on top of it that
decides five things for you:

1. **Routing** — which URL renders which component, and what wraps it.
2. **Rendering strategy** — when does this HTML get produced: at build time, at
   request time, in the browser, or streamed?
3. **Bundling** — splitting one large app into chunks a browser can load.
4. **Server-side data access** — reading from a database or an internal API
   without shipping credentials to the client.
5. **Hosting** — in this repo, also serving the API (see the
   [chapter README](README.md)).

The App Router is the current implementation of all five. The Pages Router is
the older one; you will occasionally meet it in blog posts, and the mental
model is close enough to be confusing in exactly the places that matter. This
file covers the App Router only, because that is all `apps/web` uses.

---

## SSR vs SSG vs CSR vs ISR

Four strategies, one decision each time Next builds a route.

| | When the HTML is produced | Where the data is read | TTFB | Freshness | Cost per request |
|---|---|---|---|---|---|
| **SSG** (static) | At build time | Build machine | Fastest — a file | Frozen until you rebuild | ~0 |
| **ISR** (incremental) | At build time, then regenerated on a schedule or on demand | Server, at regeneration | Fast — cached | Up to one `revalidate` interval stale | Occasional rebuild |
| **SSR** (dynamic) | On every request | Server, per request | Slowest | Always fresh | A render every request |
| **CSR** (client) | In the browser after JS loads | Browser | Page shell is fast; content arrives late | Always fresh | Server only serves a shell |

The trade-off is always the same: **TTFB versus freshness versus cost.**

You choose with route-segment config. Every config export in this repo:

```ts
export const revalidate = 3600;              // ISR — blog, sitemap
export const dynamic = "force-dynamic";      // SSR — everything behind auth
```

That is the whole vocabulary this app uses. Grep confirms it:

| File | Config | Meaning |
|---|---|---|
| `(marketing)/blog/page.tsx` | `revalidate = 3600` | Regenerate at most hourly |
| `(marketing)/blog/[slug]/page.tsx` | `revalidate = 3600` | Same, per post |
| `(marketing)/blog/category/[category]/page.tsx` | `revalidate = 3600` | Same, per category |
| `sitemap.ts` | `revalidate = 3600` | Same |
| `(dashboard)/layout.tsx` | `dynamic = "force-dynamic"` | Never cache — the user is different every request |
| `(auth)/sign-in/page.tsx` | `dynamic = "force-dynamic"` | Needs the request cookie |
| all 7 `route.ts` files | `dynamic = "force-dynamic"` | API responses are per-request by definition |

### Why blog posts are ISR and the dashboard is SSR

Blog posts come from TypeScript modules in `apps/web/content/blog/`. They
change when someone edits code and deploys — which is exactly when `next build`
runs anyway. But there is a second, sneakier reason, written in a comment:

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
/** Unlock scheduled posts without a full redeploy */
export const revalidate = 3600;
```

The blog has a publish schedule. A post with a future `publishedAt` 404s
(`notFound()`), and *starts existing* when its date arrives. With pure SSG it
would stay a 404 until the next deploy. With a one-hour `revalidate`, the
scheduled post appears within the hour, with no deploy. That is ISR doing
precisely the job it exists for.

The dashboard cannot be cached at all: its entire content depends on which
user's session cookie arrives. `export const dynamic = "force-dynamic"` on
`(dashboard)/layout.tsx` says so once for the whole subtree:

```tsx
// apps/web/app/(dashboard)/layout.tsx
import AppShell from "./app-shell";

/** Auth-gated workspace — skip static prerender (Better Auth hooks need a request). */
export const dynamic = "force-dynamic";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
```

Note the subtlety: the config is on the **layout**, and it applies to every
page beneath it. You get it once instead of twenty-three times.

---

## The App Router vs the Pages Router

| | Pages Router | App Router |
|---|---|---|
| Files | `pages/index.tsx`, `pages/chat/[id].tsx` | `app/page.tsx`, `app/chat/[id]/page.tsx` |
| Component default | Client | **Server**, opt in to client with `"use client"` |
| Data fetching | `getServerSideProps` / `getStaticProps` | `async` functions, called directly |
| Caching | Explicit props | `fetch` + route config + `"use cache"` |
| Layouts | `_app.tsx`, `_document.tsx` | `layout.tsx`, nested per segment |
| Loading UI | Manual state | `loading.tsx` |
| Errors | Manual | `error.tsx` |
| 404 / 500 | `pages/404.tsx` | `not-found.tsx`, `error.tsx`, `global-error.tsx` |
| API endpoints | `pages/api/*` | `app/*/route.ts` |
| Layouts re-render on navigation | Yes | **No** |

That last row is the one people miss and it matters enough to have its own
section.

---

## The file-system router

Every file under `app/` has a meaning by its **name**:

| File | Purpose |
|---|---|
| `page.tsx` | The UI for this URL |
| `layout.tsx` | Shared chrome that wraps `page.tsx` and every nested route |
| `loading.tsx` | The Suspense fallback for this segment |
| `error.tsx` | The error boundary for this segment (client component) |
| `not-found.tsx` | Rendered by `notFound()` / unmatched URLs in this segment |
| `route.ts` | An HTTP endpoint. **Cannot coexist with `page.tsx` in the same folder** |
| `template.tsx` | Like `layout.tsx` but re-mounts on navigation |

Folders that start with `(` are route groups. Folders in `[...]` are dynamic.

### What this repo actually has

```
app/
├── layout.tsx                 the only root layout — <html>, <body>, fonts, theme, Toaster
├── not-found.tsx              the 404 page
├── robots.ts                  → /robots.txt
├── sitemap.ts                 → /sitemap.xml
├── (auth)/
│   └── sign-in/page.tsx
├── (dashboard)/
│   ├── layout.tsx             → AppShell
│   ├── loading.tsx            skeletons for the whole dashboard
│   ├── error.tsx              error boundary for the whole dashboard
│   ├── app-shell.tsx          (not a special file — just a component)
│   └── …23 pages
├── (marketing)/
│   ├── layout.tsx             → imports ./marketing.css
│   ├── page.tsx               the landing page
│   └── about/ blog/ docs/ pricing/ privacy/ terms/
├── api/
│   ├── [[...route]]/route.ts
│   ├── auth/[...all]/route.ts
│   ├── admin/analytics/route.ts
│   └── lf-health/route.ts
├── v1/[[...route]]/route.ts
└── install/ install.sh/ install.ps1/   → route.ts each
```

There is **no `template.tsx`** anywhere, and no `global-error.tsx`.

---

## Layouts and nesting

A layout wraps its children. Layouts nest, and the nesting follows the folder
tree. Here is the whole chain for `/chat/abc123`:

```
RootLayout              app/layout.tsx
└── DashboardLayout     app/(dashboard)/layout.tsx
    └── AppShell        app/(dashboard)/app-shell.tsx   (client component)
        └── Sidebar, Topbar, CommandMenu
            └── <main>{children}</main>
                └── ChatClient   app/(dashboard)/chat/[id]/page.tsx
```

The root layout has to render `<html>` and `<body>` — Next requires exactly one:

```tsx
// apps/web/app/layout.tsx (abbreviated)
export default function RootLayout({ children }: { children: React.ReactNode }) {
  // ...
  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <body>
        {/* beforeInteractive: runs before paint to prevent theme FOUC; avoids React 19 raw <script> warning */}
        <Script id="theme-bootstrap" strategy="beforeInteractive"
          dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />
        <ThemeProvider>
          {children}
          <Toaster />
        </ThemeProvider>
        {/* … JSON-LD … */}
      </body>
    </html>
  );
}
```

Three details worth copying:

- **`suppressHydrationWarning` on `<html>`, not on `<body>`.** The theme
  bootstrap script mutates `<html>`'s class list *before* React hydrates. React
  would otherwise report a mismatch. This attribute tells React "I know, and I
  did it on purpose" — scoped to exactly the element that is affected.
- **Fonts come from `geist/font`,** which injects `@font-face` and a CSS
  variable. The variable names are referenced in `globals.css`:
  ```css
  --font-sans: var(--font-geist-sans), "Geist", ui-sans-serif, system-ui, sans-serif;
  ```
  No `<link>` tag, no FOUT from a late stylesheet.
- **`<Toaster />` is mounted once, at the root,** so any page can raise a toast
  without owning the container. See [04](04-tailwind-and-design-system.md).

### Layouts do NOT re-render on navigation

This is the App Router's most useful non-obvious property and it deserves
stating plainly.

**A layout keeps its state when you navigate between its children.** The
sidebar's open/closed state, the command menu's open state, and anything else a
layout holds *survives* client-side navigation.

```tsx
// apps/web/app/(dashboard)/app-shell.tsx
export default function AppShell({ children }: { children: React.ReactNode }) {
  const command = useCommandMenu();          // ← useState + a window listener

  return (
    <AuthProvider>
      <AuthGuard>
        <div className="flex h-dvh overflow-hidden bg-bg text-ink">
          <Sidebar />
          <div className="flex min-w-0 flex-1 flex-col">
            <Topbar onOpenCommand={() => command.setOpen(true)} />
            <main className="flex-1 overflow-y-auto">
              <div className="w-full px-4 py-6 md:px-6 md:py-7 xl:px-8">{children}</div>
            </main>
          </div>
        </div>
        <CommandMenu open={command.open} onClose={() => command.setOpen(false)} />
      </AuthGuard>
    </AuthProvider>
  );
}
```

Open the command menu with ⌘K, then click a different dashboard link. The menu
is still open. That is the layout persisting — in the Pages Router the
equivalent `_app.tsx` re-rendered and the state reset.

`template.tsx` exists precisely to opt out of this. It re-mounts on every
navigation, which is what you want for something like an analytics page that
must re-run from scratch. This repo has no templates, so every layout is
persistent.

---

## Server Components vs Client Components

This is the single biggest conceptual shift from the Pages Router.

### The default is Server

A component is a **Server Component** unless it says otherwise. Server
Components run **only on the server**. Their code never reaches the browser.
They can be `async`, and they can read from the filesystem, a database, or an
internal HTTP service.

```tsx
// apps/web/app/(dashboard)/workspace/page.tsx
import { Suspense } from "react";
import { workspaceService } from "@/lib/services/workspace";
import { Skeleton } from "@/components/ui/skeleton";
import WorkspaceClient from "@/components/features/workspace/workspace-client";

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

Four `await`s in parallel, zero JavaScript shipped to the browser except the
small client island at the bottom. `workspaceService` and its Zod schemas —
which pull in `@layerflow/contracts` — stay on the server.

A Server Component with **no** client child ships **no** component JavaScript
at all. `(marketing)/blog/[slug]/page.tsx` is 250 lines of Server Component
rendering and fetches a post from a TypeScript module; there is nothing in it
for the browser to execute.

### Opting in with `"use client"`

`"use client"` is a **boundary marker**, not an import. It says: *everything
this file imports is also client-side, and the code in this file ships to the
browser.*

```tsx
// apps/web/components/ui/tabs.tsx — pure, no directive
import { cn } from "@/lib/utils";

export function Tabs({ items, active, onChange }: { /* ... */ }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-1 rounded-xl bg-surface-2 p-1")}>
      {items.map((tab) => (
        <button key={tab.id} type="button" onClick={() => onChange(tab.id)}
          aria-pressed={active === tab.id}
          className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-200",
            active === tab.id ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink")}>
          {tab.icon}
          {tab.label}
        </button>
      ))}
    </div>
  );
}
```

```tsx
// apps/web/components/ui/button.tsx — same idea, needs the directive
"use client";

import { forwardRef } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
// ...
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = "primary", size = "md", loading, icon, disabled, children, ...props }, ref,
) {
  return (
    <button ref={ref} disabled={disabled || loading} className={cn(/* ... */)} {...props}>
      {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon}
      {children}
    </button>
  );
});
```

`Tabs` has no directive because it has no hooks and no handlers of its own — it
receives `onChange` as a prop from a client parent and can be rendered from
either side. `Button` needs `"use client"` because `forwardRef` is a React hook.

`table.tsx`, `skeleton.tsx`, `empty-state.tsx`, `panel.tsx`, `badge.tsx`,
`progress.tsx`, and `kbd.tsx` have **no** `"use client"` — they are pure
presentational components renderable on the server. `modal.tsx`, `toast.tsx`,
`dropdown-menu.tsx`, `switch.tsx`, `error-state.tsx`, `reveal.tsx`,
`theme-provider.tsx`, `theme-toggle.tsx`, `button.tsx`, and `input.tsx` all do.

### What the boundary costs

The rule that matters: **`"use client"` marks a subtree, and everything that
subtree imports ships to the browser.**

So `"use client"` on a file that imports `drizzle-orm` does not work — Next
fails the build, because a database driver cannot go to the browser. That error
is a feature. It is the compiler telling you the boundary is in the wrong
place.

It is also why this repo's services come in pairs. Look at
`apps/web/lib/services/chat.ts`:

```ts
export const chatService = {
  list: async (opts: { q?: string; limit?: number; offset?: number } = {}) =>
    apiFetch<ListChatSessionsResponse>("/api/chat",
      { query: { q: opts.q, limit: opts.limit, offset: opts.offset } },
      listChatSessionsResponseSchema),

  /** Server-component variant — forwards the session cookie (same-origin API). */
  listServer: async (opts: { limit?: number } = {}): Promise<ListChatSessionsResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListChatSessionsResponse>("/api/chat",
      { query: { limit: opts.limit }, ...(headers.Cookie ? { headers } : {}) },
      listChatSessionsResponseSchema);
  },
  // ...
};
```

and the cookie helper is written so that importing it on the client is
harmless:

```ts
// apps/web/lib/api/client.ts
export async function getServerCookieHeader(): Promise<Record<string, string>> {
  if (typeof window !== "undefined") return {};
  try {
    const { cookies } = await import("next/headers");
    const store = await cookies();
    const cookie = store.getAll().map((c) => `${c.name}=${c.value}`).join("; ");
    return cookie ? { Cookie: cookie } : {};
  } catch {
    return {};
  }
}
```

The `typeof window` guard returns `{}` in the browser; the **dynamic**
`await import("next/headers")` means the server-only module is never in a
client bundle. That is the pattern that lets one service module serve both
sides.

### "Push as much as possible to the server"

The rule to internalise:

> Add `"use client"` to the **smallest possible component** — the one that
> genuinely needs state, an effect, or an event handler — not to the file that
> happens to render it.

Compare these two, both real:

```tsx
// apps/web/app/(dashboard)/jobs/page.tsx — a Server Component that fetches
export default async function JobsPage() {
  const { jobs } = await jobsService.list({ limit: 50 });
  if (jobs.length === 0) {
    return <EmptyState icon={<Layers className="h-6 w-6" />} title="No jobs yet" description="…" />;
  }
  const totalSpent = jobs.reduce((sum, j) => sum + j.spentMicro, 0);
  // … renders server-side
}
```

```tsx
// apps/web/app/(dashboard)/chat/page.tsx — a Server Component that only hands off
import { ChatClient } from "@/components/features/chat/chat-client";

export default function ChatPage() {
  return <ChatClient />;
}
```

`page.tsx` is a Server Component and stays tiny; the 774-line `chat-client.tsx`
is the client island. The page file ships almost nothing.

---

## Route groups `(folder)`

Parenthesised folders are **organisational only**. `(dashboard)` produces no URL
segment. `/home` is served by `app/(dashboard)/home/page.tsx` and its URL is
`/home`, not `/dashboard/home`.

What they buy you:

1. **A layout per audience.** `(marketing)` loads `marketing.css` and a
   different font stack; `(dashboard)` loads the app shell. Same root layout,
   completely different chrome.
2. **Config that applies to a subtree.** `dynamic = "force-dynamic"` on
   `(dashboard)/layout.tsx` covers 23 pages.
3. **`loading.tsx` and `error.tsx` per audience** without affecting the others.

What they do **not** buy you: URL grouping. If you want `/dashboard/home`,
name the folder `dashboard`.

The real ones, with their layouts:

```tsx
// apps/web/app/(marketing)/layout.tsx
import "./marketing.css";

export default function MarketingLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <link rel="preload" href="/fonts/satoshi-900.woff2" as="font" crossOrigin="" type="font/woff2" />
      <link rel="preload" href="/fonts/fraunces-italic-var.woff2" as="font" crossOrigin="" type="font/woff2" />
      <noscript>
        <style dangerouslySetInnerHTML={{ __html: ".rv{opacity:1!important;transform:none!important}" }} />
      </noscript>
      {children}
    </>
  );
}
```

Three real techniques in that snippet. The font preloads are explicit because
the marketing CSS references files in `public/` by URL, so Next's bundler
cannot discover them. The `<noscript>` style neutralises a scroll-reveal
animation that would otherwise leave content invisible when JavaScript is
off — the same class of bug as the theme FOUC.

---

## Dynamic and catch-all segments

| Pattern | File | Matches |
|---|---|---|
| `[param]` | `chat/[id]/page.tsx` | Exactly one segment |
| `[...slug]` | `blog/[slug]/page.tsx` | One **or more** segments |
| `[[...slug]]` | `api/[[...route]]/route.ts` | Zero **or more** segments |

The double brackets are the whole difference: `[...x]` requires at least one,
`[[...x]]` accepts none.

`[[...route]]` therefore matches `/api` itself, `/api/chat`, `/api/chat/abc`,
and any depth. That is what makes it a working catch-all for an API with a
tree of routes.

### Params are Promises

In this Next version, `params` and `searchParams` are async. Await them.

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
type Params = Promise<{ slug: string }>;

export default async function BlogPostPage({ params }: { params: Params }) {
  const { slug } = await params;
  const post = getPublishedPostBySlug(slug);
  if (!post) notFound();
  // …
}
```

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

A dynamic **client** component reads the same values from `next/navigation`
instead:

```tsx
// apps/web/components/features/chat/chat-client.tsx
import { useParams, useRouter } from "next/navigation";

export function ChatClient() {
  const params = useParams();
  const router = useRouter();
  const sessionId = typeof params?.id === "string" ? params.id : undefined;
  // …
}
```

### Static segments beat dynamic ones

`agents/new/page.tsx` and `agents/[id]/page.tsx` coexist. Next matches the
static segment first, so `/agents/new` is the "new agent" form and
`/agents/anything-else` is the detail page. The same applies to
`pricing/models/compare/page.tsx` next to
`pricing/models/[provider]/page.tsx`.

---

## `route.ts` — HTTP endpoints

A `route.ts` defines an HTTP endpoint. You export methods; each is a function
from `Request` to `Response`.

```ts
// apps/web/app/api/[[...route]]/route.ts
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function handler(request: Request) { /* … */ }

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
```

The `Request`/`Response` pair is the Web standard, the same shape Hono uses.
That is precisely why the bridge is three lines — Hono's `app.fetch()` takes a
`Request` and returns a `Response`, and so does Next.

Two things to know:

- **`route.ts` and `page.tsx` cannot share a folder.** They mean different
  things at the same URL.
- **Not every method is dynamic by default.** `GET` route handlers are the ones
  with caching semantics in older Next versions; in the current version, and
  with `dynamic = "force-dynamic"` set on every handler here, that is moot.

### The catch-all and its more specific siblings

This is the part that needs care, because it is the crux of the architecture.

`app/api/[[...route]]/route.ts` matches `/api/**`. That includes
`/api/auth/sign-in/email`, `/api/admin/analytics`, and `/api/lf-health`. But
those three have their **own** `route.ts`:

```
app/api/
├── [[...route]]/route.ts          ← matches everything under /api
├── auth/[...all]/route.ts         ← /api/auth/**
├── admin/analytics/route.ts       ← /api/admin/analytics
└── lf-health/route.ts             ← /api/lf-health
```

**More specific siblings win.** The file header states it:

```ts
/**
 * Catch-all for workspace Hono routes on the Next.js host.
 *
 * More specific siblings win first:
 * - `app/api/auth/[...all]` — Better Auth
 * - `app/api/admin/analytics` — admin analytics
 * - `app/api/lf-health` — liveness probe
 *
 * Everything else under `/api/*` (workspaces, prompts, sessions, …) is
 * handled by the shared Hono app so production does not need api.layerflow.dev.
 */
```

So the resolution is:

| Request | Handled by |
|---|---|
| `GET /api/chat` | `[[...route]]` → Hono |
| `POST /api/chat/abc/messages` | `[[...route]]` → Hono |
| `POST /api/auth/sign-in/email` | `auth/[...all]` → Better Auth |
| `GET /api/admin/analytics` | `admin/analytics` → Next |
| `GET /api/lf-health` | `lf-health` → Next |

The Next-owned auth route is a real implementation, not a redirect:

```ts
// apps/web/app/api/auth/[...all]/route.ts (abbreviated)
import { toNextJsHandler } from "better-auth/next-js";
import { loadAuth } from "@/lib/server/auth-loader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let handlers: ReturnType<typeof toNextJsHandler> | null = null;

async function getHandlers() {
  if (!handlers) {
    handlers = toNextJsHandler(await loadAuth());
  }
  return handlers;
}

export async function GET(request: Request) {
  return (await getHandlers()).GET(request);
}
```

Note the same lazy-singleton pattern as the Hono bridge: `loadAuth()` boots the
environment once, and the handlers are built once.

**How to know which route a given URL will hit:** walk from the most specific
path. The catch-all is the fallback, not the default. If you add
`app/api/foo/bar/route.ts` tomorrow, `/api/foo/bar` stops going to Hono.

---

## Middleware

**There is no `middleware.ts` and no `proxy.ts` anywhere in `apps/web`.**
Verified: `find apps/web -maxdepth 2 -name "middleware*"` and `-name "proxy*"`
both return nothing.

Auth is enforced in two places instead:

**Server side, before render** — the sign-in page redirects a signed-in user
straight to the workspace:

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
let session = null;
try {
  const h = await headers();
  session = await getServerSession(h);
} catch {
  // Database unavailable — render the sign-in form anyway so the page
  // doesn't show "Internal Server Error".
}
if (session) {
  redirect(nextPath);
}
```

That `catch` is a good pattern to copy: **a broken database should show a login
form, not a 500.** `getServerSession` in `lib/server/auth-loader.ts` returns
`null` for the same reason:

```ts
export async function getServerSession(headers: Headers) {
  try {
    const auth = await loadAuth();
    return await auth.api.getSession({ headers });
  } catch {
    // Database unavailable, auth misconfigured, or session expired — treat
    // as "not signed in" so pages can render a login form instead of crashing.
    return null;
  }
}
```

**Client side, in the layout** — `AuthGuard` bounces an unauthenticated visitor
to `/sign-in`, remembering where they were:

```tsx
// apps/web/components/auth/AuthGuard.tsx
useEffect(() => {
  if (isPending) return;
  if (!isAuthenticated) {
    const next = encodeURIComponent(pathname || "/home");
    router.replace(`/sign-in?next=${next}`);
  }
}, [isAuthenticated, isPending, pathname, router]);
```

`router.replace`, not `push` — a redirect should not create a history entry the
back button returns to.

If you need middleware (redirects by geo, A/B tests, a blanket header), it is
supported by the App Router and you would be adding the first one here. Keep in
mind that middleware runs on *every* request including static assets, which is
why most route-specific logic belongs in a layout instead.

---

## The Metadata API

You export a `metadata` object for static metadata, or a `generateMetadata`
function for data-dependent metadata.

### Static — the root layout

```tsx
// apps/web/app/layout.tsx (excerpt)
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: "LayerFlow — Stop Surprise AI Bills. Cap Spend Per Project.",
    template: "%s | LayerFlow",
  },
  description: "The AI spend firewall. …",
  keywords: ["AI spend", "LLM cost control", "AI budget caps", "BYOK", /* … */],
  alternates: { canonical: SITE_URL },
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: "LayerFlow",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "LayerFlow" }],
  },
  twitter: { card: "summary_large_image", /* … */ },
  robots: { index: true, follow: true, googleBot: { /* … */ } },
  icons: { icon: "/favicon.png", apple: "/favicon.png" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#08080a" },
  ],
};
```

`title.template` is the nice touch: a child page exports `title: "Sign in"` and
the output is `Sign in | LayerFlow`. `metadataBase` is what lets you write
relative image URLs like `/og.png` and have them resolve to absolute URLs.

`viewport` is a separate export in the current Next version — `themeColor`
inside `metadata` is deprecated.

### Per-page overrides

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to LayerFlow with email and password or Google to open your AI workspace.",
  robots: { index: false, follow: false },
};
```

```tsx
// apps/web/app/not-found.tsx
export const metadata: Metadata = {
  title: "Page not found · LayerFlow",
};
```

```tsx
// apps/web/app/(dashboard)/jobs/page.tsx
export const metadata = { title: "Jobs — LayerFlow" };
```

The sign-in page opts out of indexing. A login form in a search index is noise.

### Dynamic — `generateMetadata`

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug } = await params;
  const post = getPublishedPostBySlug(slug);
  if (!post) return { robots: { index: false, follow: false } };

  const url = `/blog/${post.slug}`;
  const pageTitle = buildMetaTitle(post.metaTitle, post.primaryKeyword);
  return {
    title: pageTitle,
    description: post.description,
    keywords: [post.primaryKeyword, ...post.secondaryKeywords, ...post.tags],
    authors: [{ name: post.author }],
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      url,
      title: pageTitle,
      description: post.description,
      images: [{ url: coverImageFor(post) }],
      publishedTime: post.publishedAt,
      modifiedTime: post.updatedAt ?? post.publishedAt,
      authors: [post.author],
      tags: post.tags,
    },
    twitter: { card: "summary_large_image", /* … */ },
  };
}
```

`generateMetadata` receives the same `params` (as a Promise, here) as the page.
Returning `{ robots: { index: false } }` for a missing post is a clean way to
say "this is a soft 404 — do not index it".

### `generateStaticParams`

For a dynamic route that should be prerendered, tell Next which params exist:

```tsx
// apps/web/app/(marketing)/blog/[slug]/page.tsx
export function generateStaticParams() {
  // Generate all slugs; unpublished posts 404 until publishedAt <= now
  return getAllSlugs().map((slug) => ({ slug }));
}
```

Combined with `revalidate = 3600`, this makes blog posts static-until-stale:
built at deploy time, regenerated at most hourly.

### Metadata *routes*

Two files produce whole documents rather than tags:

```tsx
// apps/web/app/robots.ts
import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: "https://layerflow.dev/sitemap.xml",
  };
}
```

```tsx
// apps/web/app/sitemap.ts
import type { MetadataRoute } from "next";
import { getPublishedPosts, categoryMeta } from "@/lib/blog";
import { PROVIDER_ROWS } from "@/lib/data/model-comparison";

export const revalidate = 3600;

export default function sitemap(): MetadataRoute.Sitemap {
  const base = "https://layerflow.dev";
  const now = new Date();

  const entries: MetadataRoute.Sitemap = [
    { url: base, lastModified: now, changeFrequency: "weekly", priority: 1 },
    { url: `${base}/pricing`, /* … */ },
    // … hand-listed routes
  ];

  for (const meta of Object.values(categoryMeta)) {
    entries.push({ url: `${base}/blog/category/${meta.slug}`, /* … */ });
  }
  for (const post of getPublishedPosts()) {
    entries.push({ url: `${base}/blog/${post.slug}`,
      lastModified: post.updatedAt ?? post.publishedAt, changeFrequency: "monthly", priority: 0.6 });
  }
  for (const p of PROVIDER_ROWS) {
    entries.push({ url: `${base}/pricing/models/${p.provider}`, /* … */ });
  }

  return entries;
}
```

The loops are the point: hand-writing sitemap entries goes stale the day
someone adds a post. Generating them from the same source the pages read from
cannot go stale.

---

## `next.config.mjs`

```js
/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // Note: do not put `better-auth` here. Externalizing it makes
  // `better-auth/react` load a separate React copy during SSR, which crashes
  // hooks with "Cannot read properties of null (reading 'useRef')".
  serverExternalPackages: [
    "pg", "drizzle-orm", "@better-auth/drizzle-adapter", "ioredis",
    "bullmq", "hono", "pino", "@sentry/node", "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
  ],
  compiler: {
    removeConsole: process.env.NODE_ENV === "production",
  },
  images: {
    formats: ["image/avif", "image/webp"],
  },
  outputFileTracingIncludes: {
    "/install": ["../../terminal/scripts/install.sh"],
    "/install.sh": ["../../terminal/scripts/install.sh"],
    "/install.ps1": ["../../terminal/scripts/install.ps1"],
  },
  // `standalone` is opt-in via env rather than hardcoded. …
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
};

export default nextConfig;
```

Five decisions, each with a reason worth knowing:

| Setting | Why |
|---|---|
| `reactStrictMode: true` | Double-invokes render and effects in development to surface unsafe side effects early |
| `headers()` | Security headers in one place; `poweredByHeader: false` stops leaking the framework |
| `serverExternalPackages` | These stay `require()`d at runtime instead of being bundled. `pg` is a native addon. The comment about `better-auth` records a real bug — externalising it loaded a second React copy during SSR and every hook threw |
| `compiler.removeConsole` in production | Console noise out of production logs |
| `images.formats: ["image/avif", "image/webp"]` | Modern formats with WebP as the fallback |

### `outputFileTracingIncludes`

Next traces which files your code imports and includes only those in the
deployment. Three routes here read scripts from *outside* the app — outside the
tracer's reach:

```ts
// apps/web/app/install/route.ts
import { installScriptResponse, readInstallScript } from "@/lib/server/install-scripts";

/**
 * Universal installer endpoint — mirror of the opencode pattern:
 *   curl -fsSL https://layerflow.dev/install | bash
 *
 * Serves the canonical installer script straight from the repo
 * (terminal/scripts/install.sh) so there is a single source of truth and no
 * GitHub dependency at install time.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return installScriptResponse(await readInstallScript("install.sh"));
}
```

`install.sh` lives in `terminal/scripts/`, outside `apps/web`. Without
`outputFileTracingIncludes` the serverless bundle omits it and `curl …/install`
404s — exactly what the config comment says.

### `output: "standalone"`, and why the Dockerfile opts in via env

```js
// `standalone` is opt-in via env rather than hardcoded. It makes `next build`
// emit a self-contained server (the container needs it), but it also changes
// the shape of `.next`, which breaks local dev workflows that expect a
// normal build. Defaulting it OFF keeps `pnpm build` on a laptop behaving the
// way it always has; the Dockerfile sets NEXT_OUTPUT=standalone.
...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
```

`output: "standalone"` emits a minimal server containing only the files
actually imported — dramatically smaller than shipping a full `node_modules`.
The cost is that it **changes the shape of `.next`**, so a local `pnpm build`
and a Docker build are not the same artifact. Gating it on an env var keeps the
laptop workflow untouched.

The Dockerfile sets it:

```dockerfile
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT=standalone

RUN pnpm --filter @layerflow/web build
```

and then copies from three separate places at runtime:

```dockerfile
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static
# Public assets (favicon, og image, install scripts) are not part of
# `standalone`, and forgetting them produces a site that loads but 404s on
# every icon and social card.
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/public ./apps/web/public

CMD ["node", "apps/web/server.js"]
```

**The three copies are not optional.** `standalone` contains your server and
your code. It does *not* contain `.next/static` (the hashed JS/CSS) or
`public/`. Copy only `standalone` and you get a site that returns HTML and 404s
on every asset. The Dockerfile's own comment calls this out.

One more Dockerfile detail worth knowing, because it costs an hour if you hit
it cold:

```dockerfile
# Next's standalone server binds to $HOSTNAME. Docker sets that to the
# container ID, so without this it listens on a single interface and a
# loopback healthcheck fails while the container is serving perfectly.
ENV HOSTNAME=0.0.0.0
```

---

## The `@/*` import alias

`apps/web/tsconfig.json`:

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "plugins": [{ "name": "next" }],
    "paths": {
      "@/*": ["./*"],
      "@layerflow/api/src/*": ["../api/src/*"]
    }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"]
}
```

- **`@/*` → `./*`** is the app's own root. `import { Button } from
  "@/components/ui/button"` is stable under refactors that would break
  `../../components/ui/button`.
- **`@layerflow/api/src/*` → `../api/src/*`** is how the web app reaches into the
  API's source — `await import("@layerflow/api/src/app")`,
  `auth.api.getSession` from `@layerflow/api/src/auth/index`. The `src` in the
  path is deliberate: the workspace package exposes source, not `dist`.
- **`moduleResolution: "bundler"`** and **`isolatedModules: true`** match how
  the code is actually executed. `isolatedModules` is why every `type` re-export
  in this repo is written as `export type { … }` rather than `export { … }`.
- **`strict: true`** with no exceptions. Any `any` you see in this codebase was
  written on purpose or suppressed by an `eslint-disable` with a reason.

---

## A summary to remember

| Concept | The one line |
|---|---|
| What Next is | A framework: routing + rendering strategy + bundling + server data + hosting |
| SSG / ISR / SSR / CSR | Build-time / revalidated / per-request / in-browser; pick with `revalidate` or `dynamic` |
| Blog = ISR | `revalidate = 3600` so scheduled posts appear without a redeploy |
| Dashboard = SSR | `dynamic = "force-dynamic"` on the layout covers all 23 pages at once |
| File names | `page.tsx` / `layout.tsx` / `loading.tsx` / `error.tsx` / `not-found.tsx` / `route.ts` / `template.tsx` |
| Layouts persist | They do **not** re-render on navigation — that is why `template.tsx` exists |
| Default is Server | No directive needed; no component JSX ships for a pure Server Component |
| `"use client"` | A subtree boundary; everything it imports goes to the browser |
| Push it down | Add the directive to the smallest component that needs state or handlers |
| Route groups | `(folder)` = organisation only, never a URL segment |
| Params are Promises | `await params`, `await searchParams`; clients use `useParams`/`useSearchParams` |
| `[[...x]]` vs `[...x]` | Zero-or-more vs one-or-more segments |
| Catch-all precedence | More specific siblings win; `[[...route]]` is the fallback |
| No middleware | AuthGuard in the layout + `redirect()` on the sign-in page |
| Metadata | `metadata` export, `generateMetadata`, `generateStaticParams`, `robots.ts`, `sitemap.ts` |
| `serverExternalPackages` | Native/heavy deps stay `require`d; the `better-auth` comment records a real crash |
| `outputFileTracingIncludes` | Files outside the app that routes read at runtime |
| `standalone` | Docker-only, env-gated; you must also copy `.next/static` and `public/` |
| `@/*` | `tsconfig.json` path alias to the app root; `@layerflow/api/src/*` reaches the API source |

---

**Next:** [03 — Rendering and data](03-rendering-and-data.md) →
