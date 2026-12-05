# AI coding benchmark

Status: **NOT RUN against any real model.** No pass rate, cost or quality number exists. The suite exists and its free self-checks pass in CI.
Needs a founder-approved paid budget (V1-PLAN D10, PRODUCT-V1 §7). Checklist items #36, #37, #39 stay NEEDS-PAID-BUDGET until this is done.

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
