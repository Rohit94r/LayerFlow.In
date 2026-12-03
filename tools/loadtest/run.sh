#!/usr/bin/env bash
# Run one k6 scenario against the local E2E stack and record container stats.
#
#   tools/loadtest/run.sh chat-stream            # VUS=20 DURATION=2m by default
#   VUS=20 DURATION=10m tools/loadtest/run.sh chat-stream
#   VUS=20 DURATION=2h  tools/loadtest/run.sh chat-stream   # soak (§8.4 #5)
#
# Results land in tools/loadtest/results/<scenario>-<time>.{txt,json,stats.csv}.
# k6 runs in Docker (grafana/k6) on the stack's network, so nothing is
# installed on the host. Start the stack with the limits lifted first; see README.
set -euo pipefail

scenario="${1:?usage: run.sh <chat-stream|api-reads|sync|gateway-burst> [extra k6 args]}"
shift
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$here/$scenario.js" ] || { echo "no such scenario: $scenario" >&2; exit 2; }

K6_IMAGE="${K6_IMAGE:-grafana/k6:2.4.0}"
NETWORK="${NETWORK:-layerflow-e2e_default}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$here/results"
mkdir -p "$out"
base="$out/$scenario-$stamp"

# Docker Desktop on Windows wants a Windows path for bind mounts.
mount_dir="$here"
if command -v cygpath >/dev/null 2>&1; then mount_dir="$(cygpath -w "$here")"; fi

# Sample `docker stats` every 10 s while k6 runs (CPU, memory per container).
echo "time,container,cpu,mem" > "$base.stats.csv"
(
  while true; do
    docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' |
      grep '^layerflow-e2e' | sed "s/^/$(date -u +%H:%M:%S),/" >> "$base.stats.csv" || true
    sleep 10
  done
) &
stats_pid=$!
trap 'kill "$stats_pid" 2>/dev/null || true' EXIT

MSYS_NO_PATHCONV=1 docker run --rm --network "$NETWORK" \
  -v "$mount_dir:/scripts" \
  -e BASE_URL="${BASE_URL:-http://web:3000}" \
  -e MAILPIT_URL="${MAILPIT_URL:-http://mailpit:8025}" \
  -e VUS="${VUS:-20}" -e USERS="${USERS:-}" -e DURATION="${DURATION:-2m}" \
  -e TOKENS="${TOKENS:-200}" -e ITERATIONS="${ITERATIONS:-200}" -e STREAM="${STREAM:-}" \
  -e BATCH="${BATCH:-20}" -e MODEL="${MODEL:-kimi-k2}" \
  "$K6_IMAGE" run --summary-export "/scripts/results/$(basename "$base").json" \
  "/scripts/$scenario.js" "$@" 2>&1 | tee "$base.txt"
rc=${PIPESTATUS[0]}

echo
echo "Summary: $base.txt"
echo "Stats:   $base.stats.csv"
echo "Redis:   $(docker exec layerflow-e2e-redis-1 redis-cli info memory | grep '^used_memory_human' | tr -d '\r')"
echo "DB conns: $(docker exec layerflow-e2e-postgres-1 psql -U layerflow -d layerflow -Atc 'select count(*) from pg_stat_activity' 2>/dev/null || echo '?')"
exit "$rc"
