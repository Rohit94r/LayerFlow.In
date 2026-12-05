#!/usr/bin/env bash
# The whole LayerFlow stack on a Mac/Linux box WITHOUT Docker: real Postgres +
# pgvector, real Redis, the real API, worker and Next.js production build, and
# tools/mock-llm as the only stand-in (for the AI model). Everything lives in one
# scratch dir on non-default ports. Nothing real is called and no key from
# apps/api/.env is ever read (every process gets an explicit env and a dotenv
# path that does not exist).
#
#   bash tools/e2e/native-stack.sh build     # api (tsup), web (next build), lf (go build)
#   bash tools/e2e/native-stack.sh up        # postgres, redis, mock-llm, mail sink, api, worker, web
#   bash tools/e2e/native-stack.sh restart-worker | kill-worker | start-worker
#   bash tools/e2e/native-stack.sh down      # stop everything and delete the scratch dir
#
# Needs: Homebrew postgresql@17 + pgvector, redis-server, node 22+, pnpm, go, openssl.
# Override the layout with LF_E2E_DIR (scratch dir) and the LF_E2E_PORT_* variables.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
D="${LF_E2E_DIR:-/tmp/lf-e2e-native}"
PGBIN="${LF_E2E_PGBIN:-/opt/homebrew/opt/postgresql@17/bin}"
P_PG="${LF_E2E_PORT_PG:-55440}"
P_REDIS="${LF_E2E_PORT_REDIS:-6394}"
P_WEB="${LF_E2E_PORT_WEB:-3310}"
P_API="${LF_E2E_PORT_API:-8797}"
P_WORKER="${LF_E2E_PORT_WORKER:-9097}"
P_MOCK="${LF_E2E_PORT_MOCK:-4310}"
P_MOCK_TLS="${LF_E2E_PORT_MOCK_TLS:-4343}"
P_SMTP="${LF_E2E_PORT_SMTP:-2525}"
P_MAIL="${LF_E2E_PORT_MAIL:-8325}"
P_SITE="${LF_E2E_PORT_SITE:-4399}"

mkdir -p "$D/logs" "$D/pids"

# One explicit env for every app process. Test-only values; nothing here is a secret.
app_env() {
  cat <<EOF
NODE_ENV=${1:-development}
DOTENV_CONFIG_PATH=$D/no-such-env-file
DATABASE_URL=postgres://lf@127.0.0.1:$P_PG/layerflow
REDIS_URL=redis://127.0.0.1:$P_REDIS
BETTER_AUTH_SECRET=e2e-only-auth-secret-do-not-use-anywhere-else
PROVIDER_KEYS_KEK=e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0
BETTER_AUTH_URL=http://localhost:$P_WEB
WEB_URL=http://localhost:$P_WEB
API_URL=http://localhost:$P_WEB
CORS_ORIGINS=http://localhost:$P_WEB
API_INTERNAL_URL=http://127.0.0.1:$P_API
NEXT_PUBLIC_API_URL=http://localhost:$P_WEB
LOG_LEVEL=info
ADMIN_EMAILS=admin@e2e.local
REQUIRE_EMAIL_VERIFICATION=true
SMTP_URL=smtp://127.0.0.1:$P_SMTP
FROM_EMAIL=LayerFlow E2E <noreply@e2e.local>
REMOTE_TERMINAL_ENABLED=false
AGENTS_PAUSED=false
NODE_EXTRA_CA_CERTS=$D/certs/ca.crt
RATE_LIMIT_ENABLED=${E2E_RATE_LIMIT_ENABLED:-true}
DEMO_DAILY_MSGS_PER_USER=${E2E_DEMO_DAILY_MSGS_PER_USER:-200}
DEMO_DAILY_MSGS_GLOBAL=${E2E_DEMO_DAILY_MSGS_GLOBAL:-5000}
DODO_PAYMENTS_WEBHOOK_KEY=whsec_$(cat "$D/dodo-secret" 2>/dev/null || echo missing)
DODO_PRODUCT_PRO=pdt_e2e_pro
DODO_PRODUCT_MAX=pdt_e2e_max
WORKER_CONCURRENCY=4
WORKER_HEALTH_PORT=$P_WORKER
AGENT_RUN_STALE_MINUTES=${E2E_AGENT_RUN_STALE_MINUTES:-1}
NEXT_TELEMETRY_DISABLED=1
EOF
  # The two test-only knobs are refused by the app when NODE_ENV=production, so
  # only the development-mode api/worker get them. The web runs the production
  # build; "Dodo unreachable" and the local site monitor therefore go through
  # the standalone api / worker.
  # Only processes that also get the unreachable base URL get an API key; the
  # production-mode web has none, so billing there is a clean 503
  # billing_not_configured and never reaches Dodo's real servers.
  if [ "${1:-development}" != production ]; then
    echo "DODO_PAYMENTS_API_KEY=dodo-test-key-not-real"
    echo "DODO_PAYMENTS_BASE_URL=http://127.0.0.1:9"
    echo "E2E_SSRF_ALLOW_HOSTS=127.0.0.1:$P_SITE"
  fi
}

run_with_env() { # name, nodeenv, cwd, command...
  local name="$1" nodeenv="$2" cwd="$3"; shift 3
  local vars=()
  while IFS= read -r line; do [ -n "$line" ] && vars+=("$line"); done < <(app_env "$nodeenv")
  # exec: the pid file holds the real process, and no wrapper shell keeps the
  # caller's stdout/stderr open (a caller reading our output would hang).
  ( cd "$cwd" && exec env -i HOME="$D/home" PATH="$PATH" "${vars[@]}" "$@" ) >>"$D/logs/$name.log" 2>&1 </dev/null &
  echo $! >"$D/pids/$name.pid"
}

wait_http() { # url, seconds
  local code
  for _ in $(seq 1 "$2"); do
    code="$(curl -s -o /dev/null --max-time 3 -w '%{http_code}' "$1" 2>/dev/null || true)"
    [ -n "$code" ] && [ "$code" != "000" ] && return 0 # any HTTP answer (a 401 is "up")
    sleep 1
  done
  echo "timeout waiting for $1" >&2; return 1
}

descendants() { # every child, grandchild... of a pid (npx -> next -> next-server)
  local c
  for c in $(pgrep -P "$1" 2>/dev/null); do echo "$c"; descendants "$c"; done
}

stop_pid() {
  local f="$D/pids/$1.pid"
  [ -f "$f" ] || return 0
  local pid kids; pid="$(cat "$f")"
  kids="$(descendants "$pid")"
  # shellcheck disable=SC2086
  kill $kids "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$f"
}

cmd_build() {
  ( cd "$ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm --filter @layerflow/api build >/dev/null )
  ( cd "$ROOT/apps/web" && env -i HOME="$HOME" PATH="$PATH" NEXT_PUBLIC_API_URL="http://localhost:$P_WEB" NEXT_TELEMETRY_DISABLED=1 \
      DOTENV_CONFIG_PATH="$D/no-such-env-file" npx next build )
  ( cd "$ROOT/terminal" && go build -o "$ROOT/terminal/bin/lf" ./cmd/lf )
  echo "built: api dist, web .next, terminal/bin/lf"
}

cmd_up() {
  mkdir -p "$D/home"
  [ -f "$D/dodo-secret" ] || openssl rand -base64 24 | tr -d '\n' >"$D/dodo-secret"
  # Postgres
  if [ ! -d "$D/pg" ]; then "$PGBIN/initdb" -D "$D/pg" -U lf --auth=trust -E UTF8 >/dev/null; fi
  "$PGBIN/pg_ctl" -D "$D/pg" -o "-p $P_PG -k $D -c listen_addresses=127.0.0.1" -l "$D/logs/pg.log" -w start >/dev/null
  grep -q 1 <<<"$("$PGBIN/psql" -h 127.0.0.1 -p "$P_PG" -U lf postgres -tc "select 1 from pg_database where datname='layerflow'")" \
    || "$PGBIN/createdb" -h 127.0.0.1 -p "$P_PG" -U lf layerflow
  "$PGBIN/psql" -h 127.0.0.1 -p "$P_PG" -U lf layerflow -qc "create extension if not exists vector"
  # Redis: no persistence
  nohup redis-server --port "$P_REDIS" --save "" --appendonly no --bind 127.0.0.1 --dir "$D" >"$D/logs/redis.log" 2>&1 </dev/null &
  echo $! >"$D/pids/redis.pid"
  # mock-llm (http + https with a throwaway CA the app processes trust)
  mkdir -p "$D/certs"
  run_mock
  # mail sink with Mailpit's HTTP API shape
  SMTP_PORT=$P_SMTP HTTP_PORT=$P_MAIL nohup node "$ROOT/tools/e2e/mini-mail.mjs" >"$D/logs/mail.log" 2>&1 </dev/null &
  echo $! >"$D/pids/mail.pid"
  wait_http "http://127.0.0.1:$P_MOCK/health" 30
  wait_http "http://127.0.0.1:$P_MAIL/api/v1/messages" 15
  # migrations
  cp "$ROOT/infra/docker/api-migrate.mjs" "$ROOT/apps/api/migrate.mjs"
  ( cd "$ROOT/apps/api" && DATABASE_URL="postgres://lf@127.0.0.1:$P_PG/layerflow" node migrate.mjs ) | tail -2
  rm -f "$ROOT/apps/api/migrate.mjs"
  # app processes. Web runs the PRODUCTION build; api/worker run with
  # NODE_ENV=development so the test-only SSRF knob can reach the local site.
  run_with_env api development "$ROOT/apps/api" env PORT=$P_API node dist/index.js
  start_worker
  start_web
  wait_http "http://127.0.0.1:$P_API/health" 60 || wait_http "http://127.0.0.1:$P_API/" 30
  wait_http "http://localhost:$P_WEB/api/budgets/current" 90 || true
  echo "stack up: web http://localhost:$P_WEB  api :$P_API  mock :$P_MOCK (tls $P_MOCK_TLS)  mail :$P_MAIL  state $D"
}

run_mock() {
  ( cd "$ROOT/tools/mock-llm" && exec env -i HOME="$D/home" PATH="$PATH" PORT=$P_MOCK MOCK_TLS_PORT=$P_MOCK_TLS MOCK_CERT_DIR="$D/certs" \
      MOCK_API_KEY=sk-mock-e2e MOCK_MODELS=mock-chat,mock-coder,kimi-k2 node server.mjs ) >"$D/logs/mock.log" 2>&1 </dev/null &
  echo $! >"$D/pids/mock.pid"
}

start_web() {
  run_with_env web production "$ROOT/apps/web" npx next start -p "$P_WEB" -H 127.0.0.1
}

start_worker() {
  run_with_env worker development "$ROOT/apps/api" node dist/worker.js
}

cmd_down() {
  for n in web worker api mail mock redis; do stop_pid "$n"; done
  [ -d "$D/pg" ] && "$PGBIN/pg_ctl" -D "$D/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -f "$ROOT/apps/api/migrate.mjs"
  rm -rf "$D"
  echo "stack down, $D removed"
}

case "${1:-}" in
  build) cmd_build ;;
  up) cmd_up ;;
  down) cmd_down ;;
  kill-worker) kill -9 "$(cat "$D/pids/worker.pid")" 2>/dev/null || true; rm -f "$D/pids/worker.pid" ;;
  start-worker) start_worker ;;
  restart-web) stop_pid web; start_web ;;
  restart-mock) stop_pid mock; run_mock ;;
  restart-worker) stop_pid worker; start_worker ;;
  env) app_env "${2:-development}" ;;
  *) echo "usage: $0 build|up|down|restart-worker|kill-worker|start-worker|env" >&2; exit 2 ;;
esac
