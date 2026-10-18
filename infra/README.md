# Deployment (VPS)

Everything runs on ONE box: web, API, worker, Redis. Postgres stays on Neon.

> **Read `compose.vps.yml` first.** It has the topology diagram and explains
> why Redis is on the box and Postgres is not.

---

## What lives where

| Piece | Where | Runs as |
|---|---|---|
| Web | VPS | `lf-web` container → `127.0.0.1:3200` |
| API | VPS | `lf-api` container → `127.0.0.1:3100` |
| Worker | VPS | `lf-worker` container (no port) |
| Redis | VPS | `lf-redis` container |
| Postgres | **Neon** (managed) | `DATABASE_URL` |
| TLS | Caddy on the host | automatic, no certbot |

---

## One-time setup

### 1. Confirm you can reach the box

```bash
ssh lf-vps 'docker ps --filter name=lf- --format "{{.Names}} {{.Status}}"'
```

### 2. Route the frontend

**No root required, and nobody else has to be involved.**

Caddy is already on this box — it is serving nine other people's sites plus
`api.layerflow.dev`. We are not installing anything and taking nothing away.

Caddy exposes an admin API on `127.0.0.1:2019`, reachable by any local user.
Applying a route there reconfigures the running server immediately:

```bash
python3 infra/apply-caddy-route.py     # idempotent; safe to re-run
```

That appends one route: `layerflow.dev` → `127.0.0.1:3200`, with **no path
split**. Next serves the pages *and* the three routes it owns (`/api/auth/*`,
`/api/admin/analytics`, `/api/lf-health`), and proxies the rest of `/api/*` to
the shared Hono app in-process. Sending `/api/*` straight to the API container
404s those three, and the sign-in page then tells users the backend is down.

**The one caveat:** the admin API changes runtime state only. A Caddy restart
rebuilds from `/etc/caddy/Caddyfile`, which `rohit` cannot write, and the route
is lost. Two ways to close that:

**A. A cron entry — works today, no root**

```bash
bash infra/install-caddy-cron.sh          # re-applies within 5 min of a restart
bash infra/install-caddy-cron.sh --remove # undo, once you use option B
```

**B. Make it permanent — one time, needs root**

Worth doing on a server you own. Delete the cron afterwards.

```bash
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak
sudo cat infra/Caddyfile.layerflow >> /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

> ⚠️ **This box is shared.** The Caddyfile also serves other people's apps.
> *Append* only — never overwrite. Validate before reloading: a bad config
> stops Caddy entirely.

### 3. Point DNS at the box

**Done.** Current state, verified:

```
layerflow.dev      A   72.60.99.68     ← the box
api.layerflow.dev  A   72.60.99.68     ← the box
www.layerflow.dev  A   Vercel          ← still the Vercel marketing site
```

`www` deliberately still points at Vercel, so `layerflow.dev` is the only name
that reaches Caddy for the web app.

> **TLS on the apex depends on the ROUTE existing, not just on DNS.**
> Caddy issues a certificate for a hostname it finds in its *running* config.
> The apex route is runtime-only (see step 2), so after any Caddy restart the
> hostname vanishes from the config, Caddy has no cert to serve, and the
> handshake fails with `tlsv1 alert internal error` — which Chrome shows as
> **ERR_SSL_PROTOCOL_ERROR**, even though DNS is perfect and `api.layerflow.dev`
> on the very same IP still works.
>
> That is what step 2's cron exists to prevent. Verify both together:
>
> ```bash
> python3 infra/apply-caddy-route.py   # must not print "already present" forever
> curl -sI https://layerflow.dev | head -1
> ```

### 4. Put the environment on the box

```bash
cd ~/apps/layerflow
cp apps/api/.env.example .env      # then fill it in
chmod 600 .env
```

The templates live per-app (`apps/api/.env.example`, `apps/web/.env.example`);
compose reads the single root `.env` through `env_file` and shares it with both
the web and api containers.

Required, and the two marked ⚠️ must be **identical** to whatever the web app
uses, or sessions break between the two containers:

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Neon. Must end `?sslmode=require` |
| `REDIS_URL` | `redis://redis:6379` — the service name, not localhost |
| `BETTER_AUTH_SECRET` | ⚠️ must match between web and api |
| `PROVIDER_KEYS_KEK` | ⚠️ must match — BYOK keys will not decrypt otherwise |
| `BETTER_AUTH_URL` | ⚠️ must equal `WEB_URL` (`https://layerflow.dev`) |
| `WEB_URL` | `https://layerflow.dev` |
| `CORS_ORIGINS` | `https://layerflow.dev,https://api.layerflow.dev` |
| `WORKER_HEALTH_PORT` | `9091` (optional; the worker has no public port) |

> **`BETTER_AUTH_URL` must be `WEB_URL`, not `api.layerflow.dev`.** This is the
> single most common cause of "logged in on the page but every API call 401s".
> Cookies are issued for one origin.

---

## Deploying

Push to `main` and GitHub Actions builds the images and pushes them to GHCR.
**It does not deploy** — there is no auto-deploy workflow. Run `pnpm deploy:vps`
by hand once the build is green.

**The image is always built in CI, never on the VPS.** This is not a
preference — it was tried and it took the box down: a Next.js production build
saturates the CPUs (load average hit 21 on 2 vCPUs) and left the machine
unresponsive for minutes. That matters more than usual here, because the box
also runs other people's services. The VPS now only pulls a finished image,
which costs seconds.

To deploy by hand:

```bash
pnpm deploy:vps
```

### One-time GitHub setup

Three repository secrets are required (`Settings → Secrets and variables →
Actions`):

| Secret | Value |
|---|---|
| `VPS_HOST` | `72.60.99.68` |
| `VPS_USER` | `rohit` |
| `VPS_SSH_KEY` | the PRIVATE key of the deploy key |

Generate a **deploy key**, not your personal key:

```bash
ssh-keygen -t ed25519 -C "github-deploy-vps" -f ~/.ssh/lf_deploy -N ""
cat ~/.ssh/lf_deploy.pub    # → add to the VPS authorized_keys
cat ~/.ssh/lf_deploy       # → paste the PRIVATE key into VPS_SSH_KEY
ssh-copy-id -i ~/.ssh/lf_deploy.pub lf-vps
```

GHCR needs no extra setup — `GITHUB_TOKEN` is scoped to this repo and the VPS
user already belongs to it.

---

## Checking it is actually up

```bash
pnpm check:vps        # health of web, api, worker from the VPS
```

Health from anywhere:

```bash
curl -s https://api.layerflow.dev/health          # {"status":"ok",...}
curl -sI https://layerflow.dev | head -1          # HTTP/2 200
```

**A container being `Up` is not proof the worker works.** The worker's
healthcheck is disabled because it probes a port it does not listen on — so it
will show `Up` forever even if the BullMQ consumer died. Check the worker
separately:

```bash
docker logs --tail 50 lf-worker
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

---

## Migrations

Migrations do **not** run automatically on deploy. They are run deliberately:

```bash
cd ~/apps/layerflow
pnpm --filter @layerflow/api db:migrate
```

This is on purpose. A migration that runs as part of a deploy can take the site
down at the worst moment and leaves no clean point to roll back to. Run it
first, confirm, then deploy the code that needs it.

---

## Things that will bite you

**Memory.** The box has 7.8 GB shared with other apps. Limits in
`compose.vps.yml` total ~2 GB. If the API starts returning 502s under load,
check `docker stats` before anything else.

**Redis eviction is off** (`--maxmemory-policy noeviction`). That is correct:
silently evicting a job queue is worse than failing a write. A full Redis will
error loudly instead.

**Ports 3200 and 3100 are LayerFlow's; 3000 belongs to someone else.** The web
is published on `127.0.0.1:3200` and the API on `127.0.0.1:3100`. Host port 3000
is another person's app on this box. Do not "tidy" these numbers without
checking what is listening.

**Shared box.** Other people's services run here. Never `docker system prune -a`,
never touch a container without a `lf-` prefix.