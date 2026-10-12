# 05 — Advanced patterns

**Read this when:** you have read the basics and want the patterns that show up
in real codebases — and, just as usefully, the ones to avoid.

**This page is mostly about judgement.** Knowing the trick is worth less than
knowing when not to use it.

---

## Branded types — stop mixing up two strings

TypeScript's `string` will not distinguish a `UserId` from a `JobId`. Both are
strings. Pass the wrong one and it compiles.

```ts
type Brand<T, B extends string> = T & { readonly __brand: B };

type UserId = Brand<string, "UserId">;
type JobId   = Brand<string, "JobId">;

function getJob(id: JobId) { ... }

const userId = "u_123" as UserId;
getJob(userId);    // ✗ error — a UserId is not a JobId
```

### The runtime cost: none

A brand is erased at compile time. At runtime it is just a string. This means
you need a cast **once**, at the boundary where the string is created:

```ts
const id = row.id as UserId;   // one assertion, where the DB row becomes a domain object
```

### When it is worth it

- IDs that flow through many functions
- money (this repo uses plain `number` for micro-dollars — see below)
- units ("3200" the string vs 3200 the port)

### When it is not worth it

Most of the time it is ceremony. If a type appears once, a comment is enough. Add
brands when you have **actually** mixed them up, not preemptively.

### What this repo does instead

Money is `number`, not a branded type, and the discipline is in the name and
the schema:

```ts
costMicros: bigint("cost_micros", { mode: "number" })
```

Every column that holds money is `*_micros`. The unit is in the name. That is a
reasonable trade-off — see
[Chapter 4.2 — Postgres](../04-data/02-postgres.md).

---

## Template literal types

Types built from strings.

```ts
type Event = "click" | "focus";
type Handler = `on${Capitalize<Event>}`;
// "onClick" | "onFocus"
```

Useful ones:

```ts
type CSSProperty = `--${string}`;              // any CSS custom property
type AbsolutePath = `/${string}`;              // a path starting with /
type ApiRoute = `/api/${string}`;              // anything under /api
```

```ts
function setTheme(name: `--${string}`) { ... }
setTheme("--brand");     // ok
setTheme("brand");       // ✗ error
```

### The HTTP route pattern

A common trick for keeping routes and their params in sync:

```ts
type Route =
  | "/jobs"
  | "/jobs/:id"
  | "/jobs/:id/approve";

type Params<T extends Route> =
  T extends `${string}/:${infer P}/${infer R}` ? { [K in P | R]: string }
  : T extends `${string}/:${infer P}` ? { [K in P]: string }
  : Record<string, never>;
```

```ts
type P = Params<"/jobs/:id/approve">;   // { id: string; approve: string }
```

Do you need this? **Usually not.** In this codebase the routes are declared in
Hono and the paths are strings. Reach for template literal types when route
strings and their types have genuinely drifted more than once.

---

## Declaration merging

Interfaces with the same name in the same scope merge.

```ts
interface Window { layerflow: string }
interface Window { build: number }
// Window now has both
```

This is how libraries extend global types. Useful when augmenting an
interface you do not own:

```ts
declare module "hono" {
  interface ContextVariableMap {
    userId: string;
    workspaceId: string;
  }
}
```

### Declaring the shape of ambient context

When a library gives you an untyped lookup — `c.get("userId")` in Hono — you
declare the shape in one place so every call site is checked.

```ts
// apps/api/src/types.ts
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

Then every router is typed with it:

```ts
import type { AppEnv } from "../types";

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => { ... };
//                                        ^^^^^^^
//  c.get("userId") is now string, and c.get("nope") is a compile error
```

This is the same idea as declaration merging, achieved with an explicit generic
parameter rather than `declare module`. **Prefer this form** — it is local,
greppable, and does not mutate a library's global types.

### Interface vs type, and merging

| | `interface` | `type` |
|---|---|---|
| Can merge | yes | no — "duplicate identifier" |
| Object shapes | yes | yes |
| Unions/intersections | no | yes |
| Error messages | usually clearer | can be worse |
| Extends | yes | no (use intersection) |

Rule of thumb: **`interface` for objects you might extend, `type` for
everything else.** When in doubt, `type` is more flexible; `interface` reads
better in errors.

---

## Function overloads

Declare one implementation, many type signatures.

```ts
// overloads — this is the public API
function get(id: string): Job;
function get(id: number): Job;
function get(when: string | number): Job;

// implementation signature — not callable from outside
function get(when: string | number): Job {
  return db.findOne(where(eq(jobs.id, String(when))));
}
```

The implementation signature is **not** part of the public type. Callers see only
the overloads.

### When you actually need them

- Accepting a callback with different shapes
- Functions whose return type depends on an argument literal
- Backwards-compatible widening of an existing API

This is genuinely advanced. Most of the time, a union parameter plus a
discriminated-union return achieves the same thing more readably.

---

## `unique symbol`

A property key that is guaranteed unique across the program.

```ts
declare const Brand: unique symbol;

interface Money { [Brand]: "Money"; value: number }
```

Useful for type-level tagging when a plain property would collide.

Used by libraries such as Vue (`__v_isRef`, `__v_isReactive`) to mark their
own types without risk of collision. Rarely needed in application code.

---

## Type-level programming — and where to stop

TypeScript's type system is Turing complete. You can write:

```ts
type Fibonacci<N extends number> = N extends 5 ? 5 : never;
type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };
type TupleToUnion<T extends readonly unknown[]> = T[number];
```

All valid. All useful occasionally.

`DeepReadonly` is the one you will actually meet:

```ts
type DeepReadonly<T> =
  T extends (infer U)[]
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

const frozen: DeepReadonly<Job> = job;
// job.title is now readonly all the way down
```

### The three rules

1. **Do not put type-level computation in a hot path.** TypeScript caches
   instantiations, but a pathological recursive type can take seconds.
2. **Do not use it to express a *runtime* rule.** If the type is load-bearing,
   validate at runtime with Zod.
3. **If a type takes more than a minute to understand, it is too clever.**
   Replace it with two interfaces and a comment.

The smell test: if a colleague would need to look it up to review a diff, it is
too clever for a product codebase.

---

## Declaration files and `.d.ts`

```ts
declare module "some-untyped-lib" {
  export function thing(x: string): number;
}
```

For libraries that ship no types. Prefer `@types/*` when it exists.

This repo does not need much of this — the dependencies are typed. But it is
what you reach for the first time you install something with no types.

---

## The patterns worth copying from this repo

### Discriminated error unions instead of thrown strings

```ts
type ErrorCode =
  | "provider_empty_output"
  | "budget_exceeded"
  | "permission_escalation"
  | "unauthorized";
```

A union means a `switch` must handle each case, and `assertNever` catches a new
one at compile time. Compare with throwing `new Error("budget_exceeded")`, where
nothing stops a typo.

### Schemas as the single source

```ts
const CreateJob = z.object({ ... });
type CreateJob = z.infer<typeof CreateJob>;
```

Runtime validation and compile-time type from one declaration. This is the most
important pattern in the codebase and it appears in every layer.

### Declarative unions for finite sets

```ts
const PERMISSION_ACTIONS = ["read", "write", "admin"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];
```

Never an enum. See [01 — Types](01-types-and-inference.md).

---

## A summary to remember

| Pattern | Use it for | Cost |
|---|---|---|
| `satisfies` | Checking config without widening | none — use this |
| discriminated unions | State machines, error codes | none — use this |
| branded types | IDs you have actually confused | one cast at the boundary |
| template literal types | CSS props, path unions | rare |
| declaration merging | Augmenting library types | one file |
| function overloads | Narrowing by argument shape | rare |
| `unique symbol` | Library-level tagging | very rare |
| `DeepReadonly`, recursion | Freezing deeply | occasional |
| type-level computation | Almost nothing | high — avoid |

---

**Next:** [06 — Error handling](06-error-handling.md) →
