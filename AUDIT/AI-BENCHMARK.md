# AI coding benchmark

Status: **NOT RUN against any real model.** No pass rate, cost or quality number exists. The suite exists and its free self-checks pass in CI.
Needs a founder-approved paid budget (V1-PLAN D10, PRODUCT-V1 §7). Checklist items #36, #37, #39 stay NEEDS-PAID-BUDGET until this is done.

## Pre-registered thresholds

Written and committed 2026-12-05 BEFORE any paid call. Not to be edited after results exist, except to append an "Amendments" note.

**Quality target for the default model (`deepseek-flash` through the `lf` agent via the LayerFlow gateway):** pass@1 of at least **60%** across the 15 tasks, where pass@1 is the mean per-trial pass rate over 3 repeats (45 trials; fewer if the budget forces it, see below). Justification: the tasks are small single-repo fixtures with deterministic held-out checks, so a competent coding model should clear most of them; 60% is a floor under which a paid "managed AI" product would feel unreliable (roughly 2 in 5 attempts failing), while not demanding frontier performance from a low-cost default model. A second, softer gate: no single task category at 0/N for the default model is an observation, not a pass criterion.

**Metrics recorded per trial:** pass/fail (held-out check), input tokens, output tokens, cached input tokens, reasoning tokens (where the provider reports them), time to first token (TTFT; where observable), wall time, invalid tool calls, retries, human interventions (0 by construction, headless `--yes`), cost, and cost per success (total cost of all trials divided by number of passes).

**Protocol:**
- 3 repeats per task per system; reduced to 2, then 1, only if the pilot projects spend over the cap. Any reduction is documented in the results.
- Same fixtures, same prompts, same held-out checks (`tools/bench/tasks/*/check.mjs`) for every system. Same model and provider, same time and step budgets.
- No tuning of prompts, agent, or tasks against held-out tests after seeing results. Harness bugs found in a pilot may be fixed (infrastructure only), and any such fix is recorded.
- Spending cap: USD 10 approved by the founder, hard stop at USD 9 actual measured spend.
- Systems: LayerFlow `lf` (real binary, real gateway) and OpenCode (same model, same DeepSeek key). The comparison is descriptive; with n=45 per arm no equivalence or superiority claim is made unless intervals clearly separate.

## What exists (`tools/bench/`)

| Piece | Detail |
|---|---|
| Tasks | 15, one per PRODUCT-V1 §7 category: bug fix, React UI, API endpoint, SQL fix, multi-file refactor, TS errors, unit tests, repo Q&A, dependency fix, tool call, command choice, long context, multi-step feature, test-failure recovery, session continuation (`tools/bench/tasks/01-*` to `15-*`) |
| Grading | Automated `check.mjs` per task, with hidden cases in several tasks |
| Free checks | `--self-test` (checks fail on the untouched fixture, pass on the reference solution); `--mock` (full run against an in-process mock that replays the reference solutions). Self-test runs in CI. |
| Spend guards | Dry run by default; a real endpoint needs `BENCH_API_KEY` and `--yes`; stops at `--max-usd` (default 5) or `--max-tokens` (default 3M) |
| Recorded per task | status, steps, tool calls, tokens in/out/cached, estimated cost, seconds, transcript |

## Known limits of the suite (be careful what you claim)

- It drives models through its own minimal loop (`list_files`, `read_file`, `write_file`, `run_command`), not through the `lf` Go agent. Results measure the model on that loop, not the shipped product. See `docs/adr/0001-coding-harness.md`.
- Cost is an estimate from the prices you pass, not the provider's bill.
- Not recorded: time to first token, reasoning tokens, human interventions. Repeat trials are not automated (run it several times and keep each result file).
- No quality threshold has been set. PRODUCT-V1 §7 requires setting it before running.
- No OpenCode baseline. Blocker: not run and no authorized setup; report it as such.
- Context-compaction before/after evaluation is not built.

## Commands

```bash
node tools/bench/run.mjs --self-test      # free
node tools/bench/run.mjs --mock           # free

# Paid. Run only after budget approval and a written threshold. Prices are USD per 1M tokens: fill from the provider's price page on the run date.
export BENCH_API_KEY=<key>
node tools/bench/run.mjs --base-url <https://provider/v1> --model <model-id> \
  --price-in <usd> --price-out <usd> --price-cached <usd> --max-usd <approved budget> --label run1 --yes

# Same, through LayerFlow's gateway (tests the product path): needs an lf_live_ key and a model enabled in /admin
BENCH_API_KEY=lf_live_... node tools/bench/run.mjs --base-url https://<host>/v1 --model <id> --price-in <usd> --price-out <usd> --max-usd <budget> --yes
```

Results land in `tools/bench/results/`. Run at least 3 trials for the default model (V1-PLAN D10: DeepSeek V4.1 Flash).

## Before a run, record

| Field | Value |
|---|---|
| Approved budget (USD) | TBD |
| Quality threshold (pass rate, set before the run) | TBD |
| Model id, version, price, date, license | TBD |
| Trials | TBD |

## Results

None.
