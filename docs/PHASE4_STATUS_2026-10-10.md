# Phase 4 — Verification + Multi-Agent Orchestration

**Date:** 10 Oct 2026

---

## Part 1 — Is the product actually working?

Tests passing is not the same as working. So I booted it.

### Real infrastructure

Postgres wasn't running and Docker isn't installed, so:

```bash
initdb -D /tmp/lf-pg -U layerflow --auth=trust
pg_ctl -D /tmp/lf-pg -o "-p 5432" start
createdb layerflow
npm run db:migrate          # → migrations applied successfully
npm run dev                 # → :8787
```

**Migrations 0023–0030 apply cleanly against real Postgres.**

```
curl localhost:8787/health
{"status":"ok","checks":{"db":true,"redis":true}}
```

### Smoke test over real HTTP

`apps/api/src/test/smoke-jobs.ts` drives a running server — real routing, real
middleware, real cookies, real Postgres and Redis. The in-process tests cannot
catch failures that live *between* those layers.

```
Driving http://localhost:8787
  ok   health — db=true redis=true
  ok   unauthenticated /api/jobs is 401 — got 401
  ok   POST /api/chat returns a jobId — job_bbl7etdyx2finrc8
  ok   GET /api/jobs/:id — status=200
  ok   permission escalation refused (403) — got 403
  ok   first claim fits, second refused — remaining=0
  ok   20 concurrent claims → exactly 10 succeed — allowed=10
  ok   blackboard versions, v1 stays readable — v2=2
  ok   terminal claim moves origin — terminal/running
  ok   frozen route returns 404 — got 404
  ok   cross-workspace read is 404 — got 404

all checks passed
```

**Previous phases genuinely work.**

---

## Part 2 — Multi-Agent Orchestration

`services/jobs/orchestrator.ts`. Runs a job's participants as a dependency
graph: a planner writes a plan, a researcher reads it, a coder reads both.

---

## Three bugs found — one of them a security hole

### 1. Permission intersection inverted the meaning of an empty set

**This was the serious one.**

`effectivePermissions` walked the parent chain intersecting at each level. A
child of an **unrestricted root** (`permissions: []`) produced an empty
intersection — and empty is the sentinel for *unrestricted*.

So a read-only coder under an unrestricted planner ended up with **full access
to everything**. The exact guarantee the product sells, silently inverted by
the one code path meant to enforce it.

Fix — the rule is now explicit at both ends:

```ts
// Any empty set in the chain means a root that delegates freely.
// Intersecting into it would read as "root" and grant everything.
if (row.permissions.length === 0) return [];
// Otherwise: intersection of every set on the chain.
```

### 2. Shared context silently empty

`readBlackboard("", jobId)` passed an empty workspace id. `readAll` scopes by
workspace to prevent cross-tenant reads, so it threw and was swallowed — every
participant received `{}`.

**It looked exactly like "agents don't share context."** A whole feature that
appears broken while the data is fine.

### 3. A failed step satisfied its dependents

A failed participant was recorded as `skipped`, which the dependency check
treats as satisfied. So the tester ran against code the coder never produced —
**a green check on a broken build.** A false pass, which is worse than
stopping.

Fixed: a failed or blocked step stops the run. Isolation means the work
already on the blackboard survives and the job is resumable — not that
downstream runs on nothing.

Also: a genuine failure now reports `failed`, not `blocked`. The failure is the
cause; "blocked" is the symptom, and reporting only the symptom sends an
operator hunting a dependency problem that doesn't exist.

---

## One import that would have been invisible

`checkToolPermission` exists in **two** modules — `services/agents/permissions`
(returns `{allowed, level, requiresApproval}`) and `services/jobs/permissions`
(returns `boolean`).

I imported the wrong one first. TypeScript caught it, but only because the
shapes differ. The aliased import now carries a comment saying the approval
gate depends on picking the right one — silently getting this wrong would drop
human approval for risky tools.

---

## Tests — 9, all passing

| Test | What it actually proves |
|---|---|
| Dependency order + shared context | The coder **sees** the planner's plan. If it doesn't, every agent re-derives context and the multi-agent premise is false |
| Parallel branches | Independent steps both run after a common parent |
| Tool call never granted → refused | **Enforced at call time**, not just at wiring — an agent talked into a tool is stopped |
| Child clamped to parent on use | Stored row is a request; the chain decides |
| Failed step blocks downstream, loses nothing | No false pass; blackboard survives |
| Blocked step stops without failing | Blocked ≠ failed |
| Budget exhaustion stops dispatch | Nothing overran the ceiling |
| Deadlock bounded | Terminates instead of spinning |
| Empty graph returns | No dispatch |

---

## Verification

| Check | Result |
|---|---|
| Smoke test, live server | **10/10 passed** |
| Monorepo typecheck | exit 0 |
| `npx eslint .` | 0 problems |
| API tests | **281 passing** (44 files) |
| API build | success |
| Web build | success |
| Go build / vet / test | clean, 8 packages |

---

## What is not done

| Item | Status |
|---|---|
| Orchestrator wired to real agents | `orchestrate()` takes a `run` callback. **No caller passes a real agent yet** |
| HTTP route to start orchestration | Not built |
| Handoff protocol in the orchestrator | Tables and endpoints exist; the orchestrator does not emit them |
| Blackboard UI | Endpoint returns it; the jobs page does not render it |
| Live timeline updates | Server-rendered, no polling |

**The honest summary: the graph executor works and is tested. Nothing calls
it with a real model yet.** That is the next slice, and it is where the
multi-agent story becomes real rather than demonstrated.