# LayerFlow load tests (k6)

k6 scenarios for the load tests in PRODUCT-V1 §8 (`docs/PRODUCT-V1.md`). They
run against a stack where every model call goes to `tools/mock-llm`, so **no
provider is billed**. k6 runs in Docker (`grafana/k6`), so nothing is installed
on the host; with `--native` they also run with a local `k6` against any
`BASE_URL`.

| Script | PRODUCT-V1 §8 | What it does |
|---|---|---|
| `api-reads.js` | 20 authenticated browsing users | Signed-in users load `/`, `/home`, `/chat` (SSR) and 7 JSON reads; every iteration also probes another user's chat (must be 404) |
| `chat-stream.js` | 20 concurrent chat SSE streams | Concurrent chat SSE streams through Next → Hono → router → mock-llm; a TTFT sample every 5th turn |
| `gateway-burst.js` | 20 gateway burst requests | A burst of `/v1/chat/completions` calls with `lf_live_` API keys (the CLI path) |
| `sync.js` | (extra) | CLI sync: handshake, push batches of 20 ops, pull from the watermark |
| `coding-sessions.js` | 5 simultaneous local coding sessions | 5 `lf` devices each: create task, accept on the device, then rounds of gateway tool-call loops (read_file / run_command round trips) with task-event pushes, then complete |
| `agents-queue.js` | 10 scheduled jobs queued, max 5 active | 10 agents in one workspace, 10 runs queued through `POST /api/agents/:id/runs`; polls until done; queue wait per run and peak concurrent `running` (must be ≤ 5) |
| `queue-saturation.js` | queue saturation | 100 runs from 10 users queued at once while a bystander keeps reading the API; asserts all finish, none lost, API reads stay fast |
| `worker-restart.js` + `worker-restart.sh` | worker restart | The shell script kills (or restarts) the worker container once runs are in flight; the k6 half asserts recovery from API state |
| `mixed.js` | mixed workload | 20 users: browsing + 20 SSE chat streams + gateway tool loops + sync + agent runs, at the same time |
| `soak.js` | 2-hour soak | The mixed workload for 2 hours (`DURATION=2h`), with a docker-stats memory trend |

Support files: `lib.js` (helpers and the shared thresholds), `lib-mixed.js`
(the mixed workload, shared by `mixed.js` and `soak.js`), `summary.js` (builds
the result JSON), `summarize.mjs` (builds the one-page report), `run.sh`,
`run-kvm8.sh`, `worker-restart.sh`.

## Thresholds (fixed before any run)

The same on every scenario (`thresholds()` in `lib.js`). k6 exits non-zero if
any fails. Only the ones marked "all" apply to every scenario.

| Threshold | Value | Applies to |
|---|---|---|
| Cross-tenant errors (`cross_tenant_errors`) | `count == 0` | all |
| Unexpected 5xx (`unexpected_5xx`) | `count == 0` (no fault injected into the API, so any 5xx is a bug) | all |
| Checks | `rate > 99 %` | all |
| p95 chat TTFT (`chat_ttft`) | `< 2000 ms` on the mock | chat-stream, mixed, soak |
| p95 API reads (`http_req_duration{kind:api}`) | `< 300 ms` | api-reads, queue-saturation, mixed, soak |
| p95 queue wait (`queue_wait`) | `< 60 s`; worker-restart allows `< 120 s` (the 60 s SLO plus BullMQ's 30 s lock expiry and 30 s stall check for runs that were mid-flight) | agents-queue, queue-saturation, worker-restart, mixed, soak |

Scenario-specific, also fixed up front:

| Scenario | Threshold |
|---|---|
| api-reads | SSR pages p95 < 1.5 s |
| chat-stream | stream ends with a `done` event > 99 %; TTFB p95 < 1 s; full stream p95 < `TOKENS × 10 ms + 3 s` |
| gateway-burst | p95 < 3 s, every response has `usage` |
| sync | push (20 ops) p95 < 800 ms, pull p95 < 500 ms, handshake p95 < 500 ms |
| coding-sessions | sessions completed > 99 %; gateway tool turn p95 < 3 s; task event p95 < 800 ms |
| agents-queue | peak active ≤ `MAX_ACTIVE` (5); no run unresolved or failed |
| queue-saturation | all runs accepted, finished, none failed; the queue really backed up (`queued_peak ≥ RUNS/2`, else it proved nothing) |
| worker-restart | restart observed; no run stuck; at most `WORKER_CONCURRENCY` (8) failed (the ones in flight); first run completes within 120 s of the worker being back |
| mixed, soak | all of the above for each path |

p99 is recorded everywhere but has no threshold: with a few hundred samples it
is the maximum.

**TTFT is a proxy.** k6 cannot read a streamed response as it arrives, so
`chat_ttft` is the full duration of a one-word reply (`[[tokens:1]]`): connect,
provider round trip, first token, done. On the mock that is first-token time
plus about 10 ms. `chat_ttfb` (the `: connect` comment, before any provider
work) is the app overhead alone.

## Results

Every run writes `tools/loadtest/results/<scenario>-<timestamp>.json` (git-ignored):
p50/p90/p95/p99/avg/min/max of every latency metric, error counts (failed
requests, unexpected 5xx, cross-tenant, check failures), TTFT, queue wait, the
pass/fail of each threshold, and all raw metrics. Next to it: `.txt` (k6's own
output), `.stats.csv` (`docker stats` every 10 s, Docker mode) and, for
`worker-restart.sh`, `.restart.json` (when the container was killed, started,
healthy).

## Run

Start a stack with the mock LLM and the per-user limits lifted (otherwise the
caps, not the server, are what you measure), then:

```bash
E2E_RATE_LIMIT_ENABLED=false E2E_DEMO_DAILY_MSGS_PER_USER=0 E2E_DEMO_DAILY_MSGS_GLOBAL=0 \
E2E_AGENT_WORKSPACE_CONCURRENCY=5 \
  docker compose -f infra/compose.local-e2e.yml up -d --build --wait

tools/loadtest/run.sh api-reads                           # VUS=20 DURATION=2m
VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream
VUS=20 ITERATIONS=200 tools/loadtest/run.sh gateway-burst
tools/loadtest/run.sh sync
SESSIONS=5 DURATION=5m tools/loadtest/run.sh coding-sessions
RUNS=10 MAX_ACTIVE=5 HOLD_MS=8000 tools/loadtest/run.sh agents-queue
RUNS=100 HOLD_MS=3000 tools/loadtest/run.sh queue-saturation
tools/loadtest/worker-restart.sh                          # --restart for a graceful restart
USERS=20 DURATION=10m tools/loadtest/run.sh mixed
USERS=20 DURATION=2h tools/loadtest/run.sh soak

docker compose -f infra/compose.local-e2e.yml down -v
```

`agents-queue` asserts "at most 5 active"; the stack's cap is
`AGENT_WORKSPACE_CONCURRENCY` (API default 2, the E2E file takes
`E2E_AGENT_WORKSPACE_CONCURRENCY`). With 2 the run passes but only proves 2;
set 5 to exercise the number the scenario is about.

### Smoke run against a native stack

For "does it run at all" on a laptop, against `pnpm dev` (web on :3000 and
Mailpit or any SMTP catcher on :8025) or the E2E stack's published ports:

```bash
brew install k6                                  # or any k6 >= 1.0
BASE_URL=http://localhost:3000 tools/loadtest/run.sh --native --smoke mixed
BASE_URL=http://localhost:3000 tools/loadtest/run.sh --native --smoke coding-sessions
```

`--smoke` shrinks every knob (2 VUs, 15 s, 4 runs, …); explicit env vars still
win. Native mode needs `BASE_URL` (default `http://localhost:3000`) and, if
email verification is on, `MAILPIT_URL`. `ORIGIN` must be the origin the app
trusts (`WEB_URL`). `worker-restart` needs Docker (it kills a container) and is
not part of the native smoke.

Without Docker and without k6: `node --check` is not enough (k6 scripts are ES
modules with `k6/*` imports); install k6 or use the Docker image.

### On the KVM 8: the whole suite, one report

`run-kvm8.sh` starts a **separate** stack (compose project `layerflow-e2e`,
limits mirroring production, ports on 127.0.0.1 only), runs every scenario in
order, and writes `results/kvm8-<timestamp>-summary.md`. The box is shared with
other projects; read the notes at the top of the script, and
`docs/DEPLOYMENT.md` §1.14.

```bash
tools/loadtest/run-kvm8.sh --dry-run            # the plan
tools/loadtest/run-kvm8.sh --yes --no-soak      # about 50 minutes
tools/loadtest/run-kvm8.sh --yes                # + the 2-hour soak
```

## Knobs (env)

`VUS` (20), `DURATION` (2m), `USERS` (accounts created, default `VUS`; VUs share
them round-robin), `TOKENS` (chat reply words, 200), `ITERATIONS` (burst size,
200), `STREAM=1` (burst over SSE), `BATCH` (sync ops per push, 20), `MODEL`
(`kimi-k2`, routed to mock-llm in the E2E stack), `BASE_URL`, `MAILPIT_URL`,
`ORIGIN`.

Per scenario: `SESSIONS` `STEPS` `ROUNDS` (coding-sessions); `RUNS` `MAX_ACTIVE`
`HOLD_MS` (agents-queue); `RUNS` `SAT_USERS` `AGENTS_PER_USER` `HOLD_MS`
`QUEUED_MIN` `PROBE_DURATION` (queue-saturation); `RUNS` `AGENTS` `HOLD_MS`
`MIN_RUNNING` `RECOVERY_MS` `WORKER_HEALTH_URL` `DOWN_SECONDS` (worker-restart);
`BROWSE_VUS` `CHAT_VUS` `GATEWAY_VUS` `SYNC_VUS` `AGENT_VUS` `RUNS_PER_ITER`
(mixed, soak).

`setup()` signs up fresh `k6-<time>-<n>@e2e.local` accounts. Sign-ups are
throttled per IP on purpose (Better Auth allows a few per 10 s, LayerFlow 20
auth calls a minute), so setup waits out 429s: 20 accounts take about a minute.
If email verification is on, the link is opened from mailpit.

## What these do not show

- They talk to Next directly: no Caddy, no TLS, no HTTP/3.
- The load-test stack uses a local Postgres; production may use Neon (network
  hop, pooler limits).
- "Zero duplicate charges" and "zero OOM" from PRODUCT-V1 §8 are not assertions
  here: OOM shows in `docker stats` / `healthcheck.sh` (`OOMKilled`), duplicate
  charges need a ledger check against the run list.
- Provider RPM/TPM and CPU credits need the real-provider run below.

## Measured on a laptop (Docker Desktop, 5 VUs, 30 s, 2026-12-03)

Before the scripts reported through `handleSummary`; kept for scale.

| Scenario | Result |
|---|---|
| chat-stream (TOKENS=100) | 70 streams, 100% done, TTFB p95 34 ms, stream p95 1.38 s, 0% failed |
| api-reads | JSON p95 228 ms; pages p95 1.0 s warm (2.4 s on the cold first run) |
| sync | push p95 554 ms, pull p95 34 ms, handshake p95 208 ms, 100% accepted |
| gateway-burst (100 calls) | p95 403 ms, 100% 200 with usage |

On Docker Desktop the first `api-reads` run after a fresh boot can miss the page
target while Next warms up; run it twice. The new scenarios were only checked
against a stub API (see `AUDIT/KVM8-LOAD-TEST.md`): their first real run is on
the E2E stack.

## Real-provider run (costs money)

Only after the mock runs pass: add a real model in /admin with a small daily cap,
then `MODEL=<that model id> VUS=2 DURATION=2m tools/loadtest/run.sh chat-stream`
against staging. Keep `TOKENS` low; mock markers are ignored by real models.
