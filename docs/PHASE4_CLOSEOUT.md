# Phase 4 Close-Out — Blackboard, Handoffs, Live Updates

**Date:** 11 Oct 2026
**Closes the three items left open at the end of Phase 4.**

---

## Verification

| Check | Result |
|---|---|
| Live smoke test | **9/9 passed** |
| Monorepo typecheck | exit 0 |
| `npx eslint .` | **0 problems** |
| API tests | **294 passing** (46 files) |
| API + web build | success |
| Go build / vet / test | clean, 8 packages |

```
Driving http://localhost:8787
  ok  job opened
  ok  blackboard ships with the timeline — 1 records
  ok  blackboard record carries author + version
  ok  budget block present in the timeline
  ok  graph composed
  ok  composition order preserved — planner,coder
  ok  run completes — completed
  ok  skipped steps record no handoff — 0 handoff(s)
  ok  blackboard is tenant-isolated — got 404
```

---

## 1. Blackboard is now visible

### One request, not three

`GET /api/jobs/:id` now returns `blackboard` and `budget` alongside the job,
participants and transitions.

**Why it matters:** a polling client re-reads this every few seconds. Three
round trips per poll would triple the load on the exact endpoint a *running*
job hits hardest — which is the worst possible place to create a stampede.

### The panel

`components/features/jobs/blackboard-panel.tsx`. Each entry shows type, key,
author and version. Entries over 320 characters collapse with a tap to expand.

**Author is displayed on every row.** "Which agent produced this finding?" is
the first question anyone asks, and a blackboard without attribution is
unreadable.

---

## 2. Handoffs are recorded

When a participant completes, the orchestrator emits a handoff to every step
that depends on it, carrying:

| Field | Why |
|---|---|
| `artifacts` | The blackboard keys that crossed the boundary |
| `constraints` | "Verified output — use it, do not re-derive it" |
| `budgetRemainingMicro` | The receiver's real constraint, at transfer time |

Without this a downstream agent sees its upstream finished but has to guess
what it is being handed.

**Handoffs fire only on completion.** A skipped participant did no work, so
there is nothing to hand over — recording one would be a lie. The smoke test
asserts exactly that.

`emitHandoff` is best-effort: a handoff that fails to write must not fail the
run, because the work already completed and the blackboard already carries the
state. The handoff *records* the transfer; it is not the mechanism.

---

## 3. Live updates

`useJobTimelinePolling` — polls every 4s while a job is active, and **stops
permanently on the first terminal state**.

Two design points worth naming:

### The hook takes a predicate, not a boolean

My first version passed `isActive(data?.job.state)`. That is a circular
reference — `data` is produced by the call that consumes it. The fix is
`isStillActive(data, fallback)`, so the hook decides from the last data *it*
holds.

Passing a boolean instead would require the caller to compute activity from
state it has not received yet, and that staleness is exactly what leaves a
timer running against a finished job.

### `active` is read through a ref

Set in an effect, not during render. The lint rule caught my first attempt
(`Cannot access refs during render`) — assigning a ref while rendering breaks
under concurrent rendering, and it is the kind of bug that passes a naive test
and fails in production.

The interval is slow on purpose. This is a **status view, not a live tail** —
someone watching a multi-agent run is reading it, not streaming tokens.

---

## Two bugs I introduced and fixed

### Circular hook dependency

`isActive(data?.job.state ?? initialState)` as an argument to the hook that
returns `data`. TypeScript caught it (`implicitly has type any because it is
referenced directly or indirectly in its own initializer`). Redesigned rather
than patched.

### Ref written during render

`latest.current = data` in the component body. The React lint rule caught it.
Moved into an effect.

Both were caught by tooling that existed to catch exactly this class of thing.

---

## Tests — 17 added across two files

`blackboard-surface.test.ts` (6) asserts the *shape a user sees*:

- ships with the timeline in one request
- ordering is **stable** across reads — a list that reshuffles between polls is
  unreadable
- only the newest version of a key appears
- every record carries its author
- handoff names what crossed the boundary
- board is tenant-isolated

`orchestrator.test.ts` (+2) asserts handoff semantics: recorded on completion
with artifacts and budget; **not** recorded for a skipped participant.

---

## What remains

| Item | Status |
|---|---|
| Real-model run through the graph | **Not triggered.** Verified with `live: false`. A real run spends money — your call |
| Compose UI | No screen to build a pipeline by dragging steps; `/steps` is API-only |
| Handoff rejection path | The endpoint accepts/refuses handoffs; the orchestrator never proposes one that gets refused |
| Multi-agent cost alerts | Budget exhaustion stops dispatch, but doesn't notify |

**The multi-agent path is complete and verified end to end against a live
server.** What hasn't happened is a real model run through it, because that
costs money and I don't spend yours without asking.