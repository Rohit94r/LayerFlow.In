# Phase 3 — Job Timeline UI

**Date:** 10 Oct 2026
**Goal:** make the unified job container visible. Phase 2 built it and wired it;
nothing on screen showed it existed.

---

## Verification

| Check | Result |
|---|---|
| Monorepo typecheck | exit 0 |
| `npx eslint .` | **0 problems** |
| Web build | **success** — `/jobs`, `/jobs/[id]` route |
| API build | success |
| API tests | **272 passing** (43 files) |
| Go build / vet / test | clean, 8 packages |

---

## What was built

### `/jobs` — the list

One row per job. Before this, cost was split across chat history, terminal
runs and the agents page — three numbers that never added up to one answer.

Header carries the rollup: **total jobs, active, total spend**.

### `/jobs/[id]` — the timeline

The screen that justifies the Phase 2 build. A job started in the browser,
continued in the terminal and picked up by an agent renders as **one thread
with one cost**.

- Header: title, state, origin, age, job id, objective
- Three stat cards: spent, reserved, participants (with per-agent attribution)
- Budget bar
- **Timeline** — every state change in order, with reason and cost
- **Participants** — role, status, permission count, delegation

---

## Two design decisions worth explaining

### The budget bar shows settled and in-flight separately

```
████████████████░░░░░░░░░░░░░░░░░░░░░░░
$1.20 spent · $0.40 in flight            $3.40 left
```

A bar at 70% is ambiguous without this. Is that money already gone, or money
claimed by a running agent?

**It matters here specifically** — the thing being watched is spending on its
own. A team looking at this screen needs to see reserved separately from
settled, because reserved money is still recoverable (released on failure) and
settled money is gone.

### Origin is shown, not buried

Each job carries `chat` / `terminal` / `agent` / `api`, rendered as a badge
with an icon. That's the entire justification for the unified container —
a user should see at a glance that a browser thread and a terminal run are the
same piece of work, not two unrelated records.

---

## Files

| File | Purpose |
|---|---|
| `app/(dashboard)/jobs/page.tsx` | List view |
| `app/(dashboard)/jobs/[id]/page.tsx` | Timeline view |
| `components/features/jobs/job-parts.tsx` | `StatePill`, `OriginBadge`, `BudgetBar`, `timeAgo`, `JobLink` |
| `lib/services/jobs.ts` | API client + `formatUsd` / `microToUsd` |
| `lib/config/navigation.ts` | Jobs added under **Spend** |

Shared presentation lives in `job-parts.tsx` because both screens render it. A
status pill that differed by one shade between the list and the detail page is
the kind of inconsistency nobody notices until a customer points at it.

---

## The dispatch gap, and why it's closed at the API

`chatSessionSchema` now carries `jobId`. Without it the client cannot know
which timeline to join, so every agent run dispatched from a thread would open
a parallel job — precisely the fragmentation Phase 2 removes.

`toSessionDto` exposes it, and a test asserts:

- `POST /api/chat` returns a session with a `jobId`
- that job really exists and is claimable by the terminal

**Not yet built:** a UI affordance for "dispatch this agent into the current
thread". The API accepts `jobId` on `createAgentRunRequestSchema` and the
session now supplies it — the button that uses it is not built.

---

## Still open

| Item | Status |
|---|---|
| "Run this agent" button inside chat | API ready, UI not built |
| Blackboard rendering in the timeline | Not shown — the endpoint returns it, the page ignores it |
| Live updates | Timeline is server-rendered; no polling or SSE |
| Multi-agent orchestrator | Phase 4 — tables and rules exist, the orchestrator does not |

The honest summary: **the screen exists and reads real data from a tested
API.** It is not yet live because the migrations have not been applied.