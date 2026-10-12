# 02 — Docker

**Read this when:** you are editing a Dockerfile, you want to understand why a
build took nine minutes when the source changed by one line, or you are working
out why the image the box is running is not the image you built.

LayerFlow has **two Dockerfiles** and produces **three published images**. Read
this file and you can read either Dockerfile and understand every line in it.

---

## What Docker actually solves

| Problem | Without Docker | With Docker |
|---|---|---|
| "Works on my machine" | Node 18 here, Node 20 there, a different OpenSSL on the third box | One image, one runtime, on every machine |
| Dependency hell | Two projects need two versions of `libpq`; the system package manager forces one | Each container has its own filesystem view |
| Packaging | rsync a folder, remember six environment variables | The image *is* the deliverable |

That last row is the one that matters for this repo's deployment model. CI
builds an image and pushes it; the VPS pulls it and runs it. There is no
`tar` + `scp` + `npm ci` + "did I set `NODE_ENV`?" on the server, because
`NODE_ENV=production` is a line in the Dockerfile.

```dockerfile
# apps/api/Dockerfile
FROM node:22-slim AS runtime
ENV NODE_ENV=production
```

---

## Images vs containers

**An image** is an immutable filesystem snapshot plus metadata: an entrypoint, a
set of environment variables, a default command, and a list of layers. It has
no processes. It is a template.

**A container** is a running instance of an image. Start the image three times
and you get three containers with three separate writable layers on top of the
same read-only image.

```text
  image layerflow/api:latest          container lf-api
  ├─ layer 4: apps/api/dist ──────┐  ├─ writable layer (logs, temp files)
  ├─ layer 3: apps/api/drizzle ───┼─▶│
  ├─ layer 2: node_modules ───────┤  └─ same read-only image, shared
  └─ layer 1: node:22-slim ───────┘
```

### Layers and why they are the caching unit

Every instruction in a Dockerfile (`RUN`, `COPY`, `ADD`) produces one **layer**,
stacked in order. When you build, Docker computes a hash of each instruction
plus the files it consumed; anything whose hash matches a previous build is
**reused from cache**. The first instruction whose inputs changed invalidates
itself and everything after it.

This is why the *order* of instructions in a Dockerfile is not cosmetic:

```dockerfile
# apps/api/Dockerfile — builder stage
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/

# Full install including dev deps (tsup, drizzle-kit, tsx) for the build and
# the release-migration step.
RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps/api ./apps/api
```

**Manifests first, sources last.** The expensive layer — `pnpm install`,
typically the slowest step in the build — depends only on four `package.json`
files and the lockfile. Change one line of TypeScript in `apps/api/src/`, and
that layer's hash is unchanged, so Docker does not run `pnpm install` again. The
`RUN pnpm --filter @layerflow/api build` layer below it re-runs, which takes
seconds. Reverse the two blocks and every source edit re-runs a full dependency
install — same output, an order of magnitude slower.

`apps/web/Dockerfile` splits this into a separate `deps` stage — not for cache
reasons, but because `COPY --from=deps` is the only way to reuse a stage's files
without a cache hit.

---

## The instruction set

| Instruction | What it does | In this repo |
|---|---|---|
| `FROM <image> [AS <name>]` | Base image; optional stage name | `FROM node:22-slim AS builder`, `AS runtime`, `AS deps` |
| `WORKDIR <dir>` | Sets the working directory for later `RUN`/`COPY`/`CMD`, creating it | `WORKDIR /app` in every stage |
| `COPY <src> <dest>` | Copies from the build context into the image | `COPY --from=builder /app/apps/api/dist ./apps/api/dist` |
| `RUN <cmd>` | Executes at **build** time; creates a layer | `RUN pnpm install --frozen-lockfile` |
| `ENV k=v` | Sets an environment variable, in the image and at runtime | `ENV PORT=8787`, `ENV NEXT_OUTPUT=standalone` |
| `ARG k=v` | Build-time only variable; **discarded** from the final image | not used here — deliberately, see the secrets section |
| `EXPOSE <port>` | **Documentation only.** It does not publish anything | `EXPOSE 8787`, `EXPOSE 3000` |
| `CMD [...]` | The default command; **overridable** at `docker run` / compose | `CMD ["node", "apps/api/dist/index.js"]` |
| `ENTRYPOINT [...]` | Fixed executable; `CMD` becomes its arguments | not used here |
| `USER <name>` | Runs subsequent instructions as that user | `USER node`, `USER nextjs` |
| `HEALTHCHECK ...` | A periodic command whose exit code is the container's health | defined in both images |

Two of these carry more meaning than they appear to:

**`EXPOSE` publishes nothing.** `EXPOSE 8787` in `apps/api/Dockerfile` is a
comment for humans. The port is published only by the `ports:` key in Compose:

```yaml
ports:
  - "127.0.0.1:3100:8787"
```

Remove the `EXPOSE` and the container is unreachable — Compose still works.
Remove the `ports` line and the container is completely invisible from the host,
which is exactly why `lf-worker` has no `ports` key at all.

**`CMD` is overridable, and compose overrides it here:**

```yaml
# infra/compose.vps.yml
worker:
  image: layerflow/worker:latest
  command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

That single line is how one image becomes two services. `apps/api/Dockerfile`'s
header says it directly:

> Production image for the LayerFlow API (apps/api) — serves BOTH the Hono HTTP
> API (`dist/index.js`) and the BullMQ worker (`dist/worker.js`) from one image.
>
> … and its last comment: *Default command runs the API; the worker overrides
> this in compose.vps.yml.*

---

## Multi-stage builds

**This is the central technique in both files here.** A multi-stage build lets
you use a fat image to *compile* and a minimal one to *run*.

```text
  builder stage                runtime stage
  node:22-slim                 node:22-slim
  + pnpm, tsup, TypeScript     + node_modules (production)
  + ALL deps, dev + prod       + dist/
  + tsupconfig, tsconfig       + drizzle/ SQL
  + source files               ── nothing else ──
  ↓  COPY --from=builder
```

Only what is explicitly copied crosses over. Everything the builder needed and
the runtime does not — the TypeScript compiler, tsup, `tsx`, `drizzle-kit`,
every dev dependency, every `.ts` source file — **does not exist in the final
image.**

```dockerfile
# apps/api/Dockerfile
# ---------- 1. builder: install ALL deps and compile ----------
FROM node:22-slim AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
COPY apps/api ./apps/api

# Produces apps/api/dist/index.js and apps/api/dist/worker.js (ESM, node22).
RUN pnpm --filter @layerflow/api build

# ---------- 2. runtime ----------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
ENV PORT=8787
WORKDIR /app
RUN corepack enable
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=builder /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/drizzle ./apps/api/drizzle
COPY --from=builder /app/apps/api/drizzle.config.ts ./apps/api/drizzle.config.ts
COPY --from=builder /app/apps/api/src ./apps/api/src
USER node
EXPOSE 8787
HEALTHCHECK ...
CMD ["node", "apps/api/dist/index.js"]
```

### This one is not a clean multi-stage build, and that is deliberate

Most "use multi-stage to shrink the image" advice says the runtime stage should
carry only `dist/` and production `node_modules`. **This file copies almost
everything anyway**, and the file explains why in a comment worth reading twice:

```dockerfile
# Dev deps are kept deliberately: the image must be able to run
# `pnpm --filter @layerflow/api db:migrate` without a second image, so
# migrations can be applied as an explicit deploy step.
```

That is the trade: a larger image, bought with the ability to run migrations as
a deliberate step against the same artifact that serves traffic. It is consistent
with `infra/README.md`, which keeps migrations out of the deploy path, and it
explains why `drizzle/` **and** `drizzle.config.ts` **and** `src/` are all
copied — Drizzle's migrator reads the SQL, the TypeScript config, and relative
paths that reach into source.

The second consequence of the split, which is the one that bites: **the runtime
stage is an explicit allow-list.** Add a file to `apps/api/` and forget a
`COPY --from=builder` line, and it is silently absent in production — with a
build that succeeds. This is the most common multi-stage bug.

### The `pnpm` detail that is genuinely easy to get wrong

```dockerfile
# A pnpm install is only reproducible with BOTH pnpm-workspace.yaml and
# pnpm-lock.yaml present. Copying just the lockfile produces a store with no
# workspace definition, and every `@layerflow/*` import then resolves from the
# registry instead of the local source — which fails at build time or, worse,
# silently bundles a published version instead of the code in this commit.
```

That "worse" branch is the one to remember. Not a build failure — a **silent
substitution**. Every `@layerflow/contracts` import resolves to a version from
npm rather than `packages/contracts` in this commit. The build succeeds, the type
checks pass, and the deployed behaviour is not the code you wrote.

`apps/web/Dockerfile` hits the same trap from the other direction:

```dockerfile
# EVERY workspace's node_modules, not just web's.
#
# pnpm uses an isolated layout: a package's dependencies live in its OWN
# node_modules, not hoisted to the root. web depends on @layerflow/api, which
# imports drizzle-orm, pg, @aws-sdk/* and the rest, and it compiles that code
# into the bundle. Copying only apps/web/node_modules made all 245 of those
# imports unresolvable at build time.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/packages/model-registry/node_modules ./packages/model-registry/node_modules
```

pnpm's symlinked, isolated layout is the reason. Under npm's hoisted layout,
copying one `node_modules` would have worked.

### Corepack, and the single source of truth for pnpm

```dockerfile
RUN corepack enable
```

> Corepack provides the pnpm version declared in package.json's
> `packageManager` field, so the image cannot drift from CI or from a
> developer's machine.

Root `package.json` declares `"packageManager": "pnpm@10.32.1"`, and
`.github/workflows/ci.yml` deliberately omits a `version:` input to
`pnpm/action-setup` for the same reason. One declaration, three consumers —
laptop, CI, and the image.

---

## `node:22-slim`, not `node:22` and not `alpine`

**Verified: both Dockerfiles use `node:22-slim`.** `redis:7-alpine` is a
different image and *does* use Alpine — that choice is discussed below.

| Base | Size | Notes |
|---|---|---|
| `node:22` | ~1.1 GB | Includes build tools (`gcc`, `make`, `python3`) you only need to *compile* native modules |
| **`node:22-slim`** | **~200 MB** | Debian slim; no build toolchain |
| `node:22-alpine` | ~50 MB | musl libc instead of glibc |

`slim` keeps glibc, so any prebuilt binary that expects glibc — and every
Node ecosystem package that ships one — works exactly as it does on your laptop.
It is the boring, correct choice.

**Why not Alpine.** The savings are real and the costs are sharper than they
look. `node:22-alpine` uses **musl**, not glibc, and musl differs in ways
packages notice: a different DNS resolver (which famously broke `localhost`
resolution inside containers), a smaller default thread stack, and different
`iconv`. The usual Alpine workaround — copying the libc out of the glibc image
at build time — reintroduces the size you were trying to save and adds a
step that breaks on every base bump.

**Why not full `node:22`.** Nothing in this repo compiles a native module during
the *build* — tsup is esbuild-based and ships prebuilt binaries. So the
compiler toolchain would be dead weight in the final image.

One Alpine image does appear here: `redis:7-alpine` in `infra/compose.vps.yml`.
Redis is a single self-contained binary with no Node dependency resolution to do,
and it is a *different* image from a different project — a third party's,
maintained for its own reasons.

### The `curl` line, and the reasoning behind it

```dockerfile
# curl is here for the healthcheck below. The slim image does not ship it, and
# adding it costs one layer — cheaper than a Node one-liner that reimplements
# an HTTP client badly.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*
```

Three things in one instruction, all worth copying: `--no-install-recommends`
skips suggested packages you do not need; `rm -rf /var/lib/apt/lists/*` deletes
the package index **in the same layer** it was created in, so it never enters the
image (see the deleted-files trap below); and the comment is honest about the
alternative. Compare the API's healthcheck, which uses `fetch` because Node has
it:

```dockerfile
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
```

Note `process.env.PORT||8787` — the probe reads the port from the environment
rather than hard-coding it, which is precisely what makes it wrong for the
worker.

---

## `.dockerignore`

```text
# .dockerignore — repo root, applies to BOTH builds
.git
.gitignore
node_modules
**/node_modules
.pnpm-store
.next
.env
.env.local
.env.production
*.md
!README.md
.DS_Store
*.test.ts
apps/api/node_modules
apps/web/e2e
docs
scripts
content
terminal
infra
```

### Why copying `node_modules` in ruins caching

Without that exclusion, `COPY . .` would put your local `node_modules` — built
on macOS with your local pnpm store — into the build context. Two consequences,
both bad:

1. **Cache invalidation.** `node_modules` changes on every `pnpm install`, so
   the "copy the source" layer's hash changes constantly and everything after it
   rebuilds. The layer ordering that makes this repo's builds fast stops working.
2. **Wrong-platform binaries.** A local install contains `darwin-arm64` native
   builds. Shipping them into a `linux` image produces a runtime `ENOENT` or
   `invalid ELF header` that no amount of restarting will fix.

The repo is explicit:

```text
# pnpm's virtual store must never enter the build context — it is larger than
# the source and Docker would ship a copy of it into the builder layer.
```

### The secret exclusions

`.env`, `.env.local` and `.env.production` are excluded. This is the single most
important line in the file for a product holding customers' API keys. Combined
with the fact that the **root** `.dockerignore` is what actually applies — both
builds use the repository root as the build context (`context: .` in
`.github/workflows/docker.yml`; `docker build -f apps/api/Dockerfile … .` in
`scripts/deploy-vps.sh`) — you get one place to audit.

`apps/api/.dockerignore` also exists, for the other case:

```text
# Build context = apps/api (used when the API is built standalone — e.g.
# `docker build -f Dockerfile apps/api`). The production image in this repo is
# normally built with the repo ROOT as context (see Dockerfile + root
# .dockerignore); this file applies whenever apps/api is the context.
```

If you ever build with a different context, the root `.dockerignore` **does not
apply**. That is a genuine footgun, and the repo already documents it.

`infra`, `docs`, `scripts` and `terminal` are excluded because no image needs
them. Every exclusion is smaller context, faster transfer, fewer cached layers.

---

## Next.js `output: "standalone"`

A normal `next build` emits a `.next` directory that expects a full
`node_modules` sitting next to it at runtime. `output: "standalone"` emits a
**self-contained server** containing only the files actually imported — and it
changes the shape of `.next`, which is why this repo makes it opt-in:

```javascript
// apps/web/next.config.mjs
// `standalone` is opt-in via env rather than hardcoded. It makes `next build`
// emit a self-contained server (the container needs it), but it also changes the
// shape of `.next`, which breaks local dev workflows that expect a normal
// build. Defaulting it OFF keeps `pnpm build` on a laptop behaving the way it
// always has; the Dockerfile sets NEXT_OUTPUT=standalone.
...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
```

and in the Dockerfile:

```dockerfile
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT=standalone

RUN pnpm --filter @layerflow/web build
```

`apps/web/Dockerfile`'s header states the payoff:

> A normal `next build` leaves a node_modules next to the app and expects it to
> be installed at runtime. `output: "standalone"` emits a self-contained server
> with only the files actually imported, which is typically **5-10× smaller** and
> starts faster.

### What it changes about `COPY` — and the two omissions that break things

```dockerfile
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/public ./apps/web/public

CMD ["node", "apps/web/server.js"]
```

Three copies, three different directories, and **three separate mistakes that
each produce a subtly broken site**:

| What | Why it is not in `standalone` | Symptom if you forget |
|---|---|---|
| `.next/standalone` | **Is** standalone | `Cannot find module apps/web/server.js` |
| `.next/static` | Next assumes you copy it — it is served by the CDN in the usual setups | Site loads, every JS/CSS chunk 404s. Blank page |
| `public/` | Not imported by anything; `favicon.ico`, `og` images, `install.sh` | *"forgetting them produces a site that loads but 404s on every icon and social card"* |

And the entrypoint name changes too: with standalone, the server is
`apps/web/server.js`, not `dist/main.js` or whatever the normal output uses.
`CMD ["node", "apps/web/server.js"]` is not a stylistic choice.

---

## Running as a non-root user

**Verified: both images do this, in different ways.**

| Image | User | How it is created |
|---|---|---|
| `lf-web` | `nextjs` (uid 1001) | `RUN groupadd --system --gid 1001 nodejs && useradd --system --uid 1001 --gid nodejs nextjs` |
| `lf-api`, `lf-worker` | `node` | Ships with the `node:22-slim` base image |

Two details in `apps/web/Dockerfile` are both load-bearing: `--chown=nextjs:nodejs`
on every `COPY --from=builder` (Next writes a cache under `.next` at runtime;
files copied as root that are only *read* work fine until the first request that
tries to *write*, which fails on a cold start — a failure that reproduces on the
deploy after a restart and nowhere else), and an explicit uid/gid rather than
relying on the base image's `node` user, because `--chown=nextjs:nodejs` needs a
group that exists in the runtime stage and it makes the uid deterministic across
builds.

**Why it matters at all.** A process running as root inside a container that is
exploited is root inside that container — and containers share the host kernel,
so the blast radius is larger than it looks. **But `USER` is not a sandbox.**
Anyone who can exec into the container as root (`docker exec -u 0`) bypasses it.
It reduces the severity of the most common class of accident — a compromised app
process — it does not prevent container escape.

---

## `HEALTHCHECK`

A `HEALTHCHECK` is a command Docker runs periodically inside the container. Its
**exit code** is the health: 0 = healthy, anything else = unhealthy. Docker
reports it in `docker ps` and — crucially — other Compose services can *wait on
it*.

| Image | Command | interval | timeout | start-period | retries |
|---|---|---|---|---|---|
| `apps/web` | `curl -fsS "http://127.0.0.1:${PORT}/"` | `30s` | `5s` | `25s` | `3` |
| `apps/api` | `fetch('http://127.0.0.1:'+(process.env.PORT\|\|8787)+'/health')` | `30s` | `5s` | `20s` | `3` |
| `lf-redis` (compose) | `redis-cli ping` | `10s` | `3s` | — | `5` |

**`--start-period`** is the grace window where failures do not count — the
container is `starting`, not `unhealthy`. Without it, a cold Next.js start
(which has to load the whole server bundle) fails the first probe and shows red
before it has had a fair chance.

**`--retries`** is how many consecutive failures are needed before Docker
declares it unhealthy. Three at 30-second intervals means a genuinely flapping
service has to stay broken for a minute and a half.

### The worker's healthcheck is disabled, and that is the correct call

```yaml
# infra/compose.vps.yml
worker:
  # The image HEALTHCHECK probes 8787, which the worker never listens on, so
  # it reports unhealthy forever. Disabled rather than left lying.
  healthcheck:
    disable: true
```

The mechanism: `apps/api/Dockerfile`'s healthcheck reads `process.env.PORT`. The
API image sets `ENV PORT=8787`. The worker runs the *same image* with a
different `command` — and `command` changes what the process does, **not** what
`PORT` says. So the probe curls `8787`, the worker's BullMQ consumer never
listens there, and the healthcheck fails every 30 seconds forever.

**What the worker actually listens on** is a different port:

```ts
// apps/api/src/worker.ts
const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT ?? 9091);
serve({ fetch: healthApp.fetch, port: HEALTH_PORT }, (info) => {
  logger.info({ port: info.port }, "worker health endpoint started");
});

healthApp.get("/health", async (c) => {
  const checks: { redis: boolean; queueDepth: number } = { redis: false, queueDepth: 0 };
  …
  const ok = checks.redis;
  return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);
});
```

So there *is* a real health endpoint on `9091`, reporting Redis reachability and
queue depth — it just is not what the image-level probe points at, and `9091` is
not published to the host.

`docs/STATUS.md`'s framing is the one to keep: **"Disabled rather than left
lying."** A permanently-red container trains you to ignore red. Worse, a health
status you have learned to distrust is a health status that will not warn you
about `lf-web` or `lf-api`. The cost of disabling it is real, which is why the
scripts compensate:

```bash
# scripts/deploy-vps.sh
# The worker has its healthcheck disabled (it probes a port it never opens),
# so "Up" proves nothing. Check it is actually consuming.
echo "  → worker logs:"
ssh "$HOST" "docker logs --tail 5 lf-worker" || true
```

---

## Image tags

A **tag** is a mutable pointer to an image ID.

| Tag | Mutable? | Use |
|---|---|---|
| `:latest` | **Yes — always** | Convenience for local work. Never for a deploy you need to roll back |
| `:v1.4.2` | No, if nobody re-pushes it | A release |
| `:main-a1b2c3d` | Effectively no | A specific commit |

Both Dockerfiles' usage, and both Compose files:

```yaml
image: layerflow/web:latest
image: layerflow/api:latest
image: layerflow/worker:latest
image: redis:7-alpine
```

**`:latest` is a real risk here, not a style preference.** `docs/DEPLOYMENT.md`
§2.8:

> There is no automated rollback and no image tag per release — `latest` is
> overwritten. If you deploy often, pin release tags; that is worth doing.

Concretely: `docker compose up -d` with `:latest` pulls whatever the tag points
at *now*. Deploy A, deploy B, and you have no image on the box named A. If B is
broken you cannot `docker compose up -d` your way back — the tag now points at
B. You would have to find the dangling image by ID and re-tag it.

The fix is already half-built in `.github/workflows/docker.yml`, which tags with
a semver and a commit SHA:

```yaml
tags: |
  type=raw,value=latest,enable=${{ github.ref == format('refs/heads/{0}', 'main') }}
  type=semver,pattern={{version}}
  type=semver,pattern={{major}}.{{minor}}
  type=sha,prefix=main-
```

`latest` is conditional on pushing to `main`; version tags are produced only for
`v*` pushes. The compose file just does not reference them yet.

**A related trap:** `scripts/deploy-vps.sh` does not pull at all — it streams:

```bash
docker save "$REGISTRY/api:latest" | gzip -1 \
  | ssh "$HOST" "gunzip | docker load"
```

So the VPS's notion of `layerflow/api:latest` is whatever the last deploy
streamed in — and a `docker load` of the same tag onto an already-running
container does **not** restart it. You need `docker compose up -d` afterwards,
which the script does do.

---

## Container logs

A container's stdout and stderr are captured by the Docker daemon into JSON log
files under `/var/lib/docker/containers/<id>/<id>-json.log`. They are **not**
files the container writes and **not** anything inside its filesystem.

```bash
docker logs lf-api                    # everything
docker logs --tail 50 lf-api          # last 50 lines
docker logs -f lf-api                 # follow
docker logs --since 10m lf-api        # last 10 minutes
docker logs --timestamps lf-api       # prefix each line with a time
```

**If your app is not writing to stdout, it is not logging.** This repo uses Pino
and Sentry; the JSON goes to stdout and Docker collects it. There is no log file
to find inside the container, and no volume to mount. This is also why log volume
is a disk-space concern — see
[01 — Linux and processes](01-linux-and-processes.md).

**Structured logs are worth the discipline on a shared box**, because they let
you grep rather than read. `apps/api/src/index.ts` uses `logger.info({ signal },
"shutting down")` — an object plus a message, so the line is queryable rather
than a sentence you have to parse.

---

## Security basics

### Do not bake secrets into images

The three-layer defence, all present here:

```text
# .dockerignore
.env
.env.local
.env.production
```

```bash
# infra/README.md — on the box
cp apps/api/.env.example .env
chmod 600 .env
```

```yaml
# infra/compose.vps.yml — passed at runtime, not at build time
env_file: .env
```

`env_file` is read when the container **starts**. The image never contains the
value. If you instead did `COPY .env /app/.env`, the secret would be in a layer
on the VPS, in whatever registry you pushed to, and in the output of
`docker history`.

### Build args leak

```dockerfile
ARG DATABASE_URL
RUN some-command-using-it
```

`ARG` values are visible in `docker history` and in the image metadata. Using
`ARG` for a secret is one step above not using it. Inject at runtime, via
`env_file` or Compose `environment`.

### Deleted files still ship

Layers are append-only diffs. This line does **not** shrink the image:

```dockerfile
COPY . /app
RUN rm -rf /app/node_modules /app/.git
```

The files are gone from the final filesystem view, but they are still in layer
3, which is still in the image. This is why the `curl` install in
`apps/web/Dockerfile` does `rm -rf /var/lib/apt/lists/*` **in the same `RUN`**
that created them:

```dockerfile
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*
```

And it is why this multi-stage split matters — the toolchain layers simply never
enter the runtime image. The right way to *see* what is actually in there:

```bash
docker history layerflow/web:latest --no-trunc
```

---

## Debugging

```bash
docker exec -it lf-api sh
docker exec -it lf-web sh -c 'ls -la apps/web/.next'
docker exec lf-redis redis-cli LLEN bull:layerflow:wait    # no shell needed
docker exec -u 0 lf-api sh                                  # as root — a last resort
docker logs --tail 100 lf-web                              # first stop. always.
docker inspect -f '{{.Config.Cmd}}' lf-web                 # what it will actually run
docker inspect -f '{{.State.Health}}' lf-web               # the healthcheck's own log
docker events --since 5m                    # start/start/die/health_change live
docker build --progress=plain -f apps/api/Dockerfile -t layerflow/api:latest .
docker build --no-cache ...                 # only when you suspect the cache is lying
```

`docker exec` is the fastest way to answer *"does the file I expect actually
exist in there?"* — which on a 2-vCPU shared box is much cheaper than
rebuilding an image and shipping it. And `docker inspect -f '{{.State.Health}}'`
is under-used: when a healthcheck fails, Docker stores **why** — the probe's own
output and exit code — and `docker ps` does not show it.

### Shell form vs exec form — the difference that bit this repo

```dockerfile
# EXEC form — what both Dockerfiles use
CMD ["node", "apps/api/dist/index.js"]

# SHELL form — do not do this
CMD node apps/api/dist/index.js
```

Exec form runs `node` directly as **PID 1**. Shell form runs
`/bin/sh -c "node apps/api/dist/index.js"`, so **`sh` is PID 1** and `node` is
its child. Linux does not install default signal handlers for PID 1 — see
[01 — Linux and processes](01-linux-and-processes.md). A shell that does not
forward `SIGTERM` means `apps/api/src/index.ts`'s graceful shutdown handler
**never runs**, and every restart becomes a SIGKILL: open database connections
dropped, Sentry events unflushed, BullMQ queues unclosed.

The compose worker override is exec form too, which is why it works:

```yaml
command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

---

## A summary to remember

| | |
|---|---|
| **Image** = filesystem + metadata template. **Container** = a running instance | |
| **One layer per instruction** | Hash-matching is the cache. Order matters |
| **Manifests before sources** | `pnpm install` re-runs only when a `package.json` changes |
| **`FROM … AS <stage>` + `COPY --from=`** | The runtime stage gets an explicit allow-list. Forgetting an entry fails silently |
| **pnpm needs `pnpm-workspace.yaml` *and* `pnpm-lock.yaml`** | Miss the workspace file and `@layerflow/*` resolves from npm — silently |
| **pnpm's isolated layout** | `apps/web` needs *every* workspace's `node_modules` to build |
| **Corepack** | pnpm version comes from `package.json`, once, for laptop + CI + image |
| **`node:22-slim`** in both Dockerfiles | glibc, no build toolchain. Alpine's musl breaks packages; full `:22` ships a compiler nothing here uses |
| **`.dockerignore` at the repo root is what applies** | Both builds use the root as context |
| **`node_modules` in context = broken cache + wrong-platform binaries** | `darwin-arm64` binaries in a linux image |
| **`rm -rf` in a separate `RUN` frees nothing** | Layers are append-only. Delete in the same layer |
| **`EXPOSE` publishes nothing** | Only `ports:` does |
| **One image, two services** | `command:` overrides `CMD`; that is the worker |
| **`next build` + standalone** | 5-10× smaller; changes the entrypoint to `apps/web/server.js` |
| **standalone omits `.next/static` and `public/`** | Copy all three or the site 404s its own assets |
| **`--chown` is required, not tidy** | Next writes a cache at runtime; root-owned files fail on the first cold request |
| **Both images run non-root** | `nextjs` (uid 1001) and the base image's `node` |
| **`HEALTHCHECK` exit code is health** | `--start-period` is the grace window during boot |
| **The worker's is `disable: true`** | The image probes `PORT` = 8787; the worker listens on 9091. Disabled rather than left lying |
| **Disabled ≠ unverified** | `check-vps.sh` and `deploy-vps.sh` read worker *logs* instead |
| **`:latest` is mutable** | No rollback point today. `docker.yml` already tags semver + SHA; compose does not use them |
| **`docker save \| ssh \| docker load`** | Does not restart a running container — `compose up -d` is required |
| **Logs live in Docker, not in the container** | `docker logs --tail 50 --since 10m` |
| **Never `ARG` a secret** | It shows up in `docker history`. Use `env_file` at runtime |
| **`chmod 600 .env`** | On a shared box, 644 is a real exposure of `PROVIDER_KEYS_KEK` |
| **Exec form `CMD`** | Shell form makes `sh` PID 1 and the graceful shutdown never runs |

---

**Next:** [03 — Docker Compose](03-docker-compose.md) →
