# Phase 2 — Wiring Status

**Date:** 10 Oct 2026
**Scope:** make Chat, Terminal and Agents share one job, one budget and one cost total.

---

## Verification

| Check | Result |
|---|---|
| Monorepo typecheck | **exit 0** |
| `npx eslint .` | **0 problems** |
| API build | **success** |
| Go build + vet + test | **clean** |
| **API tests** | **271 passed · 0 failed** (43 files) |

19 job tests + 6 wiring tests added this pass.

---

## What "wired" now means

Previously Phase 2 was built but not connected: tables existed, endpoints
worked, and nothing called them. That is fixed at all three call sites.

### The single chokepoint

Every model call in the product funnels through `settleBudget`. Threading
`jobId` through that one function attributes cost on **every** surface at
once — chat, terminal, agents, `/api/improve`, the compare worker, and direct
gateway calls — without touching each one separately.

```
executeRun / gateway
      │
      ├─ reserveBudget({ jobId })   ← claims from the job pool, atomically
      │        └─ reservation.jobReservedMicro  ← returned on failure
      │
      ├─ settleBudget({ jobId, jobAgentId })  ← ledger row + job rollup
      │
      └─ releaseBudget({ jobId, jobReservedMicro })  ← failure gives it back
```

The unused part of a claim is released on settle, so `reserved` reflects
in-flight work only.

---

## Surface by surface

### Chat

`createChatSession` opens a job and stores it on the session
(`ai_chat_sessions.job_id`). The first user message becomes the job's
objective. Every reply settles against that job.

**Result:** a browser thread is a job. That is what the terminal can continue.

### Agents

`queueAgentRun` always has a job:

- Caller supplied one → the run joins that job
- Nobody supplied one → a fresh job opens

It also registers a **participant**, so the run's cost is separable from the
rest of the job.

**Result:** an unattended scheduled run is still attributable. That is
precisely when it matters most — nobody is watching.

The worker passes `jobId` + `jobAgentId` on both `executeRun` calls (opening
and every tool-loop iteration), and closes out the participant on success.

### Terminal

The `lf` CLI gained `JobID` in config plus three client calls
(`GetActiveJob`, `GetJobContext`, `ClaimJob`). `attachJob` resolves it:

1. Explicit `--job` / `job_id` config wins
2. Otherwise pick up the workspace's open job and **claim** it
3. Failure is non-fatal — attribution is never worth losing the ability to chat

`ChatOptions.JobID` sets the `x-lf-job` header on the gateway request. Wired
into all three CLI surfaces: `chat.go`, the TUI, and the UI backend.

### Gateway

`x-lf-job` header, verified against the workspace so one client cannot
attribute cost to another's job. An unknown or foreign id is **ignored, not
rejected** — a stale id from a long-lived `lf` session must not break a
working call.

---

## Rule 2 — one budget, enforced atomically

`reserveJobBudget` claims from the job pool with the comparison inside the
UPDATE's `WHERE` clause:

```sql
UPDATE jobs SET reserved_micro = reserved_micro + :estimate
WHERE id = :job
  AND (budget_micro IS NULL
       OR budget_micro >= spent_micro + reserved_micro + :estimate)
```

Read-then-write would let twenty concurrent agents each see "$10 left" and all
claim it. The test fires **20 concurrent claims against a pool that fits 10**
and asserts exactly 10 succeed and `remainingMicro` is `0`, never negative.

A job-pool refusal is a distinct `402 job_budget_exceeded` — a different
budget with a different owner than the workspace cap. Both are hard blocks
and both are recorded in analytics.

**Failure returns the claim.** A run that dies before spending gives its slice
back, so one failure cannot starve the rest of the job. Tested.

---

## Terminal hand-off

Three endpoints make it real:

| Endpoint | Purpose |
|---|---|
| `GET /api/jobs/active` | Most recent open job, so `lf` picks up where the user left off |
| `GET /api/jobs/:jobId/context` | Job + blackboard + budget — everything needed to continue without re-explaining |
| `POST /api/jobs/:jobId/claim` | Records the surface change; **refuses** finished work with 409 |

`/active` is registered **above** `/:jobId`. Hono matches in registration
order, so a `:jobId` route first would swallow the literal `"active"` and 404
it. Noted in the code so nobody reorders them.

---

## Tests — 25 total

`jobs.test.ts` (19) covers lifecycle, both rules, blackboard versioning, TTL,
handoffs, dependency cycles, tenant isolation, and terminal hand-off.

`jobs-wiring.test.ts` (6) is the important one: it goes through the **real
settle path** and asserts money lands on the job, the participant, and the
ledger row — the thing that would silently not happen while every other test
still passed.

---

## Migrations — 0023 through 0030

| # | Migration |
|---|---|
| 0023 | `waitlist_signups` |
| 0024–0029 | `jobs`, `job_agents`, `job_dependencies`, `job_blackboard`, `job_handoffs`, `job_transitions` |
| 0030 | wiring: `job_id` on `ai_chat_sessions`, `ai_agent_runs`, `usage_ledger` |

All applied in tests via the migrator. **Not yet applied to production.**

---

## Still needs you

```bash
# 1. apply migrations
npm run db:migrate --workspace @layerflow/api

# 2. confirm the worker is alive — five features depend on it
fly status --app layerflow-api
fly logs --app layerflow-api --process worker

# 3. keep Redis up locally for future test runs
brew services start redis

# 4. live payment test (your Dodo account)
```

---

## What is NOT done

| Item | Status |
|---|---|
| Web UI for the job timeline | Not started — endpoints work, no screen yet |
| Chat sending `jobId` to agents | Server-side accepted (`createAgentRunRequestSchema.jobId`); no UI caller |
| Multi-agent orchestration wiring | Phase 4 — the tables and rules exist, the orchestrator does not |
| `job_id` FK constraints | Deliberately loose references, matching `usage_ledger`'s existing convention so cleanup cascades never break a settle |

The honest summary: **the plumbing is done and tested. The screen that shows
it is not.**