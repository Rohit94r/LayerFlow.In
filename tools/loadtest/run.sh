#!/usr/bin/env bash
# Run one k6 scenario and record container stats.
#
#   tools/loadtest/run.sh chat-stream                 # in Docker (grafana/k6) on the E2E stack's network
#   tools/loadtest/run.sh --native api-reads          # the k6 binary on this machine, against BASE_URL
#   tools/loadtest/run.sh --smoke mixed               # tiny numbers: does it run at all?
#   VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream
#
# Scenarios: api-reads chat-stream gateway-burst sync coding-sessions
#            agents-queue queue-saturation worker-restart mixed soak
# (worker-restart is driven by worker-restart.sh, which kills the worker; this
# script only runs the k6 half.)
#
# Results land in tools/loadtest/results/<scenario>-<timestamp>.json (p50/p95/p99,
# errors, TTFT, queue wait, thresholds), plus <scenario>-<timestamp>.txt (k6's
# own output) and .stats.csv (docker stats every 10 s; Docker mode only).
#
# Docker mode (default): k6 runs from the grafana/k6 image on the stack's Docker
# network, so nothing is installed on the host. BASE_URL defaults to
# http://web:3000 and NETWORK to layerflow-e2e_default.
#
# Native mode (--native): runs `k6` from your PATH (brew install k6) against
# BASE_URL (default http://localhost:3000) - a stack started with `pnpm dev`, or
# the E2E stack's published port. MAILPIT_URL defaults to http://localhost:8025.
# If you have no k6 but do have Docker, keep Docker mode and set
# BASE_URL=http://host.docker.internal:3000 NETWORK=bridge instead.
#
# Whatever you start must be a mock-LLM stack with the per-user limits lifted:
# see tools/loadtest/README.md.
#
# Knobs (env): VUS DURATION USERS TOKENS ITERATIONS STREAM BATCH MODEL ORIGIN
#   SESSIONS STEPS ROUNDS            coding-sessions
#   RUNS MAX_ACTIVE HOLD_MS          agents-queue
#   SAT_USERS AGENTS_PER_USER QUEUED_MIN PROBE_DURATION   queue-saturation
#   BROWSE_VUS CHAT_VUS GATEWAY_VUS SYNC_VUS AGENT_VUS RUNS_PER_ITER   mixed, soak
#   MIN_RUNNING RECOVERY_MS WORKER_HEALTH_URL               worker-restart
set -euo pipefail

native=0
smoke=0
while [ $# -gt 0 ]; do
  case "$1" in
    --native) native=1; shift ;;
    --smoke) smoke=1; shift ;;
    -h | --help) sed -n '2,38p' "$0"; exit 0 ;;
    *) break ;;
  esac
done

scenario="${1:?usage: run.sh [--native] [--smoke] <scenario> [extra k6 args]  (see --help)}"
shift
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$here/$scenario.js" ] || { echo "no such scenario: $scenario" >&2; exit 2; }

if [ "$smoke" = 1 ]; then
  # Small enough to finish in about a minute on a laptop; explicit env still wins.
  export VUS="${VUS:-2}" DURATION="${DURATION:-15s}" ITERATIONS="${ITERATIONS:-10}" TOKENS="${TOKENS:-20}"
  export SESSIONS="${SESSIONS:-2}" ROUNDS="${ROUNDS:-1}" RUNS="${RUNS:-4}" HOLD_MS="${HOLD_MS:-1000}"
  export SAT_USERS="${SAT_USERS:-2}" QUEUED_MIN="${QUEUED_MIN:-2}" PROBE_DURATION="${PROBE_DURATION:-30s}"
  export USERS="${USERS:-4}" BROWSE_VUS="${BROWSE_VUS:-2}" CHAT_VUS="${CHAT_VUS:-3}" GATEWAY_VUS="${GATEWAY_VUS:-1}"
  export SYNC_VUS="${SYNC_VUS:-1}" AGENT_VUS="${AGENT_VUS:-1}" RUNS_PER_ITER="${RUNS_PER_ITER:-2}"
fi

stamp="${RESULT_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
out="$here/results"
mkdir -p "$out"
base="$out/$scenario-$stamp"

# Environment variables handed to k6 when they are set.
knobs=(VUS USERS DURATION TOKENS ITERATIONS STREAM BATCH MODEL ORIGIN SESSIONS STEPS ROUNDS RUNS MAX_ACTIVE HOLD_MS
  TIMEOUT_MS SAT_USERS AGENTS_PER_USER QUEUED_MIN PROBE_DURATION BROWSE_VUS CHAT_VUS GATEWAY_VUS SYNC_VUS AGENT_VUS
  RUNS_PER_ITER MIN_RUNNING RECOVERY_MS QUEUE_WAIT_RESTART_MS WORKER_CONCURRENCY WORKER_HEALTH_URL AGENTS)

if [ "$native" = 1 ]; then
  command -v k6 > /dev/null || { echo "k6 is not installed (brew install k6), or drop --native to use Docker" >&2; exit 2; }
  export RESULTS_DIR="$out" RESULT_STAMP="$stamp"
  export BASE_URL="${BASE_URL:-http://localhost:3000}" MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
  set +e
  k6 run "$here/$scenario.js" "$@" 2>&1 | tee "$base.txt"
  rc="${PIPESTATUS[0]}"
  set -e
  echo
  echo "Result: $base.json"
  exit "$rc"
fi

K6_IMAGE="${K6_IMAGE:-grafana/k6:2.4.0}"
NETWORK="${NETWORK:-layerflow-e2e_default}"
STATS_FILTER="${STATS_FILTER:-^layerflow-e2e}"

# Docker Desktop on Windows wants a Windows path for bind mounts.
mount_dir="$here"
if command -v cygpath > /dev/null 2>&1; then mount_dir="$(cygpath -w "$here")"; fi

# Sample `docker stats` every 10 s while k6 runs (CPU, memory per container).
echo "time,container,cpu,mem,mem_pct" > "$base.stats.csv"
(
  while true; do
    docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}}' |
      grep "$STATS_FILTER" | sed "s/^/$(date -u +%H:%M:%S),/" >> "$base.stats.csv" || true
    sleep 10
  done
) &
stats_pid=$!
# shellcheck disable=SC2064
trap "kill $stats_pid 2>/dev/null || true" EXIT

env_args=()
for k in "${knobs[@]}"; do
  [ -n "${!k:-}" ] && env_args+=(-e "$k=${!k}")
done

set +e
# --user: the k6 image runs as an unprivileged uid that could not write the
# results into the bind-mounted folder you own.
user_args=()
if command -v id > /dev/null 2>&1; then user_args=(--user "$(id -u):$(id -g)"); fi
MSYS_NO_PATHCONV=1 docker run --rm ${user_args[@]+"${user_args[@]}"} --network "$NETWORK" \
  -v "$mount_dir:/scripts" \
  -e BASE_URL="${BASE_URL:-http://web:3000}" \
  -e MAILPIT_URL="${MAILPIT_URL:-http://mailpit:8025}" \
  -e RESULTS_DIR=/scripts/results -e RESULT_STAMP="$stamp" \
  ${env_args[@]+"${env_args[@]}"} \
  "$K6_IMAGE" run "/scripts/$scenario.js" "$@" 2>&1 | tee "$base.txt"
rc="${PIPESTATUS[0]}"
set -e

echo
echo "Result: $base.json"
echo "Stats:  $base.stats.csv"
echo "Redis:    $(docker exec "${REDIS_CONTAINER:-layerflow-e2e-redis-1}" redis-cli info memory 2> /dev/null | grep '^used_memory_human' | tr -d '\r' || echo '?')"
echo "DB conns: $(docker exec "${PG_CONTAINER:-layerflow-e2e-postgres-1}" psql -U layerflow -d layerflow -Atc 'select count(*) from pg_stat_activity' 2> /dev/null || echo '?')"
exit "$rc"
