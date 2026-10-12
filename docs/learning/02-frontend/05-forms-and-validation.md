# 05 — Forms and validation

**Read this when:** you are adding a form, or you want to understand why client
validation cannot be trusted and what to do instead.

---

## HTML forms from first principles

A `<form>` is not a React concept. It predates React by a decade and works
with JavaScript disabled.

```html
<form action="/api/subscribe" method="POST">
  <input name="email" type="email" required />
  <button type="submit">Subscribe</button>
</form>
```

Click submit and the browser:

1. Validates the fields the browser knows about (`required`, `type="email"`,
   `minlength`, `pattern`) and blocks submission if they fail.
2. Serialises every named control into a payload.
3. Submits it to `action` with `method`.

Three consequences:

- **`name` is the contract.** A control with no `name` is not serialised. This
  is why server-rendered forms work at all, and why the `name` attribute is not
  optional legacy.
- **The `action` attribute is what makes it work without JavaScript.** React
  intercepts `onSubmit` and calls `preventDefault`, which *replaces* that
  native submission. With React you have taken responsibility for the
  transport.
- **`GET` vs `POST`** is not a style choice. `GET` puts the serialised data in
  the URL, which means it is bookmarkable, cacheable, logged by servers, and
  length-limited. `POST` puts it in the request body. Use `POST` for anything
  that changes state or contains a password.

### The controlled-input contract

React's controlled pattern:

```tsx
<input value={email} onChange={(e) => setEmail(e.target.value)} />
```

React renders `email` into the DOM. The DOM is then overwritten on every
render. The **React value is the source of truth**, and the input is a view of
it.

Three rules follow:

1. **`value` without `onChange` is a React error** ("You provided a `value`
   prop to a form field without an `onChange` handler"). React cannot let you
   own a value it cannot change.
2. **`onChange` fires on every keystroke**, which surprises people coming from
   `onInput` in vanilla JS or `onchange` in old React. React's `onChange` for
   text inputs is really "on input".
3. **Never write `value={undefined}`.** That flips the input from controlled to
   uncontrolled, and React warns about changing an input's controlledness
   mid-life.

---

## Controlled vs uncontrolled

| | Controlled | Uncontrolled |
|---|---|---|
| Source of truth | React state | The DOM |
| API | `value` + `onChange` | `defaultValue` + `ref` |
| Can be validated by React | Yes, on every render | Only by reading the DOM |
| Reset programmatically | `setValue("")` | Needs a `key` change or `ref.current.value = ""` |
| Cost | A render per keystroke | None |

Controlled is the default choice when the value matters — this is most of the
time in a dashboard, where everything is submitted somewhere.

This repo is entirely controlled. Every input in `SignInForm` is:

```tsx
// apps/web/components/auth/SignInForm.tsx
const [name, setName] = useState("");
const [email, setEmail] = useState("");
const [password, setPassword] = useState("");
const [confirmPassword, setConfirmPassword] = useState("");
const [showPassword, setShowPassword] = useState(false);

// …

<input
  type="email"
  value={email}
  onChange={(e) => setEmail(e.target.value)}
  placeholder="you@example.com"
  autoComplete="email"
  disabled={loading}
  className="w-full bg-transparent text-sm text-ink placeholder:text-faint focus:outline-none"
/>
```

Uncontrolled is right for a file input, a rich text editor you do not control,
or a form you submit natively. This repo has none of those.

Note `autoComplete="email"`, `autoComplete="name"`, and the dynamic
`autoComplete={mode === "signup" ? "new-password" : "current-password"}`.
These are real accessibility and password-manager features, not decoration. A
password manager that cannot tell "new password" from "current password" will
offer to save the wrong value.

---

## The worked example: `SignInForm`

`apps/web/components/auth/SignInForm.tsx`, 616 lines, is the most complete form
in the repo. Read it in this order.

### 1. Mode switching, with everything derived from one value

```tsx
type Mode = "signin" | "signup";

const [mode, setMode] = useState<Mode>("signin");

const switchMode = (m: Mode) => {
  setMode(m);
  setError(null);     // ← an error from signin is meaningless in signup
  setInfo(null);
};
```

One state variable drives which fields render, which validation runs, which
copy appears, and which Better Auth call fires. There is no second source of
truth for "are we signing in or signing up".

### 2. Client-side validation as a pure function

```tsx
const validateForm = (): string | null => {
  if (mode === "signup") {
    if (!name.trim()) return "Please enter your name.";
    if (name.trim().length < 2) return "Name must be at least 2 characters.";
  }
  if (!email.trim()) return "Please enter your email.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return "Please enter a valid email address.";
  }
  if (!password) return "Please enter a password.";
  if (password.length < 8) return "Password must be at least 8 characters.";
  if (mode === "signup" && password !== confirmPassword) {
    return "Passwords do not match.";
  }
  return null;
};
```

Returns `string | null` — `null` means valid. Three properties worth copying:

1. **It is a pure function of `(mode, name, email, password, confirmPassword)`.**
   It reads the state values from the closure rather than reading the DOM. That
   makes it testable, and it makes the same rules reusable if you ever want to
   validate on blur.
2. **It returns the first failure, not a map.** One error message at a time is
   simpler and less hostile than a wall of red.
3. **`mode` is a parameter to validity, not just to rendering.** "Confirm
   password" is required in signup and irrelevant in signin. Deriving validity
   from the mode is what prevents a signin form demanding a confirm field.

### 3. Validation runs on submit, not on every keystroke

```tsx
const handleEmailAuth = async (e: React.FormEvent) => {
  e.preventDefault();
  setError(null);
  setInfo(null);

  const validationError = validateForm();
  if (validationError) {
    setError(validationError);
    return;
  }

  setLoading(true);
  // … submit
};
```

**Why on submit rather than on change or on blur?**

| Strategy | What it feels like |
|---|---|
| On every keystroke | "Please enter a valid email address" appears while you are still typing the first character. Hostile. |
| On blur | Better, but fires while the user is mid-thought and has not looked up yet. |
| On submit | One message, at the moment the user asked for an answer. |

Validating on submit means the user sees one clear problem, fixes it, and sees
the next. That is the correct default. The exception worth knowing: if a field
has an expensive or remote validation (is this username taken?), validate that
one on blur — the user is not asking, so they can afford to be told.

`e.preventDefault()` is what stops the browser's native submission. Without it
the page navigates and you lose everything in state.

### 4. `noValidate`, and why

```tsx
<form onSubmit={handleEmailAuth} className="mt-6 space-y-3" noValidate>
```

`noValidate` disables the browser's own constraint validation. That is usually
reflexive (people disable the ugly native bubbles) but here it is deliberate:
the browser's message is in the browser's language, cannot be styled, and
cannot match the app's copy. Since `validateForm()` covers the same ground,
enabling it would mean two validators and two sources of truth.

`required` attributes are also absent — `noValidate` would suppress them
anyway.

### 5. Loading state, applied everywhere

```tsx
const [loading, setLoading] = useState(false);

// inputs
disabled={loading}

// the submit button
disabled={loading || authBlocked}
className="btn-primary flex w-full items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-medium disabled:opacity-60"
>
  {loading && <Loader2 className="h-4 w-4 animate-spin" />}
  {loading
    ? mode === "signup" ? "Creating account…" : "Signing in…"
    : mode === "signup" ? "Create account" : "Sign in with email"}
```

Disabling inputs during a submission is not just a spinner. It prevents the
user from changing the value mid-flight, so the bytes you sent and the bytes
on screen cannot diverge. And the button **label changes**, not just the icon —
"Signing in…" tells the user the app is waiting on the network.

### 6. Error and info as separate channels

```tsx
{info && (
  <p role="status" className="mt-4 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-600 dark:text-sky-400">
    {info}
  </p>
)}

{error && (
  <p role="alert" className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">
    {error}
  </p>
)}
```

Two visual treatments and two ARIA roles, and the difference is not cosmetic:

| | `info` | `error` |
|---|---|---|
| `role` | `status` | `alert` |
| Announced | Politely, without interrupting | Assertively, interrupting |
| Colour | Sky — informational | Red — something failed |
| Semantics | "Heads up: still trying…" | "That did not work" |

Using `role="alert"` for a soft notice would be an accessibility bug — it would
cut across whatever the user is doing for no reason.

### 7. The soft health check

This is the most interesting thing in the file. Before submitting, the form
pings the API:

```tsx
const checkApi = useCallback(async () => {
  const result = await pingApi();
  setApiUp(result.ok);
  setProbeError(result.ok ? null : (result.error ?? null));
  if (result.upstream) setApiUpstream(result.upstream);
  return result.ok;
}, []);
```

```tsx
// Soft check — warn but don't block on local.
const ok = await checkApi();
if (!ok) {
  setInfo(
    `Heads up: the API health check failed. Still trying ${mode === "signup" ? "sign-up" : "sign-in"} via ${apiLabel}…`,
  );
}
```

And in production only, it *does* block:

```tsx
const authBlocked = productionSite && apiUp === false;

if (authBlocked) {
  setError(
    "LayerFlow backend is not ready on this host. Confirm Vercel env (DATABASE_URL, BETTER_AUTH_*, WEB_URL) and redeploy.",
  );
  setLoading(false);
  return;
}
```

**Why the asymmetry.** On local, the API might be mid-restart and the auth call
would succeed a second later — blocking on a stale probe would be worse than
letting the real request try. On production, if the health check says the
database is unreachable, sign-in *cannot* succeed, and an immediate clear
message beats a 30-second timeout and a generic failure.

That is the right shape for any pre-flight check: **use it to produce a better
message, not to replace the real request.**

### 8. Surfacing the server's own words

```tsx
const [probeError, setProbeError] = useState<string | null>(null);
// The server's own words when the probe fails. A generic "check failed" tells
// you nothing; "DATABASE_URL unreachable" tells you what to fix.
```

and the rendering:

```tsx
{probeError ? (
  <>{" "}Server said:{" "}<code className="font-mono text-[10px]">{probeError}</code>.</>
) : null}
{googleRedirectUri ? (
  <>{" "}Google redirect URI:{" "}<code className="font-mono text-[10px]">{googleRedirectUri}</code>.</>
) : null}
```

This is debugging shipped as a product feature. The developer deploying this
app gets told exactly which env var is wrong, without opening a log.

The Google redirect URI is the same idea applied to OAuth. It is fetched from
the server:

```tsx
fetch("/api/auth-config")
  .then((r) => (r.ok ? r.json() : {}))
  .then((data: { googleEnabled?: boolean; googleRedirectUri?: string }) => {
    setGoogleEnabled(Boolean(data?.googleEnabled));
    if (typeof data?.googleRedirectUri === "string") {
      setGoogleRedirectUri(data.googleRedirectUri);
    }
  })
  .catch(() => setGoogleEnabled(false));
```

backed by a real endpoint in `apps/api/src/app.ts`:

```ts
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

The comment is the whole lesson: `redirect_uri_mismatch` looks like a Google
problem and is actually a deployment problem. Showing the exact URI turns a
mystery into a copy-paste.

### 9. Turning thrown errors into sentences

```tsx
function looksLikeDbConnectivity(message: string): boolean {
  return /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Failed query|Internal Server Error|getaddrinfo|connection terminated|Neon/i.test(message);
}

function friendlyError(err: unknown, onProduction: boolean): string {
  if (err instanceof TypeError && /fetch|network|failed/i.test(err.message)) {
    if (onProduction) {
      return "Could not reach LayerFlow auth. Check that Vercel has DATABASE_URL, BETTER_AUTH_SECRET, and WEB_URL set, then redeploy.";
    }
    return `Could not reach the LayerFlow API at ${getApiBaseUrl()}. Run npm run dev in the LayerFlow folder and wait for "API connected".`;
  }
  if (err instanceof ApiClientError) {
    if (looksLikeDbConnectivity(err.message)) {
      return onProduction
        ? "Auth could not reach the database. Wait a moment and try again."
        : "Could not reach the Neon database (DNS/network). Check connectivity and DATABASE_URL, then retry.";
    }
    return err.message;
  }
  if (err instanceof Error && err.message) {
    if (looksLikeDbConnectivity(err.message)) { /* …same as above… */ }
    return err.message;
  }
  return "Sign-in failed. Try again.";
}
```

Three techniques:

1. **`err: unknown` + `instanceof` narrowing.** Never `catch (err: any)`.
2. **Two audiences, two messages.** The same database failure needs different
   words for someone on the machine (`run npm run dev`) and for someone on a
   deployed host (`check DATABASE_URL, then redeploy`). `productionSite` selects
   between them.
3. **The last line is not dead code.** Some code paths throw a non-`Error`
   (a string, `undefined`). Without the final fallback you render `undefined` to
   the user.

There is a second variant for errors Better Auth returns rather than throws:

```tsx
function friendlyAuthResultError(message: string | undefined, onProduction: boolean): string {
  if (message && looksLikeDbConnectivity(message)) {
    return onProduction
      ? "Auth could not reach the database. Wait a moment and try again."
      : "Could not reach the Neon database (DNS/network). Check connectivity and DATABASE_URL, then retry.";
  }
  return message || "Sign-in failed. Try again.";
}
```

`message || fallback` rather than just `message` — the same result may arrive
with no message at all.

### 10. The password field

```tsx
<Field icon={<Lock className="h-4 w-4" />} label="Password">
  <div className="flex w-full items-center">
    <input
      type={showPassword ? "text" : "password"}
      value={password}
      onChange={(e) => setPassword(e.target.value)}
      placeholder={mode === "signup" ? "At least 8 characters" : "Your password"}
      autoComplete={mode === "signup" ? "new-password" : "current-password"}
      disabled={loading}
      className="w-full bg-transparent text-sm text-ink placeholder:text-faint focus:outline-none"
    />
    <button
      type="button"
      onClick={() => setShowPassword((v) => !v)}
      tabIndex={-1}
      aria-label={showPassword ? "Hide password" : "Show password"}
      className="ml-1 text-faint hover:text-muted"
    >
      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  </div>
</Field>
```

Four details:

- **The label describes the state, not the control.** `aria-label` is
  "Hide password" when it is visible, not "Toggle password". A screen-reader
  user is told what will happen.
- **`type="button"`.** Without it, this button inside the form would default to
  `type="submit"` and submit the form when you click "show password".
- **`tabIndex={-1}`.** The submit button is already in the tab order; adding
  this one would make password entry a two-extra-tab affair. It stays operable
  by click and by screen-reader commands.
- **The confirm field shares `showPassword`.** One toggle reveals both — which
  is what a user expects.

### 11. The label wrapper

```tsx
function Field({ icon, label, children }: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      <div className="flex items-center gap-2 rounded-xl border border-border bg-bg/50 px-3 py-2.5 transition focus-within:border-brand">
        <span className="text-faint">{icon}</span>
        {children}
      </div>
    </label>
  );
}
```

Wrapping the input in a `<label>` means clicking the text focuses the input —
no `htmlFor`, no `id`. That works only because the `<input>` is a *descendant*
of the `<label>`.

There is a second `Field` in the library with the same idea plus a hint:

```tsx
// apps/web/components/ui/input.tsx
export function Field({ label, hint, children }: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-semibold text-ink">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-faint">{hint}</span> : null}
    </label>
  );
}
```

**The gap to know about:** an implicit label gives the input an accessible name
but **no way to attach an error via `aria-describedby`**, because you have no
id to point at. This form shows errors as a single block beneath the form rather
than per-field, which sidesteps the problem. If you build per-field errors,
either switch to `htmlFor` + `id` (see [04](04-tailwind-and-design-system.md)
for the label styling) or add `aria-describedby` with generated ids.

### 12. After success: a full page load, on purpose

```tsx
/*
 * A full page load, deliberately.
 *
 * router.push() would navigate client-side, but the session cookie
 * has only just changed. A client-side transition reuses the React
 * tree built before sign-in — stale user, stale workspace, and any
 * server component already fetched pre-auth. Reloading rebuilds
 * everything from the new cookie.
 */
const dest = next.startsWith("/") ? next : "/home";
// eslint-disable-next-line @next/next/no-location-assign-relative-destination
window.location.href = `${window.location.origin}${dest}`;
```

This is the most valuable comment in the file, and it is a data-caching problem
rather than a navigation one.

`AuthProvider` reads the session through `useSession()`, which is
`useSyncExternalStore` over Better Auth's atom. `AuthGuard` redirects when
`isAuthenticated` flips. A `router.push()` would reuse the RSC payload already
fetched for the *unauthenticated* tree — so the dashboard would render with the
pre-login data, or with the AuthGuard bouncing you straight back to `/sign-in`.

`window.location.href` forces a full document load. The browser re-sends the
new cookie, Next re-renders the tree server-side, and everything is derived
from the post-login session. Slower by one navigation, correct by construction.

That is why this repo has **no optimistic navigation** anywhere. [06](06-state-and-performance.md)
covers what it costs and when it would be safe.

### 13. The `next` redirect, validated twice

The client reads it:

```tsx
const searchParams = useSearchParams();
const next = searchParams.get("next") || "/home";
```

and uses it defensively:

```tsx
callbackURL: next.startsWith("/") ? `${window.location.origin}${next}` : next,
```

The server validates it properly, before rendering:

```tsx
// apps/web/app/(auth)/sign-in/page.tsx
const rawNext = typeof next === "string" ? next : "";
const nextPath =
  /^\/[a-zA-Z0-9\-._~/]*$/.test(rawNext) && !rawNext.startsWith("//") && !rawNext.includes("\\\\")
    ? rawNext
    : "/home";
```

**This is an open-redirect guard, and every clause is load-bearing.**

| Clause | Stops |
|---|---|
| `^\/` | `https://evil.com` — an absolute URL |
| `!startsWith("//")` | `//evil.com` — a protocol-relative URL, which browsers treat as absolute |
| `[a-zA-Z0-9\-._~/]*$` | `/\evil.com` and backslashes, which several browsers normalise to `//` |
| `no` `:` anywhere | `javascript:` and `data:` payloads |
| no control characters | Header splitting in older browsers |

Without the `//` check, `/sign-in?next=//evil.com` sends a signed-in user
straight off-site after authenticating. That is a phishing primitive. The
server-side half of this pattern — and every other place the same mistake gets
made in this codebase — is in the backend chapter.

---

## Client validation is UX. Server validation is security.

**Client-side validation is never a security boundary.** It is TypeScript
compiled to JavaScript that runs on hardware the attacker controls. Anyone can
open devtools, or just `curl` the endpoint directly.

The argument for keeping it anyway:

| | Client validation | Server validation |
|---|---|---|
| Purpose | User experience | Correctness |
| Runs on | The user's machine | Your machine |
| Speed | Instant | A round trip |
| Can be bypassed | Trivially | No |
| **Must exist** | **Yes, for anything the user can get wrong** | **Yes, for everything** |

Both. Always both. The client version saves a round trip; the server version is
the only one that counts.

---

## Zod, and the contracts package

Validation schemas live in `packages/contracts` and are imported by both sides.
One definition, two consumers:

```ts
// apps/web/lib/services/workspace.ts (imports)
import {
  createProjectRequestSchema,
  currentBudgetResponseSchema,
  // …
} from "@layerflow/contracts";
```

Three things that schema buys you, all of which matter more than "it throws a
nice error":

1. **The inferred type.** `z.infer<typeof schema>` is the TypeScript type. No
   interface to keep in sync; change the schema and every consumer is
   re-typechecked.
2. **Response validation at the boundary.** `apiFetch` parses every response
   against the schema, so a contract change becomes a named error rather than
   `undefined` three components later.
3. **The error shape is a shared type**, which is what makes `ApiClientError`
   possible:

```ts
// packages/contracts/src/common.ts
/** Standard JSON error shape returned by the API for every error. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;

/** Money is always integer micro-dollars ($1 = 1_000_000). Never floats. */
export const microDollarsSchema = z.number().int().nonnegative();

/** Timestamps travel over the wire as ISO-8601 strings. */
export const timestampSchema = z.iso.datetime();
```

`microDollarsSchema` is the example worth internalising: the schema encodes a
product invariant (money is integer micro-dollars, never floats) at the type
level, on both sides of the wire. A float arrives from the API, the parse
fails, and the bug is caught at the boundary.

---

## Reading the API's error response

```tsx
// apps/web/lib/api/client.ts
export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: ApiError | null;

  get isUnauthorized(): boolean {
    return this.status === 401 || this.code === "unauthorized";
  }

  get isBudgetExceeded(): boolean {
    return this.status === 402 || this.code === "budget_exceeded";
  }
}
```

`ApiClientError` is imported by the form **specifically** to handle a case the
generic path cannot:

```tsx
import { ApiClientError } from "@/lib/api/client";
// …
if (err instanceof ApiClientError) {
  if (looksLikeDbConnectivity(err.message)) { /* … */ }
  return err.message;
}
```

The two predicates exist because **two HTTP statuses need distinct UI**:

| Status | Meaning | What the UI should do |
|---|---|---|
| **401** | Not signed in, or the session expired | Send them to `/sign-in`. The session is gone |
| **402** | Valid request, authenticated, over budget | Do **not** log them out. Tell them they hit a cap and link to billing |

Treating 402 as "authentication problem" is the bug this split prevents. It
matters in this product more than in most, because hitting a budget cap is a
**normal, expected outcome** — the entire reason the gateway exists — not an
error state.

`chat-client.tsx` imports it for the same reason, distinguishing a cancelled
stream from a real failure:

```tsx
} catch (err) {
  // An intentional abort (model switched mid-stream) is a clean reset —
  // the temporary draft is already gone; do not surface it as an error.
  if (err instanceof DOMException && err.name === "AbortError") {
    setStream(null);
    return;
  }
  // …
}
```

`AbortError` is a `DOMException`, not an `ApiClientError`. Handling the two
differently is the difference between a deliberate model switch and a bug
report.

---

## A second, smaller form

`add-memory-form.tsx` shows the same discipline in 77 lines, with a different
pattern — the button is disabled until valid, so `validateForm` collapses into
the disabled condition:

```tsx
// apps/web/components/features/memory/add-memory-form.tsx
async function submit() {
  if (!title.trim() || !body.trim() || saving) return;
  setSaving(true);
  setError(null);
  try {
    await memoryService.create({ title: title.trim(), body: body.trim(), sourceType: "manual" });
    setTitle("");
    setBody("");
    setSaved(true);
    router.refresh();
    window.setTimeout(() => setSaved(false), 1800);
  } catch (e) {
    setError(e instanceof Error ? e.message : "Failed to save memory");
  } finally {
    setSaving(false);
  }
}

// …

<Button
  size="sm"
  onClick={() => void submit()}
  disabled={saving || !title.trim() || !body.trim()}
  icon={saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
       : saved ? <Check className="h-3.5 w-3.5" />
       : <Plus className="h-3.5 w-3.5" />}
>
  {saving ? "Saving…" : saved ? "Saved" : "Save memory"}
</Button>
```

Three-state button (`idle → saving → saved`) with a timeout back to idle. And
note `router.refresh()` after a successful mutation — that re-runs the
server component so the list reflects the new row, without a full navigation.

**When to disable vs when to validate on submit.** Disable when the rule is
obvious and cheap ("this is empty"), so the button's state communicates what is
missing. Validate on submit when the rule needs explaining ("at least 8
characters", "must be a valid URL") — a disabled button with no explanation
strands the user.

`SignInForm` uses the second style because its rules are not obvious. Both are
correct.

---

## Optimistic UI for forms

There is no `useOptimistic` in this repo. Two real patterns, both hand-rolled:

**Three-state confirmation.** `AddMemoryForm` sets `saved`, resets the fields,
and clears the confirmation after 1800 ms:

```tsx
setSaved(true);
router.refresh();
window.setTimeout(() => setSaved(false), 1800);
```

The button shows `Saving… → Saved → Save memory`, and the icon changes from
`Plus` to `Check` to a spinner. The user gets immediate confirmation, the real
request still runs, and `router.refresh()` reconciles with the server.

**The streaming placeholder** in chat, covered in
[03](03-rendering-and-data.md), is the same idea for a long-running mutation:
insert the expected shape, fill it as the answer arrives, replace it with the
server's record on completion.

**What this repo never does:** show a success state before the server confirms.
For a spend product, a "saved" that turns out not to have saved is worse than a
slightly slower honest wait.

---

## A checklist for a new form here

1. **Controlled inputs.** `value` + `onChange`, `setX` in the parent.
2. **`autoComplete`** on anything a password manager cares about.
3. **`type="button"`** on every non-submit button inside the form.
4. **Validation as a pure function** returning `string | null`.
5. **`e.preventDefault()`** in the handler.
6. **`noValidate`** if you are validating yourself — do not run two validators.
7. **A `loading` state** that disables every input and changes the button label.
8. **Two channels:** `role="status"` for info, `role="alert"` for errors.
9. **`instanceof` narrowing** on every catch, with a final fallback message.
10. **`ApiClientError` for 401 and 402** — different UI, and 402 is *not* a
    logout.
11. **Validate any redirect target server-side**, including the `//` and
    backslash cases.
12. **After a change that alters auth state**, consider `window.location.href`
    over `router.push()` — see [06](06-state-and-performance.md).

---

## A summary to remember

| Concept | The one line |
|---|---|
| `name` attributes | The contract for native submission; unnamed controls are not serialised |
| `preventDefault` | React replaced the native submit; you own the transport now |
| Controlled | React state is the source of truth; a render per keystroke |
| Uncontrolled | Only for file inputs, rich editors, or native submission |
| `onChange` | Fires per keystroke — React's `onChange` is really "on input" |
| `validateForm()` | A pure function of state, returning the first failure or `null` |
| When to validate | On submit, unless the rule is remote or expensive (then on blur) |
| `noValidate` | Deliberate: two validators is two sources of truth |
| `autoComplete` | Real password-manager and a11y behaviour, not decoration |
| `type="button"` | Otherwise a button inside a form submits it |
| `info` vs `error` | `role="status"` polite / `role="alert"` assertive |
| Loading state | Disable inputs *and* change the label, not just the spinner |
| Health checks | Improve the message; do not replace the real request |
| Friendly errors | Two audiences (local vs deployed), two messages, one predicate |
| Client validation | UX only. It runs on hardware the attacker controls |
| `@layerflow/contracts` | One Zod schema, both sides, type inferred, invariants encoded |
| 401 vs 402 | Logged out vs over budget. Different UI, and 402 is expected, not an error |
| Redirect targets | Validate server-side: no scheme, no `//`, no backslash |
| After auth changes | `window.location.href` — a client transition reuses the pre-auth tree |
| Optimistic UI | Confirm-then-reconcile here; never claim success the server has not given |

---

**Next:** [06 — State and performance](06-state-and-performance.md) →
