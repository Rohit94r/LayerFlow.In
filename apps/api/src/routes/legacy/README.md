# routes/legacy — FROZEN feature routes

These routers belong to features that are **frozen**: kept in git for career
value and possible revival, but **unmounted**, not in navigation, not in
pricing, not in docs. Do NOT extend them.

Still here (code kept, router NOT mounted):

| Folder | What it was | Why frozen |
|---|---|---|
| `audio/` | ElevenLabs text-to-speech | No UI. Returned 503 "disabled", which read as broken rather than absent |
| `autosubmit/` | Personal Playwright daemon | A personal script, never a product |
| `community/` | Collections, social graph, follows, likes, comments | Frozen social experiment. Only `profiles.ts` survives, trimmed to `/me` |
| `compare/` | Multi-model comparison | Worker-dependent, no reachable UI |
| `learning/` | Paths, challenges, progress | Gamification experiment, no UI |

## Agents is NOT in this folder

Promoted out on 2026-10-10 because it is a live headline feature:

| Was | Now |
|---|---|
| `routes/legacy/agents/` | `routes/agents/` |
| `services/legacy/agents/` | `services/agents/` |

Memory, rescue and runs were promoted in the same pass, because live UI
already called them:

| Was | Now | Live consumer |
|---|---|---|
| `routes/legacy/memory/` | `routes/memory/` | Chat "save to memory", home, search |
| `routes/legacy/rescue/` | `routes/rescue/` | Chat rescue dialog, home, workspace |
| `routes/legacy/runs/` | `routes/runs/` | Terminal page run history |

## The rule

> **If it ships, it is not in `legacy/`. If it does not ship, it is not mounted.**

A frozen router that stays mounted is worse than a deleted one — it looks
live and produces a permanent spinner. Every unmounted router here now
returns 404, and tests assert that 404 so nobody re-mounts one by accident.

## Tree shadow

`routes/legacy/` mirrors `services/legacy/`. If you revive a feature, keep
its HTTP layer and business layer in same-named folders.

## Live routes are the siblings directly in `routes/`

`admin/` · `agents/` · `auth/` · `billing/` · `budgets/` · `chat/` ·
`files/` · `improve/` · `intelligence/` · `keys/` · `memory/` · `models/` ·
`notifications/` · `prompts/` · `report/` · `rescue/` · `runs/` ·
`search/` · `sessions/` · `sync/` · `team/` · `terminal/` · `waitlist/` ·
`workspace/` · `ws/`

See `ARCHITECTURE.md` for the full map.