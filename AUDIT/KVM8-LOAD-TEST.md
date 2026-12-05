# KVM 8 load and soak tests

Status: **NOT RUN on the VPS.** No capacity figure is certified. Checklist #32 (20-user mixed workload) and #33 (2-hour soak) are NEEDS-VPS.
Scenario scripts: `tools/loadtest/` (k6, run in Docker). The only recorded run is a 5-VU, 30-second laptop run against mock-llm on 2026-12-03, in `tools/loadtest/README.md`. It is not evidence about the KVM 8.

## PRODUCT-V1 §8 scenarios vs what exists

| # | Scenario (§8) | Script | Status |
|---|---|---|---|
| 1 | 20 authenticated browsing users | `tools/loadtest/api-reads.js` | Exists, NOT RUN on VPS |
| 2 | 20 concurrent chat SSE streams | `chat-stream.js` | Exists, NOT RUN on VPS |
| 3 | 20 gateway burst requests | `gateway-burst.js` | Exists, NOT RUN on VPS |
| 4 | 5 simultaneous local coding sessions | none (closest: `sync.js` plus the gateway) | MISSING |
| 5 | 10 scheduled jobs queued, max 5 active | none | MISSING |
| 6 | Mixed workload (all of the above together) | none | MISSING |
| 7 | Queue saturation | none | MISSING |
| 8 | 2-hour soak | `chat-stream.js` with `DURATION=2h` (no mixed soak) | Command exists, NOT RUN |
| 9 | Worker restart under load | none (`acceptance.mjs` restarts the worker once, no load) | MISSING |
| extra | CLI sync | `sync.js` | Exists, NOT RUN on VPS |

The README says scenarios for scheduled agents, queue saturation and worker restart need agent runs through the real worker; mock-llm already supports tool-call markers, so the scripts are still to be written.

## Thresholds

`tools/loadtest/README.md` has per-scenario pass/fail thresholds (for example JSON reads p95 under 500 ms, `http_req_failed` under 1%). They were written by the engineering side and are not yet agreed with the team; PRODUCT-V1 §8 asks for SLOs set before runs. Not covered by any threshold: p99, zero cross-tenant leaks, zero duplicate charges, zero OOM, CPU credits, Redis memory, DB pool.

## Commands (run on the staging box, mock provider added in /admin, rate limits lifted as the README says)

```bash
E2E_RATE_LIMIT_ENABLED=false E2E_DEMO_DAILY_MSGS_PER_USER=0 E2E_DEMO_DAILY_MSGS_GLOBAL=0 \
  docker compose -f infra/compose.local-e2e.yml up -d --build --wait
tools/loadtest/run.sh api-reads                           # VUS=20 DURATION=2m
VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream
VUS=20 ITERATIONS=20 tools/loadtest/run.sh gateway-burst
tools/loadtest/run.sh sync
VUS=20 DURATION=2h tools/loadtest/run.sh chat-stream      # soak: watch RSS in tools/loadtest/results/*.stats.csv
bash scripts/healthcheck.sh                               # Redis memory, DB connections, queue depth
```

Note: the E2E compose file is not the production KVM 8 stack (`infra/compose.kvm8.yml`). For a true capacity number, run the scenarios against the KVM 8 stack with a mock provider configured in /admin.

## Record when run

p50/p95/p99 latency, error rate, time to first token, `docker stats` per container, memory/OOM, disk, Redis memory, DB connections, queue wait, recovery time after worker restart. Real-provider run (costs money): see the end of `tools/loadtest/README.md`.

## Results

None.
