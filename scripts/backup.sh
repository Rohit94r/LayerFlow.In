#!/usr/bin/env bash
# Back up the LayerFlow database (Neon or the local postgres container), the
# uploads volume, and — only when encryption is configured — the box's config.
#
#   scripts/backup.sh              production (reads /opt/layerflow/.env)
#   scripts/backup.sh --e2e        the local E2E stack (for trying it out)
#
# Nightly cron for the deploy user (bootstrap-vps.sh prints this line):
#   15 3 * * * /opt/layerflow/repo/scripts/backup.sh >> /opt/layerflow/logs/backup.log 2>&1
#
# Settings, from the environment or /opt/layerflow/.env:
#   DATABASE_URL              what to dump (the app's own setting)
#   BACKUP_DIR                default /opt/layerflow/backups
#   BACKUP_RETENTION_DAYS     local copies to keep, default 7
#   BACKUP_AGE_RECIPIENT      age public key (age1...): encrypt every file with age
#   BACKUP_GPG_RECIPIENT      gpg key id/email: encrypt with gpg (when age is not set)
#   BACKUP_RCLONE_REMOTE      e.g. "r2:layerflow-backups": copy files off the box with
#                             rclone (S3, R2, B2, ... — configure with `rclone config`)
#   BACKUP_PG_IMAGE           pg client image, default pgvector/pgvector:0.8.7-pg16
#                             (use a 17.x image if your Neon project runs Postgres 17)
#
# Files (UTC timestamp):
#   db-<ts>.dump[.age|.gpg]        pg_dump custom format, no owners/grants
#   db-<ts>.counts                 exact row count per table, for the restore drill
#   uploads-<ts>.tar.gz[.age|.gpg] the uploads volume
#   config-<ts>.tar.gz.(age|gpg)   .env, release.env, Caddyfile (never unencrypted)
#
# Off-box copies are refused unless encrypted (override: BACKUP_ALLOW_PLAINTEXT_UPLOAD=1).
# Exit 0 on success, 1 on any failure (cron mails / healthcheck.sh notices).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LF_HOME="${LF_HOME:-/opt/layerflow}"
MODE=prod
[ "${1:-}" = "--e2e" ] && MODE=e2e

# Read KEY from the environment, else from $LF_HOME/.env (never `source` it).
setting() {
  local key="$1" default="${2:-}" value="${!1:-}"
  if [ -z "$value" ] && [ -r "$LF_HOME/.env" ]; then
    value="$(sed -n "s/^$key=//p" "$LF_HOME/.env" | tail -1)"
    value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
  fi
  printf '%s' "${value:-$default}"
}

if [ "$MODE" = e2e ]; then
  BACKUP_DIR="${BACKUP_DIR:-${TMPDIR:-/tmp}/layerflow-e2e-backups}"
else
  BACKUP_DIR="$(setting BACKUP_DIR "$LF_HOME/backups")"
fi
RETENTION_DAYS="$(setting BACKUP_RETENTION_DAYS 7)"
AGE_RECIPIENT="$(setting BACKUP_AGE_RECIPIENT)"
GPG_RECIPIENT="$(setting BACKUP_GPG_RECIPIENT)"
RCLONE_REMOTE="$(setting BACKUP_RCLONE_REMOTE)"
PG_IMAGE="$(setting BACKUP_PG_IMAGE pgvector/pgvector:0.8.7-pg16)"
TS="$(date -u +%Y%m%dT%H%M%SZ)"

log() { printf '%s %s\n' "$(date -u '+%H:%M:%S')" "$*"; }
die() { log "FAILED: $*" >&2; exit 1; }

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
umask 077

# ── how to reach Postgres ────────────────────────────────────────────
# PG=( command prefix ) runs a pg client tool; PG_CONN are its connection args.
# The password never appears on a command line: in "url" mode it is passed
# to the container through the environment.
if [ "$MODE" = e2e ]; then
  PG=(docker compose -f "$REPO_DIR/infra/compose.local-e2e.yml" exec -T postgres)
  PG_CONN=(--username=layerflow --dbname=layerflow)
  source_desc="e2e postgres container"
else
  DATABASE_URL="$(setting DATABASE_URL)"
  [ -n "$DATABASE_URL" ] || die "DATABASE_URL is not set (env or $LF_HOME/.env)"
  db_host="$(sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]+).*#\2#' <<<"$DATABASE_URL")"
  if [ "$db_host" = postgres ] && [ "$(docker inspect -f '{{.State.Running}}' lf-postgres 2>/dev/null)" = true ]; then
    PG=(docker exec -i lf-postgres)
    PG_CONN=(--username=layerflow --dbname=layerflow)
    source_desc="local postgres container (lf-postgres)"
  else
    export DATABASE_URL
    # Single quotes on purpose: $DATABASE_URL expands inside the container.
    # shellcheck disable=SC2016
    PG=(docker run --rm -i -e DATABASE_URL "$PG_IMAGE" sh -c 'exec "$0" "$@" --dbname="$DATABASE_URL"')
    PG_CONN=()
    source_desc="$db_host"
  fi
fi

# Exact row counts of every public table, plus applied migrations. One query.
COUNT_SQL="SELECT table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' UNION ALL SELECT '__drizzle_migrations|' || count(*) FROM drizzle.__drizzle_migrations ORDER BY 1"

encrypt() { # encrypt FILE in place (FILE -> FILE.age|.gpg); prints the new name
  local f="$1"
  if [ -n "$AGE_RECIPIENT" ]; then
    command -v age > /dev/null || die "BACKUP_AGE_RECIPIENT is set but age is not installed"
    age -r "$AGE_RECIPIENT" -o "$f.age" "$f" && rm -f "$f" && echo "$f.age"
  elif [ -n "$GPG_RECIPIENT" ]; then
    command -v gpg > /dev/null || die "BACKUP_GPG_RECIPIENT is set but gpg is not installed"
    gpg --batch --yes --trust-model always -r "$GPG_RECIPIENT" -o "$f.gpg" -e "$f" && rm -f "$f" && echo "$f.gpg"
  else
    echo "$f"
  fi
}
encrypted() { [ -n "$AGE_RECIPIENT" ] || [ -n "$GPG_RECIPIENT" ]; }

files=()

# ── 1. database ──────────────────────────────────────────────────────
log "dumping database from $source_desc"
dump="$BACKUP_DIR/db-$TS.dump"
"${PG[@]}" pg_dump "${PG_CONN[@]}" --format=custom --compress=6 --no-owner --no-privileges > "$dump" \
  || { rm -f "$dump"; die "pg_dump failed"; }
[ -s "$dump" ] || die "pg_dump produced an empty file"
"${PG[@]}" psql "${PG_CONN[@]}" -tA -c "$COUNT_SQL" > "$BACKUP_DIR/db-$TS.counts" \
  || die "row count query failed"
log "  $(du -h "$dump" | cut -f1), $(grep -c . "$BACKUP_DIR/db-$TS.counts") tables counted"
files+=("$(encrypt "$dump")" "$BACKUP_DIR/db-$TS.counts")

# ── 2. uploads volume (production: local-disk uploads; skipped if R2 is used) ──
if [ "$MODE" = prod ] && docker volume inspect layerflow_uploads > /dev/null 2>&1; then
  log "archiving the uploads volume"
  up="$BACKUP_DIR/uploads-$TS.tar.gz"
  docker run --rm -v layerflow_uploads:/data:ro "$PG_IMAGE" tar czf - -C /data . > "$up" \
    || die "uploads archive failed"
  files+=("$(encrypt "$up")")
fi

# ── 3. config: secrets, so only ever stored encrypted ────────────────
if [ "$MODE" = prod ] && encrypted; then
  log "archiving config (.env, release.env, Caddyfile) — encrypted"
  cfg="$BACKUP_DIR/config-$TS.tar.gz"
  paths=("${LF_HOME#/}/.env")
  [ -f "$LF_HOME/release.env" ] && paths+=("${LF_HOME#/}/release.env")
  [ -f /etc/layerflow/Caddyfile ] && paths+=(etc/layerflow/Caddyfile)
  tar czf "$cfg" -C / "${paths[@]}" || die "config archive failed"
  files+=("$(encrypt "$cfg")")
elif [ "$MODE" = prod ]; then
  log "config NOT backed up: set BACKUP_AGE_RECIPIENT (or BACKUP_GPG_RECIPIENT) to include .env"
fi

# ── 4. off the box ───────────────────────────────────────────────────
if [ -n "$RCLONE_REMOTE" ]; then
  if ! encrypted && [ "${BACKUP_ALLOW_PLAINTEXT_UPLOAD:-0}" != 1 ]; then
    die "refusing to upload unencrypted backups to $RCLONE_REMOTE (set BACKUP_AGE_RECIPIENT)"
  fi
  command -v rclone > /dev/null || die "BACKUP_RCLONE_REMOTE is set but rclone is not installed"
  log "copying ${#files[@]} files to $RCLONE_REMOTE"
  for f in "${files[@]}"; do
    rclone copy --no-traverse "$f" "$RCLONE_REMOTE/$(hostname)/" || die "rclone copy of $(basename "$f") failed"
  done
fi

# ── 5. retention (local only; set a lifecycle rule on the bucket for off-box) ──
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'db-*' -o -name 'uploads-*' -o -name 'config-*' \) \
  -mtime +"$RETENTION_DAYS" -print -delete | sed 's/^/  pruned /'

log "backup OK:"
for f in "${files[@]}"; do log "  $f"; done
