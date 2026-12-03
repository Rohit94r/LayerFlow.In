# LayerFlow load tests (k6)

k6 scenarios for the load tests listed in overall.md §8.4. They run against the
local E2E stack (`infra/compose.local-e2e.yml`), where every model call goes to
`tools/mock-llm`, so **no provider is billed**. k6 runs in Docker
(`grafana/k6`), so nothing is installed on the host.

| Script | §8.4 | What it does |
|---|---|---|
| `api-reads.js` | #1 | Signed-in users load `/`, `/home`, `/chat` (SSR) and 7 JSON reads (`/api/models`, `/api/chat`, `/api/projects`, …) |
| `chat-stream.js` | #2, #5 | Concurrent chat SSE streams through Next → Hono → router → mock-llm (`[[tokens:N]]` words per reply) |
| `gateway-burst.js` | #4 | A burst of `/v1/chat/completions` calls with `lf_live_` API keys (the CLI path) |
| `sync.js` | — | CLI sync: handshake, push batches of 20 ops, pull from the watermark |

Not covered yet: #3 (10 scheduled agents together), #6 (100 queued agent runs),
#7 (`docker restart` the worker mid-run). They need agent runs through the
real worker with tool calls; mock-llm already supports that
(`[[tool:...]]` markers), the scenario scripts are still to write.

## Run

```bash
# 1. Stack with the per-user rate limits and free daily caps lifted
#    (otherwise the caps, not the server, are what you measure).
E2E_RATE_LIMIT_ENABLED=false E2E_DEMO_DAILY_MSGS_PER_USER=0 E2E_DEMO_DAILY_MSGS_GLOBAL=0 \
  docker compose -f infra/compose.local-e2e.yml up -d --build --wait

# 2. One scenario (results + docker stats in tools/loadtest/results/)
tools/loadtest/run.sh api-reads                          # §8.4 #1: VUS=20 DURATION=2m
VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream    # §8.4 #2
VUS=20 ITERATIONS=20 tools/loadtest/run.sh gateway-burst # §8.4 #4 (add STREAM=1 for SSE)
VUS=20 DURATION=2h tools/loadtest/run.sh chat-stream     # §8.4 #5 soak: watch RSS in *.stats.csv
tools/loadtest/run.sh sync

# 3. Tear down
docker compose -f infra/compose.local-e2e.yml down -v
```

Without the wrapper:

```bash
docker run --rm --network layerflow-e2e_default -v "$PWD/tools/loadtest:/scripts" grafana/k6:2.4.0 \
  run -e BASE_URL=http://web:3000 -e MAILPIT_URL=http://mailpit:8025 -e VUS=5 -e DURATION=30s /scripts/chat-stream.js
```

Knobs (env): `VUS` (20), `DURATION` (2m), `USERS` (accounts created, default
`VUS`; VUs share them round-robin), `TOKENS` (chat reply words, 200),
`ITERATIONS` (burst size, 200), `STREAM=1` (burst over SSE), `BATCH` (sync ops
per push, 20), `MODEL` (`kimi-k2`, routed to mock-llm in the E2E stack),
`BASE_URL`, `MAILPIT_URL`, `ORIGIN`.

`setup()` signs up fresh `k6-<time>-<n>@e2e.local` accounts. Sign-ups are
throttled per IP on purpose (Better Auth allows a few per 10 s, LayerFlow 20 auth
calls a minute), so setup waits out 429s: 20 accounts take about a minute.
If email verification is on, the link is opened from mailpit.

## Thresholds (pass/fail)

k6 exits non-zero if any threshold fails.

| Scenario | Threshold |
|---|---|
| all | `http_req_failed` < 1% (scenario requests only; throttled sign-ups in setup do not count), `checks` > 99% |
| api-reads | JSON reads p95 < 500 ms; SSR pages p95 < 1.5 s |
| chat-stream | stream ends with a `done` event > 99%; time to first byte p95 < 1 s; full stream p95 < `TOKENS × 10 ms + 3 s` (mock-llm sends one word per 10 ms) |
| gateway-burst | p95 < 3 s, every response has `usage` |
| sync | push (20 ops) p95 < 800 ms, pull p95 < 500 ms, handshake p95 < 500 ms |

These are targets for the KVM 8 box (8 vCPU), not for a laptop. On Docker
Desktop the first `api-reads` run after a fresh boot can miss the page target
while Next warms up; run it twice.

## Measured on a laptop (Docker Desktop, 5 VUs, 30 s, 2026-12-03)

| Scenario | Result |
|---|---|
| chat-stream (TOKENS=100) | 70 streams, 100% done, TTFB p95 34 ms, stream p95 1.38 s, 0% failed |
| api-reads | JSON p95 228 ms; pages p95 1.0 s warm (2.4 s on the cold first run) |
| sync | push p95 554 ms, pull p95 34 ms, handshake p95 208 ms, 100% accepted |
| gateway-burst (100 calls) | p95 403 ms, 100% 200 with usage |

Re-run at `VUS=20` on staging (same compose file on the VPS, or the KVM 8 stack
with a mock provider added in /admin) before launch, and record p50/p95/p99, error
rate, `docker stats` per container, Redis memory, DB connections and queue
depth (`scripts/healthcheck.sh` prints the last two).

## Real-provider run (costs money)

Only after the mock runs pass: add a real model in /admin with a small daily cap,
then `MODEL=<that model id> VUS=2 DURATION=2m tools/loadtest/run.sh chat-stream`
against staging. Keep `TOKENS` low; mock markers are ignored by real models.
