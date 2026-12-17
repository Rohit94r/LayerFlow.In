# Deployment — LayerFlow

The runbook for running LayerFlow on **one Hostinger KVM 8** (8 vCPU, 32 GB,
400 GB NVMe, Ubuntu 24.04). Everything here is done by hand, by the founder,
with the scripts in this repo. Part 2 explains the stack and why it is built
the way it is.

**The KVM 8 is shared with the founder's other projects.** LayerFlow is a
bounded neighbour: about 4 vCPU and 12 GB at most, every container limited, all
names prefixed, only Caddy publishes ports (and which ones is configurable),
nothing host-wide is changed or pruned. §1.13 has the limits table and the two
ways to share ports 80/443.

**The short version**

```bash
# once, as root on a fresh box
bash bootstrap-vps.sh --ssh-key "ssh-ed25519 AAAA... you@laptop"
# every release, as the deploy user, after CI has built the images
/opt/layerflow/repo/scripts/deploy.sh origin/main
# if it went wrong
/opt/layerflow/repo/scripts/deploy.sh --rollback
```

| File | What it is |
|---|---|
| [`infra/bootstrap-vps.sh`](../infra/bootstrap-vps.sh) | Fresh Ubuntu → hardened Docker host. Idempotent; read it before running it |
| [`infra/compose.kvm8.yml`](../infra/compose.kvm8.yml) | The production stack: caddy, web, api, worker, redis, optional postgres / mailpit |
| [`infra/Caddyfile`](../infra/Caddyfile) | TLS, HSTS, security headers, compression; installed root-owned at `/etc/layerflow/Caddyfile`. Also imports `/etc/layerflow/sites.d/*.caddy` for other projects (§1.13 option a) |
| [`infra/Caddyfile.behind-proxy`](../infra/Caddyfile.behind-proxy) | The same routing as plain HTTP for when another proxy on the host owns 80/443 (§1.13 option b) |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Deploy a commit: pull → migrate → up → health gate → automatic rollback |
| [`scripts/lf-compose.sh`](../scripts/lf-compose.sh) | `docker compose` with the right project, file and image tag (`ps`, `logs`, `exec` …) |
| [`scripts/healthcheck.sh`](../scripts/healthcheck.sh) | Web, API, worker, Redis, Postgres, disk, backups, TLS. Exit 0 / 1 down / 2 degraded |
| [`scripts/backup.sh`](../scripts/backup.sh), [`scripts/restore.sh`](../scripts/restore.sh) | Encrypted nightly backups; restore drill into a throwaway container |
| [`.env.production.example`](../.env.production.example) | Every variable the app reads, commented |
| [`infra/compose.local-e2e.yml`](../infra/compose.local-e2e.yml) | The whole stack on a laptop against a mock LLM ([`tools/mock-llm`](../tools/mock-llm/README.md)) |
| [`infra/compose.loadtest-limits.yml`](../infra/compose.loadtest-limits.yml), [`tools/loadtest/run-kvm8.sh`](../tools/loadtest/run-kvm8.sh) | The load-test suite on the box, with production's limits (§1.14) |

---

# Part 1 — Runbook

## 1.1 Layout on the box

```
/opt/layerflow/                 owned by the deploy user
  repo/                         git checkout (deploy.sh checks out the deployed commit)
  .env                          secrets, mode 600 (from .env.production.example)
  release.env                   LF_IMAGE_TAG / LF_PREVIOUS_TAG (+ COMPOSE_PROFILES), written by deploy.sh
  backups/                      nightly dumps, 7 days
  logs/                         deploy.log, backup.log, health.log (rotated weekly)
/etc/layerflow/Caddyfile        root-owned; the deploy user cannot change routing or TLS
/etc/layerflow/sites.d/         optional root-owned *.caddy snippets for other projects (§1.13 option a)
```

Containers: `lf-caddy` (the only one with published ports, 80/443 by default),
`lf-web` (Next + the whole API in-process, serves `layerflow.dev`), `lf-api`
(the direct API host `api.layerflow.dev` and `/api/ws`), `lf-worker` (BullMQ,
agents), `lf-redis` (AOF on, `noeviction`, 512 MB `maxmemory` in a 768 MB
container), and with `COMPOSE_PROFILES=localdb` `lf-postgres`. Every one has a
CPU quota and a memory limit (§1.13); logs are capped at 10 MB × 5 per
container. Volumes are `layerflow_*` (`layerflow_uploads`, `layerflow_pg-data`,
`layerflow_redis-data`, `layerflow_caddy-data`, `layerflow_caddy-config`) and
the networks `layerflow_edge` and `layerflow_backend`.

## 1.2 First-time VPS setup

You need: the box's IP and root password or key (from Hostinger), and your
SSH public key.

```bash
# from your laptop
scp infra/bootstrap-vps.sh root@<ip>:/root/
ssh root@<ip> 'bash /root/bootstrap-vps.sh --ssh-key "$(cat ~/.ssh/id_ed25519.pub)"'
```

What it does (each step is safe to re-run; the script prints what it changes):
deploy user `deploy` with your key; SSH keys only, no root login, no
passwords; ufw allowing 22, 80, 443 only; fail2ban on sshd;
unattended security upgrades; Docker Engine + compose plugin from Docker's own
apt repo with log caps; a 4 GB swapfile if there is none; a few sysctls;
`/opt/layerflow` and `/etc/layerflow`; logrotate for the logs.

**On the shared KVM 8, run it with `--shared-box`** (and only if the deploy
user does not exist yet): `bash /root/bootstrap-vps.sh --shared-box --ssh-key "..."`.
It then does only the deploy user, Docker (only if missing) and the
directories; it does **not** `apt upgrade`, change the timezone, rewrite sshd
config, touch ufw (policy or rules), install fail2ban or unattended-upgrades,
create swap, write sysctls, or rewrite `daemon.json` and restart Docker (which
would restart the neighbours' containers). It prints the host settings to
check yourself instead. Without the flag it refuses to run when other
containers are already running. The paragraph above describes the dedicated-box
behaviour.

**Before you close the root session**, open a new terminal and check
`ssh deploy@<ip>` works. Then, as `deploy`:

```bash
# 1. The repo (a read-only deploy key: GitHub → repo → Settings → Deploy keys)
ssh-keygen -t ed25519 -f ~/.ssh/github -N "" && cat ~/.ssh/github.pub   # add as deploy key
printf 'Host github.com\n  IdentityFile ~/.ssh/github\n' >> ~/.ssh/config
git clone git@github.com:Rohit94r/LayerFlow.In.git /opt/layerflow/repo

# 2. Install the Caddyfile (bootstrap copies it only when the repo is there)
sudo bash /opt/layerflow/repo/infra/bootstrap-vps.sh

# 3. Pull access to the images: a GitHub token with only read:packages
docker login ghcr.io -u <github-user>
```

Docker group membership is root-equivalent; treat the `deploy` account like root.

## 1.3 DNS

At the registrar (Spaceship), a few hours before the switch lower the TTL to
300, then:

| Name | Type | Value |
|---|---|---|
| `layerflow.dev` | A | `<ip>` |
| `api.layerflow.dev` | A | `<ip>` |
| `www.layerflow.dev` | A | `<ip>` (then uncomment the `www` block in `infra/Caddyfile`) |

Add AAAA records only if the box has IPv6 and you test it. Caddy gets the
certificates on its own once DNS points at the box and ports 80/443 are open;
`scripts/lf-compose.sh logs caddy` shows it. Check from your laptop:
`dig +short layerflow.dev` and `curl -I https://layerflow.dev`.

## 1.4 Environment

```bash
cp /opt/layerflow/repo/.env.production.example /opt/layerflow/.env
chmod 600 /opt/layerflow/.env
nano /opt/layerflow/.env
```

The file explains every variable. The ones you must fill in:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Neon: the **pooled** URL with `sslmode=require`. Local: `postgres://layerflow:<POSTGRES_PASSWORD>@postgres:5432/layerflow` |
| `MIGRATE_DATABASE_URL` | Neon only: the **direct** (non-pooler) URL. Migrations take a session lock |
| `BETTER_AUTH_SECRET` | `openssl rand -hex 32` |
| `PROVIDER_KEYS_KEK` | `openssl rand -hex 32`. **Never change it after launch** (stored provider keys become unreadable); keep a copy in your password manager |
| `LAYERFLOW_WEBHOOK_SECRET` | `openssl rand -hex 32`. Signing secret for the blog webhook `POST /api/layerflow`; the same value goes in the LayerFlow integration form. Unset = the route answers 503 |
| `ADMIN_EMAILS` | Your email. Only verified accounts with these emails get `/admin` |
| `RESEND_API_KEY` or `SMTP_URL`, `FROM_EMAIL` | Email for verification links. With `REQUIRE_EMAIL_VERIFICATION=true` (the default) production refuses to boot without one |

Keep the defaults for `REQUIRE_EMAIL_VERIFICATION=true`,
`REMOTE_TERMINAL_ENABLED=false`, `GATEWAY_FAIL_OPEN=deny` and the demo caps.
Leave a variable commented out rather than `KEY=` with nothing after it: an
empty value is passed to the app as `""`, and some settings reject that.

**Postgres on the box instead of Neon (D7).** Set `POSTGRES_PASSWORD`
(`openssl rand -hex 24`), point `DATABASE_URL` at `postgres` as above, and
add the profile so every command starts it:

```bash
echo 'COMPOSE_PROFILES=localdb' >> /opt/layerflow/release.env
```

It gets 1 CPU / 4 GB by default (`LF_POSTGRES_CPUS`, `LF_POSTGRES_MEM`),
`shared_buffers=1GB`, and its own volume `layerflow_pg-data`. If you raise its
limit, raise `shared_buffers` and `effective_cache_size` in the compose file
with it. Backups then come from the container (`backup.sh` notices). Neon needs
no profile.

## 1.5 First deploy

CI builds images for every push to `main` (`.github/workflows/docker.yml`) and
tags them `sha-<full commit sha>`. Wait for that workflow to be green, then:

```bash
/opt/layerflow/repo/scripts/deploy.sh origin/main
```

It checks the box (docker, `.env` mode 600, Caddyfile, ≥ 5 GB free, no other
deploy running), checks out the commit, pulls
`ghcr.io/rohit94r/layerflow-{api,web}:sha-<sha>`, runs the migrations in a
one-shot container (failure stops here, nothing running has changed), starts
the new containers, and waits up to 180 s for `healthcheck.sh` to pass. Then
it records the release in `release.env` and `logs/deploy.log`.

```bash
/opt/layerflow/repo/scripts/deploy.sh --status         # current and previous release
/opt/layerflow/repo/scripts/lf-compose.sh ps
/opt/layerflow/repo/scripts/healthcheck.sh --public https://layerflow.dev
```

Deploy a specific commit with `deploy.sh <sha>`; `--skip-migrate` skips step 4.

## 1.6 Creating the admin

1. Open `https://layerflow.dev`, **sign up** with the address in `ADMIN_EMAILS`.
2. **Verify** the email (the link from Resend/SMTP). Unverified accounts never get admin.
3. Go to **`/admin`**.
4. **Add a provider key** (e.g. DeepSeek, OpenRouter). It is encrypted with `PROVIDER_KEYS_KEK`.
   On the provider's own dashboard, set a monthly hard limit too.
5. **Add a model** that uses that key (an https base URL), and make it the default.
6. **Set caps**: daily free messages per user and globally, per-plan budgets,
   and check the agents kill switch is where you want it.
7. Sign up a second, normal account and send one chat message to see the whole path work.

## 1.7 Backups and the restore drill

`backup.sh` dumps the database (Neon or local, with `pg_dump -Fc`), records an
exact row count per table, archives the uploads volume, and, when encryption is
configured, `.env` + `release.env` + the Caddyfile. It keeps 7 days on the box
and can copy everything off the box with rclone (refused unless encrypted).

Set up once:

```bash
# on your LAPTOP (the private key never goes on the box)
age-keygen -o ~/.config/layerflow/backup-age.key     # prints the public key: age1...
# on the box, in /opt/layerflow/.env
BACKUP_AGE_RECIPIENT=age1...
BACKUP_RCLONE_REMOTE=r2:layerflow-backups            # after `rclone config` (R2/S3/B2)
# BACKUP_PG_IMAGE=postgres:17-alpine                 # if your Neon project runs Postgres 17
```

Cron for the `deploy` user (`crontab -e`; bootstrap prints these lines):

```
15 3 * * *   /opt/layerflow/repo/scripts/backup.sh >> /opt/layerflow/logs/backup.log 2>&1
*/5 * * * *  /opt/layerflow/repo/scripts/healthcheck.sh --quiet --alert >> /opt/layerflow/logs/health.log 2>&1
```

**Restore drill — monthly, and before any risky migration.** It restores a
dump into a throwaway pgvector container and compares the row counts with the
ones recorded at backup time. Nothing else is touched.

```bash
scp deploy@<ip>:/opt/layerflow/backups/db-<ts>.dump.age .     # newest file
scp deploy@<ip>:/opt/layerflow/backups/db-<ts>.counts .
scripts/restore.sh --drill db-<ts>.dump.age --identity ~/.config/layerflow/backup-age.key
# → "restore drill PASSED: 93 tables, <n> rows, 0 with small drift"
```

(The drill can run on the box too if you copy the key there briefly; your
laptop is the better place for it.) A missing table, an emptied table or a
different number of applied migrations fails the drill; small drift between
backup and count is a warning.

**Real restore** (overwrites the target database; take a fresh backup first):

```bash
scripts/restore.sh --into "$DATABASE_URL" --yes-overwrite db-<ts>.dump.age --identity <key>
```

For Neon, restoring into a new Neon branch and switching `DATABASE_URL` is
safer than overwriting. Uploads: `tar xzf uploads-<ts>.tar.gz` into the
`layerflow_uploads` volume.

## 1.8 Rollback

The health gate already rolls back by itself: if the new release is not
healthy within 180 s, `deploy.sh` starts the previous images again, checks
them, and exits 1. To go back by hand (a bug found after a good deploy):

```bash
/opt/layerflow/repo/scripts/deploy.sh --rollback      # previous release, no migrations
/opt/layerflow/repo/scripts/deploy.sh <older-sha> --skip-migrate   # any older release
```

**Migrations are forward-only.** A rollback runs the old code on the new
schema. So every release must work on the schema of the next one:
add columns and tables; do not rename or drop in the same release that stops
using them (expand, then contract a release later). If a migration damaged
data, restore the database from the last backup (§1.7) and redeploy the
release that matches it.

## 1.9 Monitoring

- **Cron health check** every 5 minutes (§1.7). With `ALERT_WEBHOOK_URL` in `.env`
  (a Slack, Discord or ntfy-compatible webhook) it posts when something is down
  or degraded. It covers:

  | What | Fails (exit 1) | Warns (exit 2) |
  |---|---|---|
  | Containers | restart-looping, unhealthy, exited | |
  | Web (`/api/lf-health`), API (`/health/ready`: DB + Redis), worker (`/health`) | not running or not answering | queue depth above 50 |
  | Redis | no PING; memory ≥ 90 % of `maxmemory` | memory ≥ 70 % |
  | Postgres (local container) | no answer | |
  | Caddy | not running | |
  | Disk `/` | ≥ 90 % | ≥ 75 % |
  | Backups | | newest dump older than 26 h, or none |
  | TLS and DNS, from outside | public URL unreachable | certificate expires in under 14 days, or unreadable |
  | **LayerFlow's own CPU and memory** (new) | a container at ≥ 97 % of its memory limit (about to be OOM-killed) | ≥ 85 % of its memory limit; pinned at its CPU quota; no memory limit set; was OOM-killed |

  The TLS and public-URL rows only run when a public URL is known: put
  `LF_PUBLIC_URL=https://layerflow.dev` in `/opt/layerflow/release.env` (cron has
  no environment) or pass `--public`. The resource check looks **only at
  LayerFlow's compose project**, never at the host as a whole or at the
  neighbours' containers, and prints one line per container plus the total
  against the budget. Thresholds: `LF_MEM_WARN_PCT` (85), `LF_MEM_FAIL_PCT` (97),
  `LF_CPU_WARN_PCT` (95); `--no-resources` skips it.
- **External uptime monitor** (so you hear about it when the whole box, Docker or
  the host proxy is down: the cron job lives on the box and cannot report that).
  Any free monitor works (UptimeRobot, Better Stack, Uptime Kuma elsewhere):
  1. Create an **HTTPS** monitor on `https://layerflow.dev/api/lf-health`, interval
     1 to 5 minutes, expect status 200 (optionally the keyword `ok`), alert after
     2 consecutive failures so one blip does not page you.
  2. Add a second one on `https://api.layerflow.dev/health/live` (the direct API
     host; it also proves the second Caddy site and its certificate).
  3. Turn on the monitor's own **SSL expiry** and **domain expiry** alerts.
  4. Send alerts to a channel you read on your phone, and a different one from
     the box's `ALERT_WEBHOOK_URL`: if both fail the same way you want to know
     which one went quiet. Optional: a **heartbeat** monitor that the backup cron
     pings with `curl -fsS https://hc-ping.com/<id>` after `backup.sh`, which
     catches "the cron stopped" rather than "the backup failed".
  5. Test it once: `scripts/lf-compose.sh stop web`, wait for the alert, start it.
- **By hand**:

  ```bash
  scripts/healthcheck.sh                       # the full table, incl. per-container usage vs limits
  scripts/lf-compose.sh logs -f --tail 100 web worker
  docker stats --no-stream $(scripts/lf-compose.sh ps -q)    # LayerFlow only; plain `docker stats` shows the neighbours too
  scripts/lf-compose.sh exec redis redis-cli info memory | grep used_memory_human
  ```

- **Upgrade trigger**: one of LayerFlow's containers at 70 % of its CPU quota for
  15 minutes or 75 % of its memory limit, queue wait p95 above 60 s, or roughly
  150–200 active paying users. Raise the matching `LF_*_CPUS` / `LF_*_MEM`
  (§1.13) if the box has room, which the neighbours' usage decides, not LayerFlow's.

## 1.10 Cost guardrails

Model spend is the one cost that can run away. The layers, cheapest first:

1. **Provider dashboards**: a hard monthly limit on every provider key you add.
   This is the only limit that holds even if LayerFlow has a bug.
2. **Free usage caps**: `DEMO_DAILY_MSGS_PER_USER` / `DEMO_DAILY_MSGS_GLOBAL`
   in `.env` (and in `/admin`). Never 0 with real keys.
3. **Budgets** per plan and workspace in `/admin`; `GATEWAY_FAIL_OPEN=deny` and
   `REDIS_DOWN_MODE` (default deny) mean nothing reaches a provider unmetered,
   even with Redis down.
4. **Kill switches**: `/admin` → Settings → pause agents; if the panel is down,
   `AGENTS_PAUSED=true` in `.env` and `scripts/lf-compose.sh up -d`
   (recreates the containers whose settings changed).
   The runaway-loop guard pauses an API key that repeats identical requests.
5. **Remote terminal stays off** (`REMOTE_TERMINAL_ENABLED=false`).
6. **Email verification on**, so throwaway accounts cannot farm the free caps.
   On top of Better Auth's defaults (sign-in and sign-up 3 per 10 s, reset
   mail 3 a minute), one IP may create at most 10 accounts an hour.
6a. **Request floods.** `/v1/*` is limited per client IP (300 a minute,
   before any key check, so guessed keys get no further), per API key (60 a
   minute) and per account across all its keys (120 a minute). An account may
   hold at most 25 live keys, and a key's optional daily request cap is
   enforced. JSON bodies over 1 MB are refused and `/v1` calls time out at
   120 s. All limiters fail closed when Redis is down (`REDIS_DOWN_MODE=deny`).
7. **Benchmarks and load tests** never touch real providers unless asked:
   `tools/loadtest` runs against mock-llm; `tools/bench` is a dry run by
   default and a paid run needs a key, `--yes` and stops at `--max-usd`.

### Free models (self-hosted Ollama)

Models on the Ollama slot are LayerFlow's free models. Anyone signed in can use
them through the gateway (`lf`, any OpenAI SDK with an `lf_live_` key), web chat
and agents. They are never charged in dollars and need no plan or trial credit.
Each account instead gets a daily token allowance: input plus output tokens per
UTC day, shared by all its keys. The default is 250,000. Change it in `/admin` →
Settings → Free models; 0 turns free models off.

1. Run Ollama on the VPS so the containers can reach it. Either set
   `OLLAMA_HOST=0.0.0.0:11434` and keep port 11434 closed in the firewall, or
   run Ollama as a container on the `layerflow_edge` network.
2. Set `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1` in `.env`, or
   `http://ollama:11434/v1` for the container. You can also set it in `/admin`
   → Providers → Ollama → Set up. The app containers map
   `host.docker.internal` to the host.
3. In `/admin` → Providers → Ollama, click **Test**, then **Import models**.
   This adds every pulled model as a free model. Switch tool calling off in
   Models for any model that cannot call tools.
4. Load guards keep the free models from taking the box down. They live in
   the Ollama adapter, so the gateway, web chat, agents and background work all
   pass through them. All limits are shared in Redis.

   | Limit | Default (env) | When exceeded |
   |---|---|---|
   | Generations running at once, everyone | 4 (`FREE_MAX_CONCURRENT`) | waits up to `FREE_QUEUE_WAIT_SECONDS` (15), then 503 `free_models_busy` |
   | Generations running at once, per account | 2 (`FREE_MAX_CONCURRENT_PER_ACCOUNT`) | 429 `free_concurrency_limited` |
   | Free requests per minute, per account | 20 (`FREE_REQUESTS_PER_MINUTE`) | 429 `free_rate_limited` |
   | Reply length | 4096 tokens (`FREE_MAX_OUTPUT_TOKENS`) | `max_tokens` is lowered |

   Every refusal sends `Retry-After`, which lf and the OpenAI SDKs honour. A
   slot is a 5-minute lease, so a crashed process cannot leak one.
5. Users see the allowance on Settings → API keys. Clients read it from
   `GET /v1/usage` (`free.remainingTokens`) and from the
   `x-lf-free-tokens-remaining` header on each free call.

## 1.11 Staging and local testing

- **Laptop, whole stack, no secrets, no spend**:

  ```bash
  docker compose -f infra/compose.local-e2e.yml up -d --build --wait
  scripts/healthcheck.sh --e2e
  # http://localhost:3000 (sign up as admin@e2e.local), mail at http://localhost:8025
  docker compose -f infra/compose.local-e2e.yml down -v
  ```

  Every model call goes to `tools/mock-llm`; `kimi-k2` is routed there by
  default, and the mock's markers (`[[tool:read_file {"path":"README.md"}]]`,
  `[[tokens:200]]`, `[[error:429]]`, …) script its replies. Load tests:
  [`tools/loadtest/README.md`](../tools/loadtest/README.md). Benchmark:
  [`tools/bench/README.md`](../tools/bench/README.md).
- **Laptop without Docker (native stack)**: `tools/e2e/native-stack.sh` runs the
  same stack as plain processes (Postgres via `initdb` on :55440, Redis on :6394
  with no persistence, the API on :8797, the worker, the Next.js production
  build on :3310, the mock LLM on :4310/:4343, a mail sink on :8325) under one
  scratch directory (`LF_E2E_DIR`, default `/tmp/lf-e2e-native`). Every process
  starts with `env -i` and an explicit env, so `apps/api/.env` is never read.

  ```bash
  bash tools/e2e/native-stack.sh build && bash tools/e2e/native-stack.sh up
  E2E_NATIVE=1 LF_E2E_DIR=/tmp/lf-e2e-native \
    node tools/e2e/acceptance.mjs terminal/bin/lf /tmp/lf-e2e-scratch   # whole customer journey, J1-J13
  bash tools/e2e/native-stack.sh down                                   # removes the scratch dir
  ```

  Needs Homebrew `postgresql@17` + pgvector, `redis-server`, node 22+, pnpm, go,
  openssl and python3. Other subcommands: `restart-worker`, `kill-worker`,
  `start-worker`, `restart-web`, `restart-mock`, `env`. The browser sweep
  (`apps/web/e2e/stack/sweep.spec.ts`) runs against it with
  `E2E_BASE_URL=http://localhost:3310 E2E_MAILPIT_URL=http://localhost:8325`.

  Test-only knobs the native stack uses. All are default-off, are ignored or
  refused with `NODE_ENV=production`, and must never be set on a real deployment:

  | Knob | Effect |
  |---|---|
  | `E2E_SSRF_ALLOW_HOSTS=127.0.0.1:4399` | the SSRF guard lets exactly these `ip:port` literals through (the local test site for the Website Monitor). The API refuses to start with it set in production. |
  | `DODO_PAYMENTS_BASE_URL=http://127.0.0.1:9` | the Dodo client talks to this URL (a dead port, to prove billing fails cleanly). Refused in production. |
  | `LF_NO_KEYRING=1` (CLI) | `lf` keeps its key in the config file under `$HOME`/`XDG_CONFIG_HOME` and never touches the OS keyring. |
  | mock-llm `GET/DELETE /_requests` | the mock records what the app sent it, so a test can assert on the system context. |
- **Staging on a box**: the same compose file with `COMPOSE_PROFILES=staging`
  (mailpit catches email; point `SMTP_URL=smtp://mailpit:1025`),
  `LF_BIND_ADDR` / `LF_HTTP_PORT` / `LF_HTTPS_PORT` / `LF_CADDYFILE` to run
  beside something else (§1.13).

## 1.12 When something breaks

| Symptom | Look at |
|---|---|
| Deploy stops at "migrate" | `scripts/lf-compose.sh run --rm migrate` prints the failing migration; nothing running changed |
| Health gate fails, rolled back | `logs/deploy.log`, then `scripts/lf-compose.sh logs --tail 200 web api worker` |
| Site down, containers healthy | `scripts/lf-compose.sh logs caddy` (certificates, DNS); `sudo ufw status` |
| Boot loop with an env error | the app prints which variable failed validation; check for `KEY=` with an empty value |
| Redis memory warning | queue backlog (`healthcheck.sh` shows depth); `noeviction` means writes fail at `maxmemory` (512 MB) rather than losing jobs |
| A container "at 9x % of its memory limit" or "OOM-killed" | `docker stats --no-stream $(scripts/lf-compose.sh ps -q)`; raise that service's `LF_<SERVICE>_MEM` in `release.env` and `up -d`, or find the leak (`healthcheck.sh` prints each container against its limit) |
| Disk warning | `docker system df` (read-only); old LayerFlow images (deploy.sh removes them after each good deploy); old backups. **Never** `docker system prune` here: the box is shared and it deletes the neighbours' images |
| Port 80/443 already in use when Caddy starts | another proxy owns them: §1.13, option b (or a) |

## 1.13 Sharing the box with other projects

The KVM 8 also runs the founder's other projects. LayerFlow's rules for being a
good neighbour:

- **Bounded.** Every container has a CPU quota (`cpus`), a memory limit, a memory
  reservation, a pids cap, and `memswap_limit` equal to the memory limit, so a
  runaway process is OOM-killed inside its own container instead of swapping the
  box (the swap is shared). Defaults add up to about 4 vCPU and 12 GB at most.
- **Prefixed.** Containers `lf-*`, volumes `layerflow_*`, networks
  `layerflow_edge` and `layerflow_backend` (set explicitly, so they hold whatever
  `-p` is used). The compose project is `layerflow`. The load-test stack is a
  different project, `layerflow-e2e`.
- **Quiet about ports.** Only `lf-caddy` publishes anything. Which ports, and on
  which address, is configurable (below). Postgres, Redis, web, api and worker
  have no published ports at all. Docker-published ports bypass ufw, which is why.
- **No host-wide actions.** The scripts never run `docker system prune` or any
  other host-wide prune (CI fails if one appears); `deploy.sh` removes only
  `ghcr.io/rohit94r/layerflow-{api,web}` images that are neither the current nor
  the previous release. `bootstrap-vps.sh --shared-box` leaves ssh, ufw, sysctl,
  swap, timezone and the Docker daemon alone (§1.2).
- **Looks only at itself.** `healthcheck.sh` reports LayerFlow's containers, not
  the host's or anyone else's.

### Resource limits

Set in `compose.kvm8.yml`, each overridable by putting the variable in
`/opt/layerflow/release.env` (or the shell) and running
`scripts/lf-compose.sh up -d`.

| Service | CPU var (default) | Memory var (default) | Reservation var (default) | Notes |
|---|---|---|---|---|
| `lf-caddy` | `LF_CADDY_CPUS` (0.25) | `LF_CADDY_MEM` (256m) | `LF_CADDY_MEM_RESERVE` (64m) | |
| `lf-web` | `LF_WEB_CPUS` (1.0) | `LF_WEB_MEM` (2g) | `LF_WEB_MEM_RESERVE` (768m) | Node heap capped at 1536 MB |
| `lf-api` | `LF_API_CPUS` (0.5) | `LF_API_MEM` (1g) | `LF_API_MEM_RESERVE` (384m) | Node heap capped at 768 MB |
| `lf-worker` | `LF_WORKER_CPUS` (1.0) | `LF_WORKER_MEM` (2g) | `LF_WORKER_MEM_RESERVE` (768m) | Node heap 1536 MB; `LF_WORKER_CONCURRENCY` (8) |
| `lf-redis` | `LF_REDIS_CPUS` (0.25) | `LF_REDIS_MEM` (768m) | `LF_REDIS_MEM_RESERVE` (128m) | `LF_REDIS_MAXMEMORY` (512mb), keep it about two thirds of the limit: the AOF rewrite forks and needs headroom |
| `lf-postgres` (`localdb` only) | `LF_POSTGRES_CPUS` (1.0) | `LF_POSTGRES_MEM` (4g) | `LF_POSTGRES_MEM_RESERVE` (1g) | `shared_buffers=1GB`; scale it with the limit |
| `lf-migrate` (one-shot, during a deploy) | `LF_MIGRATE_CPUS` (0.5) | `LF_MIGRATE_MEM` (512m) | `LF_MIGRATE_MEM_RESERVE` (256m) | runs for a minute |
| `lf-mailpit` (`staging` only) | `LF_MAILPIT_CPUS` (0.25) | `LF_MAILPIT_MEM` (256m) | `LF_MAILPIT_MEM_RESERVE` (64m) | |
| **Total, Neon** (no `localdb`) | **3.0 vCPU** | **6.0 GB** | | plus 0.5 vCPU / 0.5 GB while migrating |
| **Total, `localdb`** | **4.0 vCPU** | **10.0 GB** | | the budget is "about 4 vCPU and 12 GB"; 2 GB of headroom for a deploy and a staging mailpit |

`cpus` is a ceiling (a CFS quota), not a reservation: Docker has no CPU
reservation, so under contention the kernel shares by weight. The memory
reservation is a soft floor the kernel honours when memory is tight. Changing
`LF_WEB_MEM`, `LF_API_MEM` or `LF_WORKER_MEM` does not move the Node heap caps
(`NODE_OPTIONS` in the compose file, about 75 % of the default limits): raise
them together or the extra memory goes unused. `healthcheck.sh` warns at 85 %
of a limit and fails at 97 %, so you see the next ceiling coming.

### Ports 80/443: two ways to share them

Pick one. Both keep every other LayerFlow container off the network.

**Option a: LayerFlow's Caddy owns 80/443 and the other projects go through it.**
Best when nothing else already holds those ports (or you can move it). Caddy
gets and renews certificates for every site, with one config.

1. Point the other project's DNS at the box.
2. Make that project's app reachable from the Caddy container. Simplest: it
   already publishes a port on the host (say `8081`) bound to `0.0.0.0` or the
   Docker bridge address (a loopback-only `127.0.0.1:8081` is **not** reachable
   from a container). Lock that port against the internet with ufw (`ufw deny
   8081` does nothing for Docker-published ports; bind it to the bridge address
   `172.17.0.1:8081` instead, or give Caddy a shared Docker network:
   `docker network connect <their-network> lf-caddy` and use the container's
   name as the upstream).
3. Add a root-owned snippet, one file per project:

   ```bash
   sudo tee /etc/layerflow/sites.d/other.caddy >/dev/null <<'EOF'
   other.example.com {
       import common
       reverse_proxy host.docker.internal:8081
   }
   EOF
   /opt/layerflow/repo/scripts/lf-compose.sh exec caddy caddy validate --config /etc/caddy/Caddyfile
   /opt/layerflow/repo/scripts/lf-compose.sh exec caddy caddy reload   --config /etc/caddy/Caddyfile
   ```

   `common` (compression, security headers, 100 MB body limit) comes from the
   main Caddyfile. `host.docker.internal` is wired to the host in the compose
   file. A bad snippet fails `validate` and leaves the running config alone.
4. If an older proxy holds 80/443 today, moving it is a short outage: stop it,
   start LayerFlow's Caddy (`scripts/lf-compose.sh up -d caddy`), add its sites.

**Option b: an existing host proxy keeps 80/443 and forwards to LayerFlow on
loopback.** Best when the neighbours' setup should not change.

1. In `/opt/layerflow/release.env` (the variables the compose file reads):

   ```
   LF_BIND_ADDR=127.0.0.1
   LF_HTTP_PORT=8080
   LF_HTTPS_PORT=8443
   ```

   Caddy then publishes `127.0.0.1:8080` and `127.0.0.1:8443` (nothing on the
   public address). `LF_HTTPS_PORT` only has to be free; nothing is served on it
   in this mode. `LF_HTTP_PORT` and `LF_HTTPS_PORT` default to 80 and 443,
   `LF_BIND_ADDR` to `0.0.0.0`.
2. Install the behind-proxy Caddyfile (plain HTTP sites, no certificates):

   ```bash
   sudo install -o root -g root -m 0644 /opt/layerflow/repo/infra/Caddyfile.behind-proxy /etc/layerflow/Caddyfile
   /opt/layerflow/repo/scripts/lf-compose.sh up -d
   ```
3. Forward both hostnames from the host proxy. It must keep the `Host` header,
   send `X-Forwarded-Proto`, **not buffer responses** (chat streams over SSE) and
   allow WebSocket upgrades (`/api/ws`). nginx:

   ```nginx
   map $http_upgrade $connection_upgrade { default upgrade; '' close; }
   server {
     listen 443 ssl;
     server_name layerflow.dev api.layerflow.dev;
     # ssl_certificate / ssl_certificate_key: the host proxy's own (certbot, ...)
     client_max_body_size 100m;
     location / {
       proxy_pass http://127.0.0.1:8080;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection $connection_upgrade;
       proxy_buffering off;
       proxy_read_timeout 3600s;
     }
   }
   ```

   A host Caddy is simpler: `layerflow.dev, api.layerflow.dev { reverse_proxy 127.0.0.1:8080 { flush_interval -1 } }`.
4. Check from the box: `curl -s -H 'Host: layerflow.dev' http://127.0.0.1:8080/api/lf-health`
   answers, and from outside `curl -I https://layerflow.dev` does. Put
   `LF_PUBLIC_URL=https://layerflow.dev` in `release.env` so `healthcheck.sh`
   checks the whole path and the certificate expiry (the host proxy's, now).

Verify at any time that nothing but Caddy is published and nothing is exposed
by accident:

```bash
docker ps --filter 'name=^lf-' --format '{{.Names}}  {{.Ports}}'   # only lf-caddy has ports
ss -ltnp | grep -E ':(80|443|8080|8443)\b'                          # who holds what
```

## 1.14 Load tests on the box

The suite lives in [`tools/loadtest/`](../tools/loadtest/README.md): the
PRODUCT-V1 §8 scenarios (20 browsing users, 20 SSE chat streams, gateway burst,
5 coding sessions, 10 scheduled agent runs with at most 5 active, queue
saturation of 100, worker restart, a 20-user mixed workload, a 2-hour soak), all
against the mock LLM, no provider spend. k6 runs from the `grafana/k6` image;
nothing is installed on the host.

Thresholds were fixed before any run and are the same everywhere: **zero
cross-tenant errors, zero unexpected 5xx, p95 chat TTFT < 2 s on the mock, p95
API reads < 300 ms, p95 queue wait < 60 s** (worker restart allows 120 s). Each
scenario writes `tools/loadtest/results/<scenario>-<timestamp>.json` with
p50/p95/p99, errors, TTFT and queue wait.

On the box, in a window when the neighbours are quiet:

```bash
cd /opt/layerflow/repo
tools/loadtest/run-kvm8.sh --dry-run              # the plan; changes nothing
tools/loadtest/run-kvm8.sh --yes --no-soak        # about 50 minutes
tools/loadtest/run-kvm8.sh --yes                  # everything, incl. the 2-hour soak
# one scenario while you iterate:
tools/loadtest/run-kvm8.sh --yes --only agents-queue,worker-restart
```

What it does so it stays a good neighbour: it starts a **separate** compose
project `layerflow-e2e` (mock LLM, local Postgres, limits mirroring
production via `infra/compose.loadtest-limits.yml`, at most about 4.5 vCPU and
10.5 GB) with every port on `127.0.0.1` and away from the usual ones; refuses to
start while production (`lf-web`) is running (the two together would break the
LayerFlow budget and the numbers) unless `LF_LOADTEST_ALLOW_WITH_PROD=1`;
refuses with under 14 GB of available RAM; builds images one at a time under
`nice`/`ionice`; records the host load average and the number of other
containers in the report; and removes only its own project at the end. Output:
`tools/loadtest/results/kvm8-<timestamp>-summary.md` (one table of every
scenario, peak CPU and memory per container against the limits, memory growth
over the run, which thresholds failed).

For production-shaped numbers (Caddy, TLS, Neon) you would run the same scripts
against the production stack with a mock provider added in `/admin`
(`BASE_URL=https://...`), which spends nothing but also loads production: do it
in a window, with limits lifted by `RATE_LIMIT_ENABLED=false`, and revert.

## 1.15 Releases, signing and supply-chain checks

**CLI releases** (`lf`, tag `v*`, `.github/workflows/release.yml`): GoReleaser
builds the archives and `checksums.txt`; the same workflow then signs
`checksums.txt` with **cosign, keyless** (Sigstore, using the workflow's GitHub
OIDC identity) and attaches `checksums.txt.sigstore.json` to the public release.
Why keyless cosign: there is no long-lived signing key to store, rotate or leak,
and the signature says "produced by `release.yml` of this repository on a `v*`
tag", which is the claim that matters. The cost: the repository name appears in
the public Rekor transparency log (the source stays private), and verifying
needs `cosign`.

`terminal/scripts/install.sh` and `install.ps1`:

- **Checksum verification is mandatory and fails closed**: no checksums.txt or
  no entry for the archive means no install.
- **Signature verification** runs first when `cosign` is installed, pinned to the
  identity `https://github.com/Rohit94r/LayerFlow.In/.github/workflows/release.yml@refs/tags/v…`
  and the GitHub OIDC issuer; an invalid signature stops the install. Without
  cosign it is skipped with a notice. Releases made before signing was added have
  no bundle: a warning, then the checksum check. `LF_REQUIRE_SIGNATURE=1` makes
  the signature mandatory too (no cosign or no bundle means no install).
- To verify by hand:

  ```bash
  cosign verify-blob --bundle checksums.txt.sigstore.json \
    --certificate-identity-regexp '^https://github\.com/Rohit94r/LayerFlow\.In/\.github/workflows/release\.yml@refs/tags/v[0-9]' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com checksums.txt
  sha256sum --check --ignore-missing checksums.txt
  ```

The first signed release is the next `v*` tag. If the repository is renamed the
identity in both installers and in the workflow's verify step must change with it.

**CI gates** (`.github/workflows/ci.yml`, job `security`, also weekly on
Monday): `gitleaks` over the full git history on main, manual and weekly runs
(on a PR only the commits it adds), with the labelled test fakes allowlisted by
exact value in `.github/gitleaks.toml`; `pnpm audit --prod --audit-level=high`;
`govulncheck` for `terminal/`. `docker.yml` runs Trivy on the published
`layerflow-api`, `layerflow-web` and `layerflow-lf` images for HIGH and CRITICAL
findings that have a fixed version (`.github/trivyignore` for accepted ones,
each with a reason): do not deploy a commit whose scan is red. The `infra` job
shellchecks every script (including `install.sh`), checks the rendered compose
files for the shared-box invariants (limits, `lf-` names, only caddy publishes
ports), fails on any host-wide `docker ... prune`, validates both Caddyfiles
and loads every k6 script. The `e2e` job (main and manual) also runs
`tools/e2e/acceptance.mjs` against the stack and a backup + restore drill with a
throwaway age key.

If gitleaks finds a real secret: **rotate it at the provider first**; only then,
because it still sits in history, add its fingerprint to `.github/gitleaksignore`.
Never allowlist an unrotated secret.

Legacy: `scripts/deploy-vps.sh`, `scripts/check-vps.sh`,
`infra/compose.vps.yml`, `infra/Caddyfile.layerflow`,
`infra/apply-caddy-route.py` and `infra/install-caddy-cron.sh` belong to the
old shared-box deploy (2 vCPU, a Caddy owned by someone else). They are not
used on the KVM 8 and will be removed.

---

# Part 2 — The stack

Everything LayerFlow is, and why it is that.

## 2.1 Languages

| Language | Version | Where | Why this one |
|---|---|---|---|
| **TypeScript** | 5.7+ | `apps/`, `packages/` | One type system across the browser and the server. A Zod schema in `packages/contracts` is the same type on both sides of the wire — impossible to drift. |
| **Go** | 1.25 | `terminal/` | The `lf` CLI. Ships as a single static binary users install with one command. Startup time and binary size are the product; Go gets both for free and Node gets neither. |
| **SQL** | Postgres 15+ | `apps/api/drizzle/*.sql` | The schema is readable SQL, not an ORM's invention. When you need a window function you write it. |
| **Bash / Python** | — | `scripts/`, `infra/` | Deploy and Caddy-routing glue. Short, single-purpose, run by a human under pressure. |

There is no fourth language. A config file is not a language.

## 2.2 Frontend — Next.js 16, React 19

`apps/web`

| | |
|---|---|
| Framework | **Next.js 16** (App Router, Turbopack) |
| UI | **React 19** |
| Styling | **Tailwind CSS 4** |
| Animation | **Framer Motion 11** |
| Fonts | **Geist** |
| Validation | **Zod 4** (shared with the API) |
| Icons | **Hugeicons** + **DiceBear** (avatars) |
| Auth | **Better Auth 1.6** |
| Tests | **Vitest 3** + **Playwright** (e2e) |

### Why Next owns the API too

The single most important decision in this codebase:

```
Browser ──▶ Caddy ──▶ Next (lf-web)
                         ├─ /api/auth/*          handled here (Better Auth)
                         ├─ /api/admin/analytics handled here
                         ├─ /api/lf-health       handled here
                         └─ /api/* (everything else)
                                    └─▶ Hono, in the same process
```

Next mounts the Hono app in-process via `app/api/[[...route]]/route.ts`.
There is **one origin**, so:

- one session cookie, first-party, `SameSite` never becomes a cross-site question
- no CORS configuration to get wrong
- **no `BETTER_AUTH_SECRET` to keep identical in two places**

That last one is not theoretical. When the API and web were on separate hosts,
the secret had to match byte-for-byte across both, and any drift produced
"logged in on the page but every API call 401s". One origin makes that class of
bug unrepresentable.

Caddy sends **all** traffic to Next with no path split. Splitting `/api/*` at the
proxy would 404 the three routes Next owns, and the sign-in page would then tell
users the backend is down.

### Route groups

```
apps/web/app/
├── (marketing)/   public — no auth
├── (auth)/        sign in, sign up
├── (dashboard)/   signed in — home, chat, jobs, models, billing, team…
├── api/           the catch-all above
└── v1/            OpenAI-compatible gateway
```

The parentheses are route groups: they organise files without affecting the URL.
`(dashboard)/home/page.tsx` serves `/home`.

### The three Next-owned API routes

| Route | Why Next, not Hono |
|---|---|
| `/api/auth/*` | Better Auth needs the same session context as the pages rendering the session |
| `/api/admin/analytics` | Reads server-side state the browser already has a session for |
| `/api/lf-health` | The sign-in page polls it before offering to sign in |

## 2.3 Backend — Hono 4, one image, three processes

`apps/api`

| | |
|---|---|
| HTTP framework | **Hono 4** on `@hono/node-server` |
| Language | TypeScript, built with **tsup** → `dist/` |
| Queue | **BullMQ 5** on **ioredis** |
| Validation | **Zod 4** |
| Logging | **Pino 10** (`pino-pretty` in dev) |
| Errors | **Sentry** (`@sentry/node`) |
| Email | **Nodemailer 10** |
| Billing | **Dodo Payments** (Stripe keys also supported) |
| Objects | **AWS S3 SDK** — pre-signed uploads |
| Tests | **Vitest 4**, **PGlite** (in-process Postgres), `ioredis-mock` |

### Hono, not Express or Fastify

Hono is small, typed end to end, and runs on every runtime. For a service whose
main job is streaming LLM tokens to a browser, the routing layer should not be
the heaviest thing in the process.

### One image, three processes

`apps/api/Dockerfile` builds once. The same artifact runs three ways:

| Process | Command | Job |
|---|---|---|
| API | `node apps/api/dist/index.js` | HTTP on `:8787` |
| Worker | `node dist/worker.js` | Consumes the BullMQ queue, runs agent steps |

Plus Redis. Three containers from one build — no chance of the API and worker
disagreeing about what version they are.

### The structure

```
apps/api/src/
├── index.ts        entry: build app, mount routes, listen
├── worker.ts       entry: consume BullMQ, dispatch by job name
├── routes/         HTTP only — 45 files, one folder per feature
├── services/       business logic — the part worth reading
│   ├── jobs/       orchestration, budgets, permissions, approvals
│   ├── business/   the pure SEO/site agents and blueprints
│   ├── agents/     tools, agent policy, artifacts
│   ├── chat/       provider router, streaming, key health
│   ├── budgets/    reservations and enforcement
│   └── keys/       BYOK vault
├── db/schema/      24 modules, 89 tables
├── jobs/           queue definitions and processors
├── middleware/     auth, rate limiting, error mapping
├── gateway/        OpenAI-compatible surface
└── config/env.ts   every environment variable, validated once
```

The rule: **`routes/` decides what is allowed to happen. `services/` decides what
happens.** A route that contains business logic is a route that will be
duplicated.

### Env validation happens once, at boot

`src/config/env.ts` parses every variable with Zod. A missing or malformed value
crashes at startup with a precise message, rather than surfacing as a 500 at
3am in production. The sign-in page catches `Invalid environment
configuration` and returns **503**, not 500 — a misconfiguration is not a bug.

## 2.4 Database — Postgres via Drizzle

| | |
|---|---|
| Database | **Postgres 16** on **Neon** (us-east-1, serverless) or in a container on the KVM 8 (D7) |
| Driver | **`pg`** 8 — a real pool, not a driver |
| ORM | **Drizzle 0.45** |
| Migrations | 37 hand-written `.sql` files, applied by `apps/api/migrate.mjs` in the API image |
| Vector | **pgvector** for memory embeddings |

### Why Drizzle and not Prisma

Prisma hides the SQL and generates a client. Drizzle keeps the SQL visible and
generates types. For a product whose selling point is *an auditable record of
what happened*, being able to read the query matters.

### Neon or a local Postgres (D7)

Both are supported. Neon gives branching for staging (a copy-on-write database
per branch, free when idle) and keeps the database off the box. A local
`pgvector/pgvector` container (`COMPOSE_PROFILES=localdb`, 1 CPU / 4 GB by default) removes
the network hop and the Neon bill, and makes backups the only copy you have,
so the nightly backup and the monthly restore drill (§1.7) are not optional.

### 89 tables, 24 modules

| Module | Tables | What lives there |
|---|---|---|
| `tenancy` | 6 | `workspaces`, `workspace_members`, `invitations`, `subscriptions`, `billing_events`, `entitlements` |
| `jobs` | 7 | `jobs`, `job_agents`, `job_dependencies`, `job_blackboard`, `job_handoffs`, `job_transitions`, `job_approvals` |
| `agents` | 13 | `ai_agents`, `agent_steps`, `agent_permissions`, `agent_memories`, `agent_approvals`, `agent_templates` |
| `chat` | 3 | `ai_chat_sessions`, `ai_chat_messages`, `provider_key_health` |
| `cost` | 4 | `budgets`, `budget_scopes`, `usage_ledger`, `usage_rollups` |
| `gateway` | 6 | `api_keys`, `provider_keys`, `gateway_logs`, `audit_logs`, `rate_limit_policies`, `cache_entries` |
| `prompts` | 7 | `prompts`, `prompt_versions`, `prompt_variables`, `prompt_outputs`, `favorites` |
| `intelligence` | 7 | `prompt_analyses`, `routing_rules`, `model_pricing`, `model_performance`, `savings_insights` |
| `workspace` | 4 | `projects`, `folders`, `domains`, `activity_events` |
| `community` | 8 | `profiles`, `collections`, `follows`, `likes`, `comments`, `prompt_clones` |
| `auth` | 4 | `users`, `sessions`, `accounts`, `verification_tokens` |
| the rest | 19 | memory, runs, sync, learning, files, email, rescue, terminal, waitlist |

### Why `gen_random_uuid()` and `text` ids

Ids are text, generated in Postgres, not `serial` integers. An integer id leaks
how many rows you have and makes multi-tenant routing awkward; a uuid id is
opaque and can be generated anywhere.

### Migrations are hand-written. This is not ideal, and here is why.

`db:generate` is **broken on this repo**: the drizzle snapshot chain skips
0021–0031, so it emits a migration containing `CREATE TABLE` for the entire
schema. Running it against a live database fails immediately.

So migrations are written by hand — forward-only, idempotent where it matters,
and applied manually. Each file adds its entry to
`apps/api/drizzle/meta/_journal.json`.

This is a real debt and should be fixed properly. Until then, do not run
`db:generate`.

## 2.5 Redis — queue, budgets, cache

| | |
|---|---|
| Server | **Redis 7** (alpine container on the VPS) |
| Client | **ioredis 5** |
| Queue | **BullMQ 5** — one queue named `layerflow`, keys prefixed `bull:` |
| Flags | `--appendonly yes --appendfsync everysec --maxmemory 512mb --maxmemory-policy noeviction` (`LF_REDIS_MAXMEMORY`) in a 768 MB container |

Three settings, each load-bearing:

- **`appendonly yes`** — the queue survives a restart. Without it every reboot
  drops pending agent runs and in-flight budget reservations.
- **`noeviction`** — a full Redis errors loudly instead of silently discarding a
  job. Evicting a queued job is worse than failing the write.
- **512 MB `maxmemory` inside a 768 MB container** — Redis must never be the
  reason the box runs out of memory, and the third of headroom is for the fork
  that rewrites the AOF. Keep `LF_REDIS_MAXMEMORY` about two thirds of
  `LF_REDIS_MEM` if you change either.

**Why local and not Upstash:** queue state and budget reservations are worthless
one second after a restart, and a serverless Redis with eviction is the wrong
tool for a reservation that must hold. Everything LayerFlow keeps in Redis must
be reconstructible from Postgres, but reconstructible-on-demand is not the same
as durable.

## 2.6 Shared packages

```
packages/
├── contracts/       Zod schemas = the wire format, defined once
└── model-registry/  the model catalogue and its pricing
```

Internal dependencies are declared `workspace:*`, so pnpm links the local copy
and **never resolves one from the registry**. The difference between "you are
testing a published 0.0.1 that is three weeks stale" and "you are testing what
is in this repo".

`packages/contracts` is the reason a TypeScript type mismatch across the network
boundary is a build error rather than a production incident.

## 2.7 The Go CLI

`terminal/` — the `lf` binary.

| | |
|---|---|
| Language | **Go 1.25** |
| CLI framework | **Cobra** |
| TUI | **Bubble Tea** + **Lip Gloss** + **Glamour** (markdown) |
| Local DB | **SQLite** (`modernc.org/sqlite` — pure Go, no cgo) |
| Migrations | **golang-migrate** |
| Secrets | **go-keyring** (OS keychain) |
| Files it watches | **fsnotify** |

**Why Go and not TypeScript:** `lf` is installed by a non-developer with one
line. It has to be a single binary that starts instantly and does not need a
Node runtime on their machine.

`modernc.org/sqlite` rather than `mattn/go-sqlite3` specifically because it is
pure Go — no cgo means no C toolchain in the build.

`terminal/` sits outside `apps/` on purpose: putting Go under `apps/` would
imply pnpm workspace membership it does not have, and every editor, test runner
and CI matrix would then treat it as a Node package with a missing
`package.json`.

## 2.8 Testing and CI

| | |
|---|---|
| Runner | **Vitest** 3 (web) / 4 (API) |
| DB in tests | **PGlite** with pgvector — a real Postgres in the process |
| Redis in tests | **ioredis-mock** |
| e2e | **Playwright** (chromium only) |
| CI | GitHub Actions, `.github/workflows/ci.yml` |

PGlite matters: tests run against **real Postgres semantics** — real
transactions, real constraints, real SQL — without a container or a network hop.
An in-memory fake would not have caught the budget-reservation race.

```
pnpm lint          pnpm typecheck
pnpm test:api      pnpm test
```

CI runs Node 22 and Go in parallel jobs, and runs `go test -race` for the CLI.
An `infra` job shellchecks the VPS scripts and the CLI installer, renders the
compose files and checks the shared-box invariants (limits, `lf-` names, only
caddy publishes ports), validates both Caddyfiles and loads every k6 script; the
node job also runs the mock-llm and benchmark self-tests. A `security` job runs
gitleaks (full history), `pnpm audit` and `govulncheck`. On `main` and on manual
runs, an `e2e` job builds the whole stack from `infra/compose.local-e2e.yml`
(mock LLM, no secrets), runs `scripts/healthcheck.sh --e2e`, the V1 acceptance
scenario, a backup and restore drill and a short k6 smoke. `docker.yml` builds
the images, tags them `sha-<commit>` for `deploy.sh` and scans them with Trivy;
`release.yml` builds and signs the CLI (§1.15).

## 2.9 The complete picture

```
Browser
  │
  ▼
Caddy ─── TLS, one route per host
  │
  ▼
Next.js 16 / React 19 / Tailwind 4        ← owns /api/auth, analytics, health
  │  proxies everything else in-process
  ▼
Hono 4 / TypeScript / tsup
  │
  ├──▶ Postgres 16 + pgvector  (Neon, or local on the box)   89 tables
  ├──▶ Redis 7  (local container)                   queue, budgets, cache
  └──▶ Model providers (OpenAI, Anthropic, Gemini, Groq, …)

BullMQ worker ── consumes the same queue ──▶ runs agent steps

Go 1.25 `lf` CLI ── SQLite locally, talks to the same API
```

---

## Related

| | |
|---|---|
| [`infra/README.md`](../infra/README.md) | What each file in `infra/` is for |
| [`scripts/README.md`](../scripts/README.md) | What each ops script does |
| [`tools/loadtest/README.md`](../tools/loadtest/README.md), [`tools/bench/README.md`](../tools/bench/README.md) | Load tests and the coding-agent benchmark |
| [`docs/STATUS.md`](STATUS.md) | Historical snapshot (Oct 2026, before V1 and the KVM 8) |
| [`docs/learning/`](learning/README.md) | The same stack, taught as a course (written before V1) |
| [`docs/SECURITY.md`](SECURITY.md) | Auth, key encryption, SSRF, tenant isolation |
| [`../ARCHITECTURE.md`](../ARCHITECTURE.md) | Where everything lives in the repo |
