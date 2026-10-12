# 06 — Deployment

**Read this when:** you are shipping a change, or something is broken in
production and you need the ordered list of things to check.

---

## What "deploy" means here

Not a platform. One box, four containers, a script.

```
1. build an image locally
2. stream it to the VPS over SSH
3. restart the containers
4. verify — and exit non-zero if anything is wrong
```

That is the whole deployment system. There is no orchestrator, no blue/green,
no canary.

---

## The target

| | |
|---|---|
| Host | `rohit@72.60.99.68` |
| OS | Ubuntu 24.04 |
| CPU | **2 shared vCPUs** |
| RAM | 7.8 GB, **shared with other people's apps** |
| Directory | `/home/rohit/apps/layerflow` |
| SSH alias | `lf-vps` (key auth) |

| Container | Image | Host port | CPU | Memory |
|---|---|---|---|---|
| `lf-web` | `layerflow/web:latest` | `127.0.0.1:3200` | 1.0 | 768 MB |
| `lf-api` | `layerflow/api:latest` | `127.0.0.1:3100` | 1.0 | 512 MB |
| `lf-worker` | `layerflow/api:latest` | none | 0.5 | 384 MB |
| `lf-redis` | `redis:7-alpine` | none | — | 384 MB |

`lf-worker` runs the **same image** as `lf-api`, distinguished only by its
command. One build, two processes — they can never disagree about which version
they are.

### The box is not yours

This is the single most important operational fact. Other people's services run
here.

- **Never** `docker system prune -a`. It deletes other people's images.
- **Never** touch a container without an `lf-` prefix.
- **Never** build images here (see below).
- Host port **3000 belongs to someone else**. LayerFlow is 3200 and 3100. Do not
  "tidy" those numbers without checking what is listening.

---

## Deploying

```bash
pnpm deploy:vps                    # everything
pnpm deploy:vps -- --web-only      # just the frontend
pnpm deploy:vps -- --api-only      # API + worker
pnpm deploy:vps -- --migrate       # migrations first, then deploy
```

Overridable: `LF_VPS_HOST`, `LF_VPS_DIR`, `LF_REGISTRY`.

### What the script actually does

Read `scripts/deploy-vps.sh` for the source. The stages:

**1. Preflight**

```bash
command -v pnpm  || die "pnpm not installed"
command -v docker || die "docker not installed"
git diff --quiet || die "uncommitted changes — commit or stash first, the build is from HEAD"
ssh -o BatchMode=yes "$HOST" true || die "cannot SSH without a password"
```

Cheap checks that turn a confusing failure in ten minutes into an obvious one
now. The dirty-tree check matters because **the build comes from HEAD** — an
uncommitted change is silently not deployed.

**2. Build**

```bash
docker build -f apps/api/Dockerfile -t layerflow/api:latest .
docker build -f apps/web/Dockerfile -t layerflow/web:latest .
```

**3. Ship**

```bash
docker save layerflow/api:latest | gzip -1 | ssh lf-vps "gunzip | docker load"
```

Images are streamed, not pushed to a registry. No credentials needed, and it
removes the whole class of "works locally, 404 from the registry" failure.

`docker.yml` also publishes to GHCR on every push, so both paths exist.

**4. Migrate** — only with `--migrate`.

**5. Restart**

```bash
ssh lf-vps "cd ~/apps/layerflow && docker compose -f docker-compose.vps.yml up -d --remove-orphans"
```

**6. Verify — and this is the important one**

The script curls `/health` on 3100 and `/` on 3200 and **exits non-zero** if
either fails, printing container logs on the way out.

A deploy script that prints "done" and leaves a crashed container is worse than
no deploy script. This one refuses to lie.

---

## Why CI builds but never deploys

`.github/workflows/docker.yml` builds all three images on every push to `main`
and pushes to `ghcr.io/rohit94r/`. **No workflow deploys them.**

Push, wait for green, then run `pnpm deploy:vps`.

### Never build on the VPS

This was tried and it took the box down. A Next.js production build saturated
the shared CPUs — **load average 21 on 2 vCPUs** — and froze it for minutes.
Other people's services went down with it.

The box now only ever pulls or receives a finished image, which costs seconds.
This is why `docker.yml` exists at all.

### Wiring auto-deploy

Needs three repository secrets:

| Secret | Value |
|---|---|
| `VPS_HOST` | `72.60.99.68` |
| `VPS_USER` | `rohit` |
| `VPS_SSH_KEY` | the **private** key of a deploy key |

Use a dedicated deploy key, not a personal one:

```bash
ssh-keygen -t ed25519 -C "github-deploy-vps" -f ~/.ssh/lf_deploy -N ""
ssh-copy-id -i ~/.ssh/lf_deploy.pub lf-vps
# paste the PRIVATE key into VPS_SSH_KEY
```

Until that exists, a green build does not ship. Someone must run the deploy.

---

## Migrations

**Migrations do not run as part of a deploy.** Deliberately — one that runs
inside a deploy can take the site down at the worst moment and leaves no clean
rollback point.

```bash
ssh lf-vps
cd ~/apps/layerflow
pnpm --filter @layerflow/api db:migrate
```

### The outage this caused

Migrations **0023–0032 sat unapplied for weeks**. Because the step was manual
and nothing reminded anyone, every authenticated request returned 500. Port
checks were green. Only a human noticed.

**Nothing in the code catches this.** The lesson is that a manual step with no
alarm is not a process.

The fix is one workflow step:

```yaml
- name: Apply migrations
  run: pnpm --filter @layerflow/api db:migrate
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
```

It has not been added. Until it is, run migrations by hand.

### `db:generate` is broken

The drizzle snapshot chain skips 0021–0031, so the generator emits a migration
containing `CREATE TABLE` for the **entire** schema. Against a live database it
fails immediately.

Migrations are hand-written: forward-only, `IF NOT EXISTS` where it matters,
`DO $$` guards around foreign keys, plus a journal entry. See
[04 — Migrations](../04-data/04-migrations.md).

---

## Verifying a deploy

```bash
pnpm check:vps              # from here, over the public URLs
pnpm check:vps -- --local  # check the containers from inside the box
```

### What it checks, and why each one exists

| Check | Why |
|---|---|
| `/health` on `127.0.0.1:3100` reports `status: ok` | the API and its dependencies |
| `/` on `127.0.0.1:3200` returns 2xx/3xx | the web serves |
| all four `lf-*` containers running | nothing has crash-looped |
| **worker logs free of error/fatal/ECONNREFUSED** | the only real worker signal |
| Redis answers `PONG` | the queue backend is alive |
| public endpoints respond | DNS and TLS are right |

### `Up` proves nothing about the worker

The worker's healthcheck is **disabled**, because the image's healthcheck probes
`:8787` and the worker never listens there — it would report unhealthy forever
while working perfectly.

So `docker ps` shows `Up` even if the BullMQ consumer died an hour ago. Check:

```bash
docker logs --tail 50 lf-worker
docker exec lf-redis redis-cli LLEN bull:layerflow:wait
```

### Port checks miss the product

Health endpoints prove the server is answering. They prove nothing about whether
a person can use the thing.

```bash
cd apps/api && npx tsx scripts/smoke-product.ts
```

Signs up through the real auth endpoint, then **uses the product**: creates a
chat, creates a job, reads the timeline, composes a blueprint, runs a real SEO
audit against example.com, and confirms a second user cannot read the first
user's job. 13 checks.

**This is what caught the unapplied-migrations bug that every port check
reported as healthy.** Run it after every deploy.

Against local:

```bash
SMOKE_BASE=http://localhost:3200 npx tsx scripts/smoke-product.ts
```

---

## When something breaks

Work down this list — each step narrows it.

```bash
ssh lf-vps
pnpm check:vps -- --local        # 1. which of these fail?
docker ps --filter name=lf-       # 2. is anything crash-looping?
docker stats --no-stream          # 3. memory — the usual cause under load
docker logs --tail 100 lf-api     # 4. what did it say?
docker logs --tail 100 lf-worker  # 5. is the consumer alive?
docker logs --tail 100 lf-web
```

### Symptom → cause

| Symptom | Most likely cause |
|---|---|
| Site loads, every API call **401s** | `BETTER_AUTH_URL` ≠ `WEB_URL`, or the secret differs between containers |
| **Every request 500s** | Migrations not applied. Run `db:migrate` |
| Web healthy, Caddy gets **connection refused** | The `PORT: "3000"` override is missing from `compose.vps.yml` |
| Web reports **unhealthy but serves fine** | The `HOSTNAME: "0.0.0.0"` override is missing |
| Worker silent, jobs never run | Read `docker logs lf-worker`; its healthcheck is disabled so `Up` lies |
| `/api/auth/*` 404s | Caddy is splitting `/api/*` instead of sending everything to Next |
| **502s under load** | Memory. `docker stats` before anything else |
| Site fine, route lost after a Caddy restart | The admin-API route is runtime-only. Cron reapplies it within 5 min |

### Restarting one thing

```bash
docker compose -f docker-compose.vps.yml restart lf-api
docker compose -f docker-compose.vps.yml up -d --force-recreate lf-web
```

---

## Rollback

There is no automated rollback, and `latest` is overwritten — so a rollback
means redeploying an older commit:

```bash
git checkout <good-sha> && pnpm deploy:vps
```

There is no image tag per release. Tagging images with the commit SHA would fix
this and is worth doing.

**Database rollbacks are forward-only.** There are no `down` migrations. If one
is wrong, write another that corrects it.

---

## The deploy gaps

Stated plainly rather than buried:

| Gap | Effect | Fix |
|---|---|---|
| No auto-deploy | A green build does not ship | 3 repo secrets + a workflow step |
| Migrations manual | **Already caused an outage** | one workflow step before the deploy |
| `www.layerflow.dev` → Vercel | The `www` host never reaches this box | `A → 72.60.99.68` at Spaceship |
| Caddy route not in the Caddyfile | A restart drops it until cron re-applies | root appends `infra/Caddyfile.layerflow` |
| No release tags | No clean rollback point | tag images with the commit SHA |
| Single worker, single box | A restart drops in-flight jobs | BullMQ retries from that step |
| `latest` tags | Overwritten on every build | same fix as release tags |

---

## A summary to remember

| | |
|---|---|
| `pnpm deploy:vps` | build → stream → restart → **verify**, exits non-zero on failure |
| The build comes from HEAD | commit before deploying or your change is not shipped |
| **Never build on the VPS** | it froze the shared box at load average 21 |
| CI builds, humans deploy | no auto-deploy workflow exists |
| Migrations are manual | and skipping them 500'd the whole site |
| `Up` ≠ working | the worker has no healthcheck; read its logs |
| Port checks are not enough | run `smoke-product.ts` — 13 real product checks |
| Never `docker system prune -a` | the box is shared |

---

**Next:** [07 — Go](07-go.md) →
