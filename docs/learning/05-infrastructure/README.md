# Chapter 5 — Infrastructure

**Read this when:** you are deploying, or you are debugging why something that
worked locally is broken on the box — and you need to know which of Docker,
Compose, Caddy, Linux or DNS is lying to you.

Everything in this chapter is about **one shared VPS**. There is no orchestrator,
no cluster, no managed runtime. Four containers, one reverse proxy, one DNS
record you still have to change yourself.

> **Historical.** This chapter describes the old shared 2-vCPU box
> (`compose.vps.yml`, ports 3200/3100, a Caddy owned by someone else). The
> KVM 8 setup is different: Caddy runs in the stack, only it publishes ports,
> and there is an optional local Postgres. The current runbook is
> [`../../DEPLOYMENT.md`](../../DEPLOYMENT.md). The Docker, Compose, Caddy and
> Linux concepts here still apply.

---

## Files in this chapter

| File | Covers |
|---|---|
| [01 — Linux and processes](01-linux-and-processes.md) | Processes, PIDs, signals, graceful shutdown, users and permissions, the filesystem, env vars, ports and loopback, namespaces and cgroups, memory, OOM kills, load average, disk |
| [02 — Docker](02-docker.md) | Images vs containers, layers and cache, the Dockerfile instruction set, multi-stage builds, `node:22-slim`, `.dockerignore`, Next `output: "standalone"`, non-root, `HEALTHCHECK`, tags, logs, build-arg leakage |
| [03 — Docker Compose](03-docker-compose.md) | Services, `env_file` vs `environment`, `depends_on`, networks and service-name DNS, named volumes, resource limits, profiles, the two overrides, `down -v` |
| [04 — Reverse proxy and TLS](04-reverse-proxy-and-tls.md) | What a proxy is for, TLS and the handshake, why Caddy, the Caddyfile, `flush_interval -1`, the one-routing rule, security headers, HSTS, the admin API and the cron patch |

---

## The infrastructure stack

Every version below was read out of the file in the third column.

| Piece | Version | Where it is pinned | Why this one |
|---|---|---|---|
| **Runtime** | Node 22 | `apps/*/Dockerfile` (`node:22-slim`), `.github/workflows/ci.yml` (`node-version: "22"`) | The API, the web app and the worker are all the same runtime. One version, three places |
| **Package manager** | pnpm 10.32.1 | `package.json` → `"packageManager"` | `npm` cannot read `pnpm-workspace.yaml`. Corepack reads the version from `package.json` in CI and in the images, so the toolchain cannot drift |
| **Web image** | Next.js standalone | `apps/web/Dockerfile` → `ENV NEXT_OUTPUT=standalone` | `output: "standalone"` emits a self-contained server, so the runtime stage copies a handful of files instead of `node_modules` |
| **API image** | tsup → ESM `node22` | `apps/api/Dockerfile` → `pnpm --filter @layerflow/api build` | One image, two entrypoints: `dist/index.js` and `dist/worker.js` |
| **Redis (prod)** | `redis:7-alpine` | `infra/compose.vps.yml` | Local so BullMQ and the budget Lua scripts get real semantics with no network hop |
| **Redis (dev + CI)** | `redis:7` / `redis:7-alpine` | `docker-compose.yml`, `.github/workflows/ci.yml` | Same major version as prod |
| **Postgres (dev)** | `pgvector/pgvector:pg16` | `docker-compose.yml` | Ships the extension, so local matches prod |
| **Postgres (prod)** | Postgres 15 on Neon, us-east-1 | `DATABASE_URL` | Managed. No process to supervise on a box that is already loaded |
| **Reverse proxy** | Caddy | `infra/Caddyfile.layerflow`, `infra/apply-caddy-route.py` | Automatic certificate acquisition and renewal |
| **CI** | GitHub Actions | `.github/workflows/ci.yml`, `docker.yml`, `release.yml` | Lint, typecheck, test, build, then build and push images to `ghcr.io` |
| **Images** | `ghcr.io/rohit94r/layerflow-{api,web,lf}` | `.github/workflows/docker.yml` | Built in CI, never on the VPS |
| **CLI** | Go 1.25.0 | `terminal/go.mod` | A static binary the user installs in one line |

---

## The whole system

This is `infra/compose.vps.yml`'s own ASCII diagram, expanded.

```text
                     ┌───────────── VPS: rohit@72.60.99.68 ─────────────┐
                     │                                                    │
   Browser ─HTTPS─▶  │   :80 / :443   Caddy   (TLS, automatic)           │
                     │      │                                             │
                     │      ├── layerflow.dev, www.layerflow.dev          │
                     │      │      └──▶ 127.0.0.1:3200                   │
                     │      │              lf-web  (Next.js standalone)    │
                     │      │                ├─ owns /api/auth/*          │
                     │      │                ├─ owns /api/admin/analytics │
                     │      │                ├─ owns /api/lf-health       │
                     │      │                └─ /api/* else → Hono,       │
                     │      │                      in the SAME process      │
                     │      │                                             │
                     │      └── api.layerflow.dev                          │
                     │             └──▶ 127.0.0.1:3100                    │
                     │                     lf-api (Hono, :8787 in-container)
                     │                                                    │
                     │   no published port   lf-worker (BullMQ consumer)   │
                     │   lf-redis  (:6379, internal only, appendonly)     │
                     │   Docker (user-level, no sudo)                     │
                     └────────────────────────────────────────────────────┘
                                      │ outbound only
                                      ▼
                          Neon PostgreSQL (managed, us-east-1)
```

Two things to notice before reading any code.

**`lf-web` is the only upstream for `layerflow.dev`.** Not `lf-api`. Not a path
split. Next serves the pages *and* the three routes it owns, and forwards the
rest of `/api/*` to the Hono app in-process via
`apps/web/app/api/[[...route]]/route.ts`. Splitting `/api/*` out to `lf-api`
404s those three, and the sign-in page — which polls `/api/lf-health` before
offering sign-in — then reports *"Backend health check failed"*.

**`api.layerflow.dev` is the direct-access escape hatch**, and the only host
that talks to `lf-api` directly. It already exists in the root-owned Caddyfile,
which is why it keeps working while the apex host is still being sorted out.

---

## THE SHARED BOX

> This is the single most important operational fact in the chapter. Everything
> else in `infra/` is written around it.

`docs/DEPLOYMENT.md` §2.1: *"One VPS. `rohit@72.60.99.68`, Ubuntu 24.04, **2
shared vCPUs**, 7.8 GB RAM. The box is **shared** with other people's
applications. That is not a detail — it changes how you deploy."*

LayerFlow's four containers are a guest here, not a tenant with exclusive
rights. When something goes wrong on the box, the blast radius is not yours.

| Rule | Why |
|---|---|
| **Never `docker system prune -a`** | It deletes every image, container and cache on the machine, including images another app is mid-deploy of. `infra/README.md` and `docs/STATUS.md` both say this in those words |
| **Never touch a container without an `lf-` prefix** | Prod containers are `lf-web`, `lf-api`, `lf-worker`, `lf-redis`. Everything else belongs to someone else |
| **Never `docker restart <anything>` you did not start** | `docker compose restart api` — compose **service** name, scoped to the project — is safe. `docker restart $(docker ps -q)` is not |
| **Host port 3000 is not yours** | It is another person's app. LayerFlow publishes `3200` (web) and `3100` (api). `docs/STATUS.md`: *"Port 3000 is taken"* |
| **Never build images on the box** | See below — this was tried and it failed |
| **Append to `/etc/caddy/Caddyfile`, never overwrite** | It serves nine other people's sites. A bad config stops Caddy entirely, for everyone |
| **Do not `--remove` the caddy cron until root has merged the Caddyfile** | The cron is the only thing keeping the route alive across a restart |

### Why the VPS never builds

`infra/README.md` states it as a past incident, not a preference:

> The image is always built in CI, never on the VPS. This is not a preference —
> it was tried and it took the box down: a Next.js production build saturates
> the CPUs (load average hit 21 on 2 vCPUs) and left the machine unresponsive
> for minutes.

A Next.js production build is the single most CPU-intensive thing in this repo,
and it was run on a machine serving other people's production traffic. The VPS
now only ever *pulls* a finished image, which costs seconds.
[01 — Linux and processes](01-linux-and-processes.md) explains what load average
actually counts, because "21 on 2 vCPUs" means nothing until you do.

### What the box is, precisely

Host `rohit@72.60.99.68` · Ubuntu 24.04 · 2 shared vCPUs · 7.8 GB RAM ·
SSH alias `lf-vps` (override with `LF_VPS_HOST`) · app directory
`/home/rohit/apps/layerflow` (`LF_VPS_DIR`) · **Docker at user level, no sudo**
· Caddy already installed, already serving nine other people's sites plus
`api.layerflow.dev`, admin API on `127.0.0.1:2019` · **no `sudo` for `rohit`**,
which is the single fact that produces the admin-API approach in
[04](04-reverse-proxy-and-tls.md).

---

## The port map

Every number below is from `infra/compose.vps.yml`. Nothing here is inferred.

| Container | Image | Host → container | `cpus` | `mem_limit` | `mem_reservation` | Healthcheck |
|---|---|---|---|---|---|---|
| `lf-web` | `layerflow/web:latest` | `127.0.0.1:3200` → `3000` | `1.0` | `768m` | `384m` | image-defined — `curl 127.0.0.1:3000/` |
| `lf-api` | `layerflow/api:latest` | `127.0.0.1:3100` → `8787` | `1.0` | `512m` | `256m` | image-defined — `fetch 127.0.0.1:8787/health` |
| `lf-worker` | `layerflow/worker:latest` | none | `0.5` | `384m` | `192m` | **disabled** in compose |
| `lf-redis` | `redis:7-alpine` | none | — | `384m` | — | compose-defined — `redis-cli ping` |
| | | | **2.5** | **2048m** | **832m** | |

Two honest notes about that table. **The CPU column sums to 2.5 on a 2-vCPU
box** — these are *quotas*, not reservations: they cap what a container may
consume when contending. `lf-redis` has no cap at all. **And `mem_reservation`
is a soft floor**, not a second limit: `mem_limit` is the hard ceiling, and
exceed it and the kernel OOM-kills the process.

### The local dev port map

A completely different file, at the repo root, for `docker compose up -d`:
`layerflow-postgres` (`pgvector/pgvector:pg16`, `5432:5432`) and
`layerflow-redis` (`redis:7`, `6379:6379`), credentials
`layerflow`/`layerflow`/`layerflow`. Local binds to `0.0.0.0`; production binds
to `127.0.0.1`. That difference is not an accident — see
[01](01-linux-and-processes.md).

---

## The four environment truths

These are the things that will cost you an afternoon if you do not know them
before you start.

### 1. CI builds. It does **not** deploy.

`.github/workflows/ci.yml` runs lint → typecheck → migration verification →
API tests → web tests → both builds. `.github/workflows/docker.yml` builds three
images on every push to `main` and pushes them to `ghcr.io/rohit94r/`. **There
is no auto-deploy workflow.** `scripts/deploy-vps.sh` says so in its own header:

> This is the MANUAL path, and currently the only one.

The sequence is: push → wait for green → `pnpm deploy:vps`. See
`docs/DEPLOYMENT.md` §2.3 for the script's six steps.

### 2. Migrations are manual, and being late about it took the site down.

Not automatic. `infra/README.md`:

> Migrations do **not** run automatically on deploy. They are run deliberately.
> A migration that runs as part of a deploy can take the site down at the worst
> moment and leaves no clean point to roll back to.

The cost of that manual step being forgettable: `docs/DEPLOYMENT.md` §2.5
records that **migrations 0023–0032 sat unapplied for weeks**, and every
authenticated request returned 500. Nothing in the code noticed — a human did.
Port checks reported healthy the whole time.

There is no rollback: no `down` migration exists. A wrong migration is corrected
by writing another one.

### 3. The Caddy route lives in the admin API, and a cron re-applies it.

`/etc/caddy/Caddyfile` is root-owned and `rohit` has no sudo. So the route is
applied over `127.0.0.1:2019` by `infra/apply-caddy-route.py`, which changes
**runtime state only** — a Caddy restart rebuilds from the Caddyfile and the
route is gone. `infra/install-caddy-cron.sh` installs a `*/5 * * * *` crontab
entry that restores it. `docs/DEPLOYMENT.md` §2.10 is blunt: *"Delete the cron
the moment someone with root appends `infra/Caddyfile.layerflow` to the
Caddyfile."* Full explanation in [04](04-reverse-proxy-and-tls.md).

### 4. `www.layerflow.dev` still points at Vercel.

From `infra/README.md` §3:

```text
layerflow.dev      A   72.60.99.68     ← currently 216.198.79.1 (Vercel)
www.layerflow.dev  A   72.60.99.68     ← currently Vercel
api.layerflow.dev  A   72.60.99.68     ← already correct
```

Until the apex A record is changed at the registrar, the route sits idle and
`layerflow.dev` keeps serving the old Vercel deployment. TLS cannot complete
either — Caddy cannot obtain a certificate for a domain that does not resolve
to it. **No server access is needed to fix this; it is a DNS change.**

---

## Local development vs production

The two environments are not the same system at different sizes. They differ in
ways that produce failures that only reproduce in one of them.

| | Local | Production |
|---|---|---|
| **Process count** | 3 Node processes on your host (`pnpm dev` runs `web`, `api`, `worker` via `concurrently`) | 3 containers |
| **Where the API runs** | Standalone on `:8787` | **In-process inside Next**, plus a standalone `lf-api` on `:3100` for `api.layerflow.dev` |
| **Postgres** | `pgvector/pgvector:pg16` container on `5432` | Neon, us-east-1, over TLS (`?sslmode=require`) |
| **Redis address** | `redis://localhost:6379` | `redis://redis:6379` — the **service name**, not localhost |
| **Ports** | `3000` (Next dev), `8787` (API) | `3200` (web), `3100` (api) — loopback only |
| **Build** | `pnpm dev` (no build) / `pnpm build` (normal `.next`) | `NEXT_OUTPUT=standalone`, a production build |
| **Next `output`** | off — `next.config.mjs` only enables it when `NEXT_OUTPUT === "standalone"` | on, set by the Dockerfile |
| **Env source** | `apps/*/.env.local`, per-app | one root `.env` on the box, shared via `env_file` |
| **Who is the user** | one developer, full sudo | `rohit`, **no sudo**, shared box |
| **TLS** | none | Caddy, automatic |
| **Migrations** | `pnpm --filter @layerflow/api db:migrate` | same command, by hand, before deploying |
| **Tests** | `pnpm test:api` needs Postgres + Redis; Redis is `ioredis-mock`, Postgres is **PGlite** inside the test process | nothing runs on the box |

The two that surprise people: **`REDIS_URL` is a different string in each
environment**, and only one is right for where the code is running —
`localhost` on your laptop, `redis` inside a Compose network. And **Next's
`output: "standalone"` is off locally on purpose**, per `next.config.mjs`:
*"it also changes the shape of `.next`, which breaks local dev workflows that
expect a normal build."*

---

## Where to look

| Question | File |
|---|---|
| The topology and every port | [`infra/compose.vps.yml`](../../../infra/compose.vps.yml) |
| The runbook | [`infra/README.md`](../../../infra/README.md) |
| TLS and routing | [`infra/Caddyfile.layerflow`](../../../infra/Caddyfile.layerflow) |
| The no-sudo route installer | [`infra/apply-caddy-route.py`](../../../infra/apply-caddy-route.py) |
| The cron that keeps it alive | [`infra/install-caddy-cron.sh`](../../../infra/install-caddy-cron.sh) |
| The two images | `apps/api/Dockerfile`, `apps/web/Dockerfile` |
| Deploy / verify / CI / local infra | `scripts/deploy-vps.sh`, `scripts/check-vps.sh`, `.github/workflows/`, `docker-compose.yml` |

---

## Inconsistencies found while writing this chapter

Read out of the files rather than guessed. Four were found; **three are now
fixed** and one is noted and harmless.

| Where | What | State |
|---|---|---|
| `infra/README.md` §2 | Claimed the admin-API route sent `layerflow.dev` → `:3000` with `/api/*` and `/v1/*` forwarded to `:3100`. **Stale** — `apply-caddy-route.py` sets `WEB_UPSTREAM = "localhost:3200"` with one upstream and no path split. The script was right; the prose predated the one-origin change | **fixed** |
| `infra/compose.vps.yml:87` | `lf-worker` referenced `image: layerflow/worker:latest`, but **no script or workflow builds that tag.** `deploy-vps.sh` builds only `api` and `web`; `docker.yml` publishes `layerflow-api` and `layerflow-web`. The tag existed only from a manual build, so a fresh deploy could not pull it. The API Dockerfile builds one image serving both processes | **fixed** → `layerflow/api:latest` |
| `.github/workflows/ci.yml:94` | Pinned `go-version: "1.23"` while `terminal/go.mod` requires `go 1.25.0` | **fixed** → `"1.25"` |
| `Caddyfile.layerflow` vs `apply-caddy-route.py` | The Caddyfile dials `127.0.0.1:3200`; the script dials `localhost:3200`. Equivalent in practice, but `localhost` can resolve to `::1` (IPv6) and fail if Caddy listens only on IPv4 | **open, harmless** — both resolve correctly today |

---

## A summary to remember

| | |
|---|---|
| **One box**, 2 shared vCPUs, 7.8 GB | Ubuntu 24.04, `rohit@72.60.99.68`, **no sudo** |
| **The box is shared** | Never `docker system prune -a`; only touch `lf-*`; port 3000 is not yours |
| **CI builds, humans deploy** | No auto-deploy workflow exists |
| **Never build on the VPS** | A Next build took load average to 21 on 2 vCPUs and froze the box |
| **Migrations are manual, forward-only** | 0023–0032 sat unapplied for weeks; every authenticated request 500'd |
| **The Caddy route is runtime-only** | Admin API at `127.0.0.1:2019`; a cron re-applies it every 5 minutes |
| **`www.layerflow.dev` is still Vercel** | Until the A record changes, TLS cannot even issue |
| **`environment` beats `env_file`** | Remove `PORT`/`HOSTNAME` from `lf-web` and the site goes down |
| **Everything routes to Next** | One upstream, no path split. Splitting `/api/*` 404s three routes |
| **Upstreams bind loopback only** | Fail closed: a bad proxy config means "down", never "up but unprotected" |
| **Redis is local, Postgres is Neon** | Queues are disposable; the product is not. Eviction is off |
| **`Up` proves nothing** | `lf-worker`'s healthcheck is disabled; check its logs |
| **Resource limits** | 2048 MB total, `cpus` sum 2.5 on 2 cores — quotas, not reservations |

---

**Next:** [01 — Linux and processes](01-linux-and-processes.md) →

---

## Related

| | |
|---|---|
| [../00-start-here.md](../00-start-here.md) | What LayerFlow is, before any of this matters |
| [../03-backend/README.md](../03-backend/README.md) | The API and the worker that these four containers run |
| [../01-typescript/README.md](../01-typescript/README.md) | The language the app code is written in |
| [../../DEPLOYMENT.md](../../DEPLOYMENT.md) | The operations reference — every section here is a summary of part of it |
| [../../STATUS.md](../../STATUS.md) | What is built, verified, and still broken |
| [../../../ARCHITECTURE.md](../../../ARCHITECTURE.md) | The repo map |
| [../../../infra/README.md](../../../infra/README.md) | Box access, DNS, secrets, the runbook |
