# Deployment — LayerFlow

The runbook for running LayerFlow on **one Hostinger KVM 8** (8 vCPU, 32 GB,
400 GB NVMe, Ubuntu 24.04). Everything here is done by hand, by the founder,
with the scripts in this repo. Part 2 explains the stack and why it is built
the way it is.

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
| [`infra/Caddyfile`](../infra/Caddyfile) | TLS, HSTS, security headers, compression; installed root-owned at `/etc/layerflow/Caddyfile` |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Deploy a commit: pull → migrate → up → health gate → automatic rollback |
| [`scripts/lf-compose.sh`](../scripts/lf-compose.sh) | `docker compose` with the right project, file and image tag (`ps`, `logs`, `exec` …) |
| [`scripts/healthcheck.sh`](../scripts/healthcheck.sh) | Web, API, worker, Redis, Postgres, disk, backups, TLS. Exit 0 / 1 down / 2 degraded |
| [`scripts/backup.sh`](../scripts/backup.sh), [`scripts/restore.sh`](../scripts/restore.sh) | Encrypted nightly backups; restore drill into a throwaway container |
| [`.env.production.example`](../.env.production.example) | Every variable the app reads, commented |
| [`infra/compose.local-e2e.yml`](../infra/compose.local-e2e.yml) | The whole stack on a laptop against a mock LLM ([`tools/mock-llm`](../tools/mock-llm/README.md)) |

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
```

Containers: `lf-caddy` (the only one with public ports, 80/443), `lf-web`
(Next + the whole API in-process, serves `layerflow.dev`), `lf-api` (the
direct API host `api.layerflow.dev` and `/api/ws`), `lf-worker` (BullMQ,
agents), `lf-redis` (AOF on, `noeviction`, 1 GB), and with
`COMPOSE_PROFILES=localdb` `lf-postgres`. CPU and memory limits follow
overall.md §8.3; logs are capped at 10 MB × 5 per container.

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

It gets 2 CPUs / 8 GB, `shared_buffers=2GB`, and its own volume. Backups then
come from the container (`backup.sh` notices). Neon needs no profile.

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
  or degraded: web, API, worker liveness and queue depth, Redis ping and memory
  (warn 70 %, fail 90 %), Postgres, disk (warn 75 %, fail 90 %), age of the
  newest backup (warn after 26 h), TLS expiry.
- **External uptime**: a free uptime monitor (UptimeRobot, Better Stack) on
  `https://layerflow.dev/api/lf-health`, so you hear about it when the whole box is down.
- **By hand**:

  ```bash
  scripts/healthcheck.sh                       # the full table
  scripts/lf-compose.sh logs -f --tail 100 web worker
  docker stats --no-stream
  scripts/lf-compose.sh exec redis redis-cli info memory | grep used_memory_human
  ```

- **Upgrade trigger** (overall.md §8.3): CPU above 70 % for 15 minutes, RAM
  above 75 %, queue wait p95 above 60 s, or roughly 150–200 active paying users.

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
7. **Benchmarks and load tests** never touch real providers unless asked:
   `tools/loadtest` runs against mock-llm; `tools/bench` is a dry run by
   default and a paid run needs a key, `--yes` and stops at `--max-usd`.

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
  `LF_HTTP_PORT` / `LF_HTTPS_PORT` / `LF_CADDYFILE` to run beside something else.

## 1.12 When something breaks

| Symptom | Look at |
|---|---|
| Deploy stops at "migrate" | `scripts/lf-compose.sh run --rm migrate` prints the failing migration; nothing running changed |
| Health gate fails, rolled back | `logs/deploy.log`, then `scripts/lf-compose.sh logs --tail 200 web api worker` |
| Site down, containers healthy | `scripts/lf-compose.sh logs caddy` (certificates, DNS); `sudo ufw status` |
| Boot loop with an env error | the app prints which variable failed validation; check for `KEY=` with an empty value |
| Redis memory warning | queue backlog (`healthcheck.sh` shows depth); `noeviction` means writes fail at 1 GB rather than losing jobs |
| Disk warning | `docker system df`; `docker image prune` (deploy.sh does this after each good deploy); old backups |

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
`pgvector/pgvector` container (`COMPOSE_PROFILES=localdb`, 2 CPU / 8 GB) removes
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
| Flags | `--appendonly yes --maxmemory 256mb --maxmemory-policy noeviction` |

Three settings, each load-bearing:

- **`appendonly yes`** — the queue survives a restart. Without it every reboot
  drops pending agent runs and in-flight budget reservations.
- **`noeviction`** — a full Redis errors loudly instead of silently discarding a
  job. Evicting a queued job is worse than failing the write.
- **256mb cap** — Redis must never be the reason the box runs out of memory.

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
An `infra` job shellchecks the VPS scripts, renders both compose files and
validates the Caddyfile; the node job also runs the mock-llm and benchmark
self-tests. On `main` and on manual runs, an `e2e` job builds the whole stack
from `infra/compose.local-e2e.yml` (mock LLM, no secrets), runs
`scripts/healthcheck.sh --e2e` and a short k6 smoke. `docker.yml` builds the
images and tags them `sha-<commit>` for `deploy.sh`.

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
