#!/usr/bin/env bash
# Deploy LayerFlow on the KVM 8 by git commit. Run it ON the box, as the
# deploy user, from the checkout in /opt/layerflow/repo:
#
#   scripts/deploy.sh <commit>       deploy the images CI built for that commit
#                                    (a full sha, a short sha, or e.g. origin/main)
#   scripts/deploy.sh --rollback     go back to the release before the current one
#   scripts/deploy.sh --status       show the current and previous release
#
# Options:
#   --skip-migrate   do not run migrations (--rollback always skips them)
#   --no-git         do not check out the commit; use the compose file as it is
#                    (then <commit> must be a full 40-character sha)
#   --no-pull        use images already on the box (testing)
#
# Steps. A failure before step 5 changes nothing that is running.
#   1. preflight    docker, .env, Caddyfile, disk space, no other deploy running
#   2. checkout     the commit, so compose file and images come from the same commit
#   3. pull         ghcr.io/rohit94r/layerflow-{api,web}:sha-<sha>
#   4. migrate      one-shot container from the NEW api image; failure stops here
#   5. up -d        recreate web, api, worker on the new images
#   6. health gate  scripts/healthcheck.sh passes within LF_HEALTH_TIMEOUT (180 s)
#   7. record       release.env: LF_IMAGE_TAG=<new>, LF_PREVIOUS_TAG=<old>
#   Failed health gate: start the previous images again, check health, exit 1.
#
# Migrations are forward-only. A rollback does NOT undo them, so each release
# must keep working on the schema of the next one: add columns and tables; do
# not rename or drop in the same release that stops using them.
set -euo pipefail

LF_HOME="${LF_HOME:-/opt/layerflow}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASE_FILE="$LF_HOME/release.env"
LOG_FILE="$LF_HOME/logs/deploy.log"
HEALTH_TIMEOUT="${LF_HEALTH_TIMEOUT:-180}"

log() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
die() { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
record() {
  mkdir -p "$(dirname "$LOG_FILE")"
  printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >> "$LOG_FILE"
}

compose() { "$REPO_DIR/scripts/lf-compose.sh" "$@"; }

# release.env holds plain KEY=value lines; other lines (COMPOSE_PROFILES, ...) are kept.
release_get() { [ -f "$RELEASE_FILE" ] && sed -n "s/^$1=//p" "$RELEASE_FILE" | tail -1 || true; }
release_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$LF_HOME/.release.XXXXXX")"
  { [ -f "$RELEASE_FILE" ] && grep -v "^$key=" "$RELEASE_FILE" || true; echo "$key=$value"; } > "$tmp"
  mv "$tmp" "$RELEASE_FILE"
}

# Wait until healthcheck.sh says "up" (exit 0 healthy, or 2 = up with warnings).
wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) rc
  while :; do
    rc=0
    "$REPO_DIR/scripts/healthcheck.sh" --quiet > /tmp/lf-deploy-health.txt 2>&1 || rc=$?
    if [ "$rc" -ne 1 ]; then
      cat /tmp/lf-deploy-health.txt
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      cat /tmp/lf-deploy-health.txt
      return 1
    fi
    sleep 5
  done
}

# Remove old LayerFlow images, and ONLY those. The box is shared: never
# `docker system prune` / `docker image prune` here, they would delete
# another project's unused or dangling images. We keep the current and the
# previous release (the rollback target) and the tags in use by containers
# (docker refuses to remove an image a container still uses).
prune_lf_images() {
  local keep_a="$1" keep_b="${2:-}" prefix ref tag
  prefix="${LF_REGISTRY:-ghcr.io/rohit94r}/layerflow-"
  while IFS= read -r ref; do
    case "$ref" in "${prefix}api:"* | "${prefix}web:"*) ;; *) continue ;; esac
    tag="${ref##*:}"
    case "$tag" in "$keep_a" | "$keep_b" | latest) continue ;; esac
    docker image rm "$ref" > /dev/null 2>&1 && echo "  removed old image $ref"
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}')
  return 0
}

checkout() {
  local sha="$1"
  git -C "$REPO_DIR" -c advice.detachedHead=false checkout --quiet "$sha" \
    || die "git checkout $sha failed (local changes in $REPO_DIR?). Nothing was changed."
}

deploy() {
  local target="$1" skip_migrate="$2" use_git="$3" pull="$4"
  local sha tag current

  # ── 1. preflight ─────────────────────────────────────────────────
  log "Preflight"
  command -v docker > /dev/null || die "docker is not installed"
  docker compose version > /dev/null 2>&1 || die "the docker compose plugin is not installed"
  [ -f "$LF_HOME/.env" ] || die "$LF_HOME/.env is missing (start from .env.production.example)"
  [ "$(stat -c %a "$LF_HOME/.env")" = 600 ] || die "$LF_HOME/.env must be mode 600: chmod 600 $LF_HOME/.env"
  [ -f "${LF_CADDYFILE:-/etc/layerflow/Caddyfile}" ] || die "/etc/layerflow/Caddyfile is missing (see docs/DEPLOYMENT.md)"
  local free_gb
  free_gb="$(df -P --block-size=1G / | awk 'NR==2 { print $4 }')"
  [ "${free_gb:-0}" -ge 5 ] || die "less than 5 GB free on / — clean up before deploying"
  exec 9> "$LF_HOME/.deploy.lock"
  flock -n 9 || die "another deploy is running"
  echo "  ok"

  # ── 2. resolve the commit ────────────────────────────────────────
  if [ "$use_git" = 1 ]; then
    log "Checking out $target"
    git -C "$REPO_DIR" fetch --quiet origin || die "git fetch failed"
    sha="$(git -C "$REPO_DIR" rev-parse --verify --quiet "$target^{commit}")" \
      || die "unknown commit: $target"
  else
    [[ "$target" =~ ^[0-9a-f]{40}$ ]] || die "--no-git needs a full 40-character sha"
    sha="$target"
  fi
  tag="${LF_FORCE_TAG:-sha-$sha}"
  current="$(release_get LF_IMAGE_TAG)"
  echo "  current: ${current:-<none>}"
  echo "  new:     $tag"
  local old_sha=""
  [ "$use_git" = 1 ] && old_sha="$(git -C "$REPO_DIR" rev-parse HEAD)"
  [ "$use_git" = 1 ] && checkout "$sha"

  export LF_IMAGE_TAG="$tag"

  # ── 3. pull ──────────────────────────────────────────────────────
  if [ "$pull" = 1 ]; then
    log "Pulling images"
    compose pull --quiet || {
      [ -n "$old_sha" ] && checkout "$old_sha"
      die "pull failed — has CI finished building $tag? (docker login ghcr.io?)"
    }
  fi

  # ── 4. migrate ───────────────────────────────────────────────────
  if [ "$skip_migrate" = 0 ]; then
    log "Migrating"
    compose run --rm migrate || {
      [ -n "$old_sha" ] && checkout "$old_sha"
      record "FAILED migrate $tag (running release unchanged: ${current:-none})"
      die "migration failed — the running release is unchanged"
    }
  fi

  # ── 5. start ─────────────────────────────────────────────────────
  log "Starting $tag"
  compose up -d --remove-orphans

  # ── 6. health gate ───────────────────────────────────────────────
  log "Health gate (up to ${HEALTH_TIMEOUT}s)"
  if wait_healthy; then
    # ── 7. record ──────────────────────────────────────────────────
    if [ "$current" != "$tag" ]; then
      [ -n "$current" ] && release_set LF_PREVIOUS_TAG "$current"
      release_set LF_IMAGE_TAG "$tag"
    fi
    record "OK $tag (previous: ${current:-none})"
    prune_lf_images "$tag" "$current"
    log "Deployed $tag"
    return 0
  fi

  # ── failed: roll back ──────────────────────────────────────────────
  echo
  echo "Recent logs:"
  for svc in web api worker; do
    echo "── $svc"
    compose logs --tail 20 "$svc" 2>&1 | tail -20 || true
  done

  if [ -z "$current" ] || [ "$current" = "$tag" ]; then
    record "FAILED $tag (no previous release to roll back to)"
    die "$tag is unhealthy and there is no previous release to roll back to"
  fi

  log "Rolling back to $current"
  [ -n "$old_sha" ] && checkout "$old_sha"
  export LF_IMAGE_TAG="$current"
  compose up -d --remove-orphans
  if wait_healthy; then
    record "FAILED $tag; rolled back to $current (healthy)"
    die "$tag failed its health gate; rolled back to $current, which is healthy"
  fi
  record "FAILED $tag; rollback to $current is ALSO unhealthy"
  die "$tag failed, and the rollback to $current is unhealthy too — investigate now"
}

main() {
  local target="" skip_migrate=0 use_git=1 pull=1 action=deploy
  while [ $# -gt 0 ]; do
    case "$1" in
      --rollback) action=rollback ;;
      --status) action=status ;;
      --skip-migrate) skip_migrate=1 ;;
      --no-git) use_git=0 ;;
      --no-pull) pull=0 ;;
      -h | --help) sed -n '2,30p' "$0"; return 0 ;;
      -*) die "unknown option: $1" ;;
      *) target="$1" ;;
    esac
    shift
  done

  case "$action" in
    status)
      echo "current:  $(release_get LF_IMAGE_TAG)"
      echo "previous: $(release_get LF_PREVIOUS_TAG)"
      [ -f "$LOG_FILE" ] && { echo; tail -5 "$LOG_FILE"; }
      ;;
    rollback)
      local prev
      prev="$(release_get LF_PREVIOUS_TAG)"
      [ -n "$prev" ] || die "no previous release recorded in $RELEASE_FILE"
      [[ "$prev" =~ ^sha-([0-9a-f]{40})$ ]] || die "previous tag $prev is not sha-<40 hex>; deploy it explicitly"
      deploy "${BASH_REMATCH[1]}" 1 "$use_git" "$pull"
      ;;
    deploy)
      [ -n "$target" ] || die "usage: scripts/deploy.sh <commit> | --rollback | --status"
      deploy "$target" "$skip_migrate" "$use_git" "$pull"
      ;;
  esac
}

# Everything runs inside main(), and the exit is on the same line: the checkout
# in step 2 can rewrite this very file, and bash reads scripts as it goes.
main "$@"; exit $?
