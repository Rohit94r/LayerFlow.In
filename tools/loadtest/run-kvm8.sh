#!/usr/bin/env bash
# The whole load-test suite, on the Hostinger KVM 8, in order, producing ONE
# summary markdown. Everything runs against a mock LLM: no provider is billed.
#
#   tools/loadtest/run-kvm8.sh --yes                 # the full suite (about 3 hours, 2 h of it the soak)
#   tools/loadtest/run-kvm8.sh --yes --no-soak       # about 50 minutes
#   tools/loadtest/run-kvm8.sh --yes --only coding-sessions,agents-queue
#   tools/loadtest/run-kvm8.sh --dry-run             # print the plan, touch nothing
#
# Options:
#   --yes            required: you have read the "shared box" notes below
#   --no-soak        skip the 2-hour soak
#   --only a,b,c     run just these scenarios (names below)
#   --no-build       use the images already built (skip `compose --build`)
#   --keep-stack     leave the load-test stack running afterwards
#   --dry-run        show what would run
#
# Scenarios, in order: api-reads chat-stream gateway-burst sync coding-sessions
#   agents-queue queue-saturation worker-restart mixed soak
#
# SHARED BOX. The KVM 8 also runs other projects, so this script:
#   - starts a SEPARATE compose project, layerflow-e2e (containers layerflow-e2e-*,
#     volumes layerflow-e2e_*), whose limits mirror production's
#     (infra/compose.loadtest-limits.yml): at most ~4.5 vCPU / ~10.5 GB while it
#     runs. It does not touch production's lf-* containers or volumes.
#   - publishes its ports on 127.0.0.1 only (LF_E2E_BIND), on 13000/18025/14010/15432/16379
#     (LF_E2E_*_PORT to change), so nothing clashes with a neighbour.
#   - refuses to start if production (lf-web) is running, because production and
#     the test together would exceed the LayerFlow budget and the numbers would
#     not mean anything. Set LF_LOADTEST_ALLOW_WITH_PROD=1 to override.
#   - refuses to start with less than LF_LOADTEST_MIN_FREE_GB (14) of available RAM.
#   - builds images with COMPOSE_PARALLEL_LIMIT=1 under nice/ionice, and records
#     the host's load average and the number of other containers in the report so
#     a neighbour's noise is visible.
#   - installs nothing: k6 runs from grafana/k6, the report from node:22-alpine
#     (or `node` if the host has it). It never runs `docker system prune`; it
#     removes only its own project with `compose down -v`.
#
# Output: tools/loadtest/results/kvm8-<timestamp>-summary.md, plus per scenario
# <scenario>-<timestamp>.{json,txt,stats.csv}.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
results="$here/results"
ALL=(api-reads chat-stream gateway-burst sync coding-sessions agents-queue queue-saturation worker-restart mixed soak)

yes=0
soak=1
dry=0
build=1
keep=0
only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) yes=1 ;;
    --no-soak) soak=0 ;;
    --no-build) build=0 ;;
    --keep-stack) keep=1 ;;
    --dry-run) dry=1 ;;
    --only) only="${2:?--only needs a comma-separated list}"; shift ;;
    -h | --help) sed -n '2,44p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
  shift
done

plan=()
for s in "${ALL[@]}"; do
  [ "$s" = soak ] && [ "$soak" = 0 ] && continue
  if [ -n "$only" ] && ! grep -qw -- "$s" <<< "${only//,/ }"; then continue; fi
  plan+=("$s")
done
[ "${#plan[@]}" -gt 0 ] || { echo "nothing to run" >&2; exit 64; }

log() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

echo "Plan: ${plan[*]}"
if [ "$dry" = 1 ]; then exit 0; fi
[ "$yes" = 1 ] || die "pass --yes (read the SHARED BOX notes at the top of this script first)"

command -v docker > /dev/null || die "docker is not installed"
docker compose version > /dev/null 2>&1 || die "the docker compose plugin is missing"

# ── preflight: be a good neighbour ───────────────────────────────────
running_names="$(docker ps --format '{{.Names}}')"
if grep -qx lf-web <<< "$running_names" && [ "${LF_LOADTEST_ALLOW_WITH_PROD:-0}" != 1 ]; then
  die "production (lf-web) is running. Stop it first (scripts/lf-compose.sh stop web api worker) in a maintenance window, or set LF_LOADTEST_ALLOW_WITH_PROD=1 knowing the numbers will not be clean."
fi
min_free_gb="${LF_LOADTEST_MIN_FREE_GB:-14}"
if [ -r /proc/meminfo ]; then
  avail_gb=$(($(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo) / 1048576))
  [ "$avail_gb" -ge "$min_free_gb" ] || die "only ${avail_gb} GB of RAM available (need $min_free_gb): the neighbours are using it. Try later, or lower LF_LOADTEST_MIN_FREE_GB if you know better."
fi
free_disk_gb="$(df -P --block-size=1G "$repo" | awk 'NR==2 { print $4 }')"
[ "${free_disk_gb:-0}" -ge 10 ] || die "less than 10 GB free on the disk: image builds and the soak logs need room"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$results"
manifest="$results/kvm8-$stamp.manifest"
: > "$manifest"
summary="$results/kvm8-$stamp-summary.md"

export LF_E2E_BIND=127.0.0.1 LF_E2E_WEB_PORT="${LF_E2E_WEB_PORT:-13000}" LF_E2E_MAILPIT_PORT="${LF_E2E_MAILPIT_PORT:-18025}"
export LF_E2E_MOCK_PORT="${LF_E2E_MOCK_PORT:-14010}" LF_E2E_PG_PORT="${LF_E2E_PG_PORT:-15432}" LF_E2E_REDIS_PORT="${LF_E2E_REDIS_PORT:-16379}"
# Per-user limits lifted (otherwise the caps are what you measure); the
# per-workspace agent concurrency raised to the 5 the §8 scenario asks about.
export E2E_RATE_LIMIT_ENABLED=false E2E_DEMO_DAILY_MSGS_PER_USER=0 E2E_DEMO_DAILY_MSGS_GLOBAL=0
export E2E_AGENT_WORKSPACE_CONCURRENCY="${E2E_AGENT_WORKSPACE_CONCURRENCY:-5}"
export COMPOSE_PARALLEL_LIMIT=1

compose=(docker compose -f "$repo/infra/compose.local-e2e.yml" -f "$repo/infra/compose.loadtest-limits.yml")
niced=()
command -v nice > /dev/null && niced+=(nice -n 19)
command -v ionice > /dev/null && niced+=(ionice -c3)

cleanup() {
  if [ "$keep" = 1 ]; then
    echo "Stack left running (project layerflow-e2e). Remove it with:"
    echo "  docker compose -f infra/compose.local-e2e.yml -f infra/compose.loadtest-limits.yml down -v"
  else
    log "Tearing down the load-test stack (project layerflow-e2e only)"
    "${compose[@]}" down -v > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# ── the stack ────────────────────────────────────────────────────────
log "Starting the load-test stack (limits mirror production)"
"${compose[@]}" down -v > /dev/null 2>&1 || true
if [ "$build" = 1 ]; then
  "${niced[@]}" "${compose[@]}" build
fi
"${compose[@]}" up -d --no-build --wait --wait-timeout 600
bash "$repo/scripts/healthcheck.sh" --e2e | tee "$results/kvm8-$stamp-health-before.txt"

# ── run ──────────────────────────────────────────────────────────────
load1() { awk '{ print $1 }' /proc/loadavg 2> /dev/null || echo "?"; }

run_one() {
  local s="$1" rc=0 start
  log "$s  (host load $(load1))"
  start="$(date -u +%Y%m%dT%H%M%SZ)"
  export RESULT_STAMP="$start"
  case "$s" in
    api-reads) VUS=20 DURATION=2m "$here/run.sh" api-reads || rc=$? ;;
    chat-stream) VUS=20 DURATION=5m TOKENS=200 "$here/run.sh" chat-stream || rc=$? ;;
    gateway-burst) VUS=20 ITERATIONS=200 "$here/run.sh" gateway-burst || rc=$? ;;
    sync) VUS=20 DURATION=2m "$here/run.sh" sync || rc=$? ;;
    coding-sessions) SESSIONS=5 DURATION=5m "$here/run.sh" coding-sessions || rc=$? ;;
    agents-queue) RUNS=10 MAX_ACTIVE=5 HOLD_MS=8000 "$here/run.sh" agents-queue || rc=$? ;;
    queue-saturation) RUNS=100 HOLD_MS=3000 "$here/run.sh" queue-saturation || rc=$? ;;
    worker-restart) "$here/worker-restart.sh" --kill || rc=$? ;;
    mixed) USERS=20 DURATION=10m "$here/run.sh" mixed || rc=$? ;;
    soak) USERS=20 DURATION=2h "$here/run.sh" soak || rc=$? ;;
  esac
  printf '%s\t%s\t%s\t%s\n' "$s" "$rc" "$start" "$(load1)" >> "$manifest"
  bash "$repo/scripts/healthcheck.sh" --e2e > "$results/kvm8-$stamp-health-after-$s.txt" 2>&1 || true
  sleep 20 # let queues and connection pools settle before the next scenario
  return 0
}

for s in "${plan[@]}"; do run_one "$s"; done

# ── report ───────────────────────────────────────────────────────────
log "Report"
{
  echo "host: $(hostname), $(nproc) vCPU, $(awk '/^MemTotal:/ { printf "%d GB", $2 / 1048576 }' /proc/meminfo 2> /dev/null)"
  echo "other containers running on the host (not ours): $(grep -vc '^layerflow-e2e' <<< "$(docker ps --format '{{.Names}}')" || true)"
  echo "load average (1/5/15 min) at the end: $(cut -d' ' -f1-3 /proc/loadavg 2> /dev/null || echo '?')"
  echo "git: $(git -C "$repo" rev-parse --short HEAD 2> /dev/null || echo '?')"
} > "$results/kvm8-$stamp-host.txt"

if command -v node > /dev/null; then
  node "$here/summarize.mjs" "$manifest" "$summary" || true # exits 1 when a scenario failed; checked below
else
  docker run --rm -v "$here:/lt" -w /lt node:22-alpine node summarize.mjs "results/$(basename "$manifest")" "results/$(basename "$summary")" || true
fi
echo
echo "Summary: $summary"
if grep -q "^| .* | FAIL " "$summary"; then
  echo "At least one scenario FAILED." >&2
  exit 1
fi
