# 02 — Frontend

**Read this when:** you are about to add a page, a component, or a form to
`apps/web`, and you need to know how this particular frontend is put together
before you touch it.

---

## What this app is

One Next.js app. It serves the marketing site, the dashboard, the OpenAI-
compatible gateway, and the workspace API — from a single Node process, on a
single origin.

```
apps/web/
├── app/          routes (the file-system router)
├── components/   UI, grouped by feature
├── content/      blog posts, as TypeScript modules
├── lib/          services, hooks, config, server loaders
└── Dockerfile    the production image
```

The frontend is not "the marketing site with a dashboard bolted on". The
marketing pages and the signed-in workspace are the same deployment, sharing
the root layout, the theme, and the font loading.

---

## The one architectural argument: Next.js holds the API

This is the decision that explains most of the rest of the chapter, so read
this before the individual files.

```
Browser
  → Caddy (TLS termination)
  → Next.js  :3200
       ├── app/api/auth/[...all]/route.ts     Better Auth, in-process
       ├── app/api/admin/analytics/route.ts   admin analytics, in-process
       ├── app/api/lf-health/route.ts         liveness probe, in-process
       ├── app/api/[[...route]]/route.ts      everything else → Hono
       └── app/v1/[[...route]]/route.ts       the gateway → Hono
  → Postgres | Redis | model providers
```

`apps/web/app/api/[[...route]]/route.ts` is the bridge. It is short:

```ts
import { handleHonoRequest } from "@/lib/server/hono-app";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function handler(request: Request) {
  try {
    return await handleHonoRequest(request);
  } catch (err) {
    const message = err instanceof Error ? err.message : "API failed";
    // Env misconfig on first import surfaces clearly instead of an opaque 500.
    const status = /Invalid environment configuration/i.test(message) ? 503 : 500;
    return Response.json(
      { error: { code: status === 503 ? "api_misconfigured" : "internal_error", message } },
      { status },
    );
  }
}

export const GET = handler;
export const POST = handler;
// ... PUT, PATCH, DELETE, OPTIONS
```

`handleHonoRequest` is in `apps/web/lib/server/hono-app.ts`, and it is a lazy
singleton:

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

Two details worth pausing on:

- **The dynamic `import()` is deliberate.** `@layerflow/api` reads and
  zod-validates its environment at *import* time. Importing it statically would
  make `next build` — and every page render — fail on a missing `DATABASE_URL`.
  Importing it lazily means only the first `/api/*` request pays for it, and a
  misconfigured env surfaces as a `503 api_misconfigured` with a readable
  message instead of an opaque `500`.
- **Hono is mounted on the web `Request`/`Response`**, so this is genuinely
  in-process. There is no internal HTTP hop, no second port to be down, and no
  proxy hop to add latency or buffering.

### Why one origin is the point

Three classes of bug that used to exist here are now *unrepresentable*:

| Problem before | Why one origin removes it |
|---|---|
| `BETTER_AUTH_SECRET` had to be byte-identical on the web host and the API host. Drift produced *"logged in on the page, but every API call 401s"* — with nothing in the error to point at the cause. | There is one process and one environment. The secret exists once. |
| Cookies were cross-site between `layerflow.dev` and `api.layerflow.dev`, so `SameSite`, `Secure`, and `Domain` all became load-bearing. | The session cookie is first-party. `credentials: "include"` in `apps/web/lib/api/client.ts` is the belt-and-braces, not the mechanism. |
| Every browser call needed CORS: `Access-Control-Allow-Origin`, `credentials`, preflights, and a shared-origin list that drifted. | No preflight, no header, no allow-list. |

`apps/web/lib/api/config.ts` says so in the code, and the browser branch is the
whole story:

```ts
export function getApiBaseUrl(): string {
  if (typeof window !== "undefined") {
    return window.location.origin;
  }
  // ... server-side resolution follows
}
```

And `apps/web/lib/server/auth-loader.ts` enforces the single-origin rule at
runtime, not just in a comment:

```ts
export function coerceAuthBaseUrlToWeb(): void {
  // ...
  if (process.env.BETTER_AUTH_URL && process.env.BETTER_AUTH_URL !== web) {
    console.warn(
      `[auth-loader] Overriding BETTER_AUTH_URL=${process.env.BETTER_AUTH_URL} → ${web} so ` +
        "Google OAuth matches WEB_URL. Remove the stale BETTER_AUTH_URL from your env template.",
    );
  }
  process.env.BETTER_AUTH_URL = web;
}
```

That coercion exists because Google's OAuth validates the redirect URI
**verbatim** as `${BETTER_AUTH_URL}/api/auth/callback/google`. A stale value
produces a `400 redirect_uri_mismatch` that looks like a Google problem and is
actually a deployment problem.

### Caddy must not split `/api/*`

`infra/Caddyfile.layerflow` sends *everything* for `layerflow.dev` to the Next
container, and the file says why:

```
# The web app serves everything; /api/* is proxied so the browser only ever
# talks to one origin. Cookies stay first-party and SameSite stops being a
# cross-site question.
# Everything goes to Next. Next owns Better Auth (/api/auth/*), the admin
# analytics route and /api/lf-health, and proxies the rest of /api/* to the
# shared Hono app in-process. Sending /api/* straight to the API container
# 404s those three, and the sign-in page then tells users the backend is
# down.
handle {
    reverse_proxy 127.0.0.1:3200 {
        flush_interval -1
    }
}
```

If you "optimise" this into `handle /api/* { reverse_proxy 127.0.0.1:3100 }`,
you do not gain a faster API. You lose three Next routes, break the sign-in
page's health probe, and reintroduce every cross-origin problem the design
removed. The separate `api.layerflow.dev` block still exists for the CLI and
external API clients — the browser does not use it.

`flush_interval -1` is the other thing in that block that matters: without it
Caddy buffers the entire response, and the SSE token stream arrives as one lump
at the end, which is indistinguishable from a broken backend.

---

## The stack

Declared ranges are from `apps/web/package.json`. "Installed" is what is
actually in `apps/web/node_modules` right now — a caret range is a floor, not a
pin.

| Package | Declared | Installed | What it does here |
|---|---|---|---|
| `next` | `^16.2.10` | 16.4.0 | App Router, SSR/ISR, the API host |
| `react` / `react-dom` | `^19.0.0` | 19.3.0 | UI library |
| `typescript` | `^5.7.3` | 5.9.3 | `strict: true`, `jsx: "react-jsx"` |
| `tailwindcss` + `@tailwindcss/postcss` | `^4.0.0` (dev) | 4.3.3 | Styling; CSS-first config in `globals.css` |
| `framer-motion` | `^11.15.0` | 11.18.2 | Modal/dropdown transitions, `Reveal`, hero scroll |
| `better-auth` | `^1.6.23` | 1.7.7 | Sessions, email+password, Google OAuth |
| `zod` | `^4.4.3` | 4.6.5 | Every wire schema, via `@layerflow/contracts` |
| `drizzle-orm` | `^0.45.2` | 0.45.4 | Server-side queries only |
| `geist` | `^1.7.2` | 1.7.2 | The typeface, loaded through `geist/font/*` |
| `@hugeicons/react` + `@hugeicons/core-free-icons` | `^1.1.9` / `^4.2.3` | — | Icons, re-exported through `components/ui/icons.tsx` |
| `vitest` | `^3.2.4` (dev) | 3.2.7 | Unit tests |
| `@playwright/test` | `^1.63.0` (dev) | — | E2E |

**Deliberately absent:** no Redux, no Zustand, no Jotai, no `clsx`, no
`tailwind-merge`, no `class-variance-authority`, no `next/dynamic`. Verified by
grep over `package.json`, `lib/`, and `components/`. Each absence is explained
where it belongs — the store question in
[06](06-state-and-performance.md), the `cn()` question in
[04](04-tailwind-and-design-system.md).

---

## Route groups, and the full route list

Parenthesised folders are **route groups**: they organise files and let a group
carry its own `layout.tsx`, `loading.tsx`, or `error.tsx`, but they never
appear in the URL.

| Group | Layout | `dynamic` | What lives there |
|---|---|---|---|
| `(marketing)` | `layout.tsx` + `marketing.css` | prerendered | public pages, blog, pricing, docs |
| `(auth)` | — | `force-dynamic` | `/sign-in` |
| `(dashboard)` | `layout.tsx` → `app-shell.tsx`, plus `loading.tsx` and `error.tsx` | `force-dynamic` | everything behind the `AuthGuard` |

The full route list, enumerated from `apps/web/app`:

**Marketing (public, prerendered)**

| URL | File |
|---|---|
| `/` | `(marketing)/page.tsx` |
| `/about` | `(marketing)/about/page.tsx` (+ `layout.tsx`) |
| `/blog` | `(marketing)/blog/page.tsx` (+ `layout.tsx`) |
| `/blog/[slug]` | `(marketing)/blog/[slug]/page.tsx` |
| `/blog/category/[category]` | `(marketing)/blog/category/[category]/page.tsx` |
| `/docs` | `(marketing)/docs/page.tsx` (+ `layout.tsx`) |
| `/pricing` | `(marketing)/pricing/page.tsx` (+ `layout.tsx`) |
| `/pricing/models` | `(marketing)/pricing/models/page.tsx` |
| `/pricing/models/[provider]` | `(marketing)/pricing/models/[provider]/page.tsx` |
| `/pricing/models/compare` | `(marketing)/pricing/models/compare/page.tsx` |
| `/privacy` | `(marketing)/privacy/page.tsx` |
| `/terms` | `(marketing)/terms/page.tsx` |

**Auth**

| URL | File |
|---|---|
| `/sign-in` | `(auth)/sign-in/page.tsx` |

**Dashboard (auth-gated, `force-dynamic`)**

| URL | File |
|---|---|
| `/home` | `(dashboard)/home/page.tsx` |
| `/chat`, `/chat/[id]` | `(dashboard)/chat/page.tsx`, `chat/[id]/page.tsx` |
| `/agents`, `/agents/new`, `/agents/[id]` | `(dashboard)/agents/…` |
| `/autosubmit` | `(dashboard)/autosubmit/page.tsx` |
| `/billing` | `(dashboard)/billing/page.tsx` |
| `/costs` | `(dashboard)/costs/page.tsx` |
| `/files` | `(dashboard)/files/page.tsx` |
| `/history` | `(dashboard)/history/page.tsx` |
| `/integrations/mcp` | `(dashboard)/integrations/mcp/page.tsx` |
| `/jobs`, `/jobs/[id]` | `(dashboard)/jobs/…` |
| `/keys` | `(dashboard)/keys/page.tsx` |
| `/memory` | `(dashboard)/memory/page.tsx` |
| `/models` | `(dashboard)/models/page.tsx` |
| `/pipelines` | `(dashboard)/pipelines/page.tsx` |
| `/search` | `(dashboard)/search/page.tsx` |
| `/seo` | `(dashboard)/seo/page.tsx` |
| `/settings` | `(dashboard)/settings/page.tsx` → `settings-client.tsx` |
| `/team` | `(dashboard)/team/page.tsx` |
| `/terminal` | `(dashboard)/terminal/page.tsx` |
| `/workspace`, `/workspace/[projectId]` | `(dashboard)/workspace/…` |

**Route Handlers (all `force-dynamic`, Node runtime)**

| URL | File | Owner |
|---|---|---|
| `/api/*` | `api/[[...route]]/route.ts` | Hono catch-all |
| `/api/auth/*` | `api/auth/[...all]/route.ts` | Better Auth |
| `/api/admin/analytics` | `api/admin/analytics/route.ts` | Next |
| `/api/lf-health` | `api/lf-health/route.ts` | Next |
| `/v1/*` | `v1/[[...route]]/route.ts` | Hono (OpenAI-compatible) |
| `/install`, `/install.sh`, `/install.ps1` | `install/route.ts`, `install.sh/route.ts`, `install.ps1/route.ts` | Next |

**Metadata routes and 404**

| URL | File |
|---|---|
| `/robots.txt` | `app/robots.ts` |
| `/sitemap.xml` | `app/sitemap.ts` (`revalidate = 3600`) |
| not found | `app/not-found.tsx` (root only) |

Note there is **no `middleware.ts`** and no `proxy.ts` anywhere in `apps/web`.
Auth is enforced inside the `(dashboard)` layout by `AuthGuard`, and the
server-side half by `redirect()` in `(auth)/sign-in/page.tsx`. If you want to
add middleware, you are adding the first one in this repo — read
[02](02-nextjs-app-router.md) first.

---

## Where state lives

Verified by grep: there is **no global store**. No Redux, no Zustand, no Jotai,
no React Context holding application data. Exactly one `createContext` call
exists in the entire web app — `apps/web/lib/providers/auth-provider.tsx` —
and it holds the signed-in user, not API data.

State is sorted into four places:

| Kind of state | Where it lives | Example |
|---|---|---|
| **Server state** | The database. Read in a server component per request, or in a small client island that fetches on mount. Never cached in a store. | `(dashboard)/jobs/page.tsx` does `const { jobs } = await jobsService.list({ limit: 50 })` in a server component |
| **Client state** | `useState` inside the component that owns it | `SignInForm` holds `mode`, `loading`, `error`, `apiUp` locally |
| **URL state** | The query string, read with `useSearchParams` or the `searchParams` prop | `SignInForm` reads `next` so a post-login redirect is shareable |
| **Cross-component client state** | One Context — the session | `AuthProvider` → `useAuth()` |

The test for whether something belongs in a store is in
[06](06-state-and-performance.md); the short version is that a store holding
API data is a cache you now have to invalidate, and this repo has no cache
layer to invalidate.

---

## Reading order

| # | File | Read it for |
|---|---|---|
| 1 | [01 — React](01-react.md) | Components, state, effects, hooks rules. If React is new to you, start here and do not skip to 02. |
| 2 | [02 — Next.js App Router](02-nextjs-app-router.md) | Routing, layouts, Server vs Client Components, `route.ts`, metadata, the standalone build |
| 3 | [03 — Rendering and data](03-rendering-and-data.md) | How data reaches the screen: server fetch, client fetch, SSE, polling, caching |
| 4 | [04 — Tailwind and the design system](04-tailwind-and-design-system.md) | Tokens, dark mode, the `ui/` conventions, `cn()`, accessibility |
| 5 | [05 — Forms and validation](05-forms-and-validation.md) | `SignInForm` worked end to end, Zod, `ApiClientError`, a11y |
| 6 | [06 — State and performance](06-state-and-performance.md) | The state taxonomy, transitions, honest `memo` guidance, bundle reality |

Files 1 and 2 are prerequisites for everything else. 4, 5, and 6 are
independent of each other — read whichever matches your task.

If you already know React well, read 01 selectively (the rules of hooks and
the `useEffect` section are the parts people get wrong) and start at 02.

---

## A summary to remember

| Concept | One line |
|---|---|
| One origin | Next serves the API in-process; `/api/[[...route]]` hands everything else to Hono |
| Never split `/api/*` | At Caddy or anywhere else — it breaks three Next-owned routes and reintroduces CORS |
| Lazy Hono import | `await import("@layerflow/api/src/app")` so a bad env is a 503, not a build failure |
| Route groups | `(marketing)` / `(auth)` / `(dashboard)` organise files, never add a URL segment |
| No global store | Server state in the database, client state local, URL state in the query string, one Context for the session |
| `cn()` is hand-rolled | No `clsx`, no `tailwind-merge` — see [04](04-tailwind-and-design-system.md) before assuming conflicts resolve |
| No middleware | Auth is `AuthGuard` in the layout + `redirect()` on the sign-in page |

---

**Next:** [01 — React](01-react.md) →
