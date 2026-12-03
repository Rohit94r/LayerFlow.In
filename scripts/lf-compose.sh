#!/usr/bin/env bash
# `docker compose` for the production stack, with the right project name,
# project directory, compose file and image tag. Use it for everything by hand:
#
#   scripts/lf-compose.sh ps
#   scripts/lf-compose.sh logs -f --tail 100 worker
#   scripts/lf-compose.sh restart web
#   scripts/lf-compose.sh exec redis redis-cli info memory
#
# Settings come from $LF_HOME/release.env (written by deploy.sh). A variable
# already set in your shell wins over the file, which is how deploy.sh tries
# a new tag before recording it.
#
#   LF_HOME           /opt/layerflow          where .env, release.env, backups live
#   LF_IMAGE_TAG      sha-<40-char git sha>   which images run (set by deploy.sh)
#   LF_REGISTRY       ghcr.io/rohit94r        where images come from
#   COMPOSE_PROFILES  e.g. localdb,staging    optional services to run
set -euo pipefail

LF_HOME="${LF_HOME:-/opt/layerflow}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${LF_COMPOSE_FILE:-$REPO_DIR/infra/compose.kvm8.yml}"

if [ -f "$LF_HOME/release.env" ]; then
  while IFS='=' read -r key value; do
    case "$key" in
      '' | \#*) continue ;;
    esac
    # Only plain NAME=value lines; never eval the file.
    [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    if [ -z "${!key:-}" ]; then
      export "$key=$value"
    fi
  done < "$LF_HOME/release.env"
fi

exec docker compose -p layerflow --project-directory "$LF_HOME" -f "$COMPOSE_FILE" "$@"
