# 05 — CI/CD

**Read this when:** you want to know what runs when you push, why the steps are
in the order they are, why the pnpm cache is set up the way it is, what a
container registry is, and — the question that actually matters here — **why
nothing deploys itself**.

| Workflow | Trigger | Does | Deploys? |
|---|---|---|---|
| `.github/workflows/ci.yml` | push to `main`, every PR | lint → typecheck → migrations → tests → builds | no |
| `.github/workflows/docker.yml` | push to `main`, tags `v*` | builds 3 images, pushes to `ghcr.io` | no |
| `.github/workflows/release.yml` | tags `v*` only | GoReleaser → public binary repo | no |

---

## CI and CD, and why people conflate them

**Continuous Integration** — merge continuously, have a machine verify every
time; the output is a build you can trust. **Continuous Delivery** — everything
up to deploying; a human presses the button. **Continuous Deployment** — remove
the button. Same pipeline, last step optional:

```text
commit ─▶ build ─▶ test ──▶ [ gate ] ──▶ deploy ──▶ verify
                                    ▲                │
                              a human here      and back to the start
```

LayerFlow is at **CI plus images, with a manual gate** — deliberate for a
one-person product on a shared box. [The gap](#the-gap-ci-builds-but-does-not-deploy)
has the cost.

A **pipeline** is one workflow file. A **job** is a fresh runner, parallel with
its siblings unless it declares `needs:`. A **step** is one task inside a job, in
order. Step fails → job fails → pipeline fails. Each job gets a fresh VM, so
nothing carries between jobs except artifacts and caches.

---

## GitHub Actions from zero

```yaml
name: CI                      # the tab label in the GitHub UI
on:
  push:
    branches: [main]
  pull_request:               # and every PR, targeting any branch
jobs:
  node:
    name: typecheck · verify · test · build
    runs-on: ubuntu-latest    # which runner image
    steps:
      - uses: actions/checkout@v4    # someone else's pre-packaged action
      - run: pnpm install            # a shell command you wrote
```

Two step forms are the whole vocabulary: **`uses:`** runs a pre-packaged action,
**`run:`** runs a shell command. `ci.yml` triggers on `pull_request` as well as
`push` because you want gates *before* merge; `docker.yml` triggers only on
`push: main` because an image built from a PR branch is one nobody asked for.

`concurrency` is the block people miss. This file sets
`group: ci-${{ github.ref }}` with `cancel-in-progress: true` under the comment
*"A second push to the same branch cancels the first. On a monorepo the queue
behind a busy branch is pure wasted minutes."* Push A starts a 6-minute run; you
push B a minute later. Without this you wait 12 minutes for one answer. Scoping
the group to `github.ref` means `main` cancels `main` but never a PR branch.

---

## `ci.yml`, step by step

The job header, and the Redis service container that follows it:

```yaml
    name: typecheck · verify · test · build
    runs-on: ubuntu-latest
    timeout-minutes: 25
    env:
      NEXT_TELEMETRY_DISABLED: "1"
      REDIS_URL: redis://localhost:6379
      CI: "true"
    services:
      redis:
        image: redis:7-alpine
        ports: ["6379:6379"]
        options: >-
          --health-cmd "redis-cli ping"
          --health-interval 5s --health-timeout 3s --health-retries 10
```

`name:` is the string you recognise in the PR checks list.
`timeout-minutes: 25` stops a hung test burning 360 runner-minutes.
`NEXT_TELEMETRY_DISABLED` keeps Next from phoning home. `CI: "true"` changes how
tools behave. And `--health-cmd "redis-cli ping"` ×10 means the runner waits for
PONG before step one runs, so tests never fail because Redis was 200 ms late.

### Steps 1–3: checkout, pnpm, Node

```yaml
      - name: Checkout
        uses: actions/checkout@v4

      - name: Set up pnpm
        uses: pnpm/action-setup@v4
        # No `version` here on purpose. It is read from the `packageManager`
        # field in package.json, so the version lives in exactly one place and
        # CI cannot silently drift from local.

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "22"
          # Caches the pnpm store, not node_modules. Restoring node_modules
          # would fight pnpm's symlinked layout and produce a tree that looks
          # installed but is not.
          cache: "pnpm"
```

**No `version:` on pnpm setup** is the best decision in the file. `package.json`
says `"packageManager": "pnpm@10.32.1"`, and that is the only place the version
is written — CI reads it, `apps/api/Dockerfile` reads it via `corepack enable`,
your laptop reads it. One line, three consumers, zero drift. `engines.node:
">=20"` catches the Node version at the same point, and `"22"` matches
`node:22-slim` in both Dockerfiles.

**Order matters: `pnpm/action-setup` before `setup-node`.** `setup-node`'s
`cache: "pnpm"` shells out to `pnpm store path` to compute the key; if pnpm is
not installed yet, that fails.

#### Why the pnpm **store**, not `node_modules`

| | The pnpm store | `node_modules/` |
|---|---|---|
| What it is | A **content-addressed blob store** of package tarballs, keyed by hash. Not a tree you load from | The **resolved, symlinked layout** Node actually loads |
| Depends on | Nothing but the lockfile | `pnpm-workspace.yaml`, every `package.json`, pnpm's version, the OS |
| Restored elsewhere | **Still valid.** Install re-links it in seconds | **Wrong.** Absolute symlinks into a store path that does not exist |
| Useful as a cache key | Changes exactly when the lockfile changes | Nothing meaningful |

So caching `node_modules` caches a *derived artefact whose derivation is not
reproducible off-box*: *"a tree that looks installed and is not."* It is then
rebuilt against the restored store in ~5 s, because every package is already on
disk.

### Step 4 — Install, frozen

```yaml
      # --frozen-lockfile is the point of having a lockfile: it fails if
      # package.json and pnpm-lock.yaml disagree, instead of quietly resolving
      # something nobody committed.
      - name: Install dependencies
        run: pnpm install --frozen-lockfile
```

Without it, a `package.json` edit that forgot the lockfile gets "fixed" by CI
resolving from the registry — testing something nobody committed and nothing can
reproduce. Both Dockerfiles do the same, for the same reason.

### Steps 5–11 — the gates, cheapest first

```yaml
      # Lint and typecheck run BEFORE the slow tests. A whitespace error
      # should not cost four minutes to discover.
      - name: Lint (eslint)                              #  ~20 s
        run: pnpm lint
      - name: Typecheck                                  #  ~40 s
        run: pnpm typecheck
      - name: Verify DB migrations (in-memory Postgres)   #  ~30 s
        run: pnpm --filter @layerflow/api db:verify
      - name: API tests                                  #  ~2.5 min, 374 tests / 50 files
        run: pnpm --filter @layerflow/api test
      - name: Web unit tests                             #  ~30 s, 11 tests
        run: pnpm --filter @layerflow/web test
      - name: Build API bundle (tsup)                    #  ~20 s
        run: pnpm --filter @layerflow/api build
      - name: Build frontend (Next.js)                   #  ~1–2 min
        run: pnpm --filter @layerflow/web build
```

**The ordering is the design.** Cheap-and-specific before expensive-and-vague,
because each step's message is more precise than the next one's: a lint failure
names a file and a rule, a test failure names an assertion, a build failure names
a bundler internal.

**Why `typecheck` is separate from tests:** Vitest runs TypeScript through
esbuild, which strips types and never checks them. A type error in a file with no
tests, or on a branch no test exercises, sails through and only bites at `tsup`.
As a separate gate it is its own red X on the PR.

**Why `build` is separate from tests:** tests run source; production runs a
bundle, and they diverge in ways that break real deployments — bundler-only
resolution (`packages/contracts` is `workspace:*`, so a bare-import mistake only
fails in the bundle), env-conditional code (`apps/web/next.config.mjs` enables
`output: "standalone"` only when `NEXT_OUTPUT === "standalone"`, so the build
without it produces a different artifact), tree-shaken dead branches, and
toolchain drift (tsup targets ESM `node22`; a test runner may target ESNext).

**Step 3 deserves its own note.** `db:verify` runs
`apps/api/scripts/verify-migrations.ts`, which reads
`apps/api/drizzle/meta/_journal.json` and replays every SQL file against a PGlite
instance *inside the test process*:

```typescript
const client = new PGlite({ extensions: { vector } });
for (const entry of journal.entries as { tag: string }[]) {
  const sql = readFileSync(join(migrationsDir, `${entry.tag}.sql`), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) {   // drizzle's own split
    if (statement.trim()) await client.exec(statement.trim());
  }
}
```

30 seconds, no Docker, no network. It answers *"is this SQL valid against real
Postgres semantics?"* — **not** *"has it been applied to Neon?"* That second
question is [06](06-deployment.md)'s problem, and the reason 0023–0032 sat
unapplied for weeks.

---

## The `go-cli` job

```yaml
  go-cli:
    name: Go CLI build · vet · test
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: "1.25"
      - run: go build ./...      # working-directory: terminal, on all four
      - run: go vet ./...
      - run: go test ./...
      - run: go test -race ./...
```

`go build` catches compilation. `go vet` catches what build does not: printf
verbs that do not match args, unreachable code, mutex copies, bad struct tags.
`go test -race` runs the whole suite again under a **race detector** — a
goroutine writing a field while another reads it, unsynchronised.

**`-race` is the reason Go is in this CI in this particular form.** The CLI has a
background daemon, a file watcher, a streaming pump and a TUI all touching shared
state — `internal/storage` guards a global `*sql.DB` with `sync.RWMutex`,
`internal/watcher` guards its subscriber slice. Race detection is the only
automated way to know those locks are right.

`working-directory: terminal` because the CLI is a separate Go module with its
own `go.mod`; scoping beats `cd`, keeping each step one command whose failure is
that command's failure.

### Go version: sources that must agree

`terminal/go.mod` says `go 1.25.0`, `ci.yml` says `go-version: "1.25"`,
`terminal/Dockerfile` says `FROM golang:1.25-alpine`, and `release.yml` uses
`go-version-file: terminal/go.mod`. `go 1.25.0` is the **minimum** the module
requires; `"1.25"` selects the latest 1.25.x patch, and `1.25.0 ≤ 1.25.7`, so
they agree. The moment `go.mod` says `go 1.26`, the pin becomes a lie the
toolchain papers over by auto-downloading a newer Go — which works locally and
fails on an isolated runner. `release.yml` already has the right shape: read
`go.mod`, do not hard-code. (One stale spot: `terminal/README.md` claims the
module *"builds, vets, and tests cleanly with **Go 1.26**"*. Everything else says
1.25.)

### Why two jobs, not a matrix

There is **no `needs:` anywhere**, so `node` and `go-cli` start at the same
moment on separate runners. The CLI shares no code, build step, database or
dependency tree with the Node app; chaining them would make a Go-only change
wait 6 minutes for a build that has nothing to do with it, and colour a Go
failure red with a Node job's name.

A **matrix** is the other pattern, and this repo does not use it: a matrix runs
the *same* body across a set of values (Node 20 and 22, Linux and macOS), which
is right when you must know your code works on more than one thing. LayerFlow
targets exactly one Node version and one OS, so a matrix would multiply
identical runs. Two languages that do not depend on each other is a **fan-out**,
not a matrix.

---

## Secrets: repository secrets vs environment variables

Both are strings you do not want in git history, and they differ in who can read
them. An **environment variable** (`env:`) lives in the workflow YAML in
plaintext, appears in git history, is printed in the log, and is reachable by a
fork PR. A **repository secret** is encrypted in GitHub's store, never enters
git, is masked as `***` in logs, and is not handed to a fork PR.

`docker.yml` shows the split: `REGISTRY: ghcr.io` and `OWNER: rohit94r` are
**env vars** — public facts. `secrets.GITHUB_TOKEN` is a secret. And
`permissions:` narrows the token: `contents: read` (read code, do not write it),
`packages: write` (the one escalation needed to push an image).

**`GITHUB_TOKEN` is scoped to the repo automatically.** You do not create it;
GitHub mints one per run, and it can only touch the repository the workflow runs
in. It cannot push to another repository, read your other private repos, or write
packages anywhere else. Two consequences LayerFlow relies on:

1. **`docker.yml` needs zero secrets** — *"using the repository's default
   GITHUB_TOKEN — no Docker daemon or extra secrets required."* The token cannot
   leak from a fork PR, because a fork PR's workflow runs with *the fork's*
   token, which has no access to the upstream repo's packages. That is the entire
   supply-chain story of GitHub Actions.
2. **`ci.yml` needs none at all** — *"No repository secrets are required. Backend
   tests run against in-memory Postgres; Redis is a service container."* That is
   a design goal, not a convenience: a pipeline that needs no credentials cannot
   be the reason a credential leaked.

`release.yml` **cannot** use `GITHUB_TOKEN`, because it publishes to a
*different* repo, so it holds a hand-created fine-grained PAT — *"a fine-grained
PAT with `contents: write` scoped to ONLY that public repo."* When you see a
workflow holding a long-lived secret, this is why.

---

## Caches and artifacts

A **cache** makes the next run faster; an **artifact** moves build output
between stages. The difference matters: a cache is mutable (new content for the
same key overwrites), is optimised for speed, and is **correct to miss** — you
just rebuild. An artifact is immutable (a name cannot be re-uploaded),
optimised for correctness, and **required** — if it is missing, the pipeline is
broken. A cache is a hint; an artifact is a contract.

A **cache key** is a string, matched exactly. `setup-node@v4` with
`cache: "pnpm"` generates `node-<os>-<arch>-pnpm-<hash of pnpm-lock.yaml>`
itself. Adding a dependency invalidates it; **your source code does not**, and
that is the point. Go works the same way, which is why `release.yml` passes
`cache-dependency-path: terminal/go.sum` — the monorepo root has no `go.sum`.

### The GH build cache

```yaml
      - name: Build & push API (+ worker)
        uses: docker/build-push-action@v6
        with:
          context: .                      # the REPO ROOT, not apps/api
          file: apps/api/Dockerfile
          push: true
          tags: ${{ steps.meta.outputs.tags }}
          labels: ${{ steps.meta.outputs.labels }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

`context: .` is the repository root because this is a pnpm workspace:
`packages/*` must be inside the build context. `mode=max` writes every
**intermediate** layer, not just the final one — with `mode=min`, changing
`apps/api/src` invalidates everything including the `pnpm install` layer, and a
Next image build goes from ~20 s to ~90 s. `docker/setup-buildx-action@v3` is
what makes this possible at all: BuildKit with the `docker-container` driver can
export layer blobs to an external cache, and it is also what would make
multi-platform manifests available later.

---

## Container registries

A registry stores images and serves them by name. Without one, an image exists
only on the machine that built it — which is why `deploy-vps.sh` streams images
over SSH instead of pulling. Docker Hub is the default (rate-limited anonymous
pulls; official images like `redis` and `node` live there), the cloud-vendor
registries are usually free if you are already on that cloud, and **GHCR** is
GitHub's own: `ghcr.io/<owner>/<image>`, free with any plan and unmetered for
public images.

```yaml
# .github/workflows/docker.yml, header
#   ghcr.io/rohit94r/layerflow-api   ← API + BullMQ worker (apps/api/Dockerfile)
#   ghcr.io/rohit94r/layerflow-web   ← Next.js frontend (apps/web/Dockerfile)
#   ghcr.io/rohit94r/layerflow-lf    ← terminal CLI (multi-stage Go build)
```

Auth is `GITHUB_TOKEN` inside Actions, a classic PAT from a laptop; public
images pull anonymously. `infra/README.md` notes nothing extra is needed here:
*"GHCR needs no setup — `GITHUB_TOKEN` is scoped to this repo and the VPS user
already belongs to it."*

**Why `ghcr.io` requires lowercase** — GHCR rejects uppercase repository names
outright, and the workflow spells out the trap: the GitHub *account* is
`Rohit94r`; the registry owner is `rohit94r`. That bites exactly once, then lives
in `env:` forever. The Docker reference grammar has no uppercase in it at all.
To pull, `echo "$GHCR_PAT" | docker login ghcr.io -u rohit94r --password-stdin`
then `docker pull ghcr.io/rohit94r/layerflow-api:latest` —
`--password-stdin`, never `docker login -p <token>`, which is in your shell
history.

### `metadata-action` — where the tags come from

```yaml
      - uses: docker/metadata-action@v5
        with:
          images: ${{ env.REGISTRY }}/${{ env.OWNER }}/layerflow-api
          tags: |
            type=raw,value=latest,enable=${{ github.ref == format('refs/heads/{0}', 'main') }}
            type=semver,pattern={{version}}
            type=semver,pattern={{major}}.{{minor}}
            type=sha,prefix=main-
```

A commit to `main` produces `latest` and `main-<short-sha>`; a tag `v0.3.0`
produces `0.3.0` and `0.3` (plus `latest` if `main` moved). `latest` is gated
on being on `main`, so a tag push does not silently move it, and
`type=sha,prefix=main-` produces a tag that **cannot be moved** — the thing that
makes rollback possible at all. The web image gets `latest` and `main-<sha>` but
no semver tags: a frontend release and a backend release are versioned
independently. The CLI image skips metadata-action, computes its tags inline, and
uses `context: ./terminal` because it is a self-contained module.

---

## The gap: CI builds but does not deploy

```bash
# scripts/deploy-vps.sh, header
# This is the MANUAL path, and currently the only one. docker.yml builds the
# images and pushes them to GHCR on every push to main, but nothing deploys
# them automatically — you run this after CI goes green.
```

```bash
# scripts/deploy-vps.sh
REGISTRY="${LF_REGISTRY:-layerflow}"
docker build -f apps/api/Dockerfile  -t "$REGISTRY/api:latest" .
docker build -f apps/web/Dockerfile -t "$REGISTRY/web:latest" .
```

There is no `.github/workflows/deploy.yml`. `docs/DEPLOYMENT.md` §2.4:
*"**There is no auto-deploy workflow.** Push, wait for green, then run `pnpm
deploy:vps`."*

**And a second gap nobody says out loud.** `docker.yml` publishes
`ghcr.io/rohit94r/layerflow-{api,web}`. But `deploy-vps.sh` builds **its own**
images, locally, under a different name — `REGISTRY="${LF_REGISTRY:-layerflow}"`,
then `-t "$REGISTRY/api:latest"` — and streams them over SSH, never pulling. The
images on the box are **built on the developer's machine, not from GHCR.** That
is defensible (no push, no pull, `docker.yml`'s image is off the critical path),
but it means the artifact CI verified is not the artifact that ships.

### What auto-deploy would need

Three repository secrets: `VPS_HOST` (`72.60.99.68`), `VPS_USER` (`rohit`), and
`VPS_SSH_KEY` — the **private** key of a dedicated deploy key:

```bash
# infra/README.md
ssh-keygen -t ed25519 -C "github-deploy-vps" -f ~/.ssh/lf_deploy -N ""
cat ~/.ssh/lf_deploy.pub    # → add to the VPS authorized_keys
cat ~/.ssh/lf_deploy       # → paste the PRIVATE key into VPS_SSH_KEY
ssh-copy-id -i ~/.ssh/lf_deploy.pub lf-vps
```

**Not your personal key.** Anyone with repo write access can read a deploy
workflow's secret — including a supply-chain attacker who lands one commit — and
if that secret is your personal key, they have your SSH identity, revocable only
by rotating your own box access, with `rohit` in the audit log rather than
`github-deploy-vps`. A dedicated key revokes in one line, expires independently,
and every connection it makes is labelled. `rohit` has **no sudo**, so even a
leaked deploy key means "can run the deploy as rohit" — not root on a machine
serving nine other people's sites. The workflow shape would be:

```yaml
# generic teaching content — NOT in this repo
jobs:
  deploy:
    needs: [ci]                      # only after everything is green
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: production          # protected environment, so a human approves
    steps:
      - uses: appleboy/ssh-action@v1
        with:
          host: ${{ secrets.VPS_HOST }}
          username: ${{ secrets.VPS_USER }}
          key: ${{ secrets.VPS_SSH_KEY }}
          script: |
            cd /home/rohit/apps/layerflow
            docker compose -f docker-compose.vps.yml up -d --remove-orphans
```

`needs: [ci]` is the part people get wrong: without it a deploy can start while
tests still run, and you will ship a red build during a rollback.

### Why the manual path exists today

1. **Migrations are manual, and the deploy script does not run them.** If deploy
   were automatic, the tempting next step is automating the migration too — and
   `infra/README.md` argues against it: *"A migration that runs as part of a
   deploy can take the site down at the worst moment and leaves no clean point to
   roll back to."* Automating the deploy alone would be automatic-and-broken half
   the time.
2. **One person, one box, low deploy frequency.** Throughput is not the
   bottleneck.
3. **The deploy script already verifies.** It hits `/health` on 3100 and `/` on
   3200 and **exits non-zero** on failure. What is fragile is not "did the deploy
   run" — it is the migration step nobody ran.

`docs/STATUS.md`: *"The fix is one step in `docker.yml` and it has not been added."*

---

## Why images are built in CI and never on the VPS

Not a style preference. An incident, recorded in `infra/README.md`:

> The image is always built in CI, never on the VPS. This is not a preference —
> it was tried and it took the box down: a Next.js production build saturates
> the CPUs (load average hit 21 on 2 vCPUs) and left the machine unresponsive
> for minutes.

`docs/DEPLOYMENT.md` §2.4 adds the part that makes it unforgivable: *"Other
people's services went down with it."* Building in CI costs the box **zero** CPU
and buys reproducibility (`--frozen-lockfile`, pinned base image) and speed — a
Next build on the VPS was minutes of the box's life; a pull is seconds.
[01 — Linux and processes](01-linux-and-processes.md) explains what "load 21 on
2 vCPUs" means: load average counts runnable **and** uninterruptible-sleeping
tasks, so 21 means the run queue was over ten deep. That constraint is the
entire reason `docker.yml` exists.

---

## Deployment strategies

All four answer one question: how do you swap old code for new without downtime,
and how do you undo it? **Recreate** stops and starts — seconds of downtime, no
requirements. **Rolling** replaces N instances at a time, each draining first —
no downtime, but it needs ≥2 replicas per service. **Blue/green** runs the whole
new stack beside the old and flips traffic atomically — no downtime, but it
needs **2×** the CPU and memory. **Canary** sends 1% of traffic to new, watches,
and ramps — no downtime, but it needs a traffic splitter and metrics to decide.

LayerFlow uses **recreate**, and the other three are all structurally
unavailable:

| Strategy | Why it is not available |
|---|---|
| **Rolling** | `compose.vps.yml` defines one `web`, one `api`, one `worker`. Compose cannot roll from one to one |
| **Blue/green** | `mem_limit`s total 2048 MB; doubling to 4 GB on a shared 7.8 GB box is not available memory. Also 2.5 CPU of quota on 2 cores |
| **Canary** | One upstream on 3200, and no metrics to ramp on |

```bash
# scripts/deploy-vps.sh
ssh "$HOST" "cd '$REMOTE_DIR' && cp -n infra/compose.vps.yml docker-compose.vps.yml 2>/dev/null; \
  docker compose -f docker-compose.vps.yml up -d --remove-orphans"
```

`up -d` is recreate-with-minimal-stop: it creates and starts the new container,
then removes the old one, **per service**. So `lf-web`, `lf-api` and `lf-worker`
turn over in turn, not all at once.

Recreate is not free, and it is honest to say what it costs: **`lf-web` and
`lf-api` restart independently, so there is a window — a few seconds — where a
request lands on a container that is not listening yet.** Caddy returns 502.
`deploy-vps.sh`'s `sleep 4` before verification acknowledges exactly that, and
the images' `HEALTHCHECK --start-period=20s` gives a starting container 20 s
before a failure counts. Revisit when there is a second box (rolling), when
memory stops being the constraint (blue/green), or when there is real traffic and
request-count metrics (canary). Caddy can load balance the moment there is a
second upstream; the capability is configured away, not absent — see
[04](04-reverse-proxy-and-tls.md).

---

## `latest` is a real risk, and rollback without tags

`latest` is a **mutable pointer**, not a version. It moves under you (every merge
to `main` rewrites what it means, so two people deploying an hour apart get
different code from the same command); you cannot roll back *to* it; and "what
was running at 14:00 on Tuesday?" is unanswerable. The immutable reference is a
digest: `docker inspect … --format '{{index .RepoDigests 0}}'`. Pinning to
`:main-<sha>` instead makes a deploy reproducible and makes rollback a one-string
change, at the cost of one tag per build. `docs/DEPLOYMENT.md` §2.11 lists
*"Tag images with the commit SHA"* as the fix for the no-rollback-point gap.

Today the situation is worse than untagged: `deploy-vps.sh` builds
`-t layerflow/api:latest` locally and **never pushes**, so there is no tag at
all. Docker keeps layers, not named historical tags, so the only escape hatch is
whatever is still on the box — `docker images layerflow/api`. If there is exactly
one previous image you can retag it; if there are six, you are guessing.
(`--remove-orphans` removes containers, not the images behind them.)

### DB rollbacks are forward-only

`docs/DEPLOYMENT.md` §2.8: *"**Database rollbacks are forward-only.** There is no
`down` migration. If a migration is wrong, write a new one that corrects it."*

That is the correct default, for a reason about real schemas rather than
pessimism. A reverse migration must be written after the fact under time
pressure, needs data-preservation decisions ("which rows did this delete?"), and
fails destructively and silently on production data. A forward migration is
reviewed before it ships, only needs "make the schema right", fails loudly if the
`up` path is wrong, and compounds cleanly: `0023`, `0024`, `0025` are each
independently checkable, whereas three mistakes need three reverses and any of
them can fail.

```text
code:      roll back to the previous image          ← cheap, if you have a tag
database:  roll FORWARD with a corrective migration ← always possible, always work
```

Which is exactly why `db:verify` runs on every PR: it makes "forward" cheap by
catching broken SQL before it reaches a database where reversing is hard.
`docs/DEPLOYMENT.md` §2.10 adds a live trap in that world: *"`db:generate` is
broken. The snapshot chain skips 0021–0031. Write SQL by hand."*

---

## A summary to remember

| | |
|---|---|
| **CI** = a build you can trust. **CD** = a build you can ship | LayerFlow is CI + images, with a manual gate |
| **Pipeline → job → step** | Jobs are parallel by default; `needs:` is what makes them sequential. Two step forms: `uses:` = pre-packaged action, `run:` = your shell |
| **No `version:` on pnpm setup** | Read from `packageManager`. One source of truth for CI, Corepack and laptops |
| **pnpm setup BEFORE setup-node** | `cache: "pnpm"` shells out to `pnpm store path` |
| **Cache the pnpm STORE, never `node_modules`** | `node_modules` is derived and not reproducible off-box: absolute symlinks, wrong prefix, maybe wrong libc |
| **Cache key ≈ hash of the lockfile** | Source changes do not invalidate it; a dependency change does. `concurrency` also cancels a stale run, scoped to `github.ref` |
| **Cache is a hint; an artifact is a contract** | Cache: speed, mutable, safe to miss. Artifact: correctness, immutable, required |
| **`ci.yml` needs zero secrets** | PGlite instead of Neon, service container instead of Upstash credentials. A pipeline that needs no credentials cannot leak one |
| **`GITHUB_TOKEN` is auto-scoped to this repo** | A fork PR's workflow gets the fork's token. That is the supply-chain story |
| **`release.yml` needs a PAT** | It publishes to a *different* repo, which the automatic token cannot reach |
| **ghcr.io requires all-lowercase** | Account `Rohit94r` → registry owner `rohit94r`. Docker Hub does not care. Auth is already there |
| **`cache-to: type=gha,mode=max`** | Every intermediate layer — a source edit reuses the install layer. Build context is the repo **root** |
| **metadata-action → 4 tags** | `latest` (main only), `{{version}}`, `{{major}}.{{minor}}`, `main-<sha>` |
| **`node` and `go-cli` run in parallel** | No `needs:`. A Go-only change must not wait 6 minutes on Node |
| **Fan-out, not a matrix** | A matrix runs one body across versions/OSes. LayerFlow targets exactly one of each |
| **`go test -race`** | Runs the suite again under a race detector — the only automated check on daemon + watcher + TUI |
| **typecheck and build are separate from tests** | Vitest strips types and never checks them; production runs a bundle — bundler-only resolution, env-conditional code, dead branches, toolchain drift |
| **`db:verify` = PGlite** | Validates SQL in 30 s. Says nothing about what Neon has applied |
| **Go: `go 1.25.0` in go.mod, `1.25` in CI** | `go.mod` is the floor, the pin picks the latest patch. `release.yml` reads `go.mod` — the right pattern |
| **`terminal/README.md` says Go 1.26** | Wrong. Everything else says 1.25 |
| **CI builds, humans deploy** | `deploy-vps.sh`: *"This is the MANUAL path, and currently the only one"* |
| **Auto-deploy needs `VPS_HOST`/`VPS_USER`/`VPS_SSH_KEY`** | And a **dedicated deploy key**: revocable alone, separately labelled in `authorized_keys`, and not your personal box access |
| **A deploy workflow needs `needs: [ci]`** | Otherwise you can ship a red build during a rollback |
| **Why deploy is manual today** | Migrations are a human decision. Automating the deploy alone is automatic-and-broken |
| **The GHCR images are not what ships today** | `deploy-vps.sh` builds `layerflow/api:latest` locally and streams it. It never pulls |
| **Images built in CI, never on the VPS** | A Next build hit **load 21 on 2 vCPUs** and froze a shared box. Other people's services went down |
| **Strategy here is recreate** | One replica per service. Rolling needs ≥2, blue/green 2× the RAM and CPU, canary a splitter and metrics |
| **`latest` is a mutable pointer** | Moves under you, cannot be rolled back to, makes deploys non-reproducible. Recreate also has a real 502 window; `sleep 4` acknowledges it |
| **`main-<sha>` makes a deploy reversible** | One string changes to roll back. 23 `v*` tags exist, but they drive `release.yml` for the CLI, not the app containers |
| **DB rollback is forward-only** | No `down` migration exists. Write a corrective one |
| **`db:generate` is broken** | Snapshot chain skips 0021–0031. Hand-write SQL; `db:verify` is the safety net |

---

**Next:** [06 — Deployment](06-deployment.md) — the script that actually runs,
stage by stage →

## Related

| | |
|---|---|
| [README.md](README.md) | The chapter index, the port map, and the four environment truths |
| [04-reverse-proxy-and-tls.md](04-reverse-proxy-and-tls.md) | The other end of the deploy: Caddy, TLS, and the route |
| [06-deployment.md](06-deployment.md) | `deploy-vps.sh`, migrations, and verifying a deploy |
| [01-linux-and-processes.md](01-linux-and-processes.md) | What load average 21 on 2 vCPUs actually means |
| [07-go.md](07-go.md) | The `go-cli` job and the `lf` binary it gates |
| [../03-backend/README.md](../03-backend/README.md) | The API and worker these three images run |
| [../../DEPLOYMENT.md](../../DEPLOYMENT.md) | The operations reference — §2.4 and §2.8 are the sources here |
| [../../STATUS.md](../../STATUS.md) | What is built, verified, and still broken |
| [../../../infra/README.md](../../../infra/README.md) | The runbook: box access, deploy secrets, the build-on-the-VPS incident |
