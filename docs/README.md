# LayerFlow Docs

Every file in this folder is listed below, and every file in this folder is
listed here. Per-phase reports and one-off audit snapshots are gone — they lived
in nine files that disagreed with each other. `git log` has them all.

## Read in this order (new engineer, ~2 hours)

1. **[../README.md](../README.md)** — what LayerFlow is, repo map, commands.
2. **[../ARCHITECTURE.md](../ARCHITECTURE.md)** — the "where is what" code map.
3. **[STATUS.md](STATUS.md)** — what is built, what is verified, what is still
   broken. Read this before touching anything.
4. **[../infra/README.md](../infra/README.md)** — what runs where, and how to
   deploy it.

## Engineering

| Doc | When to read |
|---|---|
| [STATUS.md](STATUS.md) | What exists and what state it is in |
| [API.md](API.md) | Adding or changing an API route or SSE event |
| [SECURITY.md](SECURITY.md) | Touching auth, keys, encryption, webhooks |
| [BUG_LOG.md](BUG_LOG.md) | A bug you have seen before and its resolution |
| [learning/github-learn.md](learning/github-learn.md) | `gh`, `git`, and the tools worth installing |

## Product and strategy

Not engineering reference — the thinking behind the product. Read these when
you want to know *why*, not *how*.

| Doc | What it is |
|---|---|
| [research.md](research.md) | The market reality check. Blunt, written 24 Sep |
| [tech stack.md](tech%20stack.md) | Product and technical overview for partners |
| [USER-CONVERSATIONS.md](USER-CONVERSATIONS.md) | Verbatim customer words. Still filling up |
| [9octincubation.md](9octincubation.md) | Incubator working notes and build order |
| [LayerFlow_Incubation_Proposal_4page.md](LayerFlow_Incubation_Proposal_4page.md) | The 4-page proposal |

## Superseded — do not follow

Both describe a Fly.io + Vercel + Upstash setup that no longer exists. Kept
only because deleting them loses the reasoning behind current decisions.

- `DEPLOYMENT.md` — Fly-era deploy reference.
- `PRODUCTION-GO.md` — the Fly-era go-live runbook.

The real runbook is [`../infra/README.md`](../infra/README.md).

## Deeper detail, per package

- `apps/api/README.md` — endpoint map, budgets, seeding, conventions.
- `terminal/README.md` — the `lf` CLI reference.

## Commands

Everything is **pnpm**. `npm run --workspace` does not work in this repo.

```bash
pnpm install
pnpm dev                # web + api + worker together

pnpm typecheck          # all 4 workspace projects
pnpm lint
pnpm test:api           # 374 tests, needs Postgres + Redis
pnpm test               # 11 web unit tests
pnpm clean

# one workspace
pnpm --filter @layerflow/api test
pnpm --filter @layerflow/web build

# Go CLI
cd terminal && go build ./... && go vet ./... && go test ./...
```

Note the order: `pnpm --filter <pkg> <command>`. The reverse form recurses.

## The one thing to know

LayerFlow is **live at layerflow.dev** and works end to end — 374 API tests, 13
live product smoke checks, all passing. Read
[STATUS.md](STATUS.md) for what is verified and for the gaps that are still
open, because there are a few and they are written down rather than smoothed
over.