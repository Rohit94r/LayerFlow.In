# ECC usage

PRODUCT-V1 §10 asks for `AUDIT/ECC-USAGE.md`. **ECC was not installed** in this environment and was not used.

| Question | Answer |
|---|---|
| Was ECC installed? | No |
| What did the work use instead? | Native Claude Code agents: parallel worktree sessions per work stream (SEC, GW, AGENTS, CTX, CLI, WEB, INFRA, then commercial, CLI, context, agents work on 2026-12-05) |
| Is any result here attributable to ECC? | No |
| Effect on evidence | None claimed. Every status in `AUDIT/` rests on repo tests and recorded runs, not on a tool's report |

Practical note: agent sessions each ran the test suites on their own branch, then merged. The numbers cited in `AUDIT/` are from this session's runs on 2026-12-05 and from `docs/V1-PLAN.md`; they are not an ECC output. If ECC is installed later, record the version, what it was run on, and what it found here.
