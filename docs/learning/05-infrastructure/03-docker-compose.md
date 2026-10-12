# 03 — Docker Compose

**Read this when:** you are changing `infra/compose.vps.yml`, you are adding a
service, or the site is down after a deploy and you need to know which of the
four services broke and why.

This repo has **two Compose files** that look similar and are not:

| File | For | Services |
|---|---|---|
| [`docker-compose.yml`](../../../docker-compose.yml) | Local development | Postgres + Redis only |
| [`infra/compose.vps.yml`](../../../infra/compose.vps.yml) | Production | The four LayerFlow containers |

Almost every interesting thing in this chapter is about the second one.

---

## What Compose is

A YAML file describing **a set of containers that belong together**, plus the
wires between them: which networks they share, which volumes they mount, what
each one is allowed to consume, and in what order they start.

Without it you would write the equivalent of this by hand:

```bash
docker network create layerflow_lf-net
docker run -d --name lf-redis --network layerflow_lf-net \
  --restart unless-stopped -v layerflow_lf-redisdata:/data --memory 384m \
  redis:7-alpine redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy noeviction
docker run -d --name lf-api --network layerflow_lf-net \
  --restart unless-stopped --env-file .env \
  -p 127.0.0.1:3100:8787 --memory 512m --cpus 1.0 \
  layerflow/api:latest
# … and four more commands, plus the network and volume above
```

Compose collapses that into a version-controlled file that is diffable,
reviewable and reproducible. On a **shared** box that reviewability is not a
nicety — it is the thing that stops you from breaking a neighbour.

---

## The keys you need

| Key | What it does | Trap |
|---|---|---|
| `image` | Which image to run | No `build:` here — images are built elsewhere and shipped |
| `container_name` | The name `docker ps` and `docker logs` show | Makes the name **global**. One container with that name can exist on the host |
| `ports` | Publish a container port on the host | `"IP:HOST:CONTAINER"` — the loopback IP is the security boundary |
| `environment` | Env vars set **inline in the YAML** | **Overrides `env_file`** |
| `env_file` | Load env vars from a file on the host | The file is read at start time, not baked into the image |
| `command` | Override the image's `CMD` | Replaces it entirely; it is not merged |
| `depends_on` | Start-order dependency | Without a `condition`, it waits for *start*, not readiness |
| `volumes` | Mount a host path or a named volume | Named volumes survive container replacement |
| `networks` | Attach to a network | Service names resolve as DNS *inside* the network |
| `mem_limit` / `mem_reservation` / `cpus` | Resource ceilings and floors | See the totals section |
| `healthcheck` | A probe Compose can wait on | `disable: true` turns off the image's |
| `restart` | Restart policy | `unless-stopped`, not `always` |
| `profiles` | Only start when a profile is active | The escape hatch for `docker compose up` safety |

---

## The real `infra/compose.vps.yml`, service by service

The file opens with its own topology diagram and states its own thesis:

> Deploy topology — ONE box, everything.
>
> This file is the map. Read it before changing anything about deployment,
> because the previous split (Fly + Vercel + Neon + Upstash) made it unclear
> which box owned what.

And then the decision the whole file exists to record:

> **WHY REDIS IS ON THE BOX AND POSTGRES IS NOT**
>
> Redis holds queues and in-flight budget reservations — state that is
> worthless a second after a restart. Self-hosting it removes a network hop on
> every job dispatch and a paid dependency for a 6-user test.
>
> Postgres holds the actual product. Neon gives us backups, point-in-time
> restore and failover for free, and losing it would mean losing the company.

The file also documents its own absences, which is rarer and more useful:

> No Postgres container. An earlier config ran one; it held 76 tables and zero
> rows after the Neon switch, and a second database on the box is a trap for
> whoever works on this next — **it will look authoritative and be stale.**

---

### `web` → `lf-web`

```yaml
services:
  web:
    image: layerflow/web:latest
    container_name: lf-web
    restart: unless-stopped
    env_file: .env
    environment:
      PORT: "3000"
      HOSTNAME: "0.0.0.0"
    ports:
      - "127.0.0.1:3200:3000"
    mem_limit: 768m
    mem_reservation: 384m
    cpus: 1.0
    networks:
      - lf-net
```

The largest limit on the box, because a Next.js server rendering React Server
Components is the heaviest thing here. No `depends_on` at all — the web app must
be able to start and serve *something* even when Redis is down, because it owns
the sign-in page and `/api/lf-health`, which is what tells a user the backend
is unavailable.

The two `environment` lines are covered in their own section below, because they
are the subtlest thing in this repository.

### `api` → `lf-api`

```yaml
  api:
    image: layerflow/api:latest
    container_name: lf-api
    restart: unless-stopped
    env_file: .env
    ports:
      - "127.0.0.1:3100:8787"
    depends_on:
      redis:
        condition: service_healthy
    mem_limit: 512m
    mem_reservation: 256m
    cpus: 1.0
    networks:
      - lf-net
```

No `environment` override — because this is the service the shared `.env` was
written for. `PORT=8787` in `.env` is *correct* here, and the image's
`ENV PORT=8787` matches it.

`127.0.0.1:3100:8787`: host 3100 → container 8787. `api.layerflow.dev` is the
only host that reaches this, and it is already in the root-owned Caddyfile.

### `worker` → `lf-worker`

```yaml
  worker:
    image: layerflow/worker:latest
    container_name: lf-worker
    restart: unless-stopped
    env_file: .env
    command: ["node", "--max-old-space-size=256", "dist/worker.js"]
    depends_on:
      redis:
        condition: service_healthy
      api:
        condition: service_started
    healthcheck:
      disable: true
    mem_limit: 384m
    mem_reservation: 192m
    cpus: 0.5
    networks:
      - lf-net
```

Four things to read here:

**`command:` replaces `CMD` entirely** — this is how the API image becomes the
worker. The image's `CMD ["node", "apps/api/dist/index.js"]` is discarded.

**`--max-old-space-size=256`** caps V8's heap below the `mem_limit: 384m`. The
100 MB gap is headroom for code, stacks, buffers and descriptors. When the heap
cap trips, V8 throws a **catchable** `JavaScript heap out of memory`; when a
cgroup `mem_limit` trips, the kernel OOM-kills the process with no stack trace.

**Two `depends_on` conditions, deliberately different.** `redis:
service_healthy` — the API cannot serve a budget check without Redis, and an
unhealthy Redis means the right behaviour is `503 budget_unavailable`, not a
pass. `api: service_started` — the worker does not need the API to be *ready*,
only to exist. Making the worker wait on the API's health would mean a slow API
start delays every job, for no benefit.

**No `ports:` key.** The worker is unreachable from the host, by design. It
listens on `9091` inside the Compose network only.

> **An unresolved detail in this repo, stated rather than hidden.** The service
> key is `worker` but the image is `layerflow/worker:latest`, and **no script or
> workflow builds that tag.** `deploy-vps.sh` builds and ships only
> `$REGISTRY/api:latest` and `$REGISTRY/web:latest`; `docker.yml` publishes
> `layerflow-api` and `layerflow-web`. Meanwhile `apps/api/Dockerfile` says one
> image serves both, with compose overriding the command. So the consistent
> reading is that the worker should run `layerflow/api:latest`. Either
> `layerflow/worker:latest` exists on the box from a manual build, or `compose
> up -d` would try and fail to pull it. **Check with `docker images` on the box
> before assuming.**

### `redis` → `lf-redis`

```yaml
  redis:
    image: redis:7-alpine
    container_name: lf-redis
    restart: unless-stopped
    command: ["redis-server", "--appendonly", "yes",
              "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
    volumes:
      - lf-redisdata:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 5
    mem_limit: 384m
    networks:
      - lf-net
```

Four flags, each with a reason:

| Flag | Why |
|---|---|
| `--appendonly yes` | *"so a queue survives a restart. Without it every reboot drops pending agent runs and in-flight budget reservations"* |
| `--maxmemory 256mb` | Redis's own accounting overhead sits inside the `mem_limit: 384m` |
| `--maxmemory-policy noeviction` | A full Redis **errors loudly** instead of silently deleting a queued job |
| *(no `--save`)* | `appendonly` is the durable mode; RDB snapshots on top are redundant here |

`--appendonly yes` writes an append-only file to `/data`, which is why the
volume matters. Without it, every `compose up -d` that recreates the container
loses the queue — and the in-flight budget reservations with it, which is the
failure mode the API surfaces as `503 budget_unavailable`.

`--maxmemory-policy noeviction` is the decision to make failures **legible**.
`infra/README.md`:

> That is correct: silently evicting a job queue is worse than failing a write.
> A full Redis will error loudly instead.

Note the asymmetry with the other three services: Redis's healthcheck is defined
in **Compose**, not in the image, and it is the only one anything waits on.

### The shared scaffolding

```yaml
networks:
  lf-net:
    name: layerflow_lf-net
    external: true

volumes:
  lf-redisdata:
    name: layerflow_lf-redisdata
```

Both have a `name:` that overrides Compose's automatic
`{project}_{key}` naming — so the network is `layerflow_lf-net` and the volume is
`layerflow_lf-redisdata` no matter what directory the compose file is invoked
from.

`external: true` is the important one: **Compose will not create it, and will
not delete it.** It must already exist:

```bash
docker network create layerflow_lf-net
```

This matters on a shared box. A non-external network would be created and
destroyed by `docker compose down`, and the volume — which holds the queue —
would be destroyed with it.

---

## The two overrides, and why they are not optional

```yaml
env_file: .env
environment:
  PORT: "3000"
  HOSTNAME: "0.0.0.0"
```

### `environment` overrides `env_file`. This ordering is load-bearing.

`docs/DEPLOYMENT.md` §2.2:

> `environment` overrides `env_file`. That ordering is load-bearing — remove it
> and the site goes down in a way that looks like a network fault.

Remember what `.env` contains: it is **one shared file**, written for the API.
`infra/README.md`:

> The templates live per-app (`apps/api/.env.example`, `apps/web/.env.example`);
> compose reads the single root `.env` through `env_file` and shares it with both
> the web and api containers.

So `PORT=8787` is in there, correctly, for `lf-api`. And `lf-web` reads the same
file. These two lines are what stops it.

### Override 1 — `PORT: "3000"`

The failure, from the compose file's own comment:

> `environment` overrides `env_file`, which it must: the shared `.env` sets
> `PORT=8787` for the API, and a Next standalone server that inherits it listens
> on 8787 instead of 3000 — so the container starts, **reports healthy**, and
> Caddy gets connection-refused on the port it is proxying.

Trace it precisely, because "healthy and broken at the same time" is the whole
problem:

| | Expected | Without the override |
|---|---|---|
| Process listens on | container port 3000 | container port **8787** |
| Docker publishes | `127.0.0.1:3200` → 3000 | `127.0.0.1:3200` → **3000** |
| Web healthcheck | `curl 127.0.0.1:3000/` → 200 | `curl 127.0.0.1:3000/` → **connection refused** |
| Caddy dials | `127.0.0.1:3200` → Next | `127.0.0.1:3200` → **nothing listening** |
| Symptom | | site down, and it looks like a proxy fault |

The row that matters is the third. Next standalone reads `process.env.PORT` at
boot, so the container is listening on 8787 — and 8787 *is* the API's port, but
on a different container. Inside the network `lf-api` owns that; nothing on the
published port 3200 is listening at all.

### Override 2 — `HOSTNAME: "0.0.0.0"`

> Next's standalone server binds to `$HOSTNAME`, and Docker sets that to the
> container ID. It then listens only on that one interface, so a loopback
> healthcheck gets connection-refused and the container reports **unhealthy while
> serving traffic perfectly well**.

The mechanism is Docker's own convention: **Docker sets `HOSTNAME` to the
container ID by default.** Next's standalone server binds to `$HOSTNAME`. So
unless you override it, Next binds to an address that is not an interface it can
bind to in the way you expect, and the loopback probe in the healthcheck fails.

Same image, same code, opposite symptom:

| Override | Symptom when missing |
|---|---|
| `PORT` | Container **healthy**, site **down**, Caddy gets connection refused |
| `HOSTNAME` | Container **unhealthy**, site **works fine** |

One fails open and one fails closed, and neither looks like what it is. That is
why they are worth understanding rather than copying.

The image sets both defensively as well:

```dockerfile
# apps/web/Dockerfile — runtime stage
ENV PORT=3000
# Next's standalone server binds to $HOSTNAME. Docker sets that to the
# container ID, so without this it listens on a single interface and a
# loopback healthcheck fails while the container is serving perfectly.
ENV HOSTNAME=0.0.0.0
```

The image defaults are correct, so `docker run` works. The Compose overrides
exist because **`env_file` sits between the image and the process** and can
undo them. The image cannot defend against its own environment file.

---

## Networks and service-name DNS

```yaml
networks:
  lf-net:
    name: layerflow_lf-net
    external: true
```

A user-defined **bridge** network. Docker's embedded DNS server answers
`<service-name>` for every container attached to it.

```bash
infra/README.md
REDIS_URL   redis://redis:6379   — the service name, not localhost
```

```text
apps/api/.env.example (local)
REDIS_URL=redis://localhost:6379
```

**Those are the same key with different values, and each is correct in exactly
one environment.**

Inside the Compose network, `redis` resolves to the IP of `lf-redis`. From your
laptop, `localhost:6379` resolves to the published port on `layerflow-redis`. A
container's `localhost` is *itself* — so `redis://localhost:6379` inside
`lf-api` points at `lf-api` itself and fails with `ECONNREFUSED`.

Also note: the DNS name is the **service key** (`redis`), **not** the
`container_name` (`lf-redis`). Two different names, and only one of them is what
goes in the URL.

Setting `localhost` here is the single most common "works locally, 503 in
production" bug. It produces a connection error, not a wrong answer, which is
almost as bad — `ensureRedis()` throws `503 budget_unavailable` and every model
call fails.

---

## Named volumes

```yaml
volumes:
  - lf-redisdata:/data

volumes:
  lf-redisdata:
    name: layerflow_lf-redisdata
```

A named volume is storage managed by Docker, outside any container's writable
layer. It **outlives the container**.

That is the entire reason it exists here: `--appendonly yes` writes the queue to
`/data`, and without a volume `docker compose up -d --force-recreate` — or any
future migration to a new Redis version — throws the queue away and every
in-flight budget reservation with it.

`--remove-orphans` in the deploy path removes containers with no matching
service, not volumes. And because `external: true` is set on the network, not
the volume, the volume is Compose-managed and survives `docker compose down`.

**`docker compose down -v` removes named volumes.** See the commands section.

---

## `depends_on` with `condition: service_healthy`

```yaml
depends_on:
  redis:
    condition: service_healthy
```

Plain `depends_on` is start-order only: Compose waits for Redis's *container* to
be created and started, then starts `lf-api`. Redis at that instant has not
finished loading its dataset.

`condition: service_healthy` waits for the healthcheck to pass. For Redis, that
means a real `PONG`:

```yaml
healthcheck:
  test: ["CMD", "redis-cli", "ping"]
  interval: 10s
  timeout: 3s
  retries: 5
```

so `lf-api` starts against a Redis that answers. BullMQ and the budget Lua
scripts need that — a Lua script against a half-loaded Redis fails.

**The trade-off.** `service_healthy` means `docker compose up -d` **blocks** until
Redis is healthy. If Redis is unhealthy, the whole `up` stalls, and nothing
starts. That is correct here — a budget check without Redis is a guaranteed 503
— but it means `docker compose up -d` needs a timeout you are willing to wait
through, and an unhealthy Redis looks like "the deploy is hanging".

---

## Resource limits, and why they total ~2 GB

| Container | `cpus` | `mem_limit` | `mem_reservation` |
|---|---|---|---|
| `lf-web` | `1.0` | `768m` | `384m` |
| `lf-api` | `1.0` | `512m` | `256m` |
| `lf-worker` | `0.5` | `384m` | `192m` |
| `lf-redis` | — | `384m` | — |
| | **2.5** | **2048m** | **832m** |

`docs/DEPLOYMENT.md` §2.1:

> Memory limits total ~2 GB of 7.8 GB. The rest belongs to other apps.

**They are ceilings, not reservations.** `cpus: 1.0` means *this container may
consume at most one core's worth of CPU time per second when contending*. It
does not hold a core in reserve. That is why a sum of 2.5 on a 2-vCPU box is
fine: at any instant, at most 2 cores' worth is actually running, and the
scheduler time-slices the rest. Over-subscription is safe; the guarantee is that
no *single* container can eat the machine.

**`mem_limit` is enforced by the kernel.** Exceed it and the process in that
container is OOM-killed — which on a shared box is the difference between one
container restarting and a neighbour's database dying.

**`mem_reservation` is a soft floor.** It tells the scheduler not to squeeze
this container below that. `lf-web` gets the largest reservation because it is
the container with the most transient working set; a Next.js build cache and RSC
renders spike and then drop.

**`lf-redis` has no `mem_reservation` and no `cpus`.** Deliberate: Redis's
memory is dominated by the append-only file it appends to, and throttling it on
CPU is the one thing you should never do to a queue.

Verify the arithmetic on the box:

```bash
docker stats --no-stream
docker system df
```

---

## Local dev Compose vs production Compose

```yaml
# docker-compose.yml — repo root
services:
  postgres:
    image: pgvector/pgvector:pg16
    container_name: layerflow-postgres
    environment:
      POSTGRES_USER: layerflow
      POSTGRES_PASSWORD: layerflow
      POSTGRES_DB: layerflow
    ports:
      - "5432:5432"
    volumes:
      - layerflow_pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U layerflow"]
      interval: 5s
      timeout: 3s
      retries: 10

  redis:
    image: redis:7
    container_name: layerflow-redis
    ports:
      - "6379:6379"
    volumes:
      - layerflow_redisdata:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
```

| | Local | Production |
|---|---|---|
| Services | 2 | 4 |
| Postgres | `pgvector/pgvector:pg16` container | **Neon**, not a container |
| Ports | `0.0.0.0` — all interfaces | **`127.0.0.1`** — loopback only |
| `restart` | unset (default `no`) | `unless-stopped` on all four |
| Healthchecks | aggressive: `interval: 5s`, `retries: 10` | slower: `10s`/`5` for Redis, image defaults `30s`/`3` for the apps |
| Network | implicit (`<project>_default`) | explicit, `external: true`, shared with the rest of the box |
| Env | per-app `.env.local` | one root `.env` via `env_file` |
| Ports needed | 5432, 6379 | 3200, 3100 |

Local healthchecks are aggressive because you are starting cold and want it green
fast. Production healthchecks are slower because on a 2-vCPU box a 5-second probe
across four containers is a measurable, continuous tax.

Local binding to all interfaces is convenience — your laptop is not a public
host. Copying that line into `infra/compose.vps.yml` would publish the production
database to the internet.

---

## Profiles

```yaml
services:
  debug-tool:
    image: alpine
    profiles: ["debug"]        # opt in: docker compose --profile debug up -d
```

A profiled service does not start with a bare `docker compose up -d`. Useful on
a **shared** box, where the default blast radius of `up` should be as small as
possible: an expensive one-off container is opt-in, not something a rushed `up`
starts by accident.

Not used in either Compose file here — both are small enough that every service
is always wanted. Worth knowing when you add one.

---

## Commands

```bash
# start / stop
docker compose -f docker-compose.vps.yml up -d          # create + start
docker compose -f docker-compose.vps.yml up -d --remove-orphans   # ← deploy path
docker compose -f docker-compose.vps.yml down           # remove containers + network
docker compose -f docker-compose.vps.yml down -v        # ⚠ ALSO REMOVES VOLUMES
docker compose -f docker-compose.vps.yml restart api    # restart one SERVICE
docker compose -f docker-compose.vps.yml up -d --force-recreate redis

# look
docker compose -f docker-compose.vps.yml ps
docker compose -f docker-compose.vps.yml config          # resolved, merged YAML — read this when confused
docker compose -f docker-compose.vps.yml logs -f --tail 100 lf-api

# go inside
docker compose -f docker-compose.vps.yml exec lf-api sh
docker compose -f docker-compose.vps.yml exec lf-redis redis-cli LLEN bull:layerflow:wait
```

`docker compose config` is the debugging tool people skip. It prints the file
after merging `env_file`, resolving `depends_on`, and applying every default —
so you can see the actual `PORT` the web container would get without starting
anything.

### `down -v` is dangerous

```bash
docker compose down      # removes containers and the default network
docker compose down -v   # ALSO REMOVES NAMED VOLUMES
```

On this box, `down -v` deletes `layerflow_lf-redisdata` — the append-only file
holding the job queue and every in-flight budget reservation. Jobs silently
disappear; reservations vanish and the counters disagree with the ledger until
`reconcileBudgets()` runs.

**Never `down -v` on the VPS.** The deploy path does not use it:

```bash
# scripts/deploy-vps.sh
ssh "$HOST" "cd '$REMOTE_DIR' && cp -n infra/compose.vps.yml docker-compose.vps.yml 2>/dev/null; \
  docker compose -f docker-compose.vps.yml up -d --remove-orphans"
```

`up -d --remove-orphans`: `--remove-orphans` clears containers belonging to
services that no longer exist in the file — LayerFlow's own leftovers — and
leaves everything else, including volumes, untouched.

`cp -n` copies `infra/compose.vps.yml` to `docker-compose.vps.yml` on the box
**without overwriting** (`-n` = no-clobber), so a hand-edited file on the box
survives the next deploy.

### And never `docker system prune -a`

```bash
# infra/README.md
docker system prune -a     # ❌ deletes every unused image on the machine
```

On a box you own, `-a` is just aggressive housekeeping. On this box it deletes
images another app is mid-deploy of, and their containers. Prune by name:

```bash
docker images layerflow/api
docker rmi layerflow/api:<tag>       # targeted
```

---

## A summary to remember

| | |
|---|---|
| **Two Compose files** | Root `docker-compose.yml` = local (2 services). `infra/compose.vps.yml` = prod (4) |
| **`env_file: .env` is shared** | One root file for web + api + worker, written for the API |
| **`environment` overrides `env_file`** | That ordering is load-bearing. Remove it and the site goes down |
| **`PORT: "3000"` on `lf-web`** | Without it, Next listens on 8787. **Container healthy, site down**, Caddy refused |
| **`HOSTNAME: "0.0.0.0"` on `lf-web`** | Without it, Next binds to the container ID. **Container unhealthy, site fine** |
| **The image already sets both** | `env_file` sits in between and can undo them. The image cannot defend against its own env file |
| **`container_name` is global** | `lf-*` — and never touch anything else on the box |
| **`127.0.0.1:3200:3000`** | Loopback-only is the security boundary. Fail closed |
| **`REDIS_URL=redis://redis:6379`** | The **service key**, not `container_name`, not `localhost` |
| **`localhost` in a container is itself** | `ECONNREFUSED`, then `503 budget_unavailable` on every model call |
| **`lf-net` is `external: true`** | Compose neither creates nor deletes it. `layerflow_lf-net` |
| **Named volume `layerflow_lf-redisdata`** | `--appendonly yes` writes the queue there. It must outlive the container |
| **`condition: service_healthy`** | `up` blocks until Redis answers `PONG`. Correct — and it looks like a hang when Redis is sick |
| **`api: service_started`** | The worker needs the API to exist, not to be ready |
| **`cpus` are ceilings, not reservations** | 2.5 total on 2 vCPUs is fine. No single container can eat the box |
| **`mem_limit` 2048m of 7.8 GB** | The rest belongs to other apps |
| **The worker's healthcheck is disabled** | It probes `PORT`=8787; the worker listens on 9091. Left lying rather than falsely red |
| **`--max-old-space-size=256` < `mem_limit: 384m`** | V8's cap trips catchably; the cgroup trips uncatchably |
| **`--maxmemory-policy noeviction`** | A full Redis errors loudly. Silently dropping a job is worse |
| **`down -v` deletes the queue** | Never on the VPS |
| **`--remove-orphans`, not `prune -a`** | Clears your leftovers, not a neighbour's images |
| **`docker compose config`** | Resolved YAML. Read it when `environment` vs `env_file` confuses you |
| **`command:` replaces `CMD` entirely** | That is how one image is two services |

---

**Next:** [04 — Reverse proxy and TLS](04-reverse-proxy-and-tls.md) →
