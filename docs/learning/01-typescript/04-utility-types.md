# 04 — Utility types

**Read this when:** you want to know which built-in to reach for, and what each
one actually produces.

---

## The idea

Utility types transform an existing type instead of declaring a new one. Most
are defined in the standard library in terms of mapped and conditional types —
once you read this page you can read those definitions.

```ts
type Person = { name: string; age: number; email: string };
```

---

## Transforming properties

### `Partial<T>` — everything optional

```ts
type Draft = Partial<Person>;
// { name?: string; age?: number; email?: string }
```

Use for **update** endpoints — you send only the fields you are changing.

```ts
const patch: Partial<Person> = { age: 31 };
```

Never use it for creation. `createUser({})` should not compile.

### `Required<T>` — everything required

```ts
type Complete = Required<Person>;   // same as Person here
```

More useful on types that already have optionals:

```ts
type Draft = { name?: string; age?: number };
type Complete = Required<Draft>;   // both required
```

### `Readonly<T>` / `Mutable<T>`

```ts
type Frozen = Readonly<Person>;
type Thawed = Mutable<Readonly<Person>>;
```

### `Pick<T, K>` — keep some keys

```ts
type Summary = Pick<Person, "name" | "age">;
// { name: string; age: number }
```

The right shape for a list endpoint. Returning all 14 fields because the table
has 14 columns is how APIs get slow.

### `Omit<T, K>` — drop some keys

```ts
type PublicUser = Omit<Person, "email">;
```

**`Omit` + `Pick` together** is the standard trick for making an optional field:

```ts
type WithOptional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type DraftPerson = WithOptional<Person, "age">;
// name and email required, age optional
```

### `Record<K, V>` — a dictionary

```ts
type Config = Record<string, string>;
const c: Config = { PORT: "3200" };
```

With a union key, every key is required:

```ts
type Flags = Record<"read" | "write" | "admin", boolean>;
// must have all three
```

And `Partial` makes them optional again.

This is the type of `CORS_ORIGINS` and the query maps in the API client:

```ts
query?: Record<string, string | number | boolean | undefined | null>;
```

Note the `| null | undefined` — those keys are **omitted** from the query string
rather than sent as the string `"undefined"`.

### `Pick<T, ...>` is safer than a fresh object literal for API responses

```ts
type ApiJob = Pick<Job, "id" | "title" | "status">;
```

---

## Changing a type

### `ReturnType<T>` — what does this function return?

```ts
function createJob() { return { id: "1", title: "x" }; }
type R = ReturnType<typeof createJob>;
// { id: string; title: string }
```

Read: `typeof createJob` is the *function type*, `ReturnType<...>` extracts its
return.

### `Parameters<T>` — what does it take?

```ts
function createJob(title: string, budget: number) { ... }
type P = Parameters<typeof createJob>;   // [title: string, budget: number]
```

A **tuple**, so you can index it. Labels come through too.

### `Awaited<T>` — unwrap a promise

```ts
type A = Awaited<Promise<string>>;         // string
type B = Awaited<Promise<Promise<string>>>; // string — recursive
```

It also distributes over unions:

```ts
type C = Awaited<string | Promise<string>>; // string
```

### `ConstructorParameters<T>`, `InstanceType<T>`

```ts
class RedisClient { constructor(url: string) {} }
type Args = ConstructorParameters<typeof RedisClient>;   // [url: string]
type Inst = InstanceType<typeof RedisClient>;           // RedisClient
```

---

## Removing nullability

### `NonNullable<T>`

```ts
type A = NonNullable<string | null | undefined>;   // string
```

This is the type an **assertion function** produces:

```ts
function assertDefined<T>(value: T): asserts value is NonNullable<T> {
  if (value == null) throw new Error("expected a value");
}
```

---

## Building types from other types

### `Exclude<T, U>` — remove union members

```ts
type Status = "open" | "running" | "blocked" | "completed";
type Active = Exclude<Status, "completed" | "blocked">;
// "open" | "running"
```

### `Extract<T, U>` — keep matching members

```ts
type Errors = Extract<Status, "blocked" | "cancelled">;
// "blocked"  (cancelled is not in Status, so it is dropped)
```

`Exclude` and `Extract` are the same operation — one negates, one does not.
Both are `T extends U ? never : T` and `T extends U ? T : never`.

### `Omit` is `Pick` + `Exclude`

```ts
type Omit<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>>;
```

Read it right to left: drop the excluded keys, then pick what is left.

### The function overload variant

For overloaded functions, `Exclude`/`Extract` filter overloads:

```ts
type Success = Extract<ApiResponse, { ok: true }>;
```

---

## Making keys optional — and the trap

```ts
type MyPartial<T> = { [K in keyof T]?: T[K] };
```

That is the real `Partial`. The trap is in the **modifier placement**:

```ts
// ✗ wrong — ? applies to the VALUE, not the key
type Wrong<T> = { [K in keyof T]: T[K]? };
```

This silently produces a type where the values are `"x" | undefined` but the
keys are still all required. It compiles. It is not what you wanted.

```ts
// ✓ correct — ? goes after the key
type Right<T> = { [K in keyof T]?: T[K] };
```

---

## What this codebase uses, and where

| Utility | Where it matters |
|---|---|
| `z.infer<typeof S>` | Everywhere — the primary way a type is produced |
| `Partial<T>` | PATCH bodies, form drafts |
| `Pick<T, K>` | Narrowing API responses before sending them |
| `Record<K, V>` | Query maps, env maps, config |
| `Awaited<T>` | The result of an async API call |
| `NonNullable<T>` | The assertion-function pattern in `catch` blocks |
| `Exclude` / `Extract` | Filtering a status union for a specific case |

### Zod is a utility-type generator

Most of what you would reach for here, Zod gives you at runtime too:

```ts
const Job = z.object({ id: z.string(), title: z.string(), budget: z.number() });

// runtime validation
Job.parse(body);

// compile-time type
type Job = z.infer<typeof Job>;

// and these, for free:
type JobDraft = Partial<Job>;
type JobSummary = Pick<Job, "id" | "title">;
```

So `z.infer` is the entry point, and the standard utility types compose on top
of it exactly as above.

---

## A summary to remember

| Type | Does |
|---|---|
| `Partial<T>` | all properties optional — for updates, not creation |
| `Required<T>` | all properties required |
| `Readonly<T>` | all properties readonly |
| `Pick<T, K>` | keep some keys — for narrow API responses |
| `Omit<T, K>` | drop some keys — to hide fields |
| `Record<K, V>` | a dictionary |
| `ReturnType<T>` | the return type of a function |
| `Parameters<T>` | the parameter tuple of a function |
| `Awaited<T>` | unwrap nested promises |
| `NonNullable<T>` | remove `null` and `undefined` |
| `Exclude<T, U>` | remove union members |
| `Extract<T, U>` | keep only matching union members |
| `satisfies` + these | check without widening |

---

**Next:** [05 — Advanced patterns](05-advanced-patterns.md) →
