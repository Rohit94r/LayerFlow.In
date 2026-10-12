# 04 — Tailwind and the design system

**Read this when:** you are styling something and want to know which class to
reach for, why the codebase uses semantic tokens instead of colour hex codes,
or how the `components/ui/` conventions work.

---

## CSS in ninety seconds

You need three ideas to read this codebase's CSS.

### The box model

Every element is a box: content, then padding, then border, then margin. For
every one of them, `box-sizing: border-box` (the default in Tailwind's preflight)
means the size you set — `p-4` padding, `h-64` height — **includes** padding
and border. A `w-64` element is 16rem wide including its padding, not 16rem
plus padding. This is why Tailwind's spacing numbers compose predictably.

### The cascade and specificity

When two rules set the same property, the winner is decided by, in order:

1. **Origin and importance** — an inline `style` beats everything else. `!important` beats inline styles without one.
2. **Specificity** — roughly: ID selectors (`#id`) beat classes (`.btn`) beat element selectors (`div`).
3. **Source order** — the later rule wins.

Two consequences that matter daily:

```css
/* specificity: 0,1,0 — one class */
.sidebar-link { color: var(--color-muted); }

/* specificity: 0,1,0 — also one class */
.sidebar-link:hover { color: var(--color-ink); }
```

Equal specificity → source order wins → the `:hover` rule, defined later,
wins. That is why this file defines hover states *after* base states
everywhere, and why `.sidebar-link-active` is defined after `.sidebar-link`.

Tailwind avoids specificity fights almost entirely by giving utilities one class
each. `.text-ink` and `.text-muted` are both `0,1,0`, so which wins is decided
by where they appear in Tailwind's generated stylesheet — which is why you
should never rely on class *order in the attribute* to resolve a conflict. (See
`cn()` below; this repo does not solve it, and you should know that.)

### Custom properties (`var()`)

`globals.css` is built on CSS variables. A variable is a value you can name and
reuse:

```css
:root {
  --color-ink: #f7f8f8;
}
html.light {
  --color-ink: #0b0b14;
}
body { color: var(--color-ink); }
```

Change `--color-ink` on `<html>` and every `body` colour updates — with no class
toggled anywhere in React. That is the mechanism dark mode is built on.

---

## Why utility-first CSS

The traditional model: write named classes (`.btn-primary`) in a stylesheet, and
use them in markup.

The utility model: put the styling decision in the markup, as one class per
decision:

```tsx
<button className="inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-50 btn-primary px-4 py-2.5 text-sm">
```

### The real argument for it

Not "it's faster to write" — the honest arguments are:

| Argument | Why it is true |
|---|---|
| **The stylesheet cannot go stale** | There is no `.btn-primary` to forget to update. The styling is where it is read. |
| **You delete CSS by deleting markup** | A component removed from the codebase removes its styles with it. No dead CSS, no `button-old-2`. |
| **The constraint is visible** | Only classes that Tailwind generates exist. You cannot invent `.my-thing`; the editor's autocomplete is the whole design system. |
| **Design tokens are enforced by the tool** | If `bg-surface` is the only way to get a surface colour, dark mode is free. See below. |

### The real argument against it

The strongest one is **specificity-by-inheritance and the death of a named
abstraction.** A `.card` class is a promise: "anything with `.card` looks like a
card". A string of twelve utility classes is twelve independent decisions, and
you have no single place to say "this is how cards look". If twenty places
should look the same, you now have twenty places to keep in sync — which is
exactly the problem the class system was supposed to solve.

This repo's answer is the middle path, and it is worth studying because it is
a real compromise rather than a slogan:

- **Utilities for everything** — layout, spacing, typography, colour, states.
- **A component layer** (`components/ui/`) that owns the recurring combinations.
- **CSS classes for the genuinely non-obvious**, where the utility string would
  be long and meaningless.

```css
/* apps/web/app/globals.css — 20 lines of CSS that no utility expresses well */
.btn-primary {
  background: var(--btn-primary-bg);
  color: var(--btn-primary-fg);
  transition: transform 0.2s ease, opacity 0.2s ease, box-shadow 0.2s ease;
  box-shadow: 0 8px 24px -12px var(--glow-amber);
}
.btn-primary:hover {
  transform: scale(1.03);
  box-shadow: 0 12px 32px -12px var(--glow-amber);
}
```

and:

```css
.card {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
}
```

The rule of thumb this codebase follows: **if it is a one-off, use utilities.
If it recurs, extract a component. If the styling is genuinely hard to express
as utilities — a multi-layer animation, a gradient mask, a keyframe sequence —
write CSS.**

The landing-page hero is the extreme case, and it is why `globals.css` has 638
lines for an app whose components are almost entirely utilities:

```css
.hero-gradient-layer::before {
  content: "";
  position: absolute;
  top: 0; left: -50%;
  width: 200%; height: 100%;
  will-change: transform;
  background-image:
    repeating-linear-gradient(to right, rgba(0,0,0,0.05), rgba(0,0,0,0.25) 24px, transparent 2px, transparent 10px),
    radial-gradient(circle at 50% 0%, #fbbf24 0%, #f97316 28%, #c2410c 55%, transparent 72%),
    linear-gradient(to right, #0c0a09 0%, #1c1008 18%, #451a03 40%, #1c1008 65%, #0c0a09 100%);
  animation: gradientSlide 40s ease-in-out infinite;
}

@keyframes gradientSlide {
  0%, 100% { transform: translate3d(0, 0, 0); }
  50%      { transform: translate3d(25%, 0, 0); }
}
```

Six stacked gradients, a pseudo-element, a compositor hint, and a keyframe.
Expressing that as a utility string would be unreadable and unmaintainable.

---

## Tailwind 4 in this repo

### How it is wired

Two files, no `tailwind.config.js`:

```js
// apps/web/postcss.config.mjs
const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
```

```css
/* apps/web/app/globals.css, line 1 */
@import "tailwindcss";
```

Verified: **there is no `tailwind.config.js` / `.ts` / `.mjs` anywhere in
`apps/web`.** Tailwind 4's configuration lives in CSS, and this repo uses it.

### What changed from v3

| | v3 | v4 (here) |
|---|---|---|
| Configuration | `tailwind.config.js` | A `@theme { … }` block in your CSS |
| Discovery | PostCSS plugin scans for classes | Automatic content detection; `@source` when you need to override |
| Design tokens | `theme.extend.colors` in JS | `--color-*` CSS variables in `@theme` |
| PostCSS | `tailwindcss` + `autoprefixer` | `@tailwindcss/postcss` (Tailwind 4, with `@import "tailwindcss"`) |
| `@apply` | discouraged | discouraged, same as before |
| Browser targets | separate config | defined by `@property` and baseline web features |

The `@theme` block is the important one:

```css
/* apps/web/app/globals.css */
@import "tailwindcss";

@theme {
  --color-bg: #0e1416;
  --color-bg-soft: #11181b;
  --color-surface: #141b1e;
  --color-surface-2: #1a2226;
  --color-border: rgba(247, 248, 248, 0.08);
  --color-border-strong: rgba(247, 248, 248, 0.16);
  --color-ink: #f7f8f8;
  --color-muted: #9ca3ab;
  --color-faint: #7c858c;

  --color-brand: #f97316;
  --color-brand-2: #44edbc;
  --color-crimson: #f97316;
  --color-magenta: #7c2d5b;

  --font-display: var(--font-geist-sans), "Geist", ui-sans-serif, system-ui, sans-serif;
  --font-sans: var(--font-geist-sans), "Geist", ui-sans-serif, system-ui, sans-serif;
  --font-mono: var(--font-geist-mono), "Geist Mono", ui-monospace, monospace;

  --radius-xl: 1rem;
}
```

**The naming convention is not arbitrary.** Tailwind 4 derives the utility name
from the variable name:

| Variable | Produces |
|---|---|
| `--color-surface` | `bg-surface`, `text-surface`, `border-surface`, `ring-surface` |
| `--color-ink` | `text-ink`, `bg-ink`, `border-ink` |
| `--font-mono` | `font-mono` |
| `--radius-xl` | `rounded-xl` |

Which is why the custom class names above map so cleanly onto the familiar
ones: `--color-ink` → `text-ink` reads as "ink-coloured text" because the token
is *named* for its role.

And the font tokens are wired to the Geist loader from the root layout, so
`font-sans` resolves to the actual typeface with no `<link>` and no FOUT:

```tsx
// apps/web/app/layout.tsx
<html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
```

### The spacing scale

Tailwind's spacing is a fixed scale where the number *is* the size in a
consistent unit: `p-1` = 0.25rem, `p-4` = 1rem, `p-16` = 4rem. The marketing
stylesheet makes the unit explicit:

```css
/* apps/web/app/(marketing)/marketing.css */
--spacing: .25rem;
```

So `gap-3` is 0.75rem and `h-24` is 6rem. Learn the scale once:

| Class | Value | Class | Value |
|---|---|---|---|
| `1` | 0.25rem | `8` | 2rem |
| `2` | 0.5rem | `10` | 2.5rem |
| `3` | 0.75rem | `12` | 3rem |
| `4` | 1rem | `16` | 4rem |
| `5` | 1.25rem | `20` | 5rem |
| `6` | 1.5rem | `24` | 6rem |
| `px` | 0.5rem | `32` | 8rem |

---

## Semantic tokens, not raw colours

**This is the most important thing in the file.**

There is no `text-white`, no `bg-[#141b1e]`, no `text-gray-400` in the
component library. Every colour in `components/ui/` is one of eleven semantic
tokens:

| Token | Role | Light | Dark |
|---|---|---|---|
| `bg` | page background | `#ffffff` | `#0e1416` |
| `bg-soft` | one step up from the page | `#f7f7f9` | `#11181b` |
| `surface` | cards, panels | `#ffffff` | `#141b1e` |
| `surface-2` | hover, inset, secondary | `#f3f3f6` | `#1a2226` |
| `border` | hairlines | `rgba(9,9,18,0.1)` | `rgba(247,248,248,0.08)` |
| `border-strong` | emphasised borders | `rgba(9,9,18,0.16)` | `rgba(247,248,248,0.16)` |
| `ink` | primary text | `#0b0b14` | `#f7f8f8` |
| `muted` | secondary text | `#52525b` | `#9ca3ab` |
| `faint` | tertiary text, labels | `#8a8a93` | `#7c858c` |
| `brand` | the accent (orange) | `#f97316` | `#f97316` |
| `brand-2` | the secondary accent (mint) | `#44edbc` | `#44edbc` |
| `crimson` | destructive | `#f97316` | `#f97316` |
| `magenta` | reserved | `#7c2d5b` | `#7c2d5b` |

**`ink` is the point.** Not "foreground", not "primary" — *ink*. It is a
typographic metaphor, and it means no one has to ask "is this text or a
background?" The name tells you.

### Where they are defined, and how the override works

```css
/* apps/web/app/globals.css */

/* ---------- Theme tokens (dark is default) ---------- */
:root {
  --fade-mid: rgba(14, 20, 22, 0.6);
  --fade-end: #0e1416;
  --card-shadow: 0 24px 60px -40px rgba(0, 0, 0, 0.85);
  --btn-primary-bg: #ffffff;
  --btn-primary-fg: #0e1416;
  --glass-bg: rgba(255, 255, 255, 0.05);
  --glass-border: rgba(255, 255, 255, 0.1);
  --logo-invert: 0;
  --glow-amber: rgba(249, 115, 22, 0.18);
  --glow-mint: rgba(68, 237, 188, 0.12);
  color-scheme: dark;
}

html.light {
  --color-bg: #ffffff;
  --color-bg-soft: #f7f7f9;
  --color-surface: #ffffff;
  --color-surface-2: #f3f3f6;
  --color-border: rgba(9, 9, 18, 0.1);
  --color-border-strong: rgba(9, 9, 18, 0.16);
  --color-ink: #0b0b14;
  --color-muted: #52525b;
  --color-faint: #8a8a93;

  --fade-mid: rgba(255, 255, 255, 0.55);
  --fade-end: #ffffff;
  --card-shadow: 0 24px 60px -40px rgba(20, 20, 60, 0.28);
  --btn-primary-bg: #0b0b14;
  --btn-primary-fg: #ffffff;
  --glass-bg: rgba(9, 9, 18, 0.04);
  --glass-border: rgba(9, 9, 18, 0.12);
  --glow-amber: rgba(249, 115, 22, 0.12);
  --glow-mint: rgba(16, 185, 129, 0.08);
  --logo-invert: 1;
  color-scheme: light;
}
```

Three things to notice:

1. **`html.light` re-declares the same variable names.** That is the entire
   dark-mode mechanism. `:root` is dark; `html.light` overrides them; every
   `var(--color-ink)` in every rule resolves to the right value. **No React
   re-render, no class toggled on any component, no `dark:` variant needed.**
2. **`color-scheme` is declared too**, which makes the browser render native UI
   — scrollbars, form controls, the date picker — in the matching theme.
3. **`--btn-primary-bg` inverts.** In dark mode the primary button is white
   with dark text; in light mode it is near-black with white text. One class,
   two appearances, no branching.

### The base layer

```css
@layer base {
  * {
    border-color: var(--color-border);
  }

  html {
    scroll-behavior: smooth;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  body {
    background-color: var(--color-bg);
    color: var(--color-ink);
    font-family: var(--font-sans);
    font-weight: 400;
    font-size: 20px;
    line-height: 28px;
    overflow-x: hidden;
    transition: background-color 0.3s ease, color 0.3s ease;
  }

  ::selection {
    background: rgba(245, 158, 11, 0.35);
    color: #fff;
  }

  html.light ::selection {
    background: rgba(245, 158, 11, 0.3);
    color: #0b0b14;
  }

  h1, h2, h3, h4 {
    font-family: var(--font-sans);
    font-weight: 600;
    letter-spacing: -0.02em;
  }

  :focus-visible {
    outline: 2px solid var(--color-brand);
    outline-offset: 2px;
    border-radius: 4px;
  }
}
```

`{ *: border-color: … }` is a nice touch: every border in the app defaults to
the hairline colour, so `class="border"` is rarely needed. The
`transition` on `body` is why a theme switch animates instead of snapping.

The `:focus-visible` rule is the app-wide focus ring — more on that below.

### What semantic tokens buy you

Real class strings from the library, and what each one means:

```tsx
// apps/web/components/ui/panel.tsx
className={cn(
  "rounded-2xl border border-border bg-surface/60",
  interactive && "transition-colors duration-150 hover:border-border-strong",
  className,
)}
```

```tsx
// apps/web/components/ui/tabs.tsx
className={cn(
  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-200",
  active === tab.id ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink",
)}
```

Now imagine the same component written with raw values:

```tsx
// hypothetical — DO NOT write this
"rounded-2xl border border-white/[0.08] bg-[#141b1e]/60"
active === tab.id ? "bg-[#141b1e] text-[#f7f8f8] shadow-sm" : "text-[#9ca3ab] hover:text-[#f7f8f8]"
```

Every one of those hex codes would need a second, hand-written copy for light
mode. With tokens, you write `bg-surface` once and it is correct in both. That
is the entire return on the token discipline: **you cannot introduce a colour
that is wrong in one theme, because there is nowhere to put it.**

**One real gotcha, found by reading the code — and now fixed.** Components used
`bg-mint`, `text-mint`, `ring-mint/20`, `border-mint/30`, `text-dim` and
`bg-mint/10` across ~20 files, but `--color-mint` and `--color-dim` were **not
in `@theme`**. Neither ever was — `git log -S` finds no definition in any commit.

That is the dangerous failure mode: **Tailwind 4 silently emits no CSS for a
utility whose colour variable is undefined.** No build error, no lint warning,
no type error. The class is simply absent from the stylesheet.

Verified against the built output before and after the fix:

```
before:  .bg-mint → 0    .text-dim → 0    .ring-mint/20 → 0
after:   .bg-mint → 1    .text-dim → 1    .ring-mint/20 → 2
         .bg-mint\/10  → { background-color:#44edbc1a }
         .border-mint\/30 → { border-color:#44edbc4d }
```

The fix was to **define the two tokens rather than rename 52 usages**:

```css
--color-mint: var(--color-brand-2);   /* success / live / confirmed */
--color-dim: var(--color-faint);      /* de-emphasised metadata */
```

The intent was recoverable from the file itself: `--glow-mint` was already
declared as `rgba(68, 237, 188, …)`, and `--color-brand-2` is `#44edbc` —
byte-identical. `mint` was the old name for that colour.

### The lesson worth keeping

**A Tailwind colour utility that produces no CSS fails silently.** A typo in a
token name is not a compile error; it is an element quietly rendering with no
colour at all.

Two cheap defences:

```bash
# does every colour utility used in markup have a token?
grep -rhoE '\b(bg|text|ring|border)-(mint|dim)\b' apps/web --include=*.tsx | sort -u
grep -oE '\-\-color-[a-z-]+' apps/web/app/globals.css | sort -u
```

```css
/* or, at build time — turn the silent case into a loud one */
@layer theme {
  .text-dim, .bg-mint { color: red; }  /* temporary: makes the gap visible */
}
```

**When you add a colour, add the token first.** Otherwise you have written a
class that does nothing, and nothing will tell you.

---

## Utilities in practice

### Responsive prefixes

Tailwind breakpoints, in the order they are applied. **They are
min-width-based**, so `sm:` applies at `sm` *and above*.

| Prefix | Min width | Typical use here |
|---|---|---|
| (none) | 0 | mobile-first default |
| `sm:` | 40rem | 2-up grids |
| `md:` | 48rem | `md:px-6 md:py-7` in the app shell |
| `lg:` | 64rem | the sidebar layout, 4-up grids |
| `xl:` | 80rem | `xl:px-8` |

```tsx
// apps/web/app/(dashboard)/app-shell.tsx
<div className="w-full px-4 py-6 md:px-6 md:py-7 xl:px-8">{children}</div>
```

That is the mobile-first pattern: padding is 4 by default, grows at `md`, grows
again at `xl`. You describe the small screen unconditionally and only add
breakpoints when the space is actually there.

```tsx
// apps/web/components/ui/empty-state.tsx
"flex flex-col items-center justify-center rounded-2xl border border-dashed border-border px-6 py-16 text-center"
```

versus, from the sign-in form:

```tsx
// apps/web/components/auth/SignInForm.tsx
className="text-balance text-4xl font-medium leading-[1.08] tracking-[-0.025em] text-ink sm:text-5xl lg:text-[3.4rem]"
```

Mobile-first again: `text-4xl` → `sm:text-5xl` → `lg:text-[3.4rem]`.

### State variants

```tsx
// apps/web/components/ui/button.tsx
"inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-50"

// apps/web/components/ui/input.tsx → .workspace-input
.workspace-input:focus {
  border-color: var(--color-brand);
  box-shadow: 0 0 0 3px var(--glow-amber);
}

// apps/web/components/ui/panel.tsx
interactive && "transition-colors duration-150 hover:border-border-strong"

// apps/web/components/auth/SignInForm.tsx
"flex w-full items-center gap-2 rounded-xl border border-border bg-bg/50 px-3 py-2.5 transition focus-within:border-brand"
```

`hover:`, `focus:`, `focus-visible:`, `focus-within:`, `active:`, `disabled:`,
`aria-*:`. `focus-within` is the one worth remembering — it fires when a
descendant has focus, which is how a styled input *wrapper* lights up:

```tsx
// apps/web/components/auth/SignInForm.tsx
<div className="flex items-center gap-2 rounded-xl border border-border bg-bg/50 px-3 py-2.5 transition focus-within:border-brand">
  <span className="text-faint">{icon}</span>
  {children}
</div>
```

The border is on the wrapper, the input is transparent inside it
(`className="w-full bg-transparent text-sm text-ink placeholder:text-faint focus:outline-none"`).
The wrapper knows when its child has focus. You cannot do that with a class on
the input alone.

### `dark:` — and why it is almost absent

There are exactly **three** `dark:` usages in the whole app (two in
`SignInForm.tsx`, one in `avatar.tsx`), and no `@custom-variant dark` anywhere.
This repo's dark mode is the **class strategy**, implemented with the
`html.light` overrides above — so `dark:` is not how it works, and adding more
would be working against the system.

(The three existing uses are real palette adjustments for a specific amber
notice that is too dark to read on a light background; the class strategy's
palette is chosen so that most components need no variant at all.)

### Arbitrary values

When the scale does not have what you need:

```tsx
// apps/web/components/auth/SignInForm.tsx
"pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_left,_rgba(68,237,188,0.07),_transparent_50%)]"

// apps/web/components/features/chat/chat-client.tsx
const SESSION_HEIGHT = "h-[calc(100dvh-7rem)]";

// apps/web/components/features/terminal/terminal-repl.tsx
"group relative my-3 overflow-hidden rounded-xl border border-border/70 bg-[#0d1117] text-slate-200 shadow-sm"

// apps/web/components/features/chat/chat-client.tsx
"mx-auto mt-10 grid max-w-7xl gap-10 lg:grid-cols-[minmax(0,1fr)_240px]"
```

Arbitrary values are escape hatches, and they should be rare. A value like
`bg-[#0d1117]` is a hardcoded hex that will not follow the theme — the code
block in the terminal is a deliberate exception (it is copying GitHub's
palette to look like GitHub's palette) and the comment-free use is arguably a
miss. The `radial-gradient` one is the *right* kind of use: it is an
expression, not a value, and no scale would ever hold it.

### `group` and `peer`

```tsx
// apps/web/components/features/terminal/terminal-repl.tsx
<summary className="… group rounded-xl border border-border bg-surface/40 px-5 py-4">
  <span className="flex items-start justify-between gap-3">
    {q}
    <span className="font-mono text-faint transition group-open:rotate-45">+</span>
  </span>
</summary>
```

`group` marks a parent. Any descendant can then respond to its state with
`group-hover:`, `group-open:`, `group-focus:`. Here the `+` rotates 45°
whenever *any* descendant of the `<summary>` has focus — which is the whole
element, because it is the interactive part. `peer` is the same idea for
*siblings*: `peer-focus:` responds to an adjacent element.

---

## The `components/ui/` conventions

23 files. Read these four and the patterns are obvious.

### `cn()` — and what it does *not* do

```ts
// apps/web/lib/utils.ts
type ClassValue = string | number | null | undefined | false | ClassValue[];

/** Tiny classnames joiner — no dependency. */
export function cn(...inputs: ClassValue[]): string {
  const out: string[] = [];
  for (const input of inputs) {
    if (!input) continue;
    if (Array.isArray(input)) {
      out.push(cn(...input));
    } else {
      out.push(String(input));
    }
  }
  return out.join(" ");
}
```

**Verified: `apps/web/package.json` contains no `clsx`, no `tailwind-merge`, and
no `class-variance-authority`.** This is a hand-written joiner: it flattens
arrays, drops falsy values, and joins with spaces.

That has a real consequence you need to know before you rely on it:

> **`cn()` does not resolve conflicting classes. It concatenates them.**

The common shadcn helper is `twMerge(clsx(...))`, where `tailwind-merge`
knows that `px-4` and `px-8` are the same property and keeps the last one.
This one keeps both. Which wins is then decided by **where Tailwind emitted the
two rules in its stylesheet**, not by their order in the string.

The repo's convention is to pass `className` last, which is the right intent:

```tsx
// apps/web/components/ui/panel.tsx
className={cn(
  "rounded-2xl border border-border bg-surface/60",
  interactive && "transition-colors duration-150 hover:border-border-strong",
  className,                       // ← last, so the caller can override
)}
```

…and to not rely on it:

```tsx
// apps/web/components/ui/error-state.tsx — the `cn` call is entirely cosmetic,
// the component sets its own colours with no className parameter to conflict with
className={cn(
  "flex flex-col items-center justify-center rounded-2xl border border-crimson/20 bg-crimson/[0.04] px-6 py-16 text-center",
  className,
)}
```

**Practical rules:** do not pass a `className` that conflicts with the
component's base string and expect the override. Use a variant prop
(`interactive`, `active`) for the cases the component already anticipates, and
use `className` for *additional* utilities — `mt-5`, `max-w-sm`, `w-full` — not
contradictions.

### Variants: `Record<Variant, string>`, not `cva`

Every variant set in this library is a plain lookup object:

```tsx
// apps/web/components/ui/button.tsx
type Variant = "primary" | "secondary" | "ghost" | "outline" | "gradient" | "danger";
type Size = "sm" | "md" | "lg";

const VARIANTS: Record<Variant, string> = {
  primary: "btn-primary",
  gradient:
    "text-white bg-gradient-to-r from-amber-500 via-amber-600 to-emerald-500 hover:opacity-90 shadow-[0_8px_24px_-12px_rgba(245,158,11,0.5)]",
  secondary: "btn-secondary",
  ghost: "text-muted hover:text-ink hover:bg-surface-2 rounded-xl",
  outline: "border border-border-strong text-ink hover:bg-surface-2 rounded-xl",
  danger: "text-white bg-crimson hover:opacity-90",
};

const SIZES: Record<Size, string> = {
  sm: "px-3 py-1.5 text-xs",
  md: "px-4 py-2.5 text-sm",
  lg: "px-6 py-3.5 text-base",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
  asChild?: boolean;
}
```

```tsx
// apps/web/components/ui/badge.tsx — same shape, different domain
const TONES: Record<Tone, string> = {
  amber: "bg-amber-500/10 text-amber-400 border-amber-500/20",
  mint: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
  // …
  neutral: "bg-surface-2 text-muted border-border",
};
```

Compare with `cva`, which composes base/variants/defaults/slots. `Record<Variant, string>` is
simpler, has no dependency, and is completely sufficient at this scale. The
trade-off is that you cannot compose variants (`variant="ghost"` +
`size="lg"` produces two independent strings with no conflict resolution) —
which is the same `cn()` limitation, not a new one.

`badge.tsx` is the one file that uses raw palette colours (`amber-500`,
`emerald-400`) rather than tokens. That is a defensible exception for *status*
colours, which are semantically fixed (amber is always a warning) — but it
means those badges are not theme-aware. Worth knowing before you add a sixth
tone.

### Compound components

`panel.tsx` exports four components that compose:

```tsx
// apps/web/components/features/memory/add-memory-form.tsx
<Panel>
  <PanelHeader title="Add a memory" description="Long-term context for every future prompt"
    action={<Brain className="h-4 w-4 text-faint" />} />
  <PanelBody className="space-y-4">
    <Field label="Title">
      <Input placeholder="e.g. Deploys use Fly.io; DB is managed Postgres"
        value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
    </Field>
    {/* … */}
  </PanelBody>
</Panel>
```

`Panel` owns the surface (radius, border, background). `PanelHeader` owns the
title row. `PanelBody` is just padding. The consumer never re-declares any of
it, and `className` on each part lets them adjust without forking.

The same idea, differently shaped, in `table.tsx` — seven exports that compose
a semantic `<table>`:

```tsx
// apps/web/components/ui/table.tsx
const Table = ({ className, ...props }: HTMLAttributes<HTMLTableElement>) => (
  <div className="w-full overflow-x-auto">
    <table className={cn("w-full border-collapse text-left text-sm", className)} {...props} />
  </div>
);

const TH = ({ className, ...props }: ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn("px-4 py-2.5 text-[11px] font-semibold uppercase tracking-widest text-faint", className)}
    {...props} />
);

export { Table, THead, TBody, TR, TH, TD };
```

Real `<table>`/`<th>` elements — not divs with ARIA. Scroll containment is
built in, so a wide table never breaks the layout.

### Forwarding props and refs

Two components in the library use `forwardRef`, because they wrap a DOM element
whose imperative API a caller may need:

```tsx
// apps/web/components/ui/input.tsx
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, ...props }, ref) {
    return <input ref={ref} className={cn("workspace-input", className)} {...props} />;
  },
);
```

React 19 allows `ref` as an ordinary prop, but this code predates that
migration or simply was not converted. Both work. The pattern to copy is
**`{...props}` spread last** so callers can override anything, and `className`
merged through `cn()`.

### Server-safe components

`table.tsx`, `skeleton.tsx`, `empty-state.tsx`, `panel.tsx`, `badge.tsx`,
`progress.tsx`, and `kbd.tsx` have **no `"use client"` directive**. They can be
rendered from a Server Component and cost nothing in the bundle. If you add a
component here, do not add the directive unless it needs state, an effect, or an
event handler. That is the cheapest performance win available.

---

## Dark mode mechanics

### Class strategy, not media strategy

| | Media strategy | Class strategy (this repo) |
|---|---|---|
| CSS | `@media (prefers-color-scheme: dark)` | `.light { --color-ink: … }` |
| Trigger | OS setting | `document.documentElement.classList` |
| User override | Impossible without extra CSS | One class toggle |
| SSR flash | Yes — the server does not know the preference | Yes, unless you bootstrap |

```ts
// apps/web/lib/theme.ts
export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "lf-theme";

/** Apply theme to <html>. Light = class "light"; dark = no light class. */
export function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("light", theme === "light");
}

export function readStoredTheme(): Theme | null {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch { /* ignore */ }
  return null;
}

export function resolveInitialTheme(): Theme {
  const stored = readStoredTheme();
  if (stored) return stored;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

/** Emitted so every mounted ThemeToggle stays in sync. */
export const THEME_EVENT = "lf:theme-toggle";

export function emitThemeToggle(): void {
  window.dispatchEvent(new CustomEvent(THEME_EVENT));
}
```

**The class is `light`, and its absence means dark.** That is inverted from the
usual convention (usually `class="dark"`), and it is deliberate: the product is
dark-first, so dark is the default and needs no class at all. `resolveInitialTheme()`
falls back to the OS preference, so a first-time visitor with a dark OS still
gets dark.

### The FOUC problem, and the bootstrap script

The server does not know what is in `localStorage`. So it sends dark (the CSS
default), the browser loads the bundle, the bundle reads `localStorage` and
switches to light — and the user saw a flash of dark. That is FOUC, and it is
the single most common bug in class-strategy dark mode.

The fix is an inline script that runs before paint:

```ts
// apps/web/lib/theme.ts
/**
 * Inline bootstrap script — runs before paint.
 * Enforces dark mode always to match landing page.
 */
export const THEME_BOOTSTRAP_SCRIPT =
  `(function(){try{document.documentElement.classList.remove('light');` +
  `localStorage.setItem('lf-theme', 'dark');}catch(e){}})();`;
```

mounted with `next/script` in the root layout (see
[01](01-react.md) for why `next/script` and not a raw `<script>`):

```tsx
<Script id="theme-bootstrap" strategy="beforeInteractive"
  dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />
```

Note what this particular bootstrap does: it **forces dark**, removing the
`light` class and writing `dark` to storage. The comment says "to match the
landing page" — the product ships dark-only to visitors, and the `ThemeToggle`
still exists for the surfaces where light is wanted. If you change that
behaviour, change the bootstrap, not the CSS: the CSS default and the script
must agree or you get the flash back.

### Keeping every toggle in sync

Two `ThemeToggle`s can be mounted at once (the sidebar and the sign-in page).
They must not disagree.

```tsx
// apps/web/components/ui/theme-provider.tsx
"use client";

import { useEffect } from "react";
import { applyTheme, resolveInitialTheme, THEME_EVENT } from "@/lib/theme";

/**
 * Client-side theme provider. Reads the persisted theme on mount,
 * applies it to <html>, and listens for theme-toggle events emitted
 * by the command palette or keyboard shortcuts so all children stay
 * in sync without prop drilling.
 */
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

```tsx
// apps/web/components/ui/theme-toggle.tsx
function toggle() {
  const next: Theme = theme === "light" ? "dark" : "light";
  setTheme(next);
  persistTheme(next);
  applyTheme(next);
  emitThemeToggle();          // ← tells every other listener
}
```

This is a pub/sub over `window` with a module-level constant as the channel
name. No context, no store — because the state of interest is *the DOM*, and
`document.documentElement` is already the single source of truth. The `d`
keyboard shortcut in `useCommandMenu` does the same thing, which is why there
are three entry points that all agree.

---

## Accessibility

### The focus ring

One global rule, so it is never forgotten:

```css
:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
  border-radius: 4px;
}
```

`:focus-visible`, not `:focus`, so a mouse click does not draw a ring but a
keyboard does. Components that need a custom ring add it explicitly:

```tsx
// apps/web/components/ui/switch.tsx
"relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50"
```

That is `outline-2` plus a colour — Tailwind's outline utilities — matching the
global rule's shape.

### Never remove an outline without replacing it

```tsx
// apps/web/components/auth/SignInForm.tsx
className="w-full bg-transparent text-sm text-ink placeholder:text-faint focus:outline-none"
```

`focus:outline-none` is used here because the ring is on the **wrapper**
(`focus-within:border-brand`) — the focus indicator moved one level up rather
than disappearing. That is the correct pattern. Removing the outline with
nothing replacing it makes the form unusable by keyboard.

### ARIA, used where it earns its place

ARIA is for semantics HTML cannot express. The repo uses it consistently:

```tsx
// apps/web/components/ui/modal.tsx
role="dialog"
aria-modal="true"
aria-label={title}
...
<button type="button" onClick={onClose} aria-label="Close">

// apps/web/components/ui/tabs.tsx
aria-pressed={active === tab.id}

// apps/web/components/ui/switch.tsx
role="switch"
aria-checked={checked}
aria-label={label}

// apps/web/components/ui/dropdown-menu.tsx
role="menu"        // on the container
role="menuitem"    // on each button

// apps/web/components/ui/progress.tsx
role="progressbar"
aria-valuenow={value}
aria-valuemin={0}
aria-valuemax={max}

// apps/web/components/ui/toast.tsx
aria-live="polite"
aria-atomic="false"
...
<div role="status">

// apps/web/components/ui/error-state.tsx
role="alert"

// apps/web/components/ui/theme-toggle.tsx
aria-label={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}

// apps/web/components/auth/SignInForm.tsx
<Link href="/" aria-label="LayerFlow home">
<button type="button" onClick={showPassword} tabIndex={-1}
  aria-label={showPassword ? "Hide password" : "Show password"}>
```

And in the state components:

```tsx
// apps/web/components/ui/empty-state.tsx
<h3 className="mt-4 text-sm font-semibold text-ink">{title}</h3>
```

`empty-state.tsx` renders a real `<h3>` rather than a styled `<div>` — the
heading level is structural, not decorative.

Note the two live-region choices in `toast.tsx`: `aria-live="polite"` so a
toast announces itself without interrupting, and `aria-atomic="false"` so each
item is announced separately rather than the whole stack being re-read. Those
are small, deliberate choices that most implementations get wrong.

`tabIndex={-1}` on the show/hide-password button is deliberate too: it keeps
that button out of the tab order (there is a real submit button, and a tab
trap through a password field is bad) while leaving it operable by mouse and
screen-reader commands.

### Semantic HTML

```tsx
// apps/web/components/ui/table.tsx
const THead = ({ className, ...props }) => <thead ... />;
const TH = ({ className, ...props }) => <th ... />;
const TD = ({ className, ...props }) => <td ... />;

// apps/web/components/layout/sidebar-nav.tsx
<nav className={...} aria-label="Main">

// apps/web/app/(marketing)/blog/[slug]/page.tsx
<nav className="text-sm text-faint" aria-label="Breadcrumb">
...
<time dateTime={post.publishedAt}>
```

`<th>` needs `scope` and `<caption>` to be maximally useful, which this
component does not add — a fair thing to improve if you touch it.

### Keyboard support for custom widgets

Three real examples of "this is a `<div>`, so make it behave like a button":

```tsx
// apps/web/components/ui/modal.tsx — Escape closes
useEffect(() => {
  if (!open) return;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") onClose();
  };
  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}, [open, onClose]);

// apps/web/components/layout/mobile-nav.tsx
useEffect(() => {
  if (!open) return;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") setOpen(false);
  };
  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}, [open]);

// apps/web/components/ui/dropdown-menu.tsx — Escape *and* outside click
useEffect(() => {
  if (!open) return;
  const onPointerDown = (e: PointerEvent) => {
    if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") setOpen(false);
  };
  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("keydown", onKeyDown);
  return () => {
    document.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("keydown", onKeyDown);
  };
}, [open]);
```

And the global shortcut, which shows the "don't hijack typing" guard:

```tsx
// apps/web/lib/hooks/use-command-menu.ts
if (e.key.toLowerCase() === "d" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
  const target = e.target as HTMLElement;
  if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
  // ...
}
```

### Reduced motion

```css
@media (prefers-reduced-motion: reduce) {
  .animate-marquee,
  .animate-float-slow,
  .shimmer,
  .progress-striped,
  .animate-pulse-dot { animation: none; }
  html { scroll-behavior: auto; }
}
```

Every named animation is listed explicitly. If you add an animation, add it
here. Framer Motion animations are not covered by this rule automatically —
they need `useReducedMotion` from the library.

---

## When to break out of Tailwind

Reach for real CSS when:

| Situation | Example in this repo |
|---|---|
| Multi-layer gradients and keyframes | `.hero-gradient-layer::before`, `.aurora-*` |
| Scroll-linked effects with `position: sticky` | `.sidebar-link`, `.grid-lines` |
| Pseudo-elements you cannot reach otherwise | `.hero-title::after`, `::-webkit-scrollbar` |
| Vendor-prefixed properties | `backdrop-filter: blur(14px)` in `.glass-card` |
| Print styles | none here |
| A `content:` value | the `<noscript>` rule in `(marketing)/layout.tsx` |

Keep Tailwind for everything else. The line this codebase draws: **if the
styling describes *one component*, it is a utility. If it describes *how
something behaves over time or across the page*, it is CSS.**

---

## A summary to remember

| Concept | The one line |
|---|---|
| Box model | Tailwind's `box-sizing: border-box` — your size includes padding and border |
| Cascade | Equal specificity → source order; hover states must come after base states |
| Why utility-first | No stale CSS, styles live where they are read, design tokens enforced by the tool |
| The argument against | A class is a promise; twelve utilities are twelve decisions with no shared owner |
| This repo's compromise | Utilities for one-offs, `components/ui/` for recurring, CSS for behaviour |
| Tailwind 4 config | No `tailwind.config.js`; `@theme` in `globals.css` + `@tailwindcss/postcss` |
| Naming | `--color-surface` → `bg-surface`; `--font-mono` → `font-mono` |
| Semantic tokens | `bg`, `surface`, `surface-2`, `border`, `border-strong`, `ink`, `muted`, `faint`, `brand`, `crimson` — never raw colours in `ui/` |
| `ink` | The name tells you it is text. That is the point of naming tokens after roles |
| Why tokens | `html.light` overrides the same variables → dark mode costs zero classes and zero re-renders |
| Dark mode | Class strategy, class is `light`, absence means dark; `html.light` in `globals.css` |
| The FOUC fix | `THEME_BOOTSTRAP_SCRIPT` via `next/script` `beforeInteractive`, run before paint |
| Sync | `THEME_EVENT` on `window`; `document.documentElement` is the source of truth, not React |
| Responsive | Min-width based and mobile-first; describe the small screen unconditionally |
| `focus-within` | The only way to style a wrapper in response to a transparent child input |
| `dark:` | Almost unused — the token system replaced it. Do not add more |
| Arbitrary values | An escape hatch; a hardcoded `bg-[#0d1117]` will not follow the theme |
| `cn()` | **Hand-rolled. No `clsx`, no `tailwind-merge`.** It joins, it does not resolve conflicts |
| Passing `className` | Pass extra utilities, not contradictions. Prefer a variant prop |
| Variants | `Record<Variant, string>` lookups, not `cva` |
| Server-safe | `table`/`skeleton`/`empty-state`/`panel`/`badge`/`progress`/`kbd` have no `"use client"` |
| Accessibility | One global `:focus-visible` ring; never remove it without a replacement |
| ARIA | `role="alert"` for errors, `role="status"` for status, `aria-live="polite"` for toasts |
| Reduced motion | Every named animation is listed in the `prefers-reduced-motion` block |

---

**Next:** [05 — Forms and validation](05-forms-and-validation.md) →
