# Phase 4 Complete — Multi-Agent Orchestration Wired

**Date:** 11 Oct 2026
**Goal:** make `orchestrate()` run real agents, and give it a control plane.

---

## Verification

| Check | Result |
|---|---|
| Live smoke test | **8/8 passed** |
| Monorepo typecheck | exit 0 |
| `npx eslint .` | **0 problems** |
| API tests | **286 passing** (45 files) |
| API + web build | success |
| Go build / vet / test | clean, 8 packages |

```
Driving http://localhost:8787
  ok  job opened
  ok  graph composed — 2 steps
  ok  re-compose refused (409)
  ok  status preserves composition order — planner,coder
  ok  run completes — completed
  ok  both steps recorded — planner:skipped coder:skipped
  ok  timeline recorded transitions — 10 rows
  ok  status requires auth — got 401
```

Steps report `skipped` because they carry no agent — that is the correct path,
and it proves the skip branch without spending model budget.

---

## What was built

### `services/jobs/agent-adapter.ts` — real agents

Turns a graph participant into an actual model call with actual tools.

| Decision | Why |
|---|---|
| Reuses `pickAgentModel` from the processor | A second priority list would make an agent behave differently depending on who launched it |
| Reuses `parseToolCallsFromOutput` | Same reason — two parsers, two behaviours |
| Role contract per step | Planner writes `plan.v1`, coder writes `result.code.v1`. Each participant knows its output key |
| Model cannot declare its own role | The system prompt states the *participant's* role, not what the agent wishes it were |

### Rule 1 enforced at call time

Every tool call goes through `authorizeToolCall` — the participant's attenuated
permission set **and** the agent's own tool policy. Both gates must pass.

A refusal is fed back to the model **with its reason and an instruction not to
retry**. Handing a model a tool it will always be denied is how a loop starts
and burns the budget.

Tool→permission mapping is explicit, so granting `read:files` cannot silently
grant shell execution. **An unmapped tool gets its own `execute:*` permission
— denied by default until someone decides its scope.**

### Control plane — three routes

| Route | Purpose |
|---|---|
| `POST /api/jobs/:id/steps` | Compose the graph. **Free.** |
| `POST /api/jobs/:id/start` | Dispatch it. Queued. |
| `GET /api/jobs/:id/status` | Compact poll target |

Composing and starting are deliberately separate: laying out a pipeline costs
nothing, running one costs money, so a team reviews the graph before it spends.

### Worker processor

`orchestrate` job + `processOrchestrate`. Runs on the worker because a graph
spans many model calls and would exceed any HTTP timeout.

**A blocked or failed graph does not throw.** Throwing would make BullMQ retry
the whole graph and re-run steps that already spent money.

---

## Two design problems fixed

### Composition order was inferred from timestamps

`GET /status` ordered by `createdAt`. Two participants added in the same
millisecond share a timestamp, so **the pipeline came back shuffled between
polls.**

Order is data, not a side effect of insertion timing. Added a `position`
column (migration `0031`) written explicitly at compose time.

### Unknown agents failed silently

`/steps` accepted any `agentId`. A typo produced a participant that was skipped
at run time with no explanation — the user sees a job that "completed" having
done nothing.

Now every referenced agent is verified against the workspace **before anything
is created**, and a cross-tenant id is a 400 naming it.

---

## Rules that still hold

| Rule | Enforcement |
|---|---|
| Permissions attenuate | Effective set is the intersection of the parent chain; any empty set short-circuits to unrestricted (fixed earlier this session) |
| Tools gated at call time | `authorizeToolCall` per invocation, not per assignment |
| One budget | Claimed per participant before work, released on failure |
| Unknown tool denied | Unmapped tools get their own `execute:*` permission |

---

## Still not done

| Item | Status |
|---|---|
| Blackboard rendering in the jobs UI | Endpoint returns it; the page ignores it |
| Handoff protocol emitted by the orchestrator | Tables + endpoints exist; orchestrator doesn't write them |
| Live timeline updates | Poll endpoint exists; no client wiring |
| Real-model end-to-end run | Verified with `live: false`. A real run needs a provider key and costs money — **not something to trigger without asking you** |

**The control plane works end to end against a live server. What has not
happened is a real model run through it** — that spends money, so it's your
call, not mine.