#!/usr/bin/env bash
# Restore a LayerFlow database backup made by scripts/backup.sh.
#
#   scripts/restore.sh --drill <db-....dump[.age|.gpg]>
#       Restore into a THROWAWAY Postgres container and check every table's row
#       count against the .counts file written at backup time. Touches nothing
#       else. Run it monthly; a backup is not real until a restore has worked.
#
#   scripts/restore.sh --into <database-url> --yes-overwrite <db-....dump[.age|.gpg]>
#       Restore into a real database (a new Neon branch, or the local postgres
#       after a disaster). Existing objects in that database are DROPPED first.
#       Stop the app before doing this: scripts/lf-compose.sh stop web api worker
#
# Options:
#   --identity <file>   age identity (secret key) file for .age backups
#                       (default: $BACKUP_AGE_IDENTITY or ~/.config/layerflow/backup-age.key)
#   --keep              --drill: leave the drill container running to poke at it
#
# gpg backups decrypt with whatever key is in your gpg keyring.
# Exit 0 = restored (and, for --drill, the counts match); 1 = failed.
set -euo pipefail

PG_IMAGE="${BACKUP_PG_IMAGE:-pgvector/pgvector:0.8.7-pg16}"
DRILL_NAME=lf-restore-drill
mode=""
target_url=""
confirmed=0
keep=0
identity="${BACKUP_AGE_IDENTITY:-$HOME/.config/layerflow/backup-age.key}"
file=""

while [ $# -gt 0 ]; do
  case "$1" in
    --drill) mode=drill ;;
    --into) mode=into; target_url="${2:?--into needs a database URL}"; shift ;;
    --yes-overwrite) confirmed=1 ;;
    --identity) identity="${2:?--identity needs a file}"; shift ;;
    --keep) keep=1 ;;
    -h | --help) sed -n '2,22p' "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 64 ;;
    *) file="$1" ;;
  esac
  shift
done

log() { printf '%s %s\n' "$(date -u '+%H:%M:%S')" "$*"; }
die() { log "FAILED: $*" >&2; exit 1; }

[ -n "$mode" ] || die "choose --drill or --into <url> (see --help)"
[ -n "$file" ] && [ -f "$file" ] || die "backup file not found: ${file:-<none>}"

# ── decrypt to a private temp file if needed ─────────────────────────
work="$(mktemp -d)"
# shellcheck disable=SC2329 # called by the EXIT trap
cleanup() {
  rm -rf "$work"
  if [ "$mode" = drill ] && [ "$keep" = 0 ]; then
    docker rm -f "$DRILL_NAME" > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
chmod 700 "$work"
dump="$work/db.dump"
case "$file" in
  *.age)
    command -v age > /dev/null || die "age is not installed"
    [ -r "$identity" ] || die "age identity not found: $identity (use --identity)"
    log "decrypting with age"
    age -d -i "$identity" -o "$dump" "$file" || die "age decrypt failed"
    ;;
  *.gpg)
    command -v gpg > /dev/null || die "gpg is not installed"
    log "decrypting with gpg"
    gpg --batch --yes -o "$dump" -d "$file" || die "gpg decrypt failed"
    ;;
  *) cp "$file" "$dump" ;;
esac

# The .counts file sits next to the dump: db-<ts>.counts
counts_file="$(sed -E 's/\.dump(\.age|\.gpg)?$/.counts/' <<<"$file")"

COUNT_SQL="SELECT table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' UNION ALL SELECT '__drizzle_migrations|' || count(*) FROM drizzle.__drizzle_migrations ORDER BY 1"

if [ "$mode" = into ]; then
  [ "$confirmed" = 1 ] || die "--into DROPS existing objects in the target; add --yes-overwrite to confirm"
  host="$(sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]+).*#\2#' <<<"$target_url")"
  log "restoring into $host (existing objects are dropped first)"
  net=()
  # The local compose postgres is only reachable on the stack's private network.
  if [ "$host" = postgres ]; then net=(--network layerflow_backend); fi
  export TARGET_URL="$target_url"
  docker run --rm -i "${net[@]}" -e TARGET_URL "$PG_IMAGE" \
    sh -c 'pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error --dbname="$TARGET_URL"' \
    < "$dump" || die "pg_restore failed"
  docker run --rm -i "${net[@]}" -e TARGET_URL "$PG_IMAGE" \
    sh -c 'psql -tA --dbname="$TARGET_URL" -c "select count(*) from drizzle.__drizzle_migrations"' \
    | sed 's/^/  migrations applied in target: /'
  log "restore OK. Start the app again: scripts/lf-compose.sh up -d"
  exit 0
fi

# ── drill: throwaway container ───────────────────────────────────────
log "starting throwaway postgres ($PG_IMAGE) as $DRILL_NAME"
docker rm -f "$DRILL_NAME" > /dev/null 2>&1 || true
docker run -d --name "$DRILL_NAME" -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=drill "$PG_IMAGE" > /dev/null
for _ in $(seq 1 60); do
  # pg_isready on the socket goes green during initdb's temporary server, so
  # wait for a real query over TCP instead.
  docker exec "$DRILL_NAME" psql -h 127.0.0.1 -U postgres -d drill -tAc 'select 1' > /dev/null 2>&1 && break
  sleep 1
done
docker exec "$DRILL_NAME" psql -h 127.0.0.1 -U postgres -d drill -tAc 'select 1' > /dev/null 2>&1 \
  || die "drill postgres did not start"

log "restoring $(basename "$file") ($(du -h "$dump" | cut -f1))"
docker exec -i "$DRILL_NAME" pg_restore --no-owner --no-privileges --exit-on-error -U postgres -d drill < "$dump" \
  || die "pg_restore failed"

docker exec "$DRILL_NAME" psql -U postgres -d drill -tA -c "$COUNT_SQL" > "$work/restored.counts" \
  || die "could not count rows in the restored database"
log "restored $(grep -c . "$work/restored.counts") tables"

if [ ! -f "$counts_file" ]; then
  log "no $(basename "$counts_file") next to the backup; restored counts:"
  sed 's/^/  /' "$work/restored.counts"
  exit 0
fi

# Compare with the counts taken right after the dump. pg_dump reads one
# snapshot and the count query runs a moment later, so a busy log table may
# differ slightly; a missing table or an emptied one is a real failure.
bad=0
drift=0
while IFS='|' read -r table expected; do
  [ -n "$table" ] || continue
  got="$(grep "^$table|" "$work/restored.counts" | cut -d'|' -f2 || true)"
  if [ -z "$got" ]; then
    echo "  FAIL  $table: missing after restore (expected $expected rows)"
    bad=$((bad + 1))
  elif [ "$expected" -gt 0 ] && [ "$got" -eq 0 ]; then
    echo "  FAIL  $table: 0 rows after restore (expected $expected)"
    bad=$((bad + 1))
  elif [ "$table" = __drizzle_migrations ] && [ "$got" != "$expected" ]; then
    echo "  FAIL  migrations: $got restored, $expected at backup time"
    bad=$((bad + 1))
  elif [ "$got" != "$expected" ]; then
    echo "  WARN  $table: $got rows (backup time: $expected)"
    drift=$((drift + 1))
  fi
done < "$counts_file"

total="$(grep -c . "$counts_file")"
rows="$(awk -F'|' '{ s += $2 } END { print s + 0 }' "$work/restored.counts")"
if [ "$bad" -gt 0 ]; then
  die "restore drill: $bad of $total tables wrong"
fi
log "restore drill PASSED: $total tables, $rows rows, $drift with small drift"
[ "$keep" = 1 ] && log "drill container kept: docker exec -it $DRILL_NAME psql -U postgres -d drill"
exit 0
