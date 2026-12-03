# LayerFlow — Status (historical snapshot, 12 Oct 2026)

> **This is a snapshot from before V1 and before the move to the KVM 8.** It
> describes the old shared 2-vCPU box, test counts from that time, and gaps
> that V1 has since closed (migrations now run in `scripts/deploy.sh`; the
> Fly.io and Vercel setups are gone). Do not use it for operations.
>
> Current state: the tracker in [`V1-PLAN.md`](V1-PLAN.md) §6.
> How it runs now: [`../ARCHITECTURE.md`](../ARCHITECTURE.md) and
> [`DEPLOYMENT.md`](DEPLOYMENT.md).

**Verified 12 Oct 2026.** Every number below was produced by running the code,
not by reading it.

| | |
|---|---|
| Live | https://layerflow.dev |
| Health | `{"ok":true,"status":"ok"}` |
| API tests | 374 passed / 374, 50 files |
| Web tests | 11 passed / 11, 1 file |
| Typecheck | clean, 4 workspace projects |
| Lint | 0 errors, 11 warnings (all `any` in one smoke script) |
| Migrations | 33 SQL files, 0023–0032 applied to Neon |

Run the checks yourself:

```bash
pnpm typecheck && pnpm lint
pnpm test:api        # 374 tests, ~2.5 min
pnpm test# 11 tests
cd apps/api && npx tsx scripts/smoke-product.ts   # hits the live site
```

`smoke-product.ts` is the one that matters. It signs up through the real auth
endpoint and uses the product: creates a chat, creates a job, reads the
timeline, composes a blueprint, runs a real SEO audit against example.com, and
confirms a second user cannot read the first user's job. 13/13 passing against
production right now.

`verify-prod.ts` checks that endpoints respond. `smoke-product.ts` checks they
do something.

---

## Hosting

One VPS. Everything is behind a single origin.

```
layerflow.dev  →  Caddy  →  lf-web (Next.js, 127.0.0.1:3200)
                              ├─ /api/auth/*            handled in-process
                              ├─ /api/admin/analytics   handled in-process
                              ├─ /api/lf-health         handled in-process
                              └─ everything else        proxied to Hono
                                                 → Neon (Postgres)
                                                 → Redis (local container)
                                                 → BullMQ worker
```

Why one origin: Next mounts the Hono app in-process, so there is one session
cookie and no CORS. The split that existed before (API on one host, frontend
on another) forced `BETTER_AUTH_SECRET` to be byte-identical in two places and
produced constant 401s.

| | |
|---|---|
| Host | `rohit@72.60.99.68`, Ubuntu 24.04, 2 CPU, 7.8Gi RAM |
| Caddy | TLS termination, admin API on `127.0.0.1:2019` |
| Postgres | Neon (us-east-1) |
| Redis | Local container — queue and budget state are worthless a second after restart, so they cannot live on a serverless Redis |
| Images | Built in CI → GHCR. The VPS only pulls |

The box is **shared** with other people's apps. Never `docker system prune -a`.
Never touch a container without an `lf-` prefix. Port 3000 is taken.

Runbook at the time: [`infra/README.md`](../infra/README.md).

---

## What is built

**Accounts and auth.** Email + password and Google OAuth through Better Auth,
Postgres-backed sessions. Cookies are `__Secure-better-auth.session_token` —
hand-rolling a plain cookie name gives misleading 401s.

**Chat.** Multi-provider, streamed, with a BYOK vault (keys encrypted at rest)
and a managed path for accounts without keys.

**Jobs.** The core object. Each job runs steps; each step is a worker agent.
BullMQ queues them, Postgres holds the truth.

- **Budgets.** Hard ceilings reserved per step in Redis before work starts, so a
  runaway agent cannot overspend. Not a post-hoc estimate — a reservation.
- **Permissions.** `apps/api/src/services/jobs/permissions.ts` is the single
  gate. Rule 1: a step with no tools is *unrestricted*, not *safe*. `[]` and
  `null` are deliberately different values.
- **Blueprints.** A blueprint composes steps with permission ceilings, and
  `assertBlueprintIsAttenuated` refuses any blueprint that would grant more than
  the caller holds.
- **Human approval.** A step can set `requiresHumanApproval`. The job stops at
  `blocked` and waits. Approving moves it to `completed`. Migration 0032.
- **Blackboard.** Step output lands on the job timeline in one request, so a
  later step can read what an earlier one found.

**Business agents.** Three, all pure and deterministic — no model call, no
nondeterminism, same input always gives the same output:

| Agent | Does |
|---|---|
| `html-extract` | Title, headings, meta, links, word count |
| `seo-audit` | Measures real signals from a real fetch |
| `site-compare` | Diffs two sites on those signals |

Blueprints `seo-content` and `site-audit` compose them. UI at `/seo`.

**Surfaces.** Terminal (`lf` CLI), OpenAI-compatible gateway (same-origin),
admin analytics.

---

## Known gaps

Real ones. Not a to-do list for appearances.

**Migrations are a manual step.** Fly.io ran them on every deploy via
`release_command`, and a failed migration aborted the deploy. The VPS has no
equivalent, which is exactly why 0023–0032 sat unapplied for weeks and every
request 500'd. The fix is one step in `docker.yml` and it has not been added.

**CI does not deploy.** Images build and push to GHCR. Someone runs the deploy
by hand. Needs `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` as repo secrets.

**`www.layerflow.dev` still points at Vercel.** Needs an `A` record to
`72.60.99.68` at Spaceship, where the nameservers are.

**`pnpm db:generate` is broken.** The snapshot chain skips 0021–0031. Write
migrations by hand. Forward-only, applied manually, never as part of a deploy.

**`infra/install-caddy-cron.sh` is a workaround.** Caddy changes via the admin
API are runtime-only and vanish on restart, so a cron job reapplies them. On a
box you own, edit the Caddyfile instead.

**One worker, one box.** No redundancy. A restart drops in-flight jobs;
BullMQ retries them, but a job mid-step restarts from that step.

**Traction numbers contradict each other.** Two places say 2 paying customers,
one says 4, and the MRR line says $0. Whichever is true, the current figures
cannot all be right. Resolve before quoting any of them to anyone.

---

## Deliberate decisions

Things that look wrong until you know why.

**Neon, not a local Postgres.** Branching for staging, and the box is shared
with 2 vCPUs already saturated.

**Redis local, not Upstash.** Queue and budget state are worthless a second
after a restart. Serverless Redis with eviction is the wrong tool for a
reservation that must hold.

**Images built in CI.** Building on the VPS took the shared box to load average
21 and froze it. The VPS only ever pulls.

**Web on 3200, not 3000.** 3000 is another person's app.

**Migrations never in the deploy path.** A failed migration should stop you
before it stops the site. Keep them separate and manual until the CI step exists
and is trusted.

**pnpm, not npm.** npm cannot read `pnpm-workspace.yaml`. `npm run --workspace`
does not work in this repo; use `pnpm --filter`.

---

## Where to look

| Question | File |
|---|---|
| How is this laid out? | [`../ARCHITECTURE.md`](../ARCHITECTURE.md) |
| How do I deploy? | [`DEPLOYMENT.md`](DEPLOYMENT.md) |
| What are the endpoints? | [`API.md`](API.md) |
| What did we find and fix? | [`SECURITY.md`](SECURITY.md) |
| What tooling should I learn? | [`learning/github-learn.md`](learning/github-learn.md) |
| I want to learn the codebase | [`learning/`](learning/README.md) — five chapters, from TypeScript to deployment |
| Repo map and commands | [`../README.md`](../README.md) |

Per-phase history is in `git log`. It was deleted from `docs/` on purpose:
nine files describing work that is done is nine ways for the current state to be
inconsistent with itself.