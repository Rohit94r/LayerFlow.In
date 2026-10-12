# 06 — Auth and tenancy

**Read this when:** you are adding a route and have to decide which middleware
goes on it, or you are chasing a 401 that does not make sense, or you are
writing a query and need to understand why forgetting one `workspaceId` filter
is a security bug rather than a style issue.

Versions, read from `apps/api/node_modules`:

| Package | `package.json` range | Installed |
|---|---|---|
| `better-auth` | `^1.6.23` | 1.7.7 |
| `@better-auth/drizzle-adapter` | `^1.6.23` | 1.7.7 |

---

## Two questions, not one

| Question | Name | Answered by |
|---|---|---|
| **Who is this?** | Authentication | A session cookie or an API key |
| **What may they do?** | Authorization | Workspace membership, role, permission ceiling, plan |

They are separate mechanisms and they fail separately. An authenticated user
from workspace A asking about workspace B's job is *not* an auth failure — they
are perfectly well authenticated. It is an authorization failure, and this
repo answers it with a `404`, not a `403` (the reason is in
[404, not 403](#404-not-403-and-why-it-matters) below).

The middleware makes the split concrete:

```ts
// apps/api/src/middleware/auth.ts — session auth
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => { /* ... */ };

// apps/api/src/middleware/api-key-auth.ts — machine auth
export const requireApiKey: MiddlewareHandler<AppEnv> = async (c, next) => { /* ... */ };

// apps/api/src/middleware/admin.ts — authorization
export const requireAdminEmail: MiddlewareHandler<AppEnv> = async (c, next) => { /* ... */ };

// apps/api/src/middleware/plan-limits.ts — entitlement
export async function canUseManagedProvider(/* ... */): Promise<{ allowed: boolean; ... }> { /* ... */ }
```

Four layers, each one asking a different question.

---

## Password hashing

### Why hash at all

A database leak is the most likely way secrets get exposed — a stolen backup, a
misconfigured admin tool, an over-broad SQL grant. If passwords are stored in
plaintext, that leak is a complete account takeover for every affected user, and
the attacker gets to reuse those passwords on every other site they visit.

A one-way hash means the leak gives the attacker hashes, not passwords. And
because hashing is salted and slow, the hashes are not directly attackable.

### The three algorithms that matter

| Algorithm | Design | Status |
|---|---|---|
| **bcrypt** | Blowfish-based, configurable cost, embeds a per-password salt | Long the default; 72-byte input limit is a real footgun |
| **scrypt** | memory-hard — costly in RAM as well as CPU | Memory-hard defeats GPU/ASIC cracking |
| **Argon2id** | memory-hard, plus data-dependent and side-channel resistance | The current OWHP recommendation; the newest of the three |

"Memory-hard" is the property that matters. bcrypt and SHA-family hashes are
CPU-bound, so a stack of GPUs can try billions of guesses per second while the
attacker's GPU memory sits idle. scrypt and Argon2 force large per-guess memory
allocation, which collapses that parallelism.

What is *not* acceptable, ever:

| Never | Why |
|---|---|
| `sha256(password)` | Trivial to brute-force at billions/second |
| `md5(password)` | Same, plus broken for integrity |
| `crypto.createHash("sha256")` + a global salt | A global salt is one rainbow table for every user |
| Plaintext | not a security measure |

### What Better Auth actually uses here

**scrypt**, via Node's `node:crypto`. From the installed package:

```js
// better-auth/dist/crypto/password.mjs
/**
 * `@better-auth/utils/password` uses the "node" export condition in package.json
 * to automatically pick the right implementation:
 *   - Node.js / Bun / Deno → `node:crypto scrypt` (libuv thread pool, non-blocking)
 *   - Unsupported runtimes → `@noble/hashes scrypt` (pure JS fallback)
 */
```

Node's scrypt runs on libuv's thread pool, so it does not block the event loop —
which matters in a server whose whole job is serving concurrent requests. The
fallback is `@noble/hashes`, pure JavaScript, for runtimes without
`node:crypto`.

The hash lands in `accounts.password`:

```ts
// apps/api/src/db/schema/auth.ts
export const accounts = pgTable("accounts", {
  // ...
  password: text("password"),
  // ...
});
```

And the policy is set in the auth config:

```ts
// apps/api/src/auth/index.ts
emailAndPassword: {
  enabled: true,
  minPasswordLength: 8,
  maxPasswordLength: 128,
  requireEmailVerification: false,
  autoSignIn: true,
},
```

Two things to notice. `maxPasswordLength: 128` exists because scrypt and bcrypt
both truncate around 72 bytes — silently truncating means `LongPassword123!`
and `LongPassword123!X` are the *same* password to the server. The upper bound
turns a silent vulnerability into a visible validation error. And
`requireEmailVerification: false` is a deliberate product decision for a beta,
worth knowing about rather than discovering.

The only interactive password check Better Auth exposes is *change* password
(verify the old one first) — see `checkPassword` in
`better-auth/dist/utils/password.mjs`, which reads `credentialAccount.password`
and calls `password.verify`.

---

## Sessions versus JWT

The two ways to remember that someone is logged in.

| | Server-side session (opaque token) | JWT (self-contained token) |
|---|---|---|
| What the cookie holds | A random id | A signed blob of claims |
| What the server stores | A row in `sessions` | Nothing (optionally a denylist) |
| Revocation | Delete the row; gone on the next request | Impossible without a denylist, or wait for expiry |
| "Log out everywhere" | Trivial | Hard |
| Payload size | Tiny (a 40-char id) | Grows with every claim |
| Tampering | Not possible — the server looks it up | Detected by signature, but only if the signature is verified |

### Why this repo uses server-side sessions

**Because revocation has to work.** LayerFlow has a security admin surface with
vault rotation and an audit log. "Disable this API key", "revoke this
invitation", "sign out everywhere" are all things the product needs to be able
to do. With a stateless JWT, none of them are free.

The table:

```ts
// apps/api/src/db/schema/auth.ts
export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  ...timestamps,
}, (t) => [index("sessions_user_id_idx").on(t.userId)]);
```

Note the `token` is `unique()` — that is the lookup key on every request. And
`onDelete: "cascade"` on `userId`: delete a user, their sessions go with them.
`ipAddress` and `userAgent` are there so a "your account was accessed from"
notice can be built without new schema.

### The session configuration

```ts
// apps/api/src/auth/index.ts
session: {
  // Persistent cookie (maxAge = expiresIn) — not a browser session cookie.
  expiresIn: SESSION_EXPIRES_IN_SEC,
  // Sliding expiry: active users get expiresAt + cookie maxAge renewed daily.
  updateAge: SESSION_UPDATE_AGE_SEC,
  cookieCache: {
    enabled: true,
    maxAge: SESSION_COOKIE_CACHE_MAX_AGE_SEC,
  },
},
```

With the constants, in `apps/api/src/auth/config.ts`:

```ts
/** Session lives 30 days; refreshed on use after `SESSION_UPDATE_AGE_SEC` (sliding). */
export const SESSION_EXPIRES_IN_SEC = 60 * 60 * 24 * 30;
/** How often an active session's `expiresAt` (and cookie maxAge) is extended. */
export const SESSION_UPDATE_AGE_SEC = 60 * 60 * 24;
/** Short-lived signed cookie cache so getSession need not hit Postgres every time. */
export const SESSION_COOKIE_CACHE_MAX_AGE_SEC = 5 * 60;
```

| Setting | Value | Effect |
|---|---|---|
| `expiresIn` | 30 days | The session dies 30 days after it was last refreshed |
| `updateAge` | 1 day | If the session is older than a day, refresh `expiresAt` **and** the cookie |
| `cookieCache.maxAge` | 5 minutes | A signed cookie carrying session data, valid 5 minutes, so `getSession` can skip the database |

Together those give **sliding expiry**: 30 days of *inactivity*, not 30 days
from sign-in. An active user is never logged out; an abandoned browser tab
expires on its own.

The cookie cache is the subtle one, and it is a real security-relevant trade.
For 5 minutes after sign-in, session resolution can be answered from a signed
cookie rather than a Postgres query. Revocation therefore has a **5-minute
worst-case delay** — deleting the `sessions` row does not take effect
instantly. For a product where revocation matters, that is a known and accepted
window, and it is why the cookie is signed.

### The cookie attributes

```ts
// apps/api/src/auth/index.ts
advanced: {
  useSecureCookies: isProduction,
  ...(cookieDomain
    ? { crossSubDomainCookies: { enabled: true, domain: cookieDomain } }
    : {}),
  defaultCookieAttributes: {
    httpOnly: true,
    secure: isProduction,
    // Same-site subdomains (layerflow.dev / api.layerflow.dev) work with Lax;
    // Lax also blocks the session cookie on cross-site POSTs (CSRF hardening).
    sameSite: "lax",
    path: "/",
  },
},
```

| Attribute | Value | Why |
|---|---|---|
| `httpOnly` | `true` | JavaScript cannot read it. **This is what makes XSS unable to steal the session.** Without it, any injected script can do `document.cookie` and exfiltrate. |
| `secure` | production only | HTTPS only. Over plain HTTP the cookie would be sent in the clear. |
| `sameSite` | `lax` | See [CSRF](#csrf-and-why-one-origin-makes-it-much-easier) below — this is also the CSRF defence. |
| `path` | `/` | Sent to every route on the host. |

`useSecureCookies: isProduction` is `false` locally, because a `Secure` cookie
over `http://localhost:3000` is silently dropped by the browser and you cannot
sign in at all.

---

## `__Secure-better-auth.session_token`

In production the session cookie is named `__Secure-better-auth.session_token`.
`docs/STATUS.md` records it and explains why:

> Cookies are `__Secure-better-auth.session_token` — hand-rolling a plain
> cookie name gives misleading 401s.

### Where the prefix comes from

It is Better Auth, not this repo. From the installed package:

```js
// better-auth/dist/cookies/cookie-utils.mjs
const SECURE_COOKIE_PREFIX = "__Secure-";
const HOST_COOKIE_PREFIX = "__Host-";
```

```js
// better-auth/dist/cookies/index.mjs
const secureCookiePrefix = (options.advanced?.useSecureCookies !== void 0
  ? options.advanced?.useSecureCookies
  : /* …derived from protocol/baseURL/isProduction… */) ? SECURE_COOKIE_PREFIX : "";
```

```js
// better-auth/dist/cookies/index.mjs — read path
const getCookie = (name) => parsedCookie.get(`__Secure-${name}`) ?? parsedCookie.get(name);
```

So with `useSecureCookies: true` the name becomes
`__Secure-` + `better-auth` + `.` + `session_token`, and the reader accepts
either form.

### Why the prefix matters — and it is not cosmetic

`__Secure-` is a **cookie name prefix defined by the cookie specification**, and
it comes with a rule enforced by the browser:

> A `__Secure-` cookie **must** have the `Secure` attribute **and** must be set
> from a secure origin.

The browser enforces it. If a `__Secure-` cookie arrives without `Secure`, or
over plain HTTP, the browser **silently drops it**. The attack it prevents:

1. An attacker gets your app to serve one response over plain HTTP —
   `http://layerflow.dev` before the redirect, a hostile network, a misconfigured
   proxy.
2. That response sets a `__Secure-better-auth.session_token` with a value the
   attacker chose.
3. Without the prefix, the browser would accept that cookie and drop your real
   one — session fixation, with no error anywhere.

With the prefix, step 2 produces a cookie the browser refuses, so the attack
fails silently and harmlessly.

`__Host-` is the stricter sibling — it additionally requires `path=/` and
**forbids** a `Domain` attribute, which means it can only ever be set for the
exact host. Better Auth defines it but this config does not use it, because
cross-subdomain sharing (below) requires a `Domain`.

### The cookie domain

```ts
// apps/api/src/auth/config.ts
/**
 * Cookie domain for cross-subdomain sessions. Explicit COOKIE_DOMAIN wins;
 * otherwise derived from WEB_URL/API_URL in production only. Returns
 * undefined for local dev (host-only cookies on localhost).
 *
 * Hardening: a cookie Domain the browser would reject (because the web host
 * is not inside it — e.g. a stale COOKIE_DOMAIN or API_URL left over from a
 * hosting migration) makes every Set-Cookie silently dropped, so users are
 * logged out on the very next request after a successful sign-in.
 */
export function deriveCookieDomain(env: Pick<Env, "NODE_ENV" | "COOKIE_DOMAIN" | "WEB_URL" | "API_URL">): string | undefined {
  const webHost = new URL(env.WEB_URL).hostname;
  let candidate: string | undefined;
  if (env.COOKIE_DOMAIN) {
    candidate = env.COOKIE_DOMAIN.startsWith(".") ? env.COOKIE_DOMAIN : `.${env.COOKIE_DOMAIN}`;
  } else if (env.NODE_ENV === "production") {
    const apiHost = new URL(env.API_URL).hostname;
    if (webHost === apiHost) return undefined; // same host — host-only cookie is fine
    const parent = sharedParentDomain(webHost, apiHost);
    if (parent) candidate = `.${parent}`;
  }
  if (!candidate) return undefined;
  return hostCovers(candidate, webHost) ? candidate : undefined;
}
```

Derives `.layerflow.dev` from `layerflow.dev` + `api.layerflow.dev` so both
hosts share the cookie. The last line is the hardening: **verify the candidate
actually covers the web host**, and fall back to host-only if not. A stale
`COOKIE_DOMAIN` from a previous host would otherwise be silently rejected by
the browser — sign-in would "succeed" and the user would be logged out on the
very next request. The test file `apps/api/src/auth/config.test.ts` covers
exactly this:

```ts
it("deriveCookieDomain refuses a stale COOKIE_DOMAIN that does not cover the web host", () => {
  // Stale env from a hosting migration — .onrender.com cannot be the Domain
  // of a layerflow.dev cookie; browsers would reject every Set-Cookie and
  // users would be logged out on the next request.
  expect(deriveCookieDomain({
    NODE_ENV: "production",
    COOKIE_DOMAIN: "onrender.com",
    WEB_URL: "https://layerflow.dev",
    API_URL: "https://layerflow-api.onrender.com",
  })).toBeUndefined();
});
```

In the current single-origin deployment (`layerflow.dev` serves both the web app
and the API) `webHost === apiHost`, so `deriveCookieDomain` returns `undefined`
and the cookie is host-only.

---

## OAuth 2.0 and OpenID Connect

### The authorization code flow

```
User                Browser              LayerFlow              Google
  |                    |                     |                     |
  |--click "Sign in    |                     |                     |
  |  with Google"------>|                     |                     |
  |                    |--GET /api/auth/sign-in/social-->|            |
  |                    |                     |--302 to accounts.google.com
  |                    |<--------------------|                     |
  |<--redirect----------|                     |                     |
  |                    |                     |<--user logs in, consents
  |                    |                     |<--302 ?code=…&state=…
  |                    |-----------------------------------------|
  |                    |--GET /api/auth/callback/google?code=…--->|  ← same-origin
  |                    |                     |                     |
  |                    |                     |--POST /token (code + secret)-->|
  |                    |                     |<--access_token + id_token--|
  |                    |                     |                     |
  |                    |                     |--verify id_token, upsert user
  |<--Set-Cookie: __Secure-better-auth.session_token-----------------|
```

Four properties that matter:

1. **`state`** is a CSRF token. The callback compares it to what was stored at
   the start. Without it, an attacker can feed your callback a code from *their*
   Google account and you will sign them in as themselves on your site.
2. **The token exchange happens server-to-server.** The browser never sees the
   client secret, and never sees the access token.
3. **The redirect URI must match exactly.** Not approximately — character for
   character. Google rejects a mismatch with `redirect_uri_mismatch`.
4. **The `id_token` is verified, not decoded.** Signature, issuer, audience,
   expiry. Decoding without verifying means anyone can mint a token.

### Why not the implicit flow

The implicit flow (`#access_token=…` in the URL fragment) is dead, and the
reasons are worth knowing because they explain the modern design:

| Problem | Why it is fatal |
|---|---|
| Token in the URL fragment | The fragment is not sent to servers but **is** visible to any script on the page — so an XSS steals the token immediately |
| No client authentication | Any client can redeem; the token is issued to whoever asks |
| Tokens could not be revoked before expiry | With no server record there is nothing to revoke |
| RFC 8252 (OAuth 2.0 Security BCP) | Deprecated it in favour of the code flow + PKCE |

PKCE — the current hardening on top of the code flow — matters mainly for
public clients (a mobile app, a SPA, a CLI) where there is no secret to keep.
Better Auth handles it internally.

### How Google is configured here

```ts
// apps/api/src/auth/index.ts
// Only register Google OAuth when real credentials are configured.
// Using "not_configured" as fallback caused 400 errors from Google's OAuth server.
socialProviders: {
  ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {}),
},
```

**Provider absent when credentials are missing**, rather than registered with a
placeholder. The comment records why: `"not_configured"` as a client id produced
`400`s from Google's OAuth server, which looked like a LayerFlow bug. Omitting
the key means email/password still works and no Google button is shown.

### The redirect URI has to be exactly right

```ts
// apps/api/src/auth/index.ts
/**
 * Better Auth instance — email/password + optional Google OAuth, sessions in Postgres.
 * Mounted at /api/auth/* in src/index.ts.
 * Google console redirect URI: {BETTER_AUTH_URL}/api/auth/callback/google — the
 * web host runs auth same-origin, so in production it is exactly
 * https://layerflow.dev/api/auth/callback/google (never api.layerflow.dev).
 */
```

And the API publishes the exact value it will use, so a mismatch is diagnosable
without reading logs:

```ts
// apps/api/src/app.ts
// Public endpoint — reveals which social providers are configured and the
// EXACT Google OAuth redirect URI the server will send. This must match a
// value registered in Google Cloud Console (Settings → Authorized redirect
// URIs), otherwise Google rejects sign-in with 400 redirect_uri_mismatch.
app.get("/api/auth-config", (c) => {
  return c.json({
    googleEnabled: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    authBaseUrl: env.BETTER_AUTH_URL,
    googleRedirectUri: `${env.BETTER_AUTH_URL}/api/auth/callback/google`,
  });
});
```

### Trusted origins

```ts
// apps/api/src/auth/index.ts
// Browser origins allowed to call the auth endpoints.
// In development, also accept private LAN hosts (Next.js "Network" URL).
trustedOrigins: async (request) => {
  const base = buildTrustedOrigins(env);
  if (env.NODE_ENV === "production") return base;
  const origin = request?.headers?.get?.("origin");
  if (!origin) return base;
  try {
    const { hostname, protocol } = new URL(origin);
    const isLocal =
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname.startsWith("192.168.") ||
      hostname.startsWith("10.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname);
    if (isLocal && (protocol === "http:" || protocol === "https:")) {
      return [...base, origin];
    }
  } catch {
    // ignore
  }
  return base;
},
```

**Production returns a fixed list** — the dynamic branch is unreachable. The
private-LAN check exists only so that opening Next's "Network" URL
(`http://192.168.1.5:3000`) from a phone during development works. That pattern
check is the actual CSRF defence for the auth endpoints, which is why it is
`localhost`, `127.0.0.1`, `::1`, `192.168.*`, `10.*`, and `172.16–31.*` only —
never a wildcard.

The base list is built in `auth/config.ts`:

```ts
export function buildTrustedOrigins(
  env: Pick<Env, "NODE_ENV" | "CORS_ORIGINS" | "WEB_URL" | "API_URL">,
): string[] {
  const normalize = (u: string) => new URL(u).origin;
  const origins = [
    ...env.CORS_ORIGINS.map(normalize),
    normalize(env.WEB_URL),
    normalize(env.API_URL),
  ];
  // …
  return [...new Set(origins)];
}
```

"Deduplicated, no wildcards" — the `Set` is load-bearing.

---

## `BETTER_AUTH_URL` must equal `WEB_URL`

This caused a real production bug and it is worth understanding mechanically
rather than memorising.

From `infra/README.md`:

> **`BETTER_AUTH_URL` must be `WEB_URL`, not `api.layerflow.dev`.** This is the
> single most common cause of "logged in on the page but every API call 401s".
> Cookies are issued for one origin.

And `docs/DEPLOYMENT.md` puts it in the troubleshooting table:

> Site loads, every API call 401s | `BETTER_AUTH_URL` ≠ `WEB_URL`, or the secret
> differs between containers

### Why

`BETTER_AUTH_URL` is `baseURL` in the Better Auth config:

```ts
export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  // …
});
```

It determines three things at once:

| Use | Consequence of it being wrong |
|---|---|
| **The `Set-Cookie` origin** | The cookie is issued for `api.layerflow.dev`, and the browser at `layerflow.dev` never sends it |
| **The OAuth `redirect_uri`** | Google rejects it with `400 redirect_uri_mismatch` unless `api.layerflow.dev/api/auth/callback/google` is registered |
| **`trustedOrigins` derivation** | The web origin may not be in the list, so cross-origin auth calls are rejected |

The chain, concretely, for the historical bug:

1. `BETTER_AUTH_URL = https://api.layerflow.dev`, `WEB_URL = https://layerflow.dev`.
2. The user signs in on `layerflow.dev`. The browser POSTs to the auth route.
3. Better Auth issues `Set-Cookie` scoped to the `api.layerflow.dev` host.
4. The browser stores it — for `api.layerflow.dev`, which the user never visits.
5. The page then calls `/api/jobs` **same-origin** (`layerflow.dev`). That
   request carries **no session cookie**.
6. `requireAuth` sees no session and returns `401`.

Sign-in "worked". Every subsequent API call fails. The dashboard shows an empty
state and looks like a backend outage.

The defense in depth is that the app **forces the value in production**:

```ts
// apps/web/app/api/lf-health/route.ts
// Same-origin hardening: never let a stale BETTER_AUTH_URL (e.g.
// https://api.layerflow.dev) drive the Google redirect_uri. The web host
// is the auth origin, so the auth base URL must equal WEB_URL.
} else if (process.env.NODE_ENV === "production") {
  process.env.BETTER_AUTH_URL = process.env.WEB_URL ?? process.env.BETTER_AUTH_URL;
}
```

So `WEB_URL` wins unconditionally in production, and a stale
`BETTER_AUTH_URL` cannot break OAuth. It is still validated at boot —
`apps/api/src/config/env.ts` requires `BETTER_AUTH_URL: z.url()` — because a
missing value must fail loudly rather than silently.

**The single-origin architecture is the real fix.** `docs/STATUS.md` records
why it matters:

> Why one origin: Next mounts the Hono app in-process, so there is one session
> cookie and no CORS. The split that existed before (API on one host, frontend
> on another) forced `BETTER_AUTH_SECRET` to be byte-identical in two places and
> produced constant 401s.

---

## Two authentication mechanisms

| | Session | API key |
|---|---|---|
| Middleware | `requireAuth` | `requireApiKey` |
| Mounted on | `/api/*` (most routers) | `/v1/*` |
| Credential | `__Secure-better-auth.session_token` cookie | `Authorization: Bearer lf_live_…` |
| Resolves to | `userId` + `workspaceId` | `workspaceId` (+ `apiKeyId`), `userId` is `""` |
| Caller | browser | `lf` CLI, scripts, MCP clients |
| Revocation | delete the `sessions` row | set `revokedAt` |

### The session path

```ts
// apps/api/src/middleware/auth.ts
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) {
    throw new AppError(401, "unauthorized", "Sign in required");
  }
  // …
};
```

### The API key path

```ts
// apps/api/src/middleware/api-key-auth.ts
/**
 * Bearer API-key guard for /v1/* routes.
 * Expects: Authorization: Bearer lf_live_...
 */
export const requireApiKey: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header("authorization") ?? c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) {
    throw new AppError(401, "unauthorized", "Missing or invalid Authorization Bearer token");
  }
  const secret = header.slice("Bearer ".length).trim();
  if (!secret.startsWith("lf_live_")) {
    throw new AppError(401, "unauthorized", "Expected a LayerFlow API key (lf_live_…)");
  }

  const key = await findApiKeyBySecret(secret);
  if (!key) {
    throw new AppError(401, "unauthorized", "Invalid or revoked API key");
  }

  c.set("userId", "");
  c.set("workspaceId", key.workspaceId);
  c.set("apiKeyId", key.id);
  c.set("apiKeyProjectId", key.projectId);

  // Fire-and-forget last-used stamp
  void touchApiKeyLastUsed(key.id);

  await next();
};
```

Four things to notice:

| Detail | Why |
|---|---|
| **Two header casings** | `c.req.header()` is case-insensitive in Hono, but the code checks both explicitly — defensive, and it costs nothing. |
| **The `lf_live_` prefix is checked before the lookup** | A malformed key never reaches the database. It also makes a pasted Google access token fail fast with a useful message. |
| **`userId` is `""`, not a real id** | An API key is a *workspace* credential, not a *user* credential. The gateway logs it as `"gateway"`. Making this a real user id would let a key impersonate a person for audit purposes. |
| **`touchApiKeyLastUsed` is `void`ed** | Fire-and-forget. A write on the hot path of every gateway request would add latency for a cosmetic field. |

### The hybrid

`requireSyncAuth` accepts **either**, because the CLI sync protocol is used from
a browser dashboard too:

```ts
// apps/api/src/middleware/auth-sync.ts
/**
 * Auth guard for the CLI sync protocol (/api/v1/sync/*).
 *
 * Accepts either:
 *   - a session cookie (web dashboard), or
 *   - a workspace API key (Authorization: Bearer lf_live_...) for the CLI.
 *
 * Attaches { userId, workspaceId, apiKeyId } to the context. The CLI has no
 * session, so userId is empty for API-key traffic.
 */
```

Note that it uses `X-Forwarded-For`-independent identity for the rate limit
(`keyFn` on `workspaceId`) and has a much higher ceiling:

```ts
const SYNC_RPM = 1200;
```

Sync is a bulk protocol; 60/min would break a legitimate client.

---

## The middleware chain

`requireAuth` does four things in order, and the order is the design:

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

### Step 1 — session → userId

Straightforward. No session, `401`.

### Step 2 — userId → workspaceId

This is the tenancy resolution, and it is where a lot of subtle decisions live.

| Choice | Reasoning |
|---|---|
| `X-LF-Workspace` may select a workspace | A UI workspace switcher is one header away; no round trip needed. |
| **Membership is verified server-side** | `and(eq(m.userId, session.user.id), eq(m.workspaceId, requestedWorkspace))`. A foreign id finds nothing. |
| Foreign ids are **ignored, not rejected** | A stale `X-LF-Workspace` from a stale tab falls back to the default workspace instead of a hard error. |
| Default = **oldest membership** | `orderBy(asc(m.createdAt))`. The first workspace a user creates is the one they come back to. |

The comment in `docs/SECURITY.md` states the contract:

> Callers may select a workspace with `X-LF-Workspace`; membership is verified
> server-side, foreign IDs are ignored.

Note what "ignored" means concretely: `membership` is `undefined`, so the code
falls through to `onboardNewUser(session.user)` — which returns the existing
workspace because the user already has one:

```ts
export async function onboardNewUser(user: { id: string; name: string }): Promise<string> {
  const existing = await db.query.workspaceMembers.findFirst({
    where: (m, { eq }) => eq(m.userId, user.id),
  });
  if (existing) return existing.workspaceId;
  // … create …
}
```

**No workspace switch is possible via the header.** A user with two workspaces
who sends `X-LF-Workspace: <someone else's>` gets their own oldest workspace.
That is the entire cross-tenant attack surface for this header, and it is closed.

### Step 3 — `onboardNewUser` as a self-heal

```ts
// apps/api/src/auth/index.ts
databaseHooks: {
  user: {
    create: {
      // First sign-up (Google or email/password) → default workspace,
      // membership, settings, budget, and the 9 default domains.
      after: async (user) => {
        try {
          await onboardNewUser(user);
          trackEvent({ /* … */ });
        } catch (err) {
          // Don't fail the signup; requireAuth also self-heals missing workspaces.
          logger.error({ err, userId: user.id }, "onboarding after signup failed");
        }
      },
    },
  },
```

Two layers, deliberately:

1. The **after-signup hook** does the work. It is wrapped in try/catch so a
   failure never fails the signup — a user with no workspace is recoverable; a
   user whose signup 500'd is not.
2. `requireAuth` **heals on the next request**. If onboarding failed for any
   reason — a database blip, a migration that had not run — the first API call
   fixes it.

This is the pattern to copy for any multi-row creation triggered by an event:
do it eagerly, catch the error, and provide a lazy repair path.

`onboardNewUser` is one transaction:

```ts
const workspaceId = await db.transaction(async (tx) => {
  const firstName = user.name.trim().split(/\s+/)[0] || "My";
  const [workspace] = await tx.insert(workspaces).values({
    ownerUserId: user.id,
    name: `${firstName}'s Workspace`,
    slug: createId("wsl"), // opaque unique slug; users can rename later
  }).returning();

  await tx.insert(workspaceMembers).values({ workspaceId: workspace.id, userId: user.id, role: "owner" });
  await tx.insert(workspaceSettings).values({ workspaceId: workspace.id });
  await tx.insert(budgets).values({
    workspaceId: workspace.id,
    period: currentPeriod(),
    monthlyLimitMicro: DEFAULT_MONTHLY_LIMIT_MICRO,
  });
  await tx.insert(domains).values(DEFAULT_DOMAINS.map((d, i) => ({ workspaceId: workspace.id, /* … */, sortOrder: i })));

  return workspace.id;
});
```

Workspace + membership + settings + budget + 9 domains, atomically. A partial
onboarding that created a workspace with no membership row would leave a user
who exists, can sign in, and has no tenant — the exact state `requireAuth`
would then try to heal, unsuccessfully. One transaction removes the state.

### Step 4 — rate limiting, inside auth

`requireAuth` applies the 600 req/min per-user backstop itself:

```ts
/**
 * Default per-user ceiling for every authenticated /api/* request.
 * Route-specific limits (spend-heavy endpoints) may be stricter; this is the
 * last-resort global backstop so no endpoint is ever completely unthrottled.
 */
const DEFAULT_USER_RPM = 600;
```

Putting it inside `requireAuth` rather than in `app.ts` is a design choice: it
can only be skipped by not authenticating, and it keys on `userId` which is only
known after the session resolves. The comment says the intent — *no endpoint is
ever completely unthrottled*.

---

## Multi-tenancy

### The schema

`apps/api/src/db/schema/tenancy.ts` is 118 lines and contains the whole model.

```ts
export const workspaces = pgTable("workspaces", {
  id: idColumn("ws"),
  ownerUserId: text("owner_user_id").notNull().references(() => users.id),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ...timestamps,
});

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    id: idColumn("wsm"),
    workspaceId: text("workspace_id").notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<"owner" | "admin" | "member">().notNull().default("member"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("workspace_members_workspace_user_uq").on(t.workspaceId, t.userId),
    index("workspace_members_user_id_idx").on(t.userId),
  ],
);

export const invitations = pgTable("invitations", {
  id: idColumn("inv"),
  workspaceId: text("workspace_id").notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").$type<"admin" | "member">().notNull().default("member"),
  token: text("token").notNull().unique(),
  invitedByUserId: text("invited_by_user_id").notNull().references(() => users.id),
  status: text("status").$type<"pending" | "accepted" | "revoked" | "expired">()
    .notNull().default("pending"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ...timestamps,
});
```

| Table | Purpose | Key constraints |
|---|---|---|
| `workspaces` | the tenant | `slug` unique |
| `workspace_members` | who is in it, and with what role | unique `(workspaceId, userId)` — no duplicate memberships |
| `invitations` | pending access grants | `token` unique, `expiresAt` required |
| `subscriptions` | billing state | unique on `workspaceId` — one subscription per workspace |
| `billingEvents` | webhook idempotency | unique `eventId` |
| `entitlements` | per-workspace feature flags | unique `(workspaceId, key)` |

Two index details that are about *performance of the auth check*, not
correctness: `workspace_members_user_id_idx` exists because `requireAuth` looks
up memberships **by user id** on every request. And `uniqueIndex` on
`(workspaceId, userId)` is a database-enforced invariant, not a convention —
a race between two concurrent invite-accepts cannot produce two memberships.

### Every table in the hot path has `workspace_id`

```ts
// apps/api/src/db/schema/jobs.ts
export const jobs = pgTable("jobs", {
  id: idColumn("job"),
  workspaceId: text("workspace_id").notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  // …
}, (t) => [
  index("jobs_workspace_id_idx").on(t.workspaceId),
  index("jobs_workspace_state_idx").on(t.workspaceId, t.state),
  index("jobs_workspace_created_idx").on(t.workspaceId, t.createdAt),
]);
```

`workspaceId` is `notNull()` with a foreign key and `onDelete: "cascade"` —
delete the workspace, its jobs go. Three indexes, and every one is
**workspace-led**, because every query filters by workspace first.

The same pattern in `jobAgents`, `jobHandoffs`, `jobApprovals`,
`apiKeys`, `providerKeys`, `domains`, `projects`, `files`, `agents`,
`budgets`, `usageLedger`, `usageRollups`, `emailEvents`, `syncDevices`,
`syncOperations`.

Two job tables deliberately do **not** carry `workspace_id`:
`job_blackboard` and `job_dependencies`. Both are reachable only through a
`jobId`, and every read path calls `assertJob(workspaceId, jobId)` first:

```ts
// apps/api/src/services/jobs/blackboard.ts
async function assertJob(workspaceId: string, jobId: string): Promise<void> {
  const row = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
    columns: { id: true },
  });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
}
```

That is an acceptable trade — one indexed lookup instead of a denormalised
column that could drift — but it is a **different rule** from every other table,
so it is worth knowing about.

### The rule

> **Scope every query by `workspaceId`. A missed filter is a cross-tenant data
> leak.**

This is the single most important rule in the codebase. A missing filter is not
a bug that produces a stack trace; it is a bug that returns another customer's
data with a `200`.

Real queries, showing the filter:

```ts
// apps/api/src/services/jobs/jobs.ts
export async function getJob(workspaceId: string, jobId: string): Promise<JobDto> {
  const row = await db.query.jobs.findFirst({
    where: and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)),
  });
  if (!row) throw new AppError(404, "job_not_found", `No job ${jobId}`);
  return toJobDto(row);
}

export async function listJobs(workspaceId: string, query: Partial<ListJobsQuery> = {}) {
  const parsed = listJobsQuerySchema.parse(query);
  const conditions = [eq(jobs.workspaceId, workspaceId)];   // ← always first
  if (parsed.state) conditions.push(eq(jobs.state, parsed.state));
  if (parsed.origin) conditions.push(eq(jobs.origin, parsed.origin));
  // …
}
```

```ts
// apps/api/src/services/jobs/approvals.ts
export async function listApprovals(workspaceId: string, jobId: string, status?: JobApprovalStatus) {
  const rows = await db.select().from(jobApprovals).where(
    and(
      eq(jobApprovals.workspaceId, workspaceId),   // ← not optional
      eq(jobApprovals.jobId, jobId),
      ...(status ? [eq(jobApprovals.status, status)] : []),
    ),
  ).orderBy(desc(jobApprovals.createdAt));
  return rows.map(toDto);
}
```

```ts
// apps/api/src/services/keys/provider-keys.ts
export async function revokeProviderKey(workspaceId: string, id: string): Promise<ProviderKey> {
  const [row] = await db
    .update(providerKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(providerKeys.id, id),
        eq(providerKeys.workspaceId, workspaceId),   // ← on UPDATE, too
        isNull(providerKeys.revokedAt),
      ),
    )
    .returning();
  if (!row) throw new AppError(404, "not_found", "Provider key not found");
  return toProviderKeyDto(row);
}
```

**The filter belongs on `UPDATE` and `DELETE` too**, not just `SELECT`. Revoking
someone else's key by id is a write you did not authorise; the `WHERE` clause is
what stops it.

#### The defence that is not a `WHERE` clause: RLS

There is no Postgres row-level security in this schema. Isolation is entirely
the application passing `workspaceId` correctly. That is worth stating plainly:
**the database will not catch a missing filter for you.** The mitigations are
the code convention, the tests, and the smoke test below.

### How tenant isolation is tested

**Unit level** — `apps/api/src/test/tenant-isolation.test.ts` creates two
sessions and asserts they cannot see each other's rows:

```ts
it("sessions from workspace A cannot access messages from workspace B", async () => {
  const sessionA = await createTestSession({ name: "Alice", email: "alice@test.dev" });
  const sessionB = await createTestSession({ name: "Bob", email: "bob@test.dev" });

  const [bSession] = await db.insert(aiChatSessions).values({
    workspaceId: sessionB.workspaceId, userId: sessionB.userId,
    title: "Bob's secret", source: "new", autoSwitch: true,
  }).returning();

  const aSessions = await db.query.aiChatSessions.findMany({
    where: (s, { eq }) => eq(s.workspaceId, sessionA.workspaceId),
  });
  expect(aSessions.find((s) => s.id === bSession.id)).toBeUndefined();

  const aLookup = await db.query.aiChatSessions.findFirst({
    where: (s, { and, eq }) => and(eq(s.id, bSession.id), eq(s.workspaceId, sessionA.workspaceId)),
  });
  expect(aLookup).toBeUndefined();
});
```

Same shape for files and agents. Each test builds the "forged" query explicitly —
the one you would write if you forgot the filter — and asserts it returns
nothing.

**Product level** — `apps/api/scripts/smoke-product.ts` goes through the real
public URL, signs up for real, and does the same thing over HTTP:

```ts
// ── tenant isolation: a different user must not see the job ──
const other = await fetch(`${BASE}/api/auth/sign-up/email`, {
  method: "POST",
  headers: origin,
  body: JSON.stringify({ email: `other_${Date.now()}@layerflow.dev`, password, name: "Other" }),
});
const otherCookie = (other.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const leak = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: { cookie: otherCookie } });
check("job is tenant-isolated", !leak.ok, `HTTP ${leak.status}`);
```

This is the version that matters most, because it tests the *whole* chain:
cookie → session → workspace resolution → query filter → status code. A unit
test can prove the query is scoped; only this proves the middleware put the
right `workspaceId` on the context.

The file's header explains why this exists alongside the unit tests:

> Everything here goes through the public URL, signs up for real, and
> exercises the product rather than the plumbing. Unit tests say a function
> returns the right value; this says a person can use the thing.

### 404, not 403, and why it matters

When a user requests another workspace's job, the response is `404`, not `403`.
The `workspaceId` filter is in the `WHERE` clause, so there is no branch that
*could* return `403` — a foreign row is simply not found.

**The reason: `403` confirms existence.** Consider the alternative:

| Response | What an attacker learns |
|---|---|
| `404` | "No such job." Ambiguous: it does not exist, or it is not mine. |
| `403` | "Job `job_abc123` exists and belongs to someone else." Free confirmation that the id is real. |

Ids here are `createId("job")` — 16 random bytes from `node:crypto`, base-36
encoded, so guessing is infeasible. But *leaked* ids are common: they appear in
logs, in shared links, in a screenshot, in a bug report. Given a leaked id,
`403` turns it into a confirmation, and `404` does not.

This is the standard mitigation for **enumeration** — inferring the existence of
resources you cannot read by watching the status code differ. It costs nothing
here, because a `404` is already the natural outcome of the filter.

There is one deliberate exception, and it is not about a foreign tenant — it is
about a caller asking for a workspace they are not a member of:

```ts
// apps/api/src/routes/workspace/workspaces.ts
// PATCH /api/workspaces/:id (rename)
if (id !== workspaceId) {
  throw new AppError(403, "forbidden", "You do not have access to this workspace");
}
```

Here `403` is right: the id is the caller's *own* workspace (it came from
`c.get("workspaceId")`), so there is no existence to leak — the client already
knows.

---

## Roles and permissions

Three distinct systems. Confusing them is the most common auth bug in a codebase
this size.

### 1. Workspace roles — `owner`, `admin`, `member`

```ts
// apps/api/src/routes/team/team.ts
/**
 * Team management + RBAC.
 *
 * Roles: owner (created the workspace, cannot be demoted/removed),
 * admin (invite/revoke/manage roles/remove members), member (read-only).
 *
 * Invites are token-based: {APP_URL}/team?invite=<token>. Accepting requires
 * an authenticated session — sign up first, then open the invite link again.
 */
```

```ts
/** Role guard: throws unless the caller holds at least the given role. */
async function requireRole(c: Context<AppEnv>, min: "owner" | "admin" | "member") {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const membership = await db.query.workspaceMembers.findFirst({
    where: (m, { and, eq }) => and(eq(m.workspaceId, workspaceId), eq(m.userId, userId)),
  });
  const role = membership?.role ?? "member";
  if (min === "owner" && role !== "owner") {
    throw new AppError(403, "forbidden", "Owner permission required");
  }
  if (min === "admin" && role !== "owner" && role !== "admin") {
    throw new AppError(403, "forbidden", "Admin permission required");
  }
  return { role, membership };
}
```

The default is `"member"` when there is no membership row — fail closed. Note
this is a local helper, not middleware: it needs the context, and it is applied
per route:

```ts
// POST /api/team/invitations — admin+.
teamRouter.post("/invitations", async (c) => {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  await requireRole(c, "admin");
```

### Invitations

Token-based, with a TTL and three validity checks on accept:

```ts
// apps/api/src/routes/team/team.ts
// POST /api/team/invitations/accept — authenticated user joins the workspace.
teamRouter.post("/invitations/accept", async (c) => {
  const body = acceptInvitationRequestSchema.parse(await c.req.json());

  const invitation = await db.query.invitations.findFirst({
    where: (inv, { eq }) => eq(inv.token, body.token),
  });
  if (!invitation) throw new AppError(404, "not_found", "Invitation not found");
  if (invitation.status !== "pending") throw new AppError(409, "invitation_used", "This invitation is no longer valid");
  if (invitation.expiresAt.getTime() < Date.now()) {
    throw new AppError(410, "invitation_expired", "This invitation has expired");
  }
  // …
  if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    throw new AppError(403, "forbidden", "This invitation was sent to a different email");
  }
```

| Check | Why it is there |
|---|---|
| token must exist | `404` — do not confirm the token's existence to an unauthenticated caller |
| status must be `pending` | One-time use. `409`, because the conflict is with a prior decision. |
| `expiresAt` in the future | `410 Gone` — it existed and is now permanently invalid. Distinct from `404`. |
| **Email must match** | Without this, anyone who obtains an invite link joins the workspace. The invite is addressed to a person. |

Token generation uses `crypto.randomBytes`, not a UUID:

```ts
const token = `lfinv_${randomBytes(24).toString("hex")}`;
const expiresAt = new Date(Date.now() + INVITE_TTL_MS);   // 7 days
```

24 bytes = 192 bits of entropy, prefixed so it is identifiable in a log. The
invite URL is `{WEB_URL}/team?invite=<token>` — note `getEnv().WEB_URL`, not a
hardcoded host.

### 2. Admin — an email allowlist

```ts
// apps/api/src/middleware/admin.ts
/**
 * Email allowlist check. Mount after `requireAuth` so userId/workspaceId
 * are already on the context.
 */
export const requireAdminEmail: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) {
    throw new AppError(401, "unauthorized", "Sign in required");
  }
  if (!isAdminEmail(session.user.email)) {
    throw new AppError(403, "forbidden", "Not authorized");
  }
  await next();
};
```

**It is an email allowlist, not a role.** This is a different trust model from
workspace roles: admin rights are global, not per-tenant, so there is no
workspace to scope them to.

The list:

```ts
// apps/api/src/config/admin.ts
/**
 * Admin email allowlist. Override with comma-separated `ADMIN_EMAILS`
 * (e.g. `rjdhav67@gmail.com,other@example.com`). Defaults to the
 * product owner address so access works without extra env setup.
 */
export function getAdminEmails(): string[] {
  const raw = getEnv().ADMIN_EMAILS?.trim();
  if (!raw) {
    return [...DEFAULT_ADMIN_EMAILS];
  }
  const parsed = raw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_ADMIN_EMAILS];
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return getAdminEmails().includes(email.trim().toLowerCase());
}
```

| Detail | Why |
|---|---|
| Compared **lowercased on both sides** | `isAdminEmail` lowercases the input; `getAdminEmails` lowercases the env. `ADMIN_EMAILS=me@x.com` must match `ME@X.com`. |
| `if (!email) return false` | A user with a null email is not an admin. Fail closed on a type gap. |
| Default to `DEFAULT_ADMIN_EMAILS` | `["rjdhav67@gmail.com"]`, from `packages/contracts/src/admin.ts`. Works with no env setup. |
| Empty parse falls back to the default | `ADMIN_EMAILS=","` must not silently disable admin access. |

The middleware is used in exactly two places, and both mount it **after**
`requireAuth`:

```ts
// apps/api/src/routes/admin/analytics.ts
export const adminRouter = new Hono<AppEnv>();
adminRouter.use(requireAuth);
adminRouter.use(requireAdminEmail);

// GET /api/admin/analytics
adminRouter.get("/analytics", async (c) => { /* … */ });
```

```ts
// apps/api/src/routes/admin/security.ts
export const adminSecurityRouter = new Hono<AppEnv>();
adminSecurityRouter.use(requireAuth);
adminSecurityRouter.use(requireAdminEmail);

// GET /api/admin/security/audit?limit=100&workspaceId=...
adminSecurityRouter.get("/security/audit", async (c) => { /* … */ });

// POST /api/admin/security/rotate-provider-keys  { newKekHex }
adminSecurityRouter.post("/security/rotate-provider-keys", async (c) => { /* … */ });
```

Those two endpoints are why this is an email allowlist and not a role: rotating
the entire BYOK vault is not a workspace-scoped action.

### 3. Agent permission ceilings — attenuation

This is the most interesting of the three, and it is fully documented in
[services/jobs/permissions.ts](07-security.md) but the shape belongs here:

```ts
// apps/api/src/services/jobs/permissions.ts
/**
 * PERMISSION ATTENUATION — Rule 1 of the multi-agent contract.
 *
 * A child participant may only ever NARROW what its parent holds.
 *
 * This is the guarantee a security-conscious buyer asks for: a compromised
 * or misbehaving agent cannot escalate its own reach. If the coder agent is
 * read-only, no amount of prompting, context injection or tool misuse gets it
 * write access — the gateway rejects it, because the write is not in its set.
 *
 * The inverse is deliberately a hard error, not a warning. Silently widening
 * a permission set is exactly the bug this module exists to prevent.
 */
```

Format is `"<action>:<resource>"`, and the action list is closed:

```ts
/** Permission string format: "<action>:<resource>", e.g. "write:users". */
export type Permission = string;

/** Actions a participant can hold. Anything not listed cannot be granted. */
export const PERMISSION_ACTIONS = ["read", "write", "delete", "execute", "admin"] as const;
```

Enforcement is a hard `403` naming exactly what was refused:

```ts
if (bad.length > 0) {
  throw new AppError(
    403,
    "permission_escalation",
    `A child agent may only narrow its parent's permissions. Refused: ${bad.join(", ")}. ` +
      `Held: ${current === null ? "(unrestricted root)" : current.length > 0 ? current.join(", ") : "(nothing — this step may use no tools)"}`,
  );
}
```

### The other permission model

There is a separate, older system in `services/agents/permissions.ts` with
five levels (`allow_always`, `allow_once`, `allow_session`, `deny`,
`blocked`). It is **not** the same model. The orchestrator imports it under an
alias, and the comment explains why:

```ts
// apps/api/src/services/jobs/orchestrator.ts
// The agent tool policy lives in services/agents/permissions.ts and returns a
// richer result (level + requiresApproval). The jobs permissions module
// exports a same-named boolean check — importing the wrong one silently drops
// the approval gate, so this alias is deliberate.
import { checkToolPermission as checkAgentToolPolicy } from "../agents/permissions";
```

Two `checkToolPermission` exports with the same name and different return
types. The alias is load-bearing.

---

## Plan limits — entitlements, not authentication

`apps/api/src/middleware/plan-limits.ts` is the fourth layer, and it is a
different *kind* of check from the first three.

```ts
/**
 * Plan-based feature access for managed-mode AI calls.
 *
 * When LayerFlow uses its own platform keys (not BYOK), the user's plan
 * determines what they can access:
 *
 *   free    → only free-tier providers (groq, gemini)
 *   pro     → all providers including flagship (openai, anthropic)
 *
 * If billing is not configured yet, all managed calls are allowed (beta mode).
 * BYOK calls are never gated — the user pays the provider directly.
 */

const PLAN_PROVIDER_ACCESS: Record<string, Set<string>> = {
  free: new Set(["groq", "google"]),
  pro: new Set(["groq", "google", "deepseek", "kimi", "xai", "openai", "anthropic", "openrouter", "opencode"]),
};
```

```ts
export async function canUseManagedProvider(
  workspaceId: string,
  provider: string,
  hasByok: boolean,
): Promise<{ allowed: boolean; reason?: string; plan: string }> {
  // BYOK is always allowed — user pays provider directly.
  if (hasByok) {
    return { allowed: true, plan: "byok" };
  }

  // Beta mode: billing not configured → everything allowed.
  if (!isBillingConfigured()) {
    return { allowed: true, plan: "beta" };
  }

  const sub = await getCurrentSubscription(workspaceId);
  const plan = sub.active ? sub.plan : "free";
  const allowedProviders = PLAN_PROVIDER_ACCESS[plan] ?? PLAN_PROVIDER_ACCESS.free;

  if (allowedProviders.has(provider)) {
    return { allowed: true, plan };
  }

  return {
    allowed: false,
    reason: `Your ${plan} plan doesn't include ${provider} managed access. Add your own ${provider} API key (BYOK) ${plan === "free" ? "or upgrade to Pro" : ""} to unlock it.`,
    plan,
  };
}
```

### The three-layer distinction

| Question | Middleware | Answer |
|---|---|---|
| Who are you? | `requireAuth` / `requireApiKey` | session or key |
| What may you do here? | `requireAdminEmail`, `requireRole`, `assertCanNarrow` | membership, role, permission ceiling |
| What may you *buy*? | `canUseManagedProvider`, `canExportCostReports` | plan |

The third is not a security boundary — it is a business rule. Three consequences
that follow from it not being security:

1. **Beta mode allows everything.** `isBillingConfigured()` false → all providers.
   A test that sets no billing key gets unrestricted access by design.

2. **BYOK is never gated.** The user pays the provider directly, so there is
   nothing for LayerFlow to meter. Gating it would penalise the behaviour the
   product is trying to encourage.

3. **The refusal is upsell, not a wall.** The `reason` string ends with *"Add your
   own {provider} API key (BYOK) **or upgrade to Pro** to unlock it"* — it tells
   the user both ways forward.

And the same file, in the same shape:

```ts
/**
 * Cost report export is a Pro feature: free users are denied when billing is
 * configured. In beta mode (billing not configured) everything is allowed,
 * matching the rest of the plan-gated features.
 */
export async function canExportCostReports(
  workspaceId: string,
): Promise<{ allowed: boolean; plan: string; reason?: string }> {
```

### The related `entitlements` table

`tenancy.ts` also carries a general mechanism:

```ts
export const entitlements = pgTable("entitlements", {
  id: idColumn("ent"),
  workspaceId: text("workspace_id").notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  /** e.g. "max_prompts", "max_members", "gateway_enabled" */
  key: text("key").notNull(),
  /** Numeric limit when applicable; null = unlimited/boolean entitlement. */
  limitValue: integer("limit_value"),
  meta: jsonb("meta"),
  ...timestamps,
}, (t) => [uniqueIndex("entitlements_workspace_key_uq").on(t.workspaceId, t.key)]);
```

Key/value with a numeric limit, unique per workspace per key. `PLAN_PROVIDER_ACCESS`
is the plan-based version of this; the table is the general one. Note that
`canUseManagedProvider` does **not** consult `entitlements` — the table exists and
is schema-defined, but the plan gate reads the subscription. Worth knowing if
you are looking for where entitlements are enforced.

---

## Adding a protected route — the checklist

1. **Which auth?** `requireAuth` for a session (almost everything), or
   `requireApiKey` for a machine endpoint.
2. **Get `workspaceId` from the context.** Never from the body, the query, or a
   path parameter. `c.get("workspaceId")` — always.
3. **Scope every query.** Pass `workspaceId` into the service function; make it a
   required parameter so TypeScript enforces it. Every service in `services/jobs/`
   and `services/keys/` takes `workspaceId` as its first argument for exactly this
   reason.
4. **Add a role check** if it mutates shared state: `await requireRole(c, "admin")`.
5. **Add a rate limit.** Starts cost money — use a tighter number than 120.
6. **Do not accept a `workspaceId` from the client.** `X-LF-Workspace` is
   verified server-side; a body field is not verified at all.
7. **Test both users.** Assert the other user gets a 404, not a 403 and not a 200.

---

## A summary to remember

| Topic | The point |
|---|---|
| Authn vs authz | *who are you* (session/key) vs *what may you do* (membership, role, permission) |
| Password hashing | one-way, salted, slow — because a DB leak is the likely exposure |
| bcrypt / scrypt / Argon2id | scrypt and Argon2 are memory-hard; GPU cracking collapses |
| Better Auth uses scrypt | `node:crypto` on the libuv pool; `@noble/hashes` fallback |
| `maxPasswordLength: 128` | scrypt/bcrypt truncate at 72 bytes — a bound turns silent truncation into a validation error |
| Sessions vs JWT | a JWT cannot be revoked without a denylist; this product must be able to revoke |
| `sessions.token` is `unique()` | it is the lookup key on every authenticated request |
| `expiresIn` 30 days | the maximum, from the last refresh |
| `updateAge` 1 day | sliding — 30 days of *inactivity*, not 30 days from sign-in |
| `cookieCache.maxAge` 5 min | signed cookie answers `getSession` without a DB hit; **revocation has a 5-min worst case** |
| `httpOnly` | the reason an XSS cannot steal the session |
| `sameSite: "lax"` | works across subdomains *and* blocks the cookie on cross-site POSTs |
| `__Secure-better-auth.session_token` | cookie-name prefix; the browser rejects the cookie without `Secure` |
| Why `__Secure-` matters | blocks session fixation via a plain-HTTP `Set-Cookie` |
| `deriveCookieDomain` | `.layerflow.dev` so web + api share it; verifies it covers the web host |
| Stale `COOKIE_DOMAIN` | a Domain the browser rejects means every `Set-Cookie` is silently dropped |
| OAuth code flow | 4 properties: `state` is CSRF, exchange is server-side, redirect_uri is exact, id_token is verified |
| No implicit flow | token in the fragment is readable by any script; RFC 8252 deprecated it |
| `state` parameter | without it, an attacker feeds your callback their own code |
| Google registered only when configured | `"not_configured"` as a client id caused 400s from Google |
| `/api/auth-config` | publishes the exact redirect URI so `redirect_uri_mismatch` is diagnosable |
| `BETTER_AUTH_URL` = `WEB_URL` | cookies are issued for one origin; mismatch = sign-in works, every call 401s |
| The lf-health route forces it | `process.env.BETTER_AUTH_URL = process.env.WEB_URL` in production |
| One origin | one cookie, no CORS, and `BETTER_AUTH_SECRET` cannot drift between containers |
| `requireApiKey` | `lf_live_` prefix checked before any DB hit; `userId` is `""` — a key is a *workspace* credential |
| `requireSyncAuth` | accepts either credential; 1200 rpm because sync is a bulk protocol |
| `X-LF-Workspace` | membership verified server-side; foreign ids **ignored**, not rejected |
| Default workspace | oldest membership (`orderBy(asc(createdAt))`) |
| `onboardNewUser` | workspace + membership + settings + budget + 9 domains, one transaction |
| Self-healing onboarding | the after-signup hook is try/caught; `requireAuth` repairs on the next request |
| **Scope every query by `workspaceId`** | a missed filter is a cross-tenant leak with a 200 |
| No row-level security | the database will *not* catch a missing filter — only the convention and the tests do |
| Filter on UPDATE/DELETE too | `revokeProviderKey` scopes the `WHERE`, not just the `SELECT` |
| Tenant isolation tests | unit: build the forged query, assert nothing. E2E: `smoke-product.ts` signs up two users |
| `404` not `403` | `403` confirms the id exists; `404` is true and leaks nothing |
| Exceptions | `403` is fine when the id is the caller's *own* workspace |
| Workspace roles | owner / admin / member; `requireRole` defaults to `member` when no row — fail closed |
| Invitations | `randomBytes(24)`, 7-day TTL, email must match, `410` for expired vs `404` for unknown |
| Admin is an email allowlist | global, not per-workspace — because vault rotation is not tenant-scoped |
| `isAdminEmail` | lowercases both sides; `null` email → false |
| Permission attenuation | a child may only *narrow*; widening is a hard 403 naming what was refused |
| Two permission models | `services/agents/permissions.ts` (levels) vs `services/jobs/permissions.ts` (attenuation) — imported under an alias on purpose |
| Plan limits ≠ security | entitlements are a business rule; beta mode allows everything, BYOK is never gated |
| Route checklist | auth → `c.get("workspaceId")` → scope every query → role check → rate limit → test the other user |

---

**Next:** [07 — Security](07-security.md) →

Queue and budgets: [05 — Background jobs](05-background-jobs.md) ·
API conventions: [03 — API design](03-api-design.md) ·
Framework: [02 — Hono](02-hono.md)
