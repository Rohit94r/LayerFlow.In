#!/usr/bin/env bash
# Worker restart mid-run: kill or restart the worker container while
# worker-restart.js has agent runs in flight, then let k6 assert recovery from
# the API's own state (every run reaches a terminal state, the queue drains,
# the worker's /health comes back). PRODUCT-V1 §8 #9.
#
#   tools/loadtest/worker-restart.sh              # SIGKILL: a crash (default)
#   tools/loadtest/worker-restart.sh --restart    # docker restart: SIGTERM, graceful drain
#
# Targets the E2E / load-test stack (project layerflow-e2e), NEVER production:
# it refuses to touch a container named lf-worker.
#
# Env:
#   WORKER_CONTAINER   container to hit (default: the `worker` of project layerflow-e2e)
#   E2E_PROJECT        compose project name (default layerflow-e2e)
#   DOWN_SECONDS       how long a killed worker stays down (default 8)
#   plus everything run.sh and worker-restart.js read (RUNS, HOLD_MS, MIN_RUNNING, ...)
#
# Writes tools/loadtest/results/worker-restart-<ts>.json (k6, with thresholds)
# and worker-restart-<ts>.restart.json (when the container was killed and
# started). Exit code is k6's: 0 = recovered, non-zero = a threshold failed.
set -euo pipefail

mode='kill'
case "${1:-}" in
  --restart) mode=restart ;;
  --kill | "") ;;
  -h | --help) sed -n '2,22p' "$0"; exit 0 ;;
  *) echo "unknown option: $1" >&2; exit 64 ;;
esac

here="$(cd "$(dirname "$0")" && pwd)"
project="${E2E_PROJECT:-layerflow-e2e}"
worker="${WORKER_CONTAINER:-$(docker compose -p "$project" ps -q worker 2> /dev/null | head -1)}"
[ -n "$worker" ] || { echo "no worker container found for project $project (is the E2E stack up?)" >&2; exit 2; }
name="$(docker inspect -f '{{.Name}}' "$worker" | sed 's#^/##')"
case "$name" in
  lf-*) echo "refusing to restart $name: this test is for the load-test stack, not production" >&2; exit 2 ;;
esac

stamp="${RESULT_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
log="$here/results/worker-restart-$stamp.txt"
mkdir -p "$here/results"
export RESULT_STAMP="$stamp"
export WORKER_HEALTH_URL="${WORKER_HEALTH_URL:-http://worker:9091/health}"

echo "target: $name ($mode); k6 log: $log"
"$here/run.sh" worker-restart &
k6_pid=$!

# Wait for the cue from the script: runs are in flight.
deadline=$((SECONDS + ${CUE_TIMEOUT:-900}))
until grep -q 'LF_PHASE running' "$log" 2> /dev/null; do
  if ! kill -0 "$k6_pid" 2> /dev/null; then
    wait "$k6_pid" || true
    echo "k6 ended before any run started: nothing was restarted" >&2
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    kill "$k6_pid" 2> /dev/null || true
    echo "no run reached 'running' within ${CUE_TIMEOUT:-900}s: is the worker consuming?" >&2
    exit 1
  fi
  sleep 1
done

t_action="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ "$mode" = kill ]; then
  echo "$(date -u +%H:%M:%S) docker kill $name (SIGKILL)"
  docker kill "$name" > /dev/null
  sleep "${DOWN_SECONDS:-8}"
  t_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "$(date -u +%H:%M:%S) docker start $name"
  # The restart policy may have started it already.
  docker start "$name" > /dev/null 2>&1 || true
else
  echo "$(date -u +%H:%M:%S) docker restart $name (SIGTERM, up to 60 s grace)"
  docker restart "$name" > /dev/null
  t_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi

# Wait for the worker's own healthcheck.
for _ in $(seq 1 120); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$name" 2> /dev/null)" = healthy ] && break
  sleep 1
done
t_healthy="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
health="$(docker inspect -f '{{.State.Health.Status}}' "$name" 2> /dev/null || echo unknown)"
echo "$(date -u +%H:%M:%S) worker health: $health"

rc=0
wait "$k6_pid" || rc=$?

printf '{"container":"%s","mode":"%s","actionAt":"%s","startedAt":"%s","healthyAt":"%s","healthAfter":"%s","k6ExitCode":%s}\n' \
  "$name" "$mode" "$t_action" "$t_start" "$t_healthy" "$health" "$rc" > "$here/results/worker-restart-$stamp.restart.json"

echo
grep -E 'LF_(EVENT|RESULT)' "$log" | sed 's/.*msg="\(.*\)" source=console/  \1/' || true
if [ "$health" != healthy ]; then
  echo "FAIL: the worker container did not become healthy again" >&2
  exit 1
fi
exit "$rc"
