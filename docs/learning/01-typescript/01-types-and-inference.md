# 01 — Types and inference

**Read this when:** you want to understand what TypeScript actually does at
compile time, and why `satisfies`, `as const` and `unknown` exist.

---

## The core idea

TypeScript **erases** every type at compile time. There is no runtime type
system unless you add one (Zod is one).

```
Your .ts file  ──tsc──▶  .js file  ──node──▶  running program
              types stripped here
```

This is why a type can be as clever as you like without costing anything at
runtime. It is also why **a type assertion lies to the compiler without
changing anything at runtime** — the most important thing to internalise.

---

## Inference: let TypeScript work it out

You rarely need to annotate. Annotate only when inference gets it wrong, or
when you want the annotation to act as a check.

```ts
let a = "hello";      // inferred: string  ← widened
const b = "hello";    // inferred: "hello" ← literal, because const
```

### The `const` inference difference

```ts
let   x = "layerflow";    // string
const y = "layerflow";    // "layerflow"

// so:
x.toUpperCase();   // ok
y.toUpperCase();   // ok
x = "other";       // ok
// y = "other";    // error: cannot assign to "layerflow"
```

`const` preserves the literal type. This is deliberate — it means
`const ROLE = "admin"` cannot be reassigned to `"user"` by accident.

---

## `as const` — freeze a value's type

Without it, arrays and objects widen to their most general type.

```ts
const routes = ["/home", "/chat"];
// inferred: string[]        ← you lose everything

const routes = ["/home", "/chat"] as const;
// inferred: readonly ["/home", "/chat"]

routes[0];     // type: "/home"  ← a literal union you can switch on
```

This is how you get a **union of literals** from an array without writing one.

### Where this codebase uses the pattern

```ts
// Zod enum values
const PERMISSIONS = ["read:files", "write:files", "admin:workspace"] as const;
export type Permission = (typeof PERMISSIONS)[number];
// → "read:files" | "write:files" | "admin:workspace"
```

`(typeof X)[number]` is the standard trick to turn a value's type into a union
of its members. It appears constantly in Zod-based code.

### Deep-freezing with `as const`

```ts
const config = {
  port: 3200,
  db: { host: "localhost", port: 5432 },
} as const;
// type: { readonly port: 3200; readonly db: { readonly host: "localhost"; ... } }
```

Everything becomes `readonly` and every literal is preserved. Useful for
configuration and constants. **Not** for values you intend to mutate.

---

## `unknown` vs `any` — the most important distinction

```ts
let a: any;        // you can do ANYTHING with it; the compiler gives up
let u: unknown;    // you must narrow it before using it
```

```ts
function f(x: any) {
  x.toUpperCase();          // compiles — no error at all
  x.nonExistent();          // compiles — and is undefined at runtime
}

function g(x: unknown) {
  x.toUpperCase();          // error: x is of type unknown
  if (typeof x === "string") {
    x.toUpperCase();        // ok — narrowed
  }
}
```

**Rule: use `unknown` for anything from outside your program** — JSON, a
response body, `catch`, a form field, user input.

`any` is contagious. One `any` in a value erases type safety for everything it
touches, silently, forever. `unknown` is a safe holding pen that forces you to
decide.

### Real example from this repo

`apps/web/app/api/[[...route]]/route.ts` does exactly this:

```ts
async function handler(request: Request) {
  try {
    return await handleHonoRequest(request);
  } catch (err) {
    // err is unknown — narrowing is required, and that is the point
    const message = err instanceof Error ? err.message : "API failed";
    const status = /Invalid environment configuration/i.test(message) ? 503 : 500;
    return Response.json({ error: { code: ..., message } }, { status });
  }
}
```

`instanceof Error` narrows `unknown` to `Error`. The regex then narrows the
*message*, which is what turns a 500 into a 503 — a misconfiguration is not a
server bug and should not look like one.

---

## `satisfies` — check without widening

Added in TS 4.9, and the single most useful operator for configuration objects.

The problem it solves: `as` **asserts** (trust me) and `: T` **annotates**
(widen to this, lose detail). `satisfies` checks and keeps the inferred type.

```ts
type Config = { port: number; name: string };

// ✗ annotation: widens, so typos in extra keys are caught
//    but you lose literal types
const a: Config = { port: 3200, name: "web", host: "x" };
//                        ^^^^^^^^^ object literal may only specify known

// ✗ assertion: no checking at all
const b = { port: 3200, name: "web", host: "x" } as Config;
// no error — you lied to the compiler

// ✓ satisfies: checks AND keeps the precise type
const c = { port: 3200, name: "web" } satisfies Config;
// c.port is still the literal 3200, and host: "x" would error
```

| You want | Use |
|---|---|
| Force a type | `: T` |
| Lie to the compiler | `as T` |
| **Check without losing detail** | **`satisfies T`** |

Prefer `satisfies` over `as`. `as` is an unchecked escape hatch and reaching for
it by habit is how types rot.

---

## Structural typing

TypeScript compares **shape**, not names.

```ts
type User = { id: string; email: string };

function greet(u: User) { return u.email; }

const dbRow = { id: "1", email: "a@b.c" };
greet(dbRow);    // fine — shape matches

// Extra properties are allowed when the value is not a fresh literal
const withExtra = { id: "1", email: "a@b.c", createdAt: 123 };
greet(withExtra);   // fine

// But a fresh literal with an unknown key errors:
greet({ id: "1", email: "a@b.c", nope: true });
//      ^ excess property check
```

That last behaviour is **excess property checking**, and it only applies to
object literals. It catches the most common typo — a misspelled key — while
staying out of the way everywhere else.

---

## `readonly` — immutability as a type-level promise

```ts
interface Point { readonly x: number; readonly y: number }

const p: Point = { x: 1, y: 2 };
p.x = 5;     // error
```

An array of read-only arrays is different from an array you cannot reassign:

```ts
const a = [1, 2, 3];                    // number[]  — push/pop/splice allowed
const b = [1, 2, 3] as const;           // readonly [1, 2, 3] — nothing allowed
const c: readonly number[] = [1, 2, 3]; // readonly number[] — push disallowed
```

The difference between the second and third matters. `as const` on an array
literal also gives you a **tuple**, so you know its length and index positions.

---

## Primitive widening — the rule behind all of it

A literal type **widens** in these positions:

1. A `let` variable with no annotation
2. A mutable array or object property
3. A function parameter (widens unless you use a const type parameter)

```ts
let x = 1;                     // number  (widened)
const y = 1;                   // 1       (const)
let obj = { n: 1 };            // { n: number }
const obj = { n: 1 };          // { n: number }  ← properties still widen

// a function parameter widens too:
function f(n) { ... }          // implicit any unless annotated
```

That is why `as const` exists. It opts out of widening everywhere below it.

---

## Enums — mostly avoid them

```ts
enum Role { Admin, User }        // numeric, leaky
```

TypeScript's own guidance is not to use `enum` unless you are publishing a
numeric enum for another language to consume. It adds runtime code (so it
breaks `isolatedModules` patterns), and a numeric enum accepts any number:

```ts
const r: Role = 42;   // compiles! 42 is a valid Role at runtime, nonsense semantically
```

**Use a union of literals instead:**

```ts
const Role = ["admin", "user"] as const;
type Role = (typeof Role)[number];   // "admin" | "user"
```

No runtime overhead beyond the array, and impossible to assign nonsense to.

---

## Tuples

Fixed-length, each position its own type.

```ts
type Entry = [key: string, value: number];

const e: Entry = ["port", 3200];
// e[0] is string, e[1] is number
// e[2] — error, out of range

// named elements make the shape self-documenting
```

Useful for functions returning a fixed pair — `[value, error]` rather than an
object. Read more in [02 — Generics](02-generics.md).

---

## A summary to remember

| Concept | Use it for |
|---|---|
| `const` | Immutable values; preserves literal types |
| `as const` | Freeze an object/array so you get literal types and `readonly` |
| `satisfies` | Check an object against a type without widening it |
| `as` | Escape hatch. Prefer `satisfies`, or narrow properly |
| `unknown` | Anything untrusted. Forces you to narrow |
| `any` | Almost never. It disables checking for everything it touches |
| `readonly` | Values that must not change after construction |
| literal union | `["a", "b"] as const` + `[number]` indexing, instead of an enum |

---

**Next:** [02 — Generics](02-generics.md) →

Or go to [Chapter 2 — Frontend](../02-frontend/README.md).
