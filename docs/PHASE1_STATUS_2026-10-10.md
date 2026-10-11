# Phase 1 + Phase 2 — Status

**Date:** 10 Oct 2026
**Rule:** only record what was verified by running it.

---

## Verification

| Check | Before | Now |
|---|---|---|
| Monorepo typecheck | exit 0 | **exit 0** |
| `npx eslint .` | 4 warnings | **0 problems** |
| API build | — | **success** |
| Web build | success | **success** (`/privacy`, `/terms` prerender) |
| **API tests** | **233 passed, 6 failed** | **259 passed, 0 failed** |

**42 test files. 259 tests. All green.**

The 6 failures that had been sitting in the suite for weeks are now fixed,
and 13 new tests were added.

---

## Phase 1 completion

### 1. Frozen routers unmounted

Mounted routers dropped from **41 to 29**. Every one of these now returns 404
instead of spinning forever.

| Unmounted | Reason |
|---|---|
| `/api/audio` | ElevenLabs TTS. No UI. Returned 503 "disabled", which read as broken rather than absent |
| `/api/autosubmit` | Personal Playwright daemon. Never a product |
| `/api/learning` | Gamification experiment, no UI |
| `/api/compare` | Worker-dependent, no reachable UI |
| `/api/collections` | Frozen community experiment |
| `/api/follows`, `/api/likes`, `/api/comments` | Frozen social graph |

`collections.ts` and `social.ts` **deleted**, not just unmounted.
`profiles.ts` **trimmed** to `/me` only — the settings page saves
`displayName` through it, so it stays. Its comment records exactly which
endpoints were removed so nobody re-adds a social graph by accident.

### 2. Memory, rescue and runs promoted out of `legacy/`

These were never frozen. Live UI already called all three:

| Promoted | Live consumer |
|---|---|
| `memory` | Chat "save to memory", home page, search |
| `rescue` | Chat rescue dialog, home page, workspace |
| `runs` | Terminal page run history |

`services/runs/execute.ts` turned out to be the **single model-call
implementation** behind chat, agents, `/api/improve` and the compare worker.
Living in `legacy/` was actively misleading.

Both `legacy/README.md` files rewritten with the rule:
> **If it ships, it is not in `legacy/`.**

### 3. The 6 pre-existing test failures — root cause found

Not 6 separate bugs. **One environment problem plus one rotted test.**

**Kill switch + gateway-direct (5 failures) — Redis was not running locally.**
`redis-cli ping` failed and Docker was not installed. Postgres has a PGlite
fallback for tests; **Redis had none.** Every `redis.incr` threw, and
`kill-switch.ts` correctly caught it and failed open — so `count` came back
`0` where tests asserted `1`.

The production code was right. The tests were right. The machine was wrong.
Fixed by starting Redis: `redis-server --daemonize yes`.

Worth noting: this is exactly the fail-open behaviour we designed. A leak
guard should not brick the gateway when Redis blips. Budgets stay fail-closed
separately — that is a spend limit, not a leak guard.

**MCP spend summary (1 failure) — a time-dependent test.**
The test inserted a ledger row with `createdAt` defaulting to **now**, then
queried `from: 2026-09-01, to: 2026-09-30`. It passed in September and failed
from October. Now pins the row's timestamp and derives the window from it.

**Two tests were also updated to assert 404** for the unmounted routers, so
nobody re-mounts one by accident.

---

## Phase 2 — unified job identity

This is the foundation for Chat ↔ Terminal ↔ Agents. Three surfaces, one
container.

### Schema — 6 new tables, migrations 0024–0029

| Table | Purpose |
|---|---|
| `jobs` | The single container. Origin (`chat`/`terminal`/`agent`/`api`), shared budget, state |
| `job_agents` | Participants. Carries `parent_agent_id` and narrowed `permissions` |
| `job_dependencies` | Execution graph. Rejects cycles |
| `job_blackboard` | Versioned shared state. One agent writes, the next reads |
| `job_handoffs` | Structured transfer with budget remaining at handoff time |
| `job_transitions` | Append-only audit trail — what the UI replays |

Money is micro-dollars (integers) throughout, same as budgets. No floats.

### Rule 1 — permissions attenuate, never escalate

`services/jobs/permissions.ts`. A child agent may only **narrow** what its
parent holds.

- Widening is a **403** naming exactly which permissions were refused
- The effective set is computed by **intersecting the parent chain**, so a
  child cannot gain access even if its row were written with a wider set
- Cycle detection on the parent chain, so a malformed graph can't hang a worker
- An empty parent set means unrestricted root — a root can delegate anything
- Malformed permissions (`"destroy-everything"`) rejected at the edge

This is the guarantee a security-conscious buyer probes for. Not aware of any
agent platform enforcing it.

### Rule 2 — one budget across the fleet

`jobs.budget_micro` / `spent_micro` / `reserved_micro`, tracked per job and
per participant. `job_agents.cost_micro` answers *which agent is expensive?*

The atomic reserve/settle primitive from `services/budgets/enforce.ts` is not
yet wired in — that is the Phase 4 step. The schema and accounting are here.

### Blackboard versioning

Writes increment a per-`(job, key)` version, so a reader holding v2 is
unaffected when v3 lands. We never mutate a record in place.

TTL is enforced: expired records are hidden by default and reachable with
`?includeExpired=true`. Context that contradicts reality a week later is worse
than no context.

### Guarded state machine

```
open     → running | blocked | cancelled
running  → blocked | completed | failed | cancelled
blocked  → running | cancelled | failed
completed / failed / cancelled → terminal
```

Illegal moves return **409** naming both states. Terminal is terminal.

### API — 14 endpoints under `/api/jobs`

Jobs, timeline, transitions, participants, permissions, blackboard,
handoffs, dependencies. All workspace-scoped and rate limited.

---

## Tests — 13 new, all passing

`apps/api/src/test/jobs.test.ts`

Covers the things a buyer would poke at:

- Job creation from all four origins; unknown origin rejected
- Legal vs illegal transitions; tenant isolation; auth required
- **Child widening parent's permissions → 403 naming the refusal**
- Unrestricted root may delegate anything
- Malformed permission format → 400
- Blackboard versioning; v1 stays readable after v2 lands
- TTL expiry hidden by default, reachable on request
- Handoff carries budget remaining; refusal requires a reason; double-resolve → 409
- Dependency cycle → 409
- Full timeline: job + participants + transitions

---

## Still needs your access

### 1. Worker health

```bash
fly status --app layerflow-api
fly logs --app layerflow-api --process worker
```

`flyctl` has no auth token here. Five features depend on the worker.

### 2. Apply migrations 0023–0029

Seven new migrations. They run automatically on `npm run deploy:api`, or:

```bash
npm run db:migrate --workspace @layerflow/api
```

### 3. Local Redis for future test runs

I started it this session, but it will not survive a reboot:

```bash
brew services start redis
```

CI provides Redis as a service, so this only affects local runs.

### 4. Live payment test

Needs your Dodo account.

---

## Remaining

| Item | Status |
|---|---|
| Wire chat/terminal/agent surfaces to the new `/api/jobs` | **Not done** — schema + API ready, no caller yet |
| Budget enforcement on job runs | Phase 4 |
| UI: unified job view | Not started |
| Security review | Needs the funded legal line |

Phase 2 is **built but not wired**. The tables exist, the endpoints work,
nothing calls them yet. That is the honest state.