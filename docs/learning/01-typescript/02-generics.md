# 02 — Generics

**Read this when:** you want to read a complex type signature, or write a
function that keeps its type information instead of collapsing to `any`.

---

## The problem generics solve

Without them, a function that returns "whatever comes in" loses the type:

```ts
function first(arr: string[]): string | undefined { return arr[0] }
function first(arr: number[]): number | undefined { return arr[0] }
function first(arr: boolean[]): boolean | undefined { return arr[0] }
// …infinite. The alternative is `any`, which throws away all safety.
```

Generics say *"the input and output types are linked, and the caller chooses
which"*.

```ts
function first<T>(arr: T[]): T | undefined {
  return arr[0];
}

const n = first([1, 2, 3]);        // n: number | undefined
const s = first(["a", "b"]);       // s: string | undefined
// one function, full safety
```

---

## Reading a generic signature

Work **right to left** — the return type often depends on the parameters.

```ts
function map<T, U>(items: T[], fn: (item: T) => U): U[]
```

| Part | Meaning |
|---|---|
| `<T, U>` | two type parameters, chosen by the caller |
| `items: T[]` | input is a list of `T` |
| `fn: (item: T) => U` | the callback receives a `T` and returns a `U` |
| `: U[]` | the result is a list of `U` |

Read as: *"given a list of `T` and a function turning `T` into `U`, return a
list of `U`."*

---

## Constraints — `extends`

```ts
function longest<T extends { length: number }>(items: T[]): T | undefined {
  return items.reduce((a, b) => (b.length > a.length ? b : a));
}
```

`T extends { length: number }` means: inside this function, you may access
`.length` on a `T`. The caller can pass strings, arrays, tuples — anything with
a length — and the compiler knows it is safe.

### The `keyof` constraint pattern

Extremely common in real code:

```ts
function pluck<T, K extends keyof T>(items: T[], key: K): T[K][] {
  return items.map((item) => item[key]);
}

const users = [{ name: "a", age: 1 }, { name: "b", age: 2 }];
pluck(users, "name");    // string[]
pluck(users, "age");     // number[]
pluck(users, "email");   // error: "email" is not a key of the user
```

`K extends keyof T` makes `key` **only** a valid property name, and the return
type `T[K]` changes with it. This is how you get a safely typed object picker.

---

## The real generic example in this repo

`apps/web/lib/api/client.ts` wraps `fetch`:

```ts
export type ApiRequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
};
```

And the call helpers narrow the response to whatever shape the caller expects.
The pattern across the codebase is Zod rather than hand-written generics:

```ts
// the schema is the generic argument, effectively
const audit = await b<AuditResult>("/api/seo/audit", { ... });
//                ^^^^^^^^^^^^^^^ the response shape comes from a Zod schema in contracts
```

The point to take away: **in this codebase, genericity usually comes from Zod
inference**, not from hand-written `<T>` signatures. When you write a new
endpoint, define the schema in `packages/contracts` and let the type follow.

---

## `infer` — extracting a type from another type

`infer` appears inside conditional and mapped types. It means *"capture this
part of the pattern into a new type variable"*.

```ts
type ElementOf<T> = T extends (infer E)[] ? E : never;

type A = ElementOf<string[]>;   // string
type B = ElementOf<number[]>;   // number
```

It reads as: *"if `T` matches the shape `(something)[]`, call that something `E`
and give me `E`."*

### Real-world use: unwrapping an API response

```ts
type ApiResponse<T> = { data: T; error: null } | { data: null; error: string };

type Unwrap<T> = T extends { data: infer D } ? D : never;

type Jobs = Unwrap<ApiResponse<Job[]>>;   // Job[]
```

---

## Conditional types

A type that depends on another type.

```ts
type IsString<T> = T extends string ? "yes" : "no";

type A = IsString<string>;    // "yes"
type B = IsString<number>;    // "no"
```

### Distributive behaviour — the gotcha

Conditional types distribute over unions **when the checked type is a naked
type parameter**:

```ts
type ToArray<T> = T extends any ? T[] : never;

type X = ToArray<string | number>;
// → string[] | number[]
```

Each union member is checked separately. This is usually what you want. To stop
it, wrap the parameter:

```ts
type ToArray2<T> = [T] extends [any] ? T[] : never;
type Y = ToArray2<string | number>;   // (string | number)[]
```

This matters when you write a type-level helper and get confused about why a
union produced a union of arrays.

---

## Mapped types — transform every property

```ts
// make every property optional
type Partial<T> = { [K in keyof T]?: T[K] };

// make every property readonly
type Readonly<T> = { readonly [K in keyof T]: T[K] };

// change every property's type
type Stringified<T> = { [K in keyof T]: string };
```

### The two modifiers

```ts
type Optional<T>  = { [K in keyof T]?: T[K] };       // ?  adds optional
type Required<T>  = { [K in keyof T]-?: T[K] };      // -? removes optional
type ReadOnly<T>  = { readonly [K in keyof T]: T[K] };// readonly adds readonly
type Mutable<T>   = { -readonly [K in keyof T]: T[K] }; // -readonly removes it
```

`-` is the removal prefix. `?`, `-?`, `readonly`, `-readonly`.

### Filtering with `as` inside a mapped type

```ts
type OptionalId<T> = { [K in keyof T as T[K] extends string | undefined ? never : K]: T[K] };
```

`as` after the key **renames or filters** keys. Putting `never` removes the
property entirely. This is how you build `Omit`, `Pick` and `Partial` — see
[04 — Utility types](04-utility-types.md).

---

## Generic constraints with defaults, and `const` type parameters

TypeScript 5.0 added `const` type parameters:

```ts
function pick<T, const K extends keyof T>(obj: T, keys: K[]): Pick<T, K>[] { ... }
```

`const K` makes TypeScript infer the argument as `readonly ["a", "b"]` rather
than widening to `string[]`, so the result keeps literal keys. Useful when you
want the tightest possible type out of a helper.

This codebase runs TypeScript 5.7, so it is available.

---

## Default type parameters

```ts
function withDefaults<T extends object = {}>(config: T) { ... }
```

Useful for library-style helpers where the generic is often omitted.

---

## When *not* to use generics

Generics are a tool, not a default. You do not need one when:

- The function handles exactly one type. Just write the type.
- You can use a union.
- A simpler signature is clearer. `T[]` that is always `string[]` should just be
  `string[]`.

Over-generifying is its own kind of unreadable. If a signature takes longer to
read than the body, simplify it.

---

## A summary to remember

| Concept | Meaning |
|---|---|
| `<T>` | a type the caller chooses |
| `T extends U` | T must satisfy U; inside the function you may rely on it |
| `K extends keyof T` | only a valid property name of T |
| `infer E` | capture part of a pattern into a new type variable |
| `T extends X ? A : B` | a conditional type |
| `[K in keyof T]` | a mapped type; transform every property |
| `as` inside a mapped type | rename or filter keys (`never` removes) |
| `-?`, `-readonly` | remove optional / remove readonly |

---

**Next:** [03 — Narrowing and guards](03-narrowing-and-guards.md) →
