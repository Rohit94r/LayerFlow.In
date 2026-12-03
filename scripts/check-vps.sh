#!/usr/bin/env bash
# LEGACY: old shared-box deploy only. The KVM 8 uses infra/compose.kvm8.yml
# and scripts/deploy.sh (docs/DEPLOYMENT.md). Delete once the move is done.

# Is LayerFlow actually up?
#
# Checks the things a `docker ps` cannot. A container can be "Up" for a week
# while the process inside it serves 500s — that is exactly what happened to
# the worker, whose healthcheck probes a port it never listens on.
#
#   ./scripts/check-vps.sh            check from here, over the public URLs
#   ./scripts/check-vps.sh --local    check the containers from inside the box
set -uo pipefail

HOST="${LF_VPS_HOST:-lf-vps}"
LOCAL=0
[ "${1:-}" = "--local" ] && LOCAL=1

pass=0
fail=0

ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; pass=$((pass+1)); }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; fail=$((fail+1)); }

if [ "$LOCAL" = "1" ]; then
  echo
  echo "Checking containers on $HOST"
  # ── inside the box, over loopback: what the proxy actually reaches ──
  ssh "$HOST" "curl -fsS --max-time 10 http://127.0.0.1:3100/health" 2>/dev/null \
    | grep -q '"status":"ok"' \
    && ok "api responds on :3100" || bad "api not responding on :3100"

  ssh "$HOST" "curl -fsS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:3200/" 2>/dev/null \
    | grep -qE '^[23][0-9][0-9]$' \
    && ok "web responds on :3200" || bad "web not responding on :3200"

  # ── containers running ──
  for c in lf-api lf-worker lf-web lf-redis; do
    state="$(ssh "$HOST" "docker inspect -f '{{.State.Status}}' $c" 2>/dev/null || echo missing)"
    [ "$state" = "running" ] && ok "$c running" || bad "$c is $state"
  done

  # ── the worker check that matters ──
  # It has no healthcheck, so this is the only real signal that the BullMQ
  # consumer is alive.
  if ssh "$HOST" "docker logs --tail 200 lf-worker 2>&1" | grep -qiE "error|fatal|ECONNREFUSED"; then
    bad "worker logged errors — run: ssh $HOST 'docker logs --tail 50 lf-worker'"
  else
    ok "worker logging cleanly"
  fi

  # ── redis ──
  ssh "$HOST" "docker exec lf-redis redis-cli ping" 2>/dev/null | grep -q PONG \
    && ok "redis responding" || bad "redis not responding"
else
  echo
  echo "Checking public endpoints"
  curl -fsS --max-time 15 https://api.layerflow.dev/health 2>/dev/null | grep -q '"status":"ok"' \
    && ok "api.layerflow.dev/health" || bad "api.layerflow.dev/health unreachable"

  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://layerflow.dev 2>/dev/null)"
  case "$code" in
    2*|3*) ok "layerflow.dev ($code)" ;;
    *)     bad "layerflow.dev returned $code" ;;
  esac

  # TLS is the thing that silently expires and nobody notices until it does.
  curl -fsS --max-time 15 -o /dev/null https://layerflow.dev 2>/dev/null \
    && ok "TLS valid" || bad "TLS problem on layerflow.dev"
fi

echo
if [ "$fail" -eq 0 ]; then
  printf '\033[32mAll %d checks passed.\033[0m\n\n' "$pass"
else
  printf '\033[31m%d of %d checks failed.\033[0m\n\n' "$fail" "$((pass+fail))"
  exit 1
fi