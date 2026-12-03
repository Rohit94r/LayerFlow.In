#!/usr/bin/env bash
# Is LayerFlow healthy? Checks what `docker ps` cannot: each service answers
# its own health endpoint from inside its container, Redis has memory left,
# Postgres answers, the disk is not filling up and last night's backup exists.
#
#   scripts/healthcheck.sh                  production stack (via lf-compose.sh)
#   scripts/healthcheck.sh --e2e            the local stack (infra/compose.local-e2e.yml)
#   scripts/healthcheck.sh --quiet          print only problems
#   scripts/healthcheck.sh --alert          on a problem, POST to ALERT_WEBHOOK_URL
#   scripts/healthcheck.sh --public https://layerflow.dev   also check from outside + TLS expiry
#
# Exit code (for cron and uptime monitors):
#   0  healthy
#   1  something is down            (FAIL lines)
#   2  degraded: up, but act soon   (WARN lines only)
#
# Cron, every 5 minutes (deploy user):
#   */5 * * * * /opt/layerflow/repo/scripts/healthcheck.sh --quiet --alert >> /opt/layerflow/logs/health.log 2>&1
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LF_HOME="${LF_HOME:-/opt/layerflow}"
MODE=prod
QUIET=0
ALERT=0
PUBLIC_URL="${LF_PUBLIC_URL:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --e2e) MODE=e2e ;;
    --quiet) QUIET=1 ;;
    --alert) ALERT=1 ;;
    --public) PUBLIC_URL="${2:?--public needs a URL}"; shift ;;
    -h | --help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
  shift
done

if [ "$MODE" = e2e ]; then
  COMPOSE=(docker compose -f "$REPO_DIR/infra/compose.local-e2e.yml")
else
  COMPOSE=("$REPO_DIR/scripts/lf-compose.sh")
fi

fails=0
warns=0
problems=()
ok()   { [ "$QUIET" = 1 ] || printf '  ok    %s\n' "$*"; }
warn() { printf '  WARN  %s\n' "$*"; warns=$((warns + 1)); problems+=("WARN $*"); }
fail() { printf '  FAIL  %s\n' "$*"; fails=$((fails + 1)); problems+=("FAIL $*"); }

# GET a URL from inside a service container (no ports are published).
# Prints "<status> <body>"; returns 0 for a 2xx answer.
http_in() {
  local service="$1" url="$2"
  "${COMPOSE[@]}" exec -T "$service" node -e '
    const ac = new AbortController(); setTimeout(() => ac.abort(), 10000);
    fetch(process.argv[1], { signal: ac.signal })
      .then(async (r) => { console.log(r.status, (await r.text()).slice(0, 300)); process.exit(r.ok ? 0 : 1); })
      .catch((e) => { console.log("000", e.message); process.exit(1); });
  ' "$url" 2>&1
}

running_services="$("${COMPOSE[@]}" ps --status running --services 2>/dev/null || true)"
is_running() { grep -qx "$1" <<<"$running_services"; }

[ "$QUIET" = 1 ] || echo "LayerFlow health ($MODE) — $(date -u '+%Y-%m-%d %H:%M:%SZ')"

# ── containers: anything restarting or unhealthy ────────────────────
while read -r svc state health; do
  [ -n "$svc" ] || continue
  case "$state/$health" in
    running/unhealthy) fail "$svc container is unhealthy (docker logs for details)" ;;
    restarting/*) fail "$svc container is restart-looping" ;;
    exited/* | dead/*) [ "$svc" = migrate ] || fail "$svc container is $state" ;;
  esac
done < <("${COMPOSE[@]}" ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null)

# ── web (pages + the in-process API) ───────────────────────────────
if is_running web; then
  if out="$(http_in web http://127.0.0.1:3000/api/lf-health)"; then
    ok "web /api/lf-health"
  else
    fail "web /api/lf-health: $out"
  fi
else
  fail "web is not running"
fi

# ── api (direct host; its /health/ready checks Postgres + Redis) ────
if is_running api; then
  if out="$(http_in api http://127.0.0.1:8787/health/ready)"; then
    ok "api /health/ready (db + redis)"
  else
    fail "api /health/ready: $out"
  fi
else
  fail "api is not running"
fi

# ── worker (BullMQ consumer; /health on 9091) ──────────────────────
if is_running worker; then
  if out="$(http_in worker http://127.0.0.1:9091/health)"; then
    depth="$(grep -o '"queueDepth":-\?[0-9]*' <<<"$out" | cut -d: -f2)"
    if [ -n "$depth" ] && [ "$depth" -gt 50 ]; then
      warn "worker queue depth is $depth (waiting + active > 50)"
    else
      ok "worker /health (queue depth ${depth:-?})"
    fi
  else
    fail "worker /health: $out"
  fi
else
  fail "worker is not running"
fi

# ── redis: alive, and how full (noeviction: full = writes fail) ─────
if is_running redis; then
  if [ "$("${COMPOSE[@]}" exec -T redis redis-cli ping 2>/dev/null | tr -d '\r')" = PONG ]; then
    mem="$("${COMPOSE[@]}" exec -T redis redis-cli info memory 2>/dev/null | tr -d '\r')"
    used="$(sed -n 's/^used_memory:\([0-9]*\)$/\1/p' <<<"$mem")"
    max="$(sed -n 's/^maxmemory:\([0-9]*\)$/\1/p' <<<"$mem")"
    if [ -n "$used" ] && [ -n "$max" ] && [ "$max" -gt 0 ]; then
      pct=$((used * 100 / max))
      if [ "$pct" -ge 90 ]; then
        fail "redis memory at ${pct}% of maxmemory — writes fail at 100%"
      elif [ "$pct" -ge 70 ]; then
        warn "redis memory at ${pct}% of maxmemory"
      else
        ok "redis ping, memory ${pct}% of maxmemory"
      fi
    else
      ok "redis ping"
    fi
  else
    fail "redis does not answer PING"
  fi
else
  fail "redis is not running"
fi

# ── postgres: local container if present, else Neon via api above ──
if is_running postgres; then
  if [ "$("${COMPOSE[@]}" exec -T postgres psql -U layerflow -d layerflow -tAc 'select 1' 2>/dev/null | tr -d '\r')" = 1 ]; then
    ok "postgres (local) answers"
  else
    fail "postgres (local) does not answer"
  fi
else
  [ "$QUIET" = 1 ] || echo "  --    postgres: no local container (Neon); covered by api /health/ready"
fi

# ── host checks: production only ───────────────────────────────────
if [ "$MODE" = prod ]; then
  if is_running caddy; then ok "caddy running"; else fail "caddy is not running — the site is down"; fi

  disk_pct="$(df -P / | awk 'NR==2 { gsub("%", "", $5); print $5 }')"
  if [ "${disk_pct:-0}" -ge 90 ]; then
    fail "disk / at ${disk_pct}%"
  elif [ "${disk_pct:-0}" -ge 75 ]; then
    warn "disk / at ${disk_pct}%"
  else
    ok "disk / at ${disk_pct}%"
  fi

  newest="$(find "$LF_HOME/backups" -maxdepth 1 -name 'db-*.dump*' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1)"
  latest="${newest#* }"
  if [ -z "$newest" ]; then
    warn "no database backup in $LF_HOME/backups (run scripts/backup.sh)"
  else
    age_h=$(( ($(date +%s) - ${newest%%.*}) / 3600 ))
    if [ "$age_h" -gt 26 ]; then
      warn "newest backup is ${age_h}h old: $(basename "$latest")"
    else
      ok "newest backup ${age_h}h old"
    fi
  fi
fi

# ── from the outside: DNS, TLS, Caddy, web together ────────────────
if [ -n "$PUBLIC_URL" ]; then
  if curl -fsS --max-time 15 -o /dev/null "$PUBLIC_URL/api/lf-health"; then
    ok "public $PUBLIC_URL/api/lf-health"
  else
    fail "public $PUBLIC_URL/api/lf-health unreachable"
  fi
  host="$(sed -E 's#^https?://([^/:]+).*#\1#' <<<"$PUBLIC_URL")"
  expiry="$(echo | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
  if [ -n "$expiry" ]; then
    days=$(( ($(date -d "$expiry" +%s) - $(date +%s)) / 86400 ))
    if [ "$days" -lt 14 ]; then warn "TLS certificate for $host expires in $days days"; else ok "TLS certificate valid for $days days"; fi
  else
    warn "could not read the TLS certificate for $host"
  fi
fi

# ── result ─────────────────────────────────────────────────────────
status=0
[ "$warns" -gt 0 ] && status=2
[ "$fails" -gt 0 ] && status=1

if [ "$ALERT" = 1 ] && [ "$status" -ne 0 ]; then
  url="${ALERT_WEBHOOK_URL:-}"
  if [ -z "$url" ] && [ -r "$LF_HOME/.env" ]; then
    url="$(sed -n 's/^ALERT_WEBHOOK_URL=//p' "$LF_HOME/.env" | tail -1 | tr -d '"'"'"'')"
  fi
  if [ -n "$url" ]; then
    msg="LayerFlow $(hostname): $(printf '%s; ' "${problems[@]}")"
    # Keep the JSON valid without jq: drop backslashes, turn " into '.
    msg="${msg//\\/}"
    msg="${msg//\"/\'}"
    # {"text"} for Slack, {"content"} for Discord; ntfy shows the raw body.
    payload="$(printf '{"text":"%s","content":"%s"}' "$msg" "$msg")"
    curl -fsS --max-time 10 -H 'Content-Type: application/json' -d "$payload" "$url" >/dev/null \
      || echo "  (alert webhook failed)"
  fi
fi

if [ "$QUIET" = 0 ] || [ "$status" -ne 0 ]; then
  case "$status" in
    0) echo "healthy" ;;
    1) echo "DOWN: $fails failing, $warns warning" ;;
    2) echo "DEGRADED: $warns warning" ;;
  esac
fi
exit "$status"
