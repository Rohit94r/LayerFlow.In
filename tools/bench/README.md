# LayerFlow coding-agent benchmark

15 small coding tasks (overall.md §9.4). Each task is a tiny fixture repo, a
prompt, and an automated check. `run.mjs` drives any OpenAI-compatible
chat/completions endpoint through a minimal agent loop (tools: `list_files`,
`read_file`, `write_file`, `run_command`) and grades the result. Node built-ins
only; nothing to install.

**It does not spend money by default.** With no flags it is a dry run. A real
endpoint needs both an API key in the environment and `--yes`, and the run stops
at `--max-usd` (default $5) or `--max-tokens` (default 3M), whichever comes first.

## Run

```bash
node tools/bench/run.mjs                  # dry run: list the tasks
node tools/bench/run.mjs --self-test      # free: every check fails on the untouched
                                          # fixture and passes on the reference solution
node tools/bench/run.mjs --mock           # free: full run against an in-process mock-llm
                                          # that replays the reference solutions (15/15)

# Real model (costs money). Prices are USD per 1M tokens, used for the cost
# column and for --max-usd. Without them only --max-tokens protects you.
export BENCH_API_KEY=sk-...
node tools/bench/run.mjs --base-url https://api.deepseek.com/v1 --model deepseek-chat \
  --price-in 0.30 --price-out 1.20 --price-cached 0.006 --max-usd 5 --yes

# Through LayerFlow's own gateway (an lf_live_ key from /keys), any model the admin enabled:
BENCH_API_KEY=lf_live_... node tools/bench/run.mjs --base-url https://layerflow.dev/v1 \
  --model deepseek-flash --price-in 0.30 --price-out 1.20 --max-usd 5 --yes

# The E2E stack's gateway, backed by mock-llm: free, tests the tool-call path end to end
BENCH_API_KEY=lf_live_... node tools/bench/run.mjs --base-url http://localhost:3000/v1 \
  --model kimi-k2 --replay-solutions --yes
```

Other options: `--tasks 01-bug-fix,07-unit-tests`, `--max-steps 25` (model calls
per task), `--temperature 0`, `--max-tokens-per-call 8192`, `--keep` (keep all
task directories; failed ones are always kept), `--label`, `--out`. `--help`
lists everything.

**Safety:** the model runs shell commands in a temporary copy of the fixture
(under your temp dir), with a stripped environment (the API key is not passed
on). That is not a sandbox. For models you do not trust, run the benchmark in
a container:

```bash
docker run --rm -it -v "$PWD:/repo" -w /repo -e BENCH_API_KEY node:22.23.5-bookworm-slim \
  node tools/bench/run.mjs --base-url ... --model ... --yes
```

(`06-ts-errors` needs `typescript` from `pnpm install`; it is skipped if missing.
`04-sql-fix` needs Node 22.13+ for `node:sqlite`.)

## Tasks

| id | category | check |
|---|---|---|
| 01-bug-fix | bug fix | visible + hidden tests for `average`/`median` |
| 02-react-component | React component | static: Counter shape, aria labels, wired into App after Greeting |
| 03-api-endpoint | API endpoint | hidden test of `POST/GET /todos` in a fresh process + the model's own tests |
| 04-sql-fix | SQL fix | SQLite report on the sample data and on unseen data |
| 05-multi-file-refactor | multi-file refactor | old name gone from every file; behaviour through all entry points |
| 06-ts-errors | TypeScript errors | 0 errors incl. a hidden usage file; no `any`/`!`/ts-ignore; runtime values |
| 07-unit-tests | unit tests | tests pass on the real code and catch ≥ 6 of 7 mutants |
| 08-repo-qa | repo Q&A | 4 answers from code (the README is deliberately stale) |
| 09-dependency-fix | dependency fix | offline install of a vendored 2.0.0 into node_modules |
| 10-tool-call | tool call | exactly one file with exact content, nothing else created |
| 11-command-choice | command choice | count in a 1.6 MB log (too big to read), decoy lines |
| 12-long-context | long context | effective job settings across a ~4,000-line file (definition + constant + override) |
| 13-multi-step | multi-step | `--json` flag in both positions on unseen data, README + test updated |
| 14-recover-failing-test | recover from failing test | tests pass, test file untouched, hidden cases |
| 15-continue-context | continuing context | rules from turn 1 applied in turn 2 |

Each task directory holds `task.json` (title, category, prompt turns, optional
`maxSteps`/`requires`), `fixture/` (copied to a temp dir), optional
`generate.mjs` (files too big or not committable, like node_modules),
`check.mjs` (returns `{ pass, detail }`), and the reference solution
(`solution/` files and/or `solution.json` tool calls) used by `--self-test`
and `--mock`.

To add a task: copy a task directory, edit it, and run `--self-test`; it must
say `OK` for the new task.

## Output

A table on stdout, and `tools/bench/results/<time>-<model>[-label].json`:

```json
{
  "version": 1,
  "runId": "2026-12-03T20-31-13-deepseek-chat",
  "mode": "live",
  "model": "deepseek-chat",
  "endpoint": "https://api.deepseek.com/v1",
  "settings": { "maxSteps": 25, "maxUsd": 5, "maxTokens": 3000000, "priceIn": 0.3, "priceOut": 1.2, "priceCached": 0.006, "temperature": null },
  "summary": { "total": 15, "passed": 11, "failed": 3, "errored": 1, "skipped": 0, "passRate": 0.733,
               "tokensIn": 512340, "tokensOut": 40210, "cachedIn": 301200, "costUsd": 0.2101, "seconds": 412.5, "stopReason": null },
  "tasks": [
    { "id": "01-bug-fix", "title": "...", "category": "bug fix", "status": "pass", "detail": "visible + hidden tests pass",
      "steps": 4, "toolCalls": { "read_file": 2, "run_command": 1, "write_file": 1 },
      "tokensIn": 9120, "tokensOut": 640, "cachedIn": 4096, "costUsd": 0.0035, "seconds": 18.2,
      "transcript": "2026-12-03T20-31-13-deepseek-chat/01-bug-fix.json" }
  ]
}
```

`status` is `pass`, `fail` (the check failed; `detail` says why), `error` (HTTP
or spend-cap error), `skipped` (a requirement is missing) or `not-run` (the
run stopped at a cap). The full conversation of every task is in the
`transcript` file next to it; the API key is never written. Costs are estimates
from the prices you pass, not the provider's bill.
