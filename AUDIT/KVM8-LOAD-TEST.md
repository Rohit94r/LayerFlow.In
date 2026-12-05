# KVM 8 load and soak tests

Status: **NOT RUN on the VPS.** No capacity figure is certified. Checklist #32 (20-user mixed workload) and #33 (2-hour soak) are NEEDS-VPS.

Every PRODUCT-V1 §8 scenario now has a k6 script in `tools/loadtest/` (k6 runs from the `grafana/k6` image, nothing is installed on the host), and `tools/loadtest/run-kvm8.sh` runs the whole suite and writes one summary. None of it has been run on the KVM 8. The only recorded real-stack run is a 5-VU, 30-second laptop run of the four original scripts against mock-llm on 2026-12-03 (`tools/loadtest/README.md`); it is not evidence about the KVM 8.

The box is shared with the founder's other projects. The suite starts its own compose project (`layerflow-e2e`) with production-mirroring limits, binds to 127.0.0.1, and touches nothing outside it. It refuses to start if `lf-web` is running, if less than 14 GB of RAM is available or if less than 10 GB of disk is free. Details: `docs/DEPLOYMENT.md` §1.14.

## PRODUCT-V1 §8 scenarios vs what exists

| # | Scenario (§8) | Script | Status |
|---|---|---|---|
| 1 | 20 authenticated browsing users | `api-reads.js` | Exists, NOT RUN on VPS |
| 2 | 20 concurrent chat SSE streams | `chat-stream.js` | Exists, NOT RUN on VPS |
| 3 | 20 gateway burst requests | `gateway-burst.js` | Exists, NOT RUN on VPS |
| 4 | 5 simultaneous local coding sessions | `coding-sessions.js` | Exists, NOT RUN on VPS |
| 5 | 10 scheduled jobs queued, max 5 active | `agents-queue.js` | Exists, NOT RUN on VPS |
| 6 | Mixed workload, 20 users | `mixed.js` (`lib-mixed.js`) | Exists, NOT RUN on VPS |
| 7 | Queue saturation (100 runs) | `queue-saturation.js` | Exists, NOT RUN on VPS |
| 8 | 2-hour soak | `soak.js` (the mixed workload, `DURATION=2h`) | Exists, NOT RUN on VPS |
| 9 | Worker restart under load | `worker-restart.js` + `worker-restart.sh` | Exists, NOT RUN on VPS |
| extra | CLI sync | `sync.js` | Exists, NOT RUN on VPS |

Validation so far: `k6 inspect` passes on every script (also run in CI), and coding-sessions, agents-queue, queue-saturation, mixed and chat-stream were run against a stub API implementing the same routes. The stub is not the product: the API shapes were read from the code and have not been exercised against a real stack. Expect to fix a script or two on the first real run. `worker-restart` fails on the stub by design (no restart is observed).

## Thresholds (fixed before any run)

Defined in `thresholds()` in `tools/loadtest/lib.js`; k6 exits non-zero if one fails.

| Threshold | Value |
|---|---|
| Cross-tenant errors | 0 |
| Unexpected 5xx | 0 (no fault is injected into the API, so any 5xx is a bug) |
| p95 chat TTFT | < 2 s (a proxy: the duration of a one-word reply, see the README) |
| p95 API reads | < 300 ms |
| p95 queue wait | < 60 s (worker-restart: < 120 s, the SLO plus BullMQ's 30 s lock expiry and 30 s stall check) |
| Checks | > 99 % |

Scenario-specific ones (peak active runs <= 5, all queued runs finish, restart observed, and so on) are in `tools/loadtest/README.md`. p99 is recorded but has no threshold, because with a few hundred samples it is the maximum. These values were set by engineering to match PRODUCT-V1 §8 and still need the team's sign-off.

## Commands

On the KVM 8, as the deploy user, in a quiet window (production traffic shares the CPU, so the numbers are a lower bound on a dedicated box):

```bash
cd /opt/layerflow/repo
tools/loadtest/run-kvm8.sh --dry-run            # the plan and the guards, starts nothing
tools/loadtest/run-kvm8.sh --yes --no-soak      # all scenarios except the soak, about 50 minutes
tools/loadtest/run-kvm8.sh --yes                # the same plus the 2-hour soak
```

Output: `tools/loadtest/results/kvm8-<timestamp>-summary.md` (one table, peak container usage, memory growth), one `<scenario>-<timestamp>.json` per scenario with p50/p95/p99, errors, TTFT and queue wait, plus `.txt`, `.stats.csv` and `.restart.json`. The script tears down only its own project (`down -v` on `layerflow-e2e`); it never runs a host-wide prune.

One scenario at a time, against a stack you started yourself (see `tools/loadtest/README.md` for the full list of knobs):

```bash
E2E_RATE_LIMIT_ENABLED=false E2E_DEMO_DAILY_MSGS_PER_USER=0 E2E_DEMO_DAILY_MSGS_GLOBAL=0 \
E2E_AGENT_WORKSPACE_CONCURRENCY=5 \
  docker compose -f infra/compose.local-e2e.yml -f infra/compose.loadtest-limits.yml up -d --build --wait
tools/loadtest/run.sh api-reads
VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream
VUS=20 ITERATIONS=200 tools/loadtest/run.sh gateway-burst
tools/loadtest/run.sh sync
SESSIONS=5 DURATION=5m tools/loadtest/run.sh coding-sessions
RUNS=10 MAX_ACTIVE=5 tools/loadtest/run.sh agents-queue
RUNS=100 tools/loadtest/run.sh queue-saturation
tools/loadtest/worker-restart.sh                # --restart for a graceful restart
USERS=20 DURATION=10m tools/loadtest/run.sh mixed
USERS=20 DURATION=2h tools/loadtest/run.sh soak
bash scripts/healthcheck.sh --e2e
docker compose -f infra/compose.local-e2e.yml -f infra/compose.loadtest-limits.yml down -v
```

On a laptop against a native stack (`pnpm dev`), to check that a script runs at all (needs a local k6):

```bash
BASE_URL=http://localhost:3000 tools/loadtest/run.sh --native --smoke mixed
```

## What the suite does not cover

- Caddy, TLS and HTTP/3: the scripts talk to Next directly. Check them with the external uptime monitor and the healthcheck TLS probe.
- Neon: the suite uses a local Postgres. A production run against Neon needs its own pass for pooler limits and network latency.
- "Zero duplicate charges": not an assertion. Compare the ledger against the run list after a run.
- "Zero OOM": not an assertion in k6. `docker stats` is sampled every 10 s into `.stats.csv`, `summarize.mjs` flags memory growth, and `scripts/healthcheck.sh` reports `OOMKilled`.
- Provider RPM/TPM, real model latency and CPU credits: need the real-provider run at the end of `tools/loadtest/README.md` (costs money, run last, small caps).

## Record when run

The summary file records p50/p95/p99, error counts, TTFT, queue wait, peak and final `docker stats` per container, and memory growth. Add by hand: disk, Redis memory and DB connections (printed by `run.sh`), recovery time after the worker restart (`.restart.json`), and any `OOMKilled` from the healthcheck.

## Results

None. Nothing has been run on the KVM 8.
