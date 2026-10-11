# Phase 6 — Human Approval, and the Resume It Requires

**Date:** 11 Oct 2026
**The final touch: the product can be operated by a person.**

---

## Verification

| Check | Result |
|---|---|
| Live smoke (approval loop over HTTP) | **21/21 passed** |
| Earlier smokes (`smoke-phase4`, `smoke-business`) | still pass |
| API tests | **374 passing** (50 files) |
| Monorepo typecheck | exit 0 |
| `npx eslint .` | 0 problems |
| API + web build | success |
| Go build / vet / test | clean, 8 packages |

---

## The bug this phase exists to fix

Phase 5 built an approval gate and documented it as enforced. It was — by the
permission ceiling. What was **not** enforced was that the gate could be
opened.

A step that asked a human a question was written to the database as
`skipped`:

```ts
if (outcome.status === "blocked") {
  await setJobAgentStatus(..., participant.id, "skipped", outcome.reason);
```

and `runnable()` only ever selected `pending`. So a job that stopped for
approval was not paused — it was **dead**. Approving it changed nothing. The
draft sat on the board forever and the next step could never run.

An approval you cannot act on is a comment in a database.

---

## What changed

### A participant status that means something

`skipped` and `blocked` were the same value. They are not:

| Status | Means | Resumable |
|---|---|---|
| `skipped` | will never run — no agent, budget gone | no |
| `blocked` | cannot proceed until a person says so | **yes** |

```ts
await setJobAgentStatus(workspaceId, jobId, participant.id, "blocked", outcome.reason);
```

### The gate fires after the work, before the next step

The step runs, writes to the board, and *then* asks. The approver reads the
real output, not a description of it.

```
writer runs → writes to blackboard → raises approval → step stays `blocked`
                                                      ↓
                                          nothing downstream runs
                                                      ↓
                                            human approves
                                                      ↓
                                    step becomes `completed`, job resumes
```

### Approving marks the step **completed**, not pending

This one is easy to get backwards. Sending the step back to `pending` re-runs
it, which regenerates a draft nobody has seen, re-opens the gate, and loops
forever.

Approval *releases work already done*. The step becomes `completed`; the
**downstream** steps become runnable.

Live proof:

```
ok  only the remaining step re-runs — approver
```

---

## Safety ordering — deliberate

```
structural safety   = the permission ceiling   (a gated step cannot publish)
accountability      = the approval             (a person signed off)
```

The approval is **not** the security mechanism. A gated step holds no
permission that could publish, so even a completely broken approval flow can
at worst publish an unapproved draft — never something nobody looked at.

Building it the other way round would mean the security property depends on a
UI button working.

---

## Concurrency

Two people clicking approve in two tabs must not both stand.

| Guard | Where |
|---|---|
| Compare-and-set on `status = 'pending'` | `decideApproval` — second click gets 409 |
| Partial unique index, one open decision per step | `job_approvals_open_per_agent_uq` |

`raiseApproval` is also idempotent: re-entering the gate three times produces
one approval, not three.

```
ok  second decision refused — status 409
ok  history retained after the job finished — 1
```

---

## Bugs found and fixed while building it

### 1. Approving could never resume the job (the phase's reason)

Covered above.

### 2. `blockedReason` was never persisted

`setJobAgentStatus` took a `reason` and wrote it only to the transition log.
The participant row stayed null, so the UI could say "blocked" and nothing
else — the one thing a person looking at it most needs to know more of.

### 3. I broke the Phase 5 permission fix, and a test caught it

Replacing `chain()` with a direct loop to persist the approval flag **dropped
the `parentAgentId` edge**. That made the tool-less `approver` step a
*parentless* root, so its empty permission set meant "unrestricted" again —
exactly the escalation fixed last phase.

```
FAIL  the seo-content blueprint cannot let the content writer publish
```

The parent edge is not decoration. It is what makes an empty permission set on
a later step mean "this step may do nothing". Restored, with a comment saying
so.

### 4. `blocked` polled forever

`isActive()` treated `blocked` as active, so a job waiting on a person ran a
4-second poll timer indefinitely. A job can wait an hour for a human; that is
pure battery and bandwidth for a state that only changes when somebody clicks.
`blocked` is no longer active.

### 5. The infinite approval loop (found by a test asserting the right thing)

First implementation marked the step `pending` on approval. The end-to-end
test caught that pass 2 was still `blocked` — the gate had re-fired. That is
how fix #1's "completed, not pending" was found.

---

## `db:generate` is not usable in this repo

`drizzle-kit generate` produced a migration containing **`CREATE TABLE` for the
entire schema** — jobs, agents, users, everything.

Cause: the snapshot chain in `drizzle/meta/` goes `0020 → 0032`. Migrations
0021–0031 were hand-written with journal entries but no snapshots, so drizzle
believed none of those tables existed.

Hand-wrote the delta instead (two columns + one table), with `IF NOT EXISTS`
guards and the foreign keys in a `DO $$` block so re-running is safe.

**Worth fixing properly before production.** Either backfill the snapshots or
stop using `db:generate` and keep writing migrations by hand — but do not run
it as-is against this schema.

---

## Migration

`0032_job_approvals.sql`

- `job_agents.requires_approval boolean not null default false`
- `job_agents.blocked_reason text`
- `job_approvals` table + 4 indexes, including the partial unique index

`blocked_reason` is persisted on the participant row rather than read back from
the blueprint at run time — a job that outlives its definition must not lose
its gate.

---

## API

| Method | Path |
|---|---|
| `GET` | `/api/jobs/:jobId/approvals` — history + the one blocking the job |
| `POST` | `/api/jobs/:jobId/approvals/:approvalId/decide` |

Approvals also ship on `GET /api/jobs/:jobId`, alongside the blackboard and
budget. A polling client must be able to tell "running" from "stopped waiting
for a person" without a second request — a stopped job rendering as "running"
is the failure this replaces.

`decide` takes `resume` (default `true`) so someone can clear several drafts
and run the pipeline once, instead of paying a model pass per click.

---

## UI

**`/pipelines`** — pick a pipeline, and every card prints its own **permission
ceiling** before the run button. The screen exists to answer "what can that
agent actually do?" without a sales conversation. A buyer can read that the
content step cannot write and cannot publish, rather than trusting the
marketing sentence.

**Job page** — the approval panel sits above everything else, because a
stopped job that renders as "running" is the bug. It shows the **full output**,
not a label, because an approver shown a summary is rubber-stamping. Rejection
requires a note.

Decisions are kept as history after the job finishes — the audit trail is part
of the product.

---

## Tests — 12 in `approvals.test.ts`

The ones that matter:

| Test | What it pins |
|---|---|
| a gated step pauses instead of completing | the step is `blocked`, not `completed` |
| a downstream step does NOT run while closed | nobody grades an unseen draft |
| the draft is on the board before anyone is asked | the approver sees real output |
| approving completes the step and releases downstream | the resume |
| the whole pipeline completes across the boundary | end to end |
| rejecting marks it failed rather than waiting | no silent re-run |
| records exactly one decision when two click at once | the CAS |
| opens only ONE approval per step | the partial index |
| blocks rather than deadlocks when waiting on a person | "deadlock" would send someone hunting a bug that does not exist |
| keeps approvals tenant-isolated | cross-tenant leak |

Plus the existing Phase 4/5 suites, which caught regression #3.

---

## Still open

| Item | Status |
|---|---|
| **Real-model run through a blueprint** | **Not triggered.** Would spend money. Your call |
| Production migrations | 0023–0032 applied **locally only**. `npm run db:migrate --workspace @layerflow/api` against prod |
| Worker health in production | `flyctl` unauthenticated on this machine |
| Compose UI by hand | Still API-only; blueprints cover the common cases |
| Rejection retry | A rejected step fails. Revising it means a new run |
| Traction contradiction | 2 vs 4 paying customers vs "$0 MRR" — **still unresolved** |

**What is real now:** a pipeline composes with a printed permission ceiling,
runs, stops when it needs a person, shows the actual draft, records a decision,
and continues with the remaining work — verified over real HTTP against a real
database, with the no-resume failure reproduced and fixed.

What has still not happened is a real model run through that path. That costs
money and I don't spend yours without asking.