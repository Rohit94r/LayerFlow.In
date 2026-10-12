# 01 — React

**Read this when:** you know TypeScript but not React, or you keep hitting
"why did it re-render" and "why did the rules of hooks complain". This file
assumes you can read a generic type and have never written a component.

---

## What React actually is

React is a **UI library driven by state**. That is the whole idea, and
everything confusing about React follows from taking it literally.

You describe what the UI should look like *for a given set of values*. React
calls your function, gets back some description of the UI, and keeps that
description in sync with the values. When a value changes, React calls your
function again.

```tsx
function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}
```

That is the whole model:

1. Some values change.
2. React re-runs your component function.
3. React compares the new description to the old one and touches the DOM only
   where they differ.

Three consequences follow immediately, and they explain most React bugs:

- **Components are functions, not objects.** A class component owns an
  instance; a function component is just called. There are zero class
  components in this repo — grep for `extends React.Component` returns
  nothing.
- **Your function must be pure.** Same props + same state → same output. If
  your function can be called twice (React is allowed to do that, for
  StrictMode in development and for concurrent features), anything you do
  inside it that touches the outside world happens twice. That is what
  `useEffect` is for.
- **There is no reactivity system.** Changing a variable does nothing. Only
  calling a `setX` function does something. `next.config.mjs` sets
  `reactStrictMode: true`, so in development React double-invokes component
  bodies and effects on purpose.

---

## Components, props, JSX

A component is a function whose name starts with a capital letter and returns
JSX.

```tsx
// apps/web/components/ui/empty-state.tsx
import { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({ icon, title, description, action, className }: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(
      "flex flex-col items-center justify-center rounded-2xl border border-dashed border-border px-6 py-16 text-center",
      className,
    )}>
      {icon ? (
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-border bg-surface-2 text-muted">
          {icon}
        </div>
      ) : null}
      <h3 className="mt-4 text-sm font-semibold text-ink">{title}</h3>
      {description ? <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">{description}</p> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}
```

Points worth extracting:

- **`{icon ? ... : null}` instead of `&&`.** `icon && <div/>` renders the string
  `""` into the DOM when `icon` is `""` or `0`. The ternary with an explicit
  `null` renders nothing. Both work; the ternary is not surprised.
- **`className?: string` plus `cn(...)`.** A component that accepts
  `className` and appends it is composable — the caller can adjust layout
  without forking the component.
- **Props are optional and typed with `?`.** This is plain TypeScript. React
  added no new prop system.

### JSX, and why this repo needs no `import React`

`apps/web/tsconfig.json` sets:

```json
"jsx": "react-jsx",
```

Historically JSX compiled to `React.createElement(...)`, so every `.tsx` file
needed `import React from "react"` even if it never mentioned `React`. The
`react-jsx` mode (the "automatic runtime") emits a call to the `jsx` function
from `react/jsx-runtime` instead, and the import is no longer required. This
is why you can grep this repo and find exactly one default React import
(`apps/web/components/landing/problem.tsx`, which predates the rebuild) among
hundreds of components.

**JSX is not HTML.** It is a function call. `<EmptyState title="x" />` is
`jsx(EmptyState, { title: "x" })`. Two things follow:

- A lowercase tag is a host element (`<div>`), a capitalised one is a variable
  holding a component.
- `{expression}` is an escape hatch to real JavaScript — which is how
  `description ? <p>…</p> : null` above can sit inside a `<div>`.

---

## Function components only

There are no class components here, and you should not add one. The classic
reason is that hooks only work in function components. The deeper reason is
that the function model is the one React actually optimises: it has no
instance, so mounting, updating, and unmounting are all the same operation.

---

## State: `useState` and immutability

```tsx
const [mode, setMode] = useState<Mode>("signin");
```

Two calls: the current value, and a setter. On first render you get
`("signin", setter)`. React remembers both.

### Why mutation does nothing

```tsx
// ✗ broken — you mutate the array React gave you and call nothing
const items = [1, 2, 3];
items.push(4);
setItems(items);      // same reference → React skips the render

// ✓ correct — a new array with a new identity
setItems([...items, 4]);
```

React compares state with `Object.is` to decide whether anything changed. If
you hand back the same object it handed you, it concludes nothing happened.

This is not a React quirk — it is how *every* immutable-state system in every
language works. The gain is that React can share unchanged subtrees. If
`messages[3]` is the same reference as last render, React does not re-render
the component that displays it, even if everything above it did.

### The two ways to update, and why the second is better

```tsx
setCount(count + 1);        // reads the value from this render's closure
setCount((c) => c + 1);     // reads the latest value React has
```

The updater form is required whenever the next value depends on the previous
one *and* other updates may be queued in the same batch. This repo uses the
functional form for every update that depends on prior state:

```tsx
// apps/web/components/features/chat/chat-client.tsx
const applyDelta = (delta: string) => {
  contentRef.current += delta;
  setStream((s) =>
    s && s.placeholderId === placeholderId ? { ...s, content: contentRef.current } : s,
  );
};
```

Streaming deltas arrive in a tight loop from an SSE reader. Multiple `delta`
events can be handled before React re-renders. Using the updater form means
none of them read a stale `stream` closure.

Elsewhere the repo uses the plain form when the value is already in scope and
does not depend on the previous state:

```tsx
// apps/web/components/features/terminal/terminal-repl.tsx
const replaceEntry = useCallback((id: string, patch: Partial<TerminalEntry>) => {
  setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, ...patch } : e)));
}, []);
```

### The rule of thumb

> If the new value needs the old value, use the updater form. If it does not,
> either form works — prefer the updater form when in doubt.

---

## The render cycle

```
state/props change
  → React calls your component function
  → you return a description of the UI
  → React diffs it against the previous description
  → React updates the DOM for the parts that differ
  → effects whose dependencies changed run afterwards
```

**Why the whole component re-renders.** React does not diff at the level of
individual state variables. It re-runs the component function and compares the
*result*. There is no "only the part that used `count` re-rendered" — that was
a 2013 idea and it does not exist.

What does exist is bail-out: if a component re-renders and returns the *same
element references* for all its children (because they are referentially equal
props and the child is memoised), React skips re-rendering those children. That
is why [06](06-state-and-performance.md) treats `memo` as a last resort — it
buys the bail-out, but you almost never need it.

The practical cost of "the whole component re-renders" is: **your component
function must be fast, and its body must be pure.** Neither `console.log`-style
side effects nor expensive synchronous work belongs there.

---

## The rules of hooks

> **Only call hooks at the top level of a function component or a custom hook.**
> Never inside a condition, a loop, a nested function, or a callback.

```tsx
// ✗ conditional — the hook count changes between renders
if (isOpen) {
  const [x, setX] = useState(0);
}

// ✗ in a loop — the count depends on data
for (const item of items) {
  const [seen, setSeen] = useState(false);
}

// ✓ always the same number of hooks, same order
const [x, setX] = useState(0);
const [y, setY] = useState(0);
```

**Why.** React identifies each piece of state by its *position* in the hook
list, not by any name or key. First render calls hooks 1, 2, 3 and gets state
A, B, C. On a later render, if you conditionally skip hook 2, React hands back
state A for hook 1, state **B** for hook 2, and everything is shifted. Your
"email field" state silently becomes the "password field" state. There is no
error message; the app just behaves impossibly.

Hooks may be called inside `if` statements *only* if the condition never
changes for the lifetime of that component — which is a bug waiting to happen,
so don't.

### Custom hooks obey the same rules

A custom hook is not a special kind of function. It is a function whose name
starts with `use` and which calls other hooks. The rules apply identically
inside it. All three hooks in `apps/web/lib/hooks/` follow this:

```tsx
// apps/web/lib/hooks/use-copy.ts
export function useCopy(timeoutMs = 1800): CopyState {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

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
}
```

Four hooks, unconditionally, in a fixed order, on every render. Returns an
object so the caller gets one `const { copy } = useCopy()`.

---

## `useEffect`: synchronising with the outside world

`useEffect` is **not** "run this when a value changes". It is: *"this
component is connected to something outside React's world; keep the two in
sync."*

| That is `useEffect` | That is **not** `useEffect` |
|---|---|
| A network request | Deriving a value from props/state |
| A subscription (`addEventListener`) | Resetting state when a prop changes |
| Reading or writing the DOM directly | Transforming data for display |
| An interval or timer | Logging |

Transform instead of effecting:

```tsx
// ✗ two renders, and a frame where the wrong value is on screen
const [total, setTotal] = useState(0);
useEffect(() => { setTotal(a + b); }, [a, b]);

// ✓ one render, always correct
const total = a + b;
```

### Cleanup, and the `let ignore = false` guard

Effects that start something must return a function that stops it. This repo's
canonical example is the mount-time data load in `chat-client.tsx`:

```tsx
// apps/web/components/features/chat/chat-client.tsx
useEffect(() => {
  let ignore = false;
  void (async () => {
    try {
      const res = await chatService.list({ limit: 50 });
      if (!ignore) setSessions(res.sessions);
    } catch {
      /* keep stale list */
    }
    try {
      const healthRes = await chatService.keysHealth();
      if (!ignore) setHealth(healthRes.providers);
    } catch {
      /* ignore */
    }
  })();
  return () => {
    ignore = true;
  };
}, []);
```

**Why the guard, and not `AbortController`?** Because `chatService` is a thin
wrapper over `apiFetch` that has no way to thread an abort signal down. The
`ignore` flag is the minimal correct version of the same idea: when the
component unmounts, `ignore` flips, and the in-flight promise's `.then` becomes
a no-op. You cannot set state on an unmounted component — in React 18+ that is
no longer a memory leak, but it still logs a warning in development and still
means you are doing work for nobody.

The same pattern appears in `terminal-repl.tsx`:

```tsx
useEffect(() => {
  let ignore = false;
  void getPickerModels().then((m) => {
    if (!ignore && m.length > 0) setModels(m);
  });
  return () => { ignore = true; };
}, []);
```

And where you *do* control the timer, the cleanup clears it:

```tsx
// apps/web/components/features/terminal/terminal-repl.tsx
useEffect(() => {
  if (!running) return;
  const tick = () => setElapsed((performance.now() - startedAt) / 1000);
  tick();
  const iv = setInterval(tick, 200);
  return () => clearInterval(iv);
}, [running, startedAt]);
```

The early `return` is fine — returning `undefined` means "no cleanup". The
contract is: return a function or return nothing, never conditionally.

### The dependency array

| Array | When the effect runs |
|---|---|
| `[]` | Once after mount, and cleanup once on unmount |
| `[a, b]` | After mount, then whenever `a` or `b` changes (by `Object.is`) |
| omitted | After *every* render — almost always a mistake |

If you see an effect firing far more often than you expect, look at the
dependency array first.

### The repo's ESLint position on this, and why

`eslint.config.mjs` sets:

```js
{
  // Effect-based data loading is intentional (React's supported pattern for
  // client components). The react-hooks heuristic rules flag these; keep them
  // as warnings, not CI-blocking errors.
  rules: {
    "react-hooks/set-state-in-effect": "warn",
  },
},
```

The rule flags `setState` calls made *synchronously inside* an effect — the
pattern that usually means "you should have derived this instead". Two details
make it a warning rather than an error here:

1. **`set-state-in-effect` is a heuristic, not a correctness rule.** Some
   correct code trips it — most obviously reading browser-only state after
   mount to avoid a hydration mismatch.
2. **The repo's client islands do exactly that.** `ThemeToggle` reads
   `localStorage` in an effect, with an explicit suppression:

```tsx
// apps/web/components/ui/theme-toggle.tsx
useEffect(() => {
  // Theme is read post-mount to avoid a hydration mismatch (document is
  // unavailable on the server). The bootstrap script has already applied
  // the correct class to <html> before paint.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  setTheme(readStoredTheme() ?? resolveInitialTheme());
  // ...
}, []);
```

`localStorage` does not exist during SSR. Reading it during render would
produce different HTML on the server and the client, and React would report a
hydration mismatch. Reading it in an effect is correct. The comment in the
suppression explains exactly that, which is what makes it acceptable.

`SignInForm.tsx` has the same pattern with the same reasoning:

```tsx
useEffect(() => {
  const host = window.location.hostname;
  // Host detection is only possible post-mount (window unavailable on server).
  // eslint-disable-next-line react-hooks/set-state-in-effect
  setLocalDev(isLocalWebHost(host));
  setProductionSite(isProductionWebHost(host));
  // ...
}, [checkApi]);
```

**The rule to follow:** a suppression is a claim that you understand why the
heuristic fired. If you cannot write that sentence, do not suppress.

---

## `useRef` vs `useState`

They both "remember a value across renders". They differ in one thing: **does
changing it trigger a re-render?**

| | `useState` | `useRef` |
|---|---|---|
| Changes trigger a render | Yes | No |
| Returned object is stable | No — a new object each render | Yes — the same `.current` forever |
| Use for | Anything the UI must show | Mutable boxes the UI does not read |

The canonical rule: **if a re-render is required when it changes, it is state.
Otherwise, it is a ref.**

Real uses of refs in this repo:

```tsx
// Streaming: the accumulated text, read on every delta, rendered via `stream`.
const contentRef = useRef("");

// The AbortController for the in-flight stream — replaced on every send,
// never rendered.
const abortRef = useRef<AbortController | null>(null);

// DOM nodes for scroll management.
const bottomRef = useRef<HTMLDivElement>(null);
```

A subtler real example, from `blackboard-panel.tsx`, where a ref is used to
avoid a stale closure in a polling timer:

```tsx
// The in-flight flag lives in a ref so the interval callback never sees a
// stale closure — a stale `active` is how polling hooks end up running
// forever after the job finishes.
const latest = useRef<T | null>(null);
useEffect(() => {
  latest.current = data;
}, [data]);
```

`data` is state (the UI renders it). `latest.current` is a ref (the interval
callback reads it, and re-rendering on assignment would be pointless). The
comment explains the whole reason in one sentence — read it again if the
distinction still feels arbitrary.

---

## `useMemo` and `useCallback`

Both cache a value across renders. Both are **memoisation**, which means they
only pay off if React re-renders when nothing meaningful changed.

```tsx
const value = useMemo(() => expensive(a, b), [a, b]);
const fn = useCallback((x) => a + x, [a]);
```

**When they help:** the computation is genuinely expensive (sorting thousands
of rows, parsing a large payload) and re-running it measurably costs frame
time; or you are passing a function to a `memo`'d child and the child's own
`Object.is` comparison of that prop needs a stable identity.

**When they are noise:** wrapping a cheap function; wrapping a function you
pass to a non-memoised child; `useMemo(() => ({ a, b }), [a, b])` for an
object literal that is not a dependency of anything.

**The cost is real and worth naming:** `useMemo` and `useCallback` are
themselves hooks with dependency arrays. They store their dependencies and
compare them every render. Adding fifty `useCallback`s to a component that
re-renders on every keystroke can make it slower, not faster.

This repo uses them narrowly — for handlers passed down, and for the
one genuinely expensive derivation:

```tsx
// apps/web/app/(dashboard)/agents/[id]/page.tsx (import line)
import { useCallback, useEffect, useMemo, useState } from "react";
```

**The default answer is "don't, until you have measured."** The honest
assessment is in [06](06-state-and-performance.md).

---

## Context

Context passes a value down the tree without threading it through props.

```tsx
// apps/web/lib/providers/auth-provider.tsx
const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { data, isPending, refetch } = useSession();
  const user = data?.user == null ? null : mapUser({ /* ... */ });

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
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ctx;
}
```

Three conventions in thirty lines, all worth copying:

1. **`null` default + a throwing hook.** Using the hook outside the provider
   fails loudly at the point of the bug, with a message that names it.
2. **`useMemo` on the value object.** Without it, `{ user, … }` is a new
   object every render and *every consumer* re-renders on every provider
   render. This is the one place `useMemo` earns its place.
3. **`useCallback` on `signOut`** for the same reason.

### The re-render problem, honestly

Context has no built-in selector. When the provider's value changes identity,
every consumer re-renders, no matter how deep. Three ways out:

| Approach | Cost |
|---|---|
| Split into two contexts (one for the rarely-changing value, one for the hot one) | Two providers; still all-or-nothing per context |
| Pass the value down as props instead | Verbose, but zero re-render cost |
| A store with selectors (Redux, Zustand) | A dependency and a learning curve |

For this repo the answer was one context holding one value. `useAuth()` is read
by `AuthGuard`, `Topbar`, `MobileNav`, and `settings-client.tsx` — all of
which are already interactive islands. The blast radius is a few small
components that re-render when the *session* changes, which is rare. Adding a
selector library to solve that would be cost without benefit. See
[06](06-state-and-performance.md).

---

## Custom hooks: extracting logic

A custom hook is a function named `use*` that packages stateful logic. It is
not a React feature; it is a naming convention that (a) tells the linter this
function calls hooks, and (b) tells the reader it may not be called
conditionally.

The repo has exactly three, and they form a good catalogue of when extraction
is worth it:

### `useIsMobile` — pure state wrapping a browser API

```tsx
// apps/web/lib/hooks/use-is-mobile.ts
export function useIsMobile(breakpoint = 1024): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window === "undefined" ? false : window.innerWidth < breakpoint,
  );

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < breakpoint);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [breakpoint]);

  return isMobile;
}
```

Note the **lazy `useState` initialiser**. `useState(() => …)` runs the
function exactly once, on the first render, instead of on every render. And
note the `typeof window === "undefined"` guard: during SSR there is no
`window`, and the server's answer (`false`) is what gets hydrated.

### `useCommandMenu` — global keyboard shortcut + local state

```tsx
// apps/web/lib/hooks/use-command-menu.ts
export function useCommandMenu(): CommandMenuState {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((o) => !o), []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        return;
      }
      // d → toggle dark mode
      if (e.key.toLowerCase() === "d" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const target = e.target as HTMLElement;
        if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
        e.preventDefault();
        const next = (readStoredTheme() ?? resolveInitialTheme()) === "light" ? "dark" : "light";
        persistTheme(next);
        applyTheme(next);
        emitThemeToggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return { open, setOpen, toggle };
}
```

The `target.tagName` check is a genuinely good detail: pressing `d` while
typing in the composer must insert a `d`, not switch the theme. This is the
kind of thing custom hooks are *for* — three components need the same
shortcut and the same "don't hijack typing" guard.

### `useCopy` — imperative capability, not derived state

It returns `{ copied, copy, reset }`: a boolean for the UI, plus actions.
Copying is a side effect the user triggers; there is nothing to derive.

### The barrel

```tsx
// apps/web/lib/hooks/index.ts
export { useCopy } from "./use-copy";
export { useCommandMenu } from "./use-command-menu";
export { useIsMobile } from "./use-is-mobile";
```

Callers import from `@/lib/hooks`, never from the individual file, so moving a
hook's file does not touch twenty imports.

---

## Lists and keys

When you render an array, every element needs a `key` — a string that
identifies *that item* across renders.

```tsx
// ✓ identity-based
{items.map((item) => <Row key={item.id} item={item} />)}

// ✗ positional — only correct if the list never reorders, filters, or inserts
{items.map((item, i) => <Row key={i} item={item} />)}
```

**Why index keys are a bug.** React's reconciler assumes keys are stable
across renders and uses them to decide "is this the same component instance,
just with new props, or a different one?". With index keys:

- **Reorder** — React sees the same key 0, 1, 2 and reuses those instances,
  updating their props. For inputs, that means *your focus and cursor position
  follow the index, not the item*. Delete row 1 and every subsequent input
  keeps the wrong value.
- **Insert at the front** — the same problem, because every index shifted.

For a list of unkeyed presentational rows with no internal state, index keys
are merely untidy. For a list with inputs, they are a real data-corruption
bug.

This repo gets it right in both styles:

```tsx
// apps/web/app/(dashboard)/loading.tsx — a fixed, never-reordered set
{Array.from({ length: 4 }).map((_, i) => (
  <Skeleton key={i} className="h-24 rounded-2xl" />
))}

// apps/web/app/(marketing)/blog/page.tsx — real items
{posts.map((post) => <BlogPostRow key={post.slug} post={post} />)}
```

`chat-client.tsx` uses a locally generated id for optimistic messages that the
server has not seen yet:

```tsx
const placeholderId = `local-ai-${Date.now()}`;
```

and then removes the placeholder and inserts the real record when the stream
completes — a stable key across the whole lifecycle is what makes that swap
invisible.

---

## Fragments

A component can return several elements without wrapping them:

```tsx
return (
  <>
    <span>{session.messageCount} msg{session.messageCount === 1 ? "" : "s"}</span>
    {session.cost > 0 ? <> · {formatMoney(session.cost)}</> : null}
    {session.lastMessageAt ? <> · {timeAgo(session.lastMessageAt)}</> : null}
  </>
);
```

Fragments add no DOM node, so they do not disturb flex or grid layout. The
short form `<>…</>` requires no import — another benefit of
`jsx: "react-jsx"`. Use them when you need to return a sibling group; do not
use them to wrap things merely because you can.

---

## Children and composition

`children` is just a prop. A component that renders `{children}` accepts
whatever the caller put there.

```tsx
// apps/web/components/ui/theme-provider.tsx
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    applyTheme(resolveInitialTheme());
    const onToggle = () => applyTheme(resolveInitialTheme());
    window.addEventListener(THEME_EVENT, onToggle);
    return () => window.removeEventListener(THEME_EVENT, onToggle);
  }, []);
  return <>{children}</>;
}
```

It knows nothing about what is inside it. That is the point: the provider
concerns itself with the document, the caller's components concern themselves
with content.

The same primitive gives you the render-prop / "pass a function" pattern. Here
is one in the real codebase — a dropdown whose *trigger* is supplied by the
caller so it can render the open state however it likes:

```tsx
// apps/web/components/ui/dropdown-menu.tsx (shape, abbreviated)
export function DropdownMenu({
  trigger,
  items,
  align = "end",
}: {
  trigger: (open: boolean) => ReactNode;   // ← a function as a prop
  items: DropdownItem[];
  align?: "start" | "end";
}) {
  // ...
  return <div onClick={() => setOpen((o) => !o)}>{trigger(open)}</div>;
}
```

`trigger` is called with the current state and returns an element. The dropdown
owns the state; the caller owns the appearance. This is composition, and it is
strictly better than the dropdown trying to know what a button looks like.

---

## React 19 specifics that matter here

React 19 is installed (`^19.0.0`, 19.3.0). What actually shows up in
`apps/web` today:

| Feature | Status in this repo |
|---|---|
| Server Components | Used everywhere — see [02](02-nextjs-app-router.md) |
| `ref` as a regular prop | Not adopted; `button.tsx` and `input.tsx` still use `forwardRef` |
| `use()` hook | **Not used anywhere.** Unwrap promises in `async` server components instead — see [02](02-nextjs-app-router.md) |
| `useActionState` / `useFormStatus` | **Not used.** No `"use server"` file exists in `apps/web` — see [03](03-rendering-and-data.md) |
| `useOptimistic` | **Not used.** Optimistic updates are done by hand — see [05](05-forms-and-validation.md) |
| Metadata as a prop / hoisted `<script>` | Used — the JSON-LD `<script>` elements in `app/layout.tsx` and `(marketing)/page.tsx` are hoisted out of `<head>` automatically |

That last row is worth expanding, because the code contains a comment that only
makes sense with it:

```tsx
// apps/web/app/layout.tsx
{/* beforeInteractive: runs before paint to prevent theme FOUC; avoids React 19 raw <script> warning */}
<Script
  id="theme-bootstrap"
  strategy="beforeInteractive"
  dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }}
/>
```

React 19 hoists `<script async>`, `<script src>`, `<link rel="stylesheet">`,
and `<meta>` out of wherever you render them into `<head>`. A plain
`<script dangerouslySetInnerHTML>` in a component body is no longer hoisted and
warns. `next/script` with `beforeInteractive` is the supported route for a
script that must run before paint — which is exactly what a theme bootstrap
must be, or you get a flash of the wrong theme.

`THEME_BOOTSTRAP_SCRIPT` itself is a string in `apps/web/lib/theme.ts`:

```ts
export const THEME_BOOTSTRAP_SCRIPT =
  `(function(){try{document.documentElement.classList.remove('light');` +
  `localStorage.setItem('lf-theme', 'dark');}catch(e){}})();`;
```

It cannot import anything — it runs before the bundle exists. That constraint
is why it is a string constant rather than a component.

---

## A summary to remember

| Concept | The one line |
|---|---|
| What React is | A UI library driven by state; your function returns a description, React syncs it |
| `jsx: "react-jsx"` | The automatic runtime — no `import React` needed |
| Function components only | Zero class components here, and you should not add one |
| Immutability | `Object.is` comparison — mutate nothing, return a new reference |
| Updater form | `setX(prev => …)` whenever the next value depends on the last |
| The render cycle | The whole component re-runs; bail-out happens at the element level, not the variable level |
| Hooks rules | Top level, same order, same count — React identifies state by position |
| `useEffect` | Sync with the outside world, not "when a value changes"; transform instead |
| The `ignore` guard | The mount-fetch race pattern used throughout this repo |
| `set-state-in-effect: warn` | A heuristic, not a law — the repo suppresses it where the code is correct, with a comment saying why |
| `useRef` vs `useState` | Does changing it need a re-render? Yes → state. No → ref |
| `useMemo` / `useCallback` | Memoisation; costs a dependency array; the default answer is "don't" |
| Context | No selector — every consumer re-renders when the value's identity changes; `useMemo` the value |
| Keys | Stable item identity. Index keys are a bug in any list with inputs or reordering |
| Fragments | No DOM node; returns siblings |
| `children` | Just a prop — the basis of composition and the render-prop pattern |
| React 19 here | Server Components yes; `use()`, `useActionState`, `useOptimistic` not used; `<script>` hoisting is why `next/script` appears in `layout.tsx` |

---

**Next:** [02 — Next.js App Router](02-nextjs-app-router.md) →
