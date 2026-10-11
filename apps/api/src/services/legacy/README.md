# services/legacy — FROZEN feature logic

Business-logic modules for features that are **frozen**: kept in git for
career value and possible revival, but **unmounted** from the API. Do NOT
extend them.

Frozen here: **audio · community · compare · learning**

(`autosubmit` never had a service layer — it was a standalone Playwright
daemon.)

## Promoted out on 2026-10-10

Live UI already called these, so they are not frozen. They moved out of
`legacy/` alongside their routes:

| Was | Now | Live consumer |
|---|---|---|
| `services/legacy/agents/` | `services/agents/` | Agents dashboard, worker processor |
| `services/legacy/memory/` | `services/memory/` | Chat "save to memory", hybrid search |
| `services/legacy/rescue/` | `services/rescue/` | Chat rescue dialog |
| `services/legacy/runs/` | `services/runs/` | Every model call — `executeRun` is the shared path used by chat, agents, improve and compare |

`services/runs/execute.ts` is worth knowing about: it is the single model
call implementation behind chat, agents, `/api/improve` and the compare
worker. Moving it was not cosmetic.

## The rule

> **If it ships, it is not in `legacy/`.**

## Live services are the siblings directly in `services/`

`agents/` · `admin/` · `ai/` · `analytics/` · `audit/` · `billing/` ·
`budgets/` (the heart: reserve/settle/release) · `chat/` · `context/` ·
`crypto.ts` (AES-256-GCM key vault) · `demo/` · `email/` · `files/` ·
`improve/` · `intelligence/` · `keys/` · `memory/` · `notifications/` ·
`reports/` · `rescue/` · `runs/` · `savings/` · `search/` · `security/` ·
`workspace/`

See `ARCHITECTURE.md` for the full map.