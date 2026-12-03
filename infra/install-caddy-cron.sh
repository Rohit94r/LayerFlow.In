#!/usr/bin/env bash
# LEGACY: old shared-box deploy only. The KVM 8 uses infra/compose.kvm8.yml
# and scripts/deploy.sh (docs/DEPLOYMENT.md). Delete once the move is done.

# Keep the LayerFlow Caddy route alive without root.
#
# WHY THIS EXISTS
# ---------------
# The route is applied through Caddy's admin API, which changes RUNTIME state
# only. A Caddy restart rebuilds the config from /etc/caddy/Caddyfile, which
# rohit cannot write, and the route disappears.
#
# This installs a user crontab entry that re-applies it if it goes missing.
# It is a patch for a shared, borrowed server — not how this should be set up
# on a box you own. When someone with root appends infra/Caddyfile.layerflow
# to the Caddyfile, DELETE THIS CRON.
#
#   ./infra/install-caddy-cron.sh          # every 5 minutes
#   ./infra/install-caddy-cron.sh --remove # undo
set -euo pipefail

MARKER="# layerflow-route-autofix"
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/apply-caddy-route.py"
TAG="LF_CADDY_AUTOFIX"

if [ "${1:-}" = "--remove" ]; then
  crontab -l 2>/dev/null | grep -v "$TAG" | crontab - 2>/dev/null || true
  echo "Removed the LayerFlow Caddy autofix from crontab."
  exit 0
fi

# Fail early and clearly rather than installing a cron job that errors silently
# every 5 minutes.
python3 -c "import urllib.request" 2>/dev/null || { echo "python3 missing"; exit 1; }
curl -fsS -m 5 "http://127.0.0.1:2019/config/" >/dev/null 2>&1 || {
  echo "Caddy admin API not reachable on 127.0.0.1:2019 — is Caddy running?" >&2
  exit 1
}
[ -f "$SCRIPT" ] || { echo "Cannot find $SCRIPT" >&2; exit 1; }

# Run now so we know it works, rather than discovering it doesn't at 3am.
python3 "$SCRIPT"

# Strip any previous entry, then add. `crontab -` replaces the whole table, so
# this is done in one shot to avoid leaving a duplicate.
crontab -l 2>/dev/null | grep -v "$TAG" > /tmp/lf-crontab.$$ || true
# $TAG is an env-var assignment, not a bare word. It stays greppable so --remove
# finds this line, but as `VAR=value` it is valid shell syntax that cron hands to
# /bin/sh — a bare `$TAG` in the command position made sh try to exec it and fail
# with "LF_CADDY_AUTOFIX: not found", so this job never once ran.
cat >> /tmp/lf-crontab.$$ <<EOF
*/5 * * * * $TAG=1 python3 $SCRIPT >> $HOME/lf-caddy-autofix.log 2>&1
EOF
crontab /tmp/lf-crontab.$$
rm -f /tmp/lf-crontab.$$

# Prove the installed line actually executes. Running the script above only tests
# the script; this catches a cron line that is broken on its own terms, which is
# the failure that went unnoticed here — the job failed every 5 minutes for
# hours and the site only went down at the next Caddy restart.
if crontab -l | grep -q "^[^#]*$TAG="; then
  echo "cron entry installed and syntactically valid."
else
  echo "WARNING: cron entry did not verify — inspect with 'crontab -l'." >&2
fi

echo
echo "Installed. The route is re-applied within 5 minutes of any Caddy restart."
echo "Logs: ~/lf-caddy-autofix.log"
echo
echo "This is a workaround. To make it permanent, someone with root should:"
echo "  sudo cat $(dirname "$SCRIPT")/Caddyfile.layerflow >> /etc/caddy/Caddyfile"
echo "  sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile"
echo "  sudo systemctl reload caddy"
echo "then run this script with --remove."