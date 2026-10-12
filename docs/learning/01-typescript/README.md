# Chapter 1 — TypeScript

**Read this when:** you want to go beyond "I know TypeScript" to "I understand
why this codebase is typed the way it is."

You said you already know the language. So this chapter skips "what is a
variable" and concentrates on the parts that are **specific to this project**
and the parts where knowing the syntax is not the same as knowing the
consequences.

If you are genuinely new to any of this, read it in order. Each file stands
alone but they build.

| File | Covers |
|---|---|
| [01 — Types and inference](01-types-and-inference.md) | What TypeScript actually does, `satisfies` vs `as`, literal types, `unknown` vs `any`, readonly |
| [02 — Generics](02-generics.md) | Constraints, `infer`, conditional types, mapped types, how to read a signature |
| [03 — Narrowing and guards](03-narrowing-and-guards.md) | Discriminated unions, `in`, exhaustiveness, user-defined guards |
| [04 — Utility types](04-utility-types.md) | `Partial`, `Pick`, `Omit`, `ReturnType`, `Awaited`, `NonNullable`, and when to use each |
| [05 — Advanced patterns](05-advanced-patterns.md) | Branded types, template literal types, `unique symbol`, the type-level trickery to avoid |
| [06 — Error handling](06-error-handling.md) | `unknown` in catch, Zod's `safeParse`, discriminated error unions, HTTP error mapping |
| [07 — Async and promises](07-async-and-promises.md) | The event loop, `await` ordering, cancellation, `Promise.all` vs `allSettled`, timeouts |

---

## Why this codebase is typed the way it is

Three decisions run through everything in this chapter.

### 1. Types are inferred from Zod, never written twice

```ts
// packages/contracts/src/whatever.ts
export const CreateJob = z.object({
  title: z.string().min(1),
  budgetMicro: z.number().int().positive(),
});

// The type comes from the schema. Write it once.
export type CreateJobInput = z.infer<typeof CreateJob>;
```

If you also wrote `interface CreateJobInput`, the two would drift. This is why
`z.infer` appears everywhere instead of a second declaration.

### 2. `any` is discouraged in the product code

`eslint.config.mjs` sets `@typescript-eslint/no-explicit-any` to **`warn`**, scoped
to `apps/**` and `packages/**`. Warnings do not fail `pnpm lint` — but the
project's target is **zero warnings**, and there are 11 left, all in
`smoke-product.ts`, which probes unknown response shapes where `any` is the
honest type.

There is also an explicit exemption list that turns `any` **off** entirely for
frozen code and test harnesses, with the reason written next to each entry. That
is the pattern to copy: if `any` is genuinely right, say so in a comment rather
than letting it accumulate silently.

### 3. Narrowing, not casting

There is no `no-unnecessary-type-assertion` rule here, but the house style is
still narrowing. If you reach for `as`, the real problem is usually that you
have not narrowed yet. See [03 — Narrowing](03-narrowing-and-guards.md).

---

## The compiler is the point

TypeScript does not run in production. It is erased entirely. So a type can be
as clever as you like — it costs nothing at runtime.

That is why libraries like Zod exist: they generate a **runtime** validator
from the same declaration you use for types. One definition, both jobs.

```ts
const CreateJob = z.object({ title: z.string() });
type CreateJob = z.infer<typeof CreateJob>;

// Runtime: rejects bad input
CreateJob.parse(req.body);

// Compile time: knows the shape
const job = await createJob(input);
```

### What is actually enabled here

Both `apps/api/tsconfig.json` and `apps/web/tsconfig.json` set `strict: true`,
plus `isolatedModules` and `skipLibCheck`. `isolatedModules` matters: it forces
you to write `export type { Foo }` instead of `export { Foo }` for types, because
each file is transpiled independently.

Two checks people expect that are **not** enabled:

- **`noUncheckedIndexedAccess`** is off, so `list[0]` is typed `T`, not
  `T | undefined`. If you want the safer behaviour, add it to
  `apps/api/tsconfig.json` and work through the errors — they are real.
- **`exactOptionalPropertyTypes`** is off, so `{ x: undefined }` is accepted
  where `x?: T` is declared.

Adding either is a legitimate improvement, not a bug. `noUncheckedIndexedAccess`
in particular is the difference between "it worked until the array was empty"
and "the compiler told me".

```ts
// without the flag
const first = list[0];
first.toUpperCase();          // compiles; undefined.toUpperCase() at runtime
```

---

## What is in this repo worth reading as examples

| Concept | Where |
|---|---|
| Discriminated unions for permissions | `apps/api/src/services/jobs/permissions.ts` |
| Zod inference at scale | `packages/contracts/src/` |
| Safe catch blocks | `apps/web/app/api/[[...route]]/route.ts` |
| Result-style validation | `apps/api/src/services/budgets/` |
| Narrowing on API responses | `apps/web/lib/api/client.ts` |

---

**Next:** [01 — Types and inference](01-types-and-inference.md) →

Or jump to [Chapter 2 — Frontend](../02-frontend/README.md) if you already know
TypeScript well and want to get to the framework.
