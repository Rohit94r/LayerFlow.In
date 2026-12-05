#!/usr/bin/env bash
# One-time (and safe to re-run) setup of a fresh Ubuntu 24.04 box for LayerFlow.
# Read it before you run it — every step is commented and does one thing.
#
#   scp infra/bootstrap-vps.sh root@<box>:/root/
#   ssh root@<box> 'bash /root/bootstrap-vps.sh --ssh-key "ssh-ed25519 AAAA... you@laptop"'
#
# Options:
#   --user NAME          deploy user to create (default: deploy)
#   --ssh-key "KEY"      public key allowed to log in as that user. Without it,
#                        root's authorized_keys is copied (what most VPS panels set up).
#   --swap-gb N          swap file size when the box has none (default: 4)
#   --shared-box         the box also runs OTHER projects: change nothing host-wide
#                        (see below). Use this on the shared KVM 8.
#
# What it does:
#    1. apt upgrade + base packages (git, curl, age, rclone, ...)
#    2. timezone UTC
#    3. deploy user: SSH key login, in the docker + sudo groups
#    4. SSH: keys only, no root login, no passwords   (only once step 3 has a key)
#    5. ufw: allow 22, 80, 443 — nothing else
#    6. fail2ban for sshd
#    7. unattended-upgrades for security updates
#    8. Docker Engine + compose plugin from Docker's apt repo, with log caps
#    9. swap file, if there is none
#   10. sysctl basics for Redis and a busy proxy
#   11. /opt/layerflow (app state) and /etc/layerflow (root-owned Caddyfile)
#
# It never touches containers, databases or DNS. Re-running it only fixes drift.
#
# --shared-box: only steps 3 (deploy user), 8 (Docker, installed only if missing,
# daemon.json and the Docker daemon left alone) and 11 (directories) run. It
# does NOT: apt upgrade, change the timezone, rewrite sshd config, reset or
# enable ufw or change its default policy, install fail2ban, touch unattended
# upgrades, create swap, or write sysctls. It prints what to check instead. A
# neighbour's SSH access, firewall rules and containers are never changed.
set -euo pipefail

DEPLOY_USER=deploy
SSH_KEY=""
SWAP_GB=4
SHARED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user) DEPLOY_USER="${2:?}"; shift ;;
    --ssh-key) SSH_KEY="${2:?}"; shift ;;
    --swap-gb) SWAP_GB="${2:?}"; shift ;;
    --shared-box) SHARED=1 ;;
    -h | --help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
  shift
done

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (sudo bash $0 ...)"
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = ubuntu ] || die "this script is written for Ubuntu (found: ${ID:-unknown})"
[ "${VERSION_ID:-}" = 24.04 ] || note "tested on Ubuntu 24.04; this is $VERSION_ID — read each step"
export DEBIAN_FRONTEND=noninteractive

# A box that already runs containers is shared, whether or not you said so.
if [ "$SHARED" = 0 ] && command -v docker > /dev/null 2>&1 && [ -n "$(docker ps -q 2> /dev/null)" ]; then
  die "other containers are running on this box, and this script hardens the whole host (ssh, ufw, sysctl, Docker daemon). Re-run with --shared-box to leave all of that alone."
fi
[ "$SHARED" = 0 ] || note "SHARED BOX: host-wide steps are skipped (see the header)"

# ── 1. packages ──────────────────────────────────────────────────────
step "1. Packages"
apt-get update -q
[ "$SHARED" = 1 ] || apt-get -y -q upgrade # an upgrade can restart a neighbour's services
if [ "$SHARED" = 1 ]; then
  # Not ufw / fail2ban / unattended-upgrades: installing them enables host-wide services.
  apt-get -y -q install ca-certificates curl gnupg git age rclone openssl logrotate
else
  apt-get -y -q install ca-certificates curl gnupg git ufw fail2ban python3-systemd \
    unattended-upgrades age rclone openssl logrotate
fi
note "ok"

# ── 2. clock ─────────────────────────────────────────────────────────
step "2. Timezone UTC (cron times and logs are all UTC)"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
timedatectl set-timezone UTC
note "ok"
fi

# ── 3. deploy user ───────────────────────────────────────────────────
step "3. Deploy user '$DEPLOY_USER'"
if ! id "$DEPLOY_USER" > /dev/null 2>&1; then
  # No password: it cannot log in with one. Set one later only for sudo.
  adduser --disabled-password --gecos "LayerFlow deploy" "$DEPLOY_USER"
  note "created"
fi
usermod -aG sudo "$DEPLOY_USER"
home="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
keys="$home/.ssh/authorized_keys"
touch "$keys"
if [ -n "$SSH_KEY" ]; then
  grep -qxF "$SSH_KEY" "$keys" || echo "$SSH_KEY" >> "$keys"
elif [ ! -s "$keys" ] && [ -s /root/.ssh/authorized_keys ]; then
  cp /root/.ssh/authorized_keys "$keys"
  note "copied root's authorized_keys"
fi
chown "$DEPLOY_USER:$DEPLOY_USER" "$keys"
chmod 600 "$keys"
if [ -s "$keys" ]; then
  note "$(grep -c . "$keys") SSH key(s) can log in as $DEPLOY_USER"
else
  die "no SSH key for $DEPLOY_USER — pass --ssh-key \"ssh-ed25519 ...\" (refusing to lock SSH down without one)"
fi
if passwd -S "$DEPLOY_USER" | awk '{ exit ($2 == "P") ? 1 : 0 }'; then
  note "no sudo password yet. Set one now (used ONLY for sudo, never for SSH):  passwd $DEPLOY_USER"
fi

# ── 4. ssh hardening ─────────────────────────────────────────────────
step "4. SSH: keys only, no root login"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
# sshd keeps the FIRST value it reads for each setting, and drop-ins load in
# name order, so 10-... wins over cloud-init's 50-cloud-init.conf.
cat > /etc/ssh/sshd_config.d/10-layerflow.conf <<'EOF'
# Managed by layerflow infra/bootstrap-vps.sh
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
MaxAuthTries 3
X11Forwarding no
EOF
sshd -t || die "sshd config test failed — not reloading (fix /etc/ssh/sshd_config.d/10-layerflow.conf)"
systemctl reload ssh 2> /dev/null || systemctl restart ssh
note "ok. Before closing THIS session, check in a new terminal: ssh $DEPLOY_USER@<box>"
fi

# ── 5. firewall ──────────────────────────────────────────────────────
step "5. ufw: 22, 80, 443 only"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
ufw default deny incoming > /dev/null
ufw default allow outgoing > /dev/null
ufw allow 22/tcp > /dev/null   # SSH. Narrow it to your IPs if you can: ufw allow from <ip> to any port 22
ufw allow 80/tcp > /dev/null   # HTTP (Caddy redirects to HTTPS; ACME challenges)
ufw allow 443 > /dev/null      # HTTPS over TCP, and HTTP/3 over UDP
ufw --force enable > /dev/null
# Note: ports PUBLISHED by Docker bypass ufw (Docker writes its own iptables
# rules). That is why only the caddy container publishes anything.
ufw status | sed 's/^/   /'
fi

# ── 6. fail2ban ──────────────────────────────────────────────────────
step "6. fail2ban for sshd"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
cat > /etc/fail2ban/jail.d/layerflow.local <<'EOF'
# Managed by layerflow infra/bootstrap-vps.sh
[sshd]
enabled  = true
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
systemctl enable --now fail2ban > /dev/null 2>&1
systemctl restart fail2ban
note "ok"
fi

# ── 7. security updates ──────────────────────────────────────────────
step "7. unattended-upgrades (security updates daily; no automatic reboot)"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
systemctl enable --now unattended-upgrades > /dev/null 2>&1
note "ok. Kernel updates need a reboot you schedule: check /var/run/reboot-required"
fi

# ── 8. docker ────────────────────────────────────────────────────────
step "8. Docker Engine + compose plugin (Docker's official apt repo)"
if [ "$SHARED" = 1 ] && command -v docker > /dev/null 2>&1; then
  note "shared box: Docker is already installed ($(docker --version)); not touching the packages"
elif ! dpkg -s docker-ce > /dev/null 2>&1; then
  # Remove distro packages that conflict with Docker's own.
  for p in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
    apt-get -y -q remove "$p" > /dev/null 2>&1 || true
  done
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get -y -q install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  note "installed"
fi
# Log caps for every container (also set per service in compose), and
# live-restore so a Docker upgrade does not restart the containers.
daemon_json='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" },
  "live-restore": true
}'
if [ "$SHARED" = 1 ]; then
  note "shared box: /etc/docker/daemon.json and the Docker daemon left alone (compose sets the log caps per service)"
elif [ "$(cat /etc/docker/daemon.json 2> /dev/null)" != "$daemon_json" ]; then
  echo "$daemon_json" > /etc/docker/daemon.json
  systemctl restart docker
  note "wrote /etc/docker/daemon.json"
fi
[ "$SHARED" = 1 ] || systemctl enable --now docker > /dev/null 2>&1
# The docker group is root-equivalent. Only the deploy user is in it.
usermod -aG docker "$DEPLOY_USER"
note "$(docker --version); $(docker compose version)"

# ── 9. swap ──────────────────────────────────────────────────────────
step "9. Swap"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
if [ -z "$(swapon --show --noheadings)" ]; then
  fallocate -l "${SWAP_GB}G" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  note "created ${SWAP_GB} GB /swapfile"
else
  note "already present: $(swapon --show --noheadings | awk '{ print $1, $3 }' | paste -sd' ')"
fi
fi

# ── 10. sysctl ───────────────────────────────────────────────────────
step "10. sysctl"
if [ "$SHARED" = 1 ]; then
  note "skipped (--shared-box)"
else
cat > /etc/sysctl.d/99-layerflow.conf <<'EOF'
# Managed by layerflow infra/bootstrap-vps.sh
# Swap only under real pressure; RAM is for the app and the page cache.
vm.swappiness = 10
# Redis forks to write its AOF/RDB; without this the fork can fail under load.
vm.overcommit_memory = 1
# Longer accept queues for Caddy and Redis.
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
# Basic network hygiene.
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
EOF
sysctl --system > /dev/null
note "ok"
fi

# ── 11. directories ──────────────────────────────────────────────────
if [ "$SHARED" = 1 ]; then
  step "Host settings to check yourself (not changed)"
  note "vm.overcommit_memory: $(sysctl -n vm.overcommit_memory) (Redis prefers 1; it works with 0 but logs a warning)"
  note "swap: $(swapon --show --noheadings | wc -l) device(s); LayerFlow containers cap memory with no swap (memswap_limit = mem_limit)"
  note "ufw: $(ufw status 2> /dev/null | head -1). Ports LayerFlow's Caddy publishes: LF_HTTP_PORT (80) and LF_HTTPS_PORT (443); allow them yourself if you use option a."
fi
step "11. /opt/layerflow and /etc/layerflow"
# /opt/layerflow        .env (600), release.env, logs/, backups/, repo/ (git checkout)
# /etc/layerflow        Caddyfile, sites.d/ — root-owned; the caddy container mounts them read-only
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /opt/layerflow
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /opt/layerflow/backups
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /opt/layerflow/logs
install -d -m 755 -o root -g root /etc/layerflow
# Site snippets for other projects routed through LayerFlow's Caddy (optional).
install -d -m 755 -o root -g root /etc/layerflow/sites.d
if [ -f /opt/layerflow/repo/infra/Caddyfile ]; then
  if [ ! -f /etc/layerflow/Caddyfile ]; then
    install -o root -g root -m 0644 /opt/layerflow/repo/infra/Caddyfile /etc/layerflow/Caddyfile
    note "installed /etc/layerflow/Caddyfile from the repo"
  elif ! cmp -s /opt/layerflow/repo/infra/Caddyfile /etc/layerflow/Caddyfile; then
    note "the repo's Caddyfile differs from /etc/layerflow/Caddyfile. To update (as root):"
    note "  install -o root -g root -m 0644 /opt/layerflow/repo/infra/Caddyfile /etc/layerflow/Caddyfile"
  fi
fi
cat > /etc/logrotate.d/layerflow <<'EOF'
/opt/layerflow/logs/*.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
  copytruncate
}
EOF
note "ok"

step "Done. Next (as $DEPLOY_USER — see docs/DEPLOYMENT.md):"
cat <<EOF
   1. ssh $DEPLOY_USER@<box>     (in a NEW terminal; keep this one open until it works)
   2. git clone <repo> /opt/layerflow/repo           (a read-only deploy key or token)
   3. sudo bash /opt/layerflow/repo/infra/bootstrap-vps.sh   (re-run: installs the Caddyfile)
   4. cp /opt/layerflow/repo/.env.production.example /opt/layerflow/.env
      chmod 600 /opt/layerflow/.env && edit it
   5. docker login ghcr.io -u <github-user>          (a token with read:packages)
   6. /opt/layerflow/repo/scripts/deploy.sh origin/main
   7. crontab -e  and add:
      15 3 * * *   /opt/layerflow/repo/scripts/backup.sh >> /opt/layerflow/logs/backup.log 2>&1
      */5 * * * *  /opt/layerflow/repo/scripts/healthcheck.sh --quiet --alert >> /opt/layerflow/logs/health.log 2>&1
   8. echo 'LF_PUBLIC_URL=https://layerflow.dev' >> /opt/layerflow/release.env
      (so the cron health check also tests DNS, Caddy and TLS expiry from outside)
EOF
