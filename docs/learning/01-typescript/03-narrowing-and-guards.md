# 03 — Narrowing and guards

**Read this when:** you read TypeScript but get lost in long `if` chains, or you
want to understand the permission model in this repo, which depends on it
completely.

**This is the most important file in the chapter.** The security core of
LayerFlow is written in exactly these terms.

---

## What narrowing is

The compiler follows your code and reduces a broad type to a more precise one as
you prove things about it.

```ts
function print(value: string | number) {
  // value: string | number
  if (typeof value === "string") {
    // value: string  ← narrowed
    value.toUpperCase();
  } else {
    // value: number  ← narrowed
    value.toFixed(2);
  }
}
```

Without narrowing, `value.toUpperCase()` is an error because `number` has no
such method. Narrowing is how you tell the compiler you have handled every case.

---

## The narrowing techniques, in the order you will meet them

### `typeof`

```ts
typeof x === "string"
typeof x === "number"
typeof x === "boolean"
typeof x === "undefined"
typeof x === "object"    // arrays and null too!
typeof x === "function"
```

Caveat: `typeof null === "object"`, and `typeof [] === "object"`. Guard for
null first.

### The `in` operator — for unions of object shapes

This is the one people miss, and the one this codebase depends on.

```ts
type Permission =
  | { kind: "read";   resource: string }
  | { kind: "write";  resource: string; overwrite: boolean }
  | { kind: "admin";  scope: "workspace" | "org" };

function describe(p: Permission) {
  if ("overwrite" in p) {
    // p is the `write` variant — p.overwrite is boolean
    return `can overwrite ${p.resource}: ${p.overwrite}`;
  }
  if ("scope" in p) {
    // p is the `admin` variant
    return `admin scope ${p.scope}`;
  }
  // p is the `read` variant — only one left
  return `read ${p.resource}`;
}
```

`in` narrows by checking **which keys exist**. This works even without a
discriminant field, which makes it very flexible.

### Discriminated unions — the most useful pattern in TypeScript

Add a literal field to each variant, then switch on it.

```ts
type JobState =
  | { status: "open" }
  | { status: "running"; startedAt: Date }
  | { status: "blocked"; reason: string }
  | { status: "completed"; result: string };

function render(job: JobState) {
  switch (job.status) {
    case "open":      return "open";
    case "running":   return `running since ${job.startedAt}`;   // job is `running` here
    case "blocked":   return `blocked: ${job.reason}`;          // job is `blocked` here
    case "completed": return job.result;                        // job is `completed` here
  }
  // no default needed — TypeScript knows all cases are handled
}
```

Switching on `job.status` **automatically** narrows `job` in each branch. No
casts, no guards, no `if (!job.startedAt)`.

#### Why no `default` is needed

If you omit `default`, TypeScript checks the function returns on every path. Add
a new variant later and this function **stops compiling** until you handle it.

That is the single most valuable property of a discriminated union: it turns
"someone forgot a case" from a runtime bug into a build error.

#### Optional-property discrimination

```ts
// if `blocked` is only optional instead of a separate variant:
type Job = {
  status: "open" | "running" | "blocked" | "completed";
  reason?: string;          // only present when blocked
};
```

This is weaker — `reason` is `string | undefined` everywhere, so you still need
an `if`. Prefer the union of variants when the shapes genuinely differ.

---

## Exhaustive checks — the `never` trick

When you want the compiler to prove you handled every case:

```ts
type Status = "open" | "running" | "blocked" | "completed";

function assertNever(x: never): never {
  throw new Error(`Unhandled: ${x}`);
}

function toBadge(s: Status) {
  switch (s) {
    case "open":      return "grey";
    case "running":   return "blue";
    case "blocked":   return "amber";
    case "completed": return "green";
    default:
      return assertNever(s);   // s: never here
  }
}
```

If someone adds `"paused"` to `Status`, the `default` branch receives a value
that is not `never`, so `assertNever` fails to typecheck. **You are told at
compile time.**

This is how you get a change in one place to force you to look at every other
place that handles the type.

---

## User-defined type guards

A function that narrows for you.

```ts
function isJob(x: unknown): x is Job {
  return typeof x === "object" && x !== null && "status" in x;
}

function render(input: unknown) {
  if (isJob(input)) {
    input.status;   // Job — narrowed
  }
  // input is still unknown here
}
```

The `x is T` syntax is a **promise to the compiler**. If the function lies, you
get a runtime bug — so write it defensively.

### Generic guards

```ts
function isArrayOf<T>(value: unknown, check: (v: unknown) => v is T): value is T[] {
  return Array.isArray(value) && value.every(check);
}

function isString(v: unknown): v is string {
  return typeof v === "string";
}

const names = JSON.parse(raw);       // unknown
if (isArrayOf(names, isString)) {
  names.map((n) => n.toUpperCase()); // string[] — safe
}
```

---

## Optional chaining and nullish coalescing

Narrowing is often about dealing with `undefined`.

```ts
const value = obj?.deep?.field;      // undefined if any link is nullish
const shown = value ?? "fallback";   // only for null/undefined
const shown2 = value || "fallback"; // also for "", 0, false ← different!
```

**`??` vs `||` matters with money and counts.** This repo stores money as
integer micro-dollars, so `budget || 0` and `budget ?? 0` differ when the budget
is legitimately `0`.

Use `??` unless you specifically want to catch `""`, `0`, or `false`.

---

## Control-flow analysis

The compiler tracks value flow through your code, not just branches:

```ts
function f(): string {
  let value: string | undefined;
  if (someCondition) {
    value = "set";
  }
  return value;   // error: string | undefined not assignable to string
}
```

It knows `value` is only assigned in one branch and cannot prove the other path
assigns it. This is a **real** bug the compiler caught, not pedantry.

### `let` vs `const` affects analysis

```ts
// ✗ must be `let` — reassigned in a branch
let value: string | undefined;
if (x) value = "a";
return value;      // still string | undefined

// ✓ if it never changes after assignment
const value = x ? "a" : undefined;   // "a" | undefined — still needs narrowing
```

Use the ternary when you can; it reads better and narrows more precisely.

---

## How this maps to the permission model

Here is the actual security core, and how it uses narrowing.

```ts
// A Permission can be:
type Permission = string;   // e.g. "read:files", "write:files", "admin:workspace"

export function isNarrowed(child: Permission[], parent: Permission[] | null): boolean {
  if (parent === null) return true;          // null parent = unrestricted root
  const parentSet = new Set(parent);
  return child.every((p) => parentSet.has(p));
}
```

Reading it as a type question:

- `parent: Permission[] | null` — a union. `null` is a **distinct case**, not
  "an empty array".
- `if (parent === null) return true;` — narrowing removes `null` from the
  union for the rest of the function.
- After that line, `parent` is `Permission[]`, so `new Set(parent)` is valid.

### The bug this code once had

`null` and `[]` used to collapse to the same meaning. A step with **no tools**
was resolved as *unrestricted*, meaning it could run shell commands. The types
looked fine; the **semantics** were inverted.

The resolution walks the parent chain and returns `Permission[] | null`, where
the two are deliberately different:

```ts
// Rule 1: only a PARENTLESS node with an empty set is an unrestricted root.
// A child with an empty set falls through to rule 3 and narrows to nothing —
// which is what a tool-less step actually means.
if (row.permissions.length === 0 && isRoot) return null;
...
// Rule 3: intersect everything. Seeded from the participant's own set so a
// child that holds nothing yields an empty — and still restricted — result.
let effective: Permission[] | null = null;
for (const set of chainSets) {
  effective = effective === null ? [...set] : effective.filter((p) => set.includes(p));
}
return effective ?? [];
```

Read the return type as a **two-state answer**:

| Return | Means |
|---|---|
| `null` | **Unrestricted.** A parentless root — it can hand down anything |
| `[]` | **Restricted to nothing.** An empty intersection, which is not the same |
| `Permission[]` | Restricted to exactly these |

The `effective === null ? [...set] : ...` line is the seed for the intersection:
`null` is the "nothing accumulated yet" sentinel, and it is resolved to `[]`
before returning. If it returned `null` there instead, a tool-less child step
would silently become unrestricted — **exactly the bug that was there**.

The fix was not a cast or a comment. It was making the two states
**distinguishable in the return type**, so a caller checking `length === 0`
could not quietly pick the wrong meaning.

This is the general lesson: **when two states must never be confused, encode
both in the type.** A comment does not prevent the mistake. A union does.

---

## Assertion functions — narrowing the *input*

```ts
function assertDefined<T>(value: T): asserts value is NonNullable<T> {
  if (value == null) throw new Error("expected a value");
}

function handle(id: string | undefined) {
  assertDefined(id);
  id.toUpperCase();   // string — narrowed by the assertion
}
```

`asserts value is T` must be called on an **explicitly typed identifier**, so it
narrows the caller's variable. If the assertion function returns normally,
TypeScript believes the condition.

If it throws, execution stops — so the narrowing is sound.

---

## Narrowing `catch` variables

Since TS 4.4, `catch (err)` gives you `unknown`, and you must narrow:

```ts
try {
  await risky();
} catch (err) {
  if (err instanceof Error) {
    console.error(err.message);
  } else {
    console.error("Non-Error thrown:", err);
  }
}
```

**Never write `catch (err: any)`.** You will eventually catch a thrown string,
a rejected promise with an object, or `undefined`, and then call a method that
does not exist.

This pattern appears in `apps/web/app/api/[[...route]]/route.ts`, where it also
doubles as control flow — the regex test on `message` decides whether to return
503 or 500.

---

## A summary to remember

| Technique | Use for |
|---|---|
| `typeof` | primitives, with care for `null` and arrays |
| `in` | unions of object shapes, keyed on which properties exist |
| discriminated union | state machines — get exhaustive checking for free |
| `default: assertNever(x)` | force yourself to handle every new variant |
| `x is T` guard | reusable narrowing over `unknown` |
| `asserts x is T` | narrow the caller's variable, or throw |
| `?.` and `??` | nullish handling; `??` not `||` for money and counts |
| `catch (err)` + `instanceof` | never type the catch variable `any` |

---

**Next:** [04 — Utility types](04-utility-types.md) →
