#!/usr/bin/env bash
# LEGACY: old shared-box deploy only. The KVM 8 uses infra/compose.kvm8.yml
# and scripts/deploy.sh (docs/DEPLOYMENT.md). Delete once the move is done.

# Deploy LayerFlow to the VPS.
#
# This is the MANUAL path, and currently the only one. docker.yml builds the
# images and pushes them to GHCR on every push to main, but nothing deploys
# them automatically — you run this after CI goes green.
#
# This script builds locally and ships over SSH rather than pulling from GHCR.
# Both produce the same result; this one does not need registry credentials.
# If you deploy often enough to want a registry-backed deploy instead, see
# infra/README.md.
#
#   ./scripts/deploy-vps.sh              # build + ship + restart
#   ./scripts/deploy-vps.sh --migrate    # run migrations first
#   ./scripts/deploy-vps.sh --web-only   # restart just the frontend
#
# Requires: pnpm, docker, and an SSH key that can reach the box.
set -euo pipefail

HOST="${LF_VPS_HOST:-lf-vps}"
REMOTE_DIR="${LF_VPS_DIR:-/home/rohit/apps/layerflow}"
REGISTRY="${LF_REGISTRY:-layerflow}"
DO_MIGRATE=0
ONLY="all"

for arg in "$@"; do
  case "$arg" in
    --migrate)   DO_MIGRATE=1 ;;
    --web-only)  ONLY="web" ;;
    --api-only)  ONLY="api" ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

log() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
die() { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# ── preflight ───────────────────────────────────────────────────────
# Cheap checks that turn a confusing failure ten minutes from now into an
# obvious one right now.

log "Preflight"
command -v pnpm  >/dev/null || die "pnpm not installed"
command -v docker >/dev/null || die "docker not installed"
git diff --quiet || die "uncommitted changes — commit or stash first, the build is from HEAD"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" true 2>/dev/null \
  || die "cannot SSH to $HOST without a password (set up your key first)"

echo "  ✓ pnpm, docker, git, ssh"

# ── build ───────────────────────────────────────────────────────────

if [ "$ONLY" = "all" ] || [ "$ONLY" = "api" ]; then
  log "Building API + worker image"
  docker build -f apps/api/Dockerfile -t "$REGISTRY/api:latest" .
fi

if [ "$ONLY" = "all" ] || [ "$ONLY" = "web" ]; then
  log "Building web image"
  docker build -f apps/web/Dockerfile -t "$REGISTRY/web:latest" .
fi

# ── ship ────────────────────────────────────────────────────────────
# The images are saved and streamed rather than pulled from GHCR, so this path
# needs no registry credentials. docker.yml already publishes both images, so
# if you would rather pull than stream, that is a small change.

if [ "$ONLY" = "all" ] || [ "$ONLY" = "api" ]; then
  log "Shipping API image"
  docker save "$REGISTRY/api:latest" | gzip -1 \
    | ssh "$HOST" "gunzip | docker load"
fi

if [ "$ONLY" = "all" ] || [ "$ONLY" = "web" ]; then
  log "Shipping web image"
  docker save "$REGISTRY/web:latest" | gzip -1 \
    | ssh "$HOST" "gunzip | docker load"
fi

# ── migrate ─────────────────────────────────────────────────────────
#
# Deliberately a separate, explicit step. A migration that runs inside a
# deploy can take the site down at the worst moment and leaves no clean point
# to roll back to.

if [ "$DO_MIGRATE" = "1" ]; then
  log "Running migrations"
  ssh "$HOST" "cd '$REMOTE_DIR' && pnpm --filter @layerflow/api db:migrate"
fi

# ── restart ─────────────────────────────────────────────────────────

log "Restarting services on $HOST"
ssh "$HOST" "cd '$REMOTE_DIR' && cp -n infra/compose.vps.yml docker-compose.vps.yml 2>/dev/null; \
  docker compose -f docker-compose.vps.yml up -d --remove-orphans"

# ── verify ──────────────────────────────────────────────────────────
#
# Never report success without checking. A deploy script that prints "done"
# and leaves a crashed container is worse than no deploy script.

log "Verifying"
sleep 4
if ssh "$HOST" "curl -fsS --max-time 10 http://127.0.0.1:3100/health" | grep -q '"status":"ok"'; then
  echo "  ✓ api healthy"
else
  echo "  ✗ api NOT healthy — recent logs:"
  ssh "$HOST" "docker logs --tail 30 lf-api" || true
  die "api failed to come up"
fi

if [ "$ONLY" = "all" ] || [ "$ONLY" = "web" ]; then
  if ssh "$HOST" "curl -fsS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:3200/" | grep -qE '2[0-9][0-9]|3[0-9][0-9]'; then
    echo "  ✓ web responding"
  else
    echo "  ✗ web NOT responding — recent logs:"
    ssh "$HOST" "docker logs --tail 30 lf-web" || true
    die "web failed to come up"
  fi
fi

# The worker has its healthcheck disabled (it probes a port it never opens),
# so "Up" proves nothing. Check it is actually consuming.
echo "  → worker logs:"
ssh "$HOST" "docker logs --tail 5 lf-worker" || true

log "Deployed to $HOST"