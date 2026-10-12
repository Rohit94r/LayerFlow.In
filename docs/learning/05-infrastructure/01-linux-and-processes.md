# 01 — Linux and processes

**Read this when:** you are about to run something on the VPS for the first
time, or you are staring at a container that will not start and you cannot tell
whether the problem is the app, the proxy, the network or the machine itself.

Written for someone who has never run a server. Nothing here assumes you have
used Linux before — but everything here is about **this box**, and this box has
one unusual property that shapes most of the chapter: **`rohit` has no `sudo`.**

---

## What an operating system actually does

An OS is, functionally, four things:

| Job | What it means for you |
|---|---|
| **Processes** | Running programs, kept separate from each other. One crashing Node server must not take the database down with it |
| **Memory** | Handing out RAM, and deciding who gets killed when there is not enough |
| **Files** | A single naming scheme for bytes on disk, so two programs can agree on where something is |
| **Networking** | Turning addresses and ports into delivery between processes |

Docker, Caddy, Node and Redis are all just programs using those four services.
The rest of this chapter is those four services, and the handful of ways they
surprise people.

---

## Processes

A **process** is a program in the middle of running, with its own memory, its
own open files and its own identity in the kernel.

Every process has a **PID** (process ID) — an integer the kernel assigns. PIDs
are how you refer to a running program: `kill 12345`. They get reused after a
process exits, so never hard-code one.

```bash
ps aux                 # every process on the machine
ps aux | grep node     # find the node processes
top                    # live CPU and memory per process
```

### Foreground vs background

A **foreground** process owns your terminal — it has the input and the output,
and when it exits your shell gets the terminal back. A **background** process
does not: you start it, your shell returns immediately, and it keeps running.

```bash
# foreground — you wait, Ctrl-C stops it
docker compose up

# background — returns immediately, keeps running
docker compose up -d

# detach from a running foreground container without stopping it
Ctrl-P, Ctrl-Q
```

`-d` is "detached", not a different configuration — the same containers, just not
holding your terminal open. On a box you reach over SSH that is not cosmetic: a
process that dies with your SSH session took production down with it.
`restart: unless-stopped` on all four production services is the belt to that
braces.

---

## Signals

A **signal** is a message sent to a process. It does not carry data; it carries
*intent*. Four of them matter for anything you deploy.

| Signal | Number | Default behaviour | Caught? | What it means |
|---|---|---|---|---|
| **SIGTERM** | 15 | Terminate | Yes | "Please shut down cleanly." This is the polite one |
| **SIGINT** | 2 | Terminate | Yes | Ctrl-C. Same intent, from a human |
| **SIGHUP** | 1 | Terminate | Yes | "Your controlling terminal went away." Historically also "reload config" |
| **SIGKILL** | 9 | Terminate | **No** | Killed. No cleanup, no flush, no goodbye |

### SIGKILL cannot be caught

There is no way to handle SIGKILL. The kernel does not run your code, does not
close your sockets, does not flush a log buffer, does not tell your database
that the transaction is finished. If `kill -9` is your habit, you are trading a
half-second of extra downtime for occasional corruption.

### Graceful shutdown is the whole reason SIGTERM exists

The contract: **stop accepting new work** (close the listener; existing
connections keep working) → **finish what is in flight** (the current request,
the current job, the current transaction) → **release resources** (pool, Redis,
queues) → **flush buffered output** → **exit 0**.

Docker sends **SIGTERM** and then waits its stop grace period before sending
**SIGKILL**. `docker stop`, `docker compose down`, `docker compose restart`, and
a redeploy all take this path — so the difference between a clean restart and a
corrupt one is entirely in your handler.

`apps/api/src/index.ts` is the real implementation in this repo:

```ts
// apps/api/src/index.ts
/**
 * Graceful shutdown: stop accepting connections, then close DB/Redis and
 * flush Sentry. Kubernetes/Fly send SIGTERM before killing the container.
 */
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;              // a second SIGTERM must not re-enter
  shuttingDown = true;
  logger.info({ signal }, "shutting down");

  const forceExit = setTimeout(() => {
    logger.warn("shutdown timed out — forcing exit");
    process.exit(1);
  }, 10_000);                            // never hang forever
  forceExit.unref();

  await new Promise<void>((resolve) => server.close(() => resolve()));

  const [{ pool }, { redis }, { closeQueues }] = await Promise.all([
    import("./db/client"),
    import("./redis/client"),
    import("./jobs/queues"),
  ]);
  await Promise.allSettled([
    pool.end(),
    redis.quit().catch(() => redis.disconnect()),
    closeQueues(),
    flushSentry(),
  ]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
```

Four details in there are deliberate:

- **The `shuttingDown` guard.** `Ctrl-C` twice, or a `docker stop` during a
  `docker restart`, sends the signal twice.
- **`forceExit.unref()` after 10 s.** A shutdown that never finishes is worse
  than one that gives up. Docker's SIGKILL is coming anyway; this makes *you*
  the one that decides, and it logs that it happened.
- **`redis.quit().catch(() => redis.disconnect())`.** `QUIT` is the polite Redis
  shutdown; `disconnect()` is the rude one. If the polite one hangs, you still
  close the socket instead of leaking it.
- **`Promise.allSettled`, not `Promise.all`.** With `all`, one rejected close
  aborts the rest and you leak the other two.

**Step 1 is not optional either.** The `server.close()` is what makes the Hono
server stop accepting — without it, Caddy keeps dialing a socket that accepts
connections nobody will serve.

---

## Users, groups, and permissions

Linux has one root user (uid 0) who can do anything, and everyone else who can
only touch what they own or what has been granted to their group.

```text
-rw-r--r-- 1 root  root   1082 Aug 12 09:14 /etc/caddy/Caddyfile
```

Read it left to right: **owner** `root`, **group** `root`, permissions
`rw-r--r--`, one link, size 1082 bytes, modified Aug 12.

```text
rwx  rwx  ---
r--  r--  ---
r--  r--  ---
 └─ group  └─ other (every other user on the machine)
```

So `/etc/caddy/Caddyfile` is readable by anyone — you can read it — and
writable by root alone. Not by `rohit`.

### Why that one file reshaped this repo's deployment

`infra/Caddyfile.layerflow`, line 2:

> THIS FILE IS A SNIPPET. It must be merged into `/etc/caddy/Caddyfile`, which is
> root-owned. The `rohit` user has no sudo on this box, so applying it needs one
> command run by someone with root.

That is not an inconvenience note. It is the *reason* the entire routing layer
in this repo works the way it does. You cannot edit the Caddyfile, cannot
restart Caddy, cannot install anything — **but Caddy exposes an admin API on
`127.0.0.1:2019`, reachable by any local user.** So LayerFlow reconfigures the
*running* server over HTTP instead of editing the file on disk.
`infra/apply-caddy-route.py` does exactly that, in about 150 lines, with no
privileges. The full explanation — including the reason it needs a cron companion
— is in [04 — Reverse proxy and TLS](04-reverse-proxy-and-tls.md).

> **What I could and could not verify.** Every repo file agrees that `rohit` has
> no sudo on this box (`infra/Caddyfile.layerflow`, `infra/apply-caddy-route.py`,
> `infra/README.md`, `docs/DEPLOYMENT.md` §2.10). I did not SSH in to test it.
> Treat it as the repo's consistent account rather than something I ran.

### Docker does not need sudo here

`infra/compose.vps.yml` line 14 says *"Docker (user-level, no sudo required)"*.
That means `rohit` is in the `docker` group. **Being in the `docker` group is
effectively root on that machine** — the Docker socket can start a privileged
container that mounts the host filesystem. It is a wide permission, granted so a
non-root user can run containers. Just know what you are holding.

---

## The filesystem

One tree, rooted at `/`. No drive letters. Absolute paths start with `/`;
relative paths do not.

| Path | What lives there | LayerFlow relevance |
|---|---|---|
| `/etc` | System configuration | **`/etc/caddy/Caddyfile`** — root-owned, nine other people's sites in it |
| `/var` | Variable data — logs, caches, databases | **`/var/log/caddy/layerflow.log`** — Caddy's rotated access log |
| `/home/<user>` | A user's home | **`/home/rohit/apps/layerflow`** — the app checkout, and `~/lf-caddy-autofix.log` |
| `/tmp` | Scratch space, cleared on reboot | `install-caddy-cron.sh` stages a crontab through `/tmp/lf-crontab.$$` |
| `/usr`, `/bin`, `/sbin`, `/lib` | Programs and libraries | — |
| `/proc`, `/sys` | **Virtual.** The kernel exposes running processes and devices here as files | `/proc/loadavg`, `/proc/meminfo` |

Two directory decisions worth internalising.

**Why `/var/log/caddy/layerflow.log` and not a file inside the repo.** Logs are
runtime data, not source — and `infra/Caddyfile.layerflow` configures rotation
so this cannot fill the disk on a box with 2 shared vCPUs and finite space:

```caddyfile
log {
    output file /var/log/caddy/layerflow.log {
        roll_size 10MiB      # rotate at 10 MiB
        roll_keep 5          # keep 5 old files → at most ~60 MiB
    }
}
```

Without `roll_keep`, Caddy would rotate forever and eventually fill `/var` — see
the `df` section below.

**Why `/tmp` is fine for the cron staging file.** It is small, short-lived, and
`install-caddy-cron.sh` removes it on the same run it used it. `$$` is the
shell's PID, so two people running it at the same time get two different files
instead of clobbering one shared path — which matters more than it looks on a
shared box.

---

## Environment variables as process configuration

An environment variable is a **string in a key/value map attached to a process
at start time**. The process cannot change what its parent decided to give it
for those keys; it can only read them.

Three reasons this repo uses them instead of config files:

**Nothing to write to disk.** No `.env` in the image, no secret file to
permissions, nothing for another process on the box to read.

**One container, many values.** `lf-web` and `lf-api` both load the *same* root
`.env` on the box through `env_file:`, and it sets `PORT` for both. Compose then
overrides it per-service — see [03 — Docker Compose](03-docker-compose.md).

**Fail fast and loudly.** `apps/api/src/config/env.ts` validates on boot:

```ts
PORT: z.coerce.number().int().positive().default(8787),
```

That is a Zod schema with a default. The process exits immediately with a clear
message if `PORT` is not a positive integer — rather than starting, failing to
bind, and serving 502s.

### The real risk: env vars leak

Anything in `process.env` is readable by anything in the same container, and
ends up in logs the moment someone dumps `process.env` on an error. That is why
`infra/README.md` is explicit about the file on the box:

```bash
cp apps/api/.env.example .env      # then fill it in
chmod 600 .env                    # owner read/write only
```

`chmod 600` matters because `.env` holds `BETTER_AUTH_SECRET`, `DATABASE_URL`
and `PROVIDER_KEYS_KEK` — the encryption key for every customer-supplied model
API key in the vault. On a shared box with several human accounts, 644 (world
readable) is a real exposure.

The other half is the build: `.dockerignore` excludes `.env`, `.env.local` and
`.env.production` from the build context, so those secrets cannot be baked into
an image by accident. See [02 — Docker](02-docker.md).

---

## Ports and sockets

A **port** is a 16-bit number (0–65535) on a machine. Combined with an IP
address, `(IP, port)` identifies one endpoint a packet can be delivered to.

Two TCP details you will use constantly:

- **The loopback interface is `127.0.0.1`.** Every machine has one. Traffic to
  it never leaves the machine — not through a router, not through the internet.
  `127.0.0.0/8` is all reserved for this.
- **`0.0.0.0` means "every interface"** when a server *binds* to it. It is not
  a destination address you would ever type.

### The distinction this whole deployment rests on

```yaml
# infra/compose.vps.yml
ports:
  - "127.0.0.1:3200:3000"    # lf-web
  - "127.0.0.1:3100:8787"    # lf-api
```

Docker publishes host port 3200 **bound to 127.0.0.1 only**, forwarding to
container port 3000. The three-part form is `HOST_IP:HOST_PORT:CONTAINER_PORT`.

Bind the same container to `0.0.0.0:3200:3000` and every host on the internet
can reach Next directly — no TLS, no Caddy headers, no `flush_interval` tuning,
no certificate. Bind it to `127.0.0.1` and the only thing that can possibly
reach it is a process running on this machine.

`infra/Caddyfile.layerflow` lines 11–15 states the design intent exactly:

> Both upstreams are bound to `127.0.0.1` in compose.vps.yml, so nothing
> reaches them except Caddy. If a proxy config is ever wrong, the failure is
> "the site is down", not "the site is up but unprotected". **Fail closed.**

This is **fail-closed** design: the default state of a mistake is *denial of
service*, not *disclosure of service*. Caddy is the only thing standing between a
Node process and the internet, so a single-file mistake should not be able to
remove it.

Local development inverts this deliberately — `docker-compose.yml` publishes
plain `"5432:5432"` and `"6379:6379"`, which bind all interfaces. On your laptop
that is convenience. On a shared VPS it would expose the production database to
the internet.

### Finding out what is listening

```bash
ss -tlnp                 # TCP listeners, with the owning process
ss -tlnp | grep 3200     # is anything on 3200?
```

Run this **before** you "tidy" a port number. `infra/README.md`:

> Ports 3200 and 3100 are LayerFlow's; 3000 belongs to someone else. Do not
> "tidy" these numbers without checking what is listening.

---

## Containers are not small VMs

The most common misconception, and the one that matters for the rest of this
chapter.

| | Virtual machine | Container |
|---|---|---|
| Contains | A whole OS kernel | **No kernel.** It shares the host's |
| Isolation from | Virtualisation hardware | **Namespaces** (what it can see) |
| Resource control from | Hypervisor | **cgroups** (what it may use) |
| Boot time | Tens of seconds | Milliseconds |
| Size | Gigabytes | Megabytes |

Two kernel features do all of it:

**Namespaces** are views. A namespace makes a process believe it has the whole
machine. LayerFlow's `lf-redis` genuinely cannot see the filesystem, the network
or the processes of `lf-api`, because each runs in a different namespace view.
The network namespace is why `redis://redis:6379` resolves at all — see
[03](03-docker-compose.md).

**cgroups** are limits. A cgroup is a control group that the kernel enforces
ceilings on: this group of processes may use at most 768 MB of RAM and at most
one core. `mem_limit` and `cpus` in Compose write to cgroups. That is the whole
implementation — there is no Docker process sitting in the middle of your I/O.

**What that means when something goes wrong.** Because there is no separate
kernel, a container sees host resources under pressure the way a VM would not:
the same page cache, the same network stack, **the same kernel log**. A segfault
inside a container shows up in `dmesg` on the *host*. And because a container
shares the host's kernel, **a container escape is a kernel vulnerability**, not a
hypervisor one. Isolation is a boundary, not a wall.

---

## Signals and PID 1

Inside a container, your app is **PID 1**. Not by accident — nothing else is
running. And Linux has special rules for PID 1: **default signal dispositions
are not installed for it** (a signal with no handler normally kills a process;
PID 1 just ignores it — a shell script with no `trap` will ignore `SIGTERM`), and
it is **not killed by signals sent to the process group** unless it explicitly
forwards them.

So a `CMD` that is a shell script, or an application that never registers a
handler, will appear to **ignore SIGTERM** and then get SIGKILLed at the end of
the grace period. Every deploy of that container does a hard kill, and every hard
kill throws away whatever cleanup the graceful path would have done.

Both Dockerfiles in this repo use exec-form `CMD` and both applications handle
the signal:

```dockerfile
# apps/api/Dockerfile
CMD ["node", "apps/api/dist/index.js"]
# apps/web/Dockerfile
CMD ["node", "apps/web/server.js"]
```

Exec form — the JSON array — means Docker `exec`s `node` directly as PID 1. No
shell in between, so no shell that swallows the signal. Contrast with the shell
form, which is why the difference matters:

```dockerfile
CMD node apps/api/dist/index.js      # /bin/sh -c "node apps/api/dist/index.js"
                                    #   └─ sh is PID 1, node is a child
                                    #   └─ sh does not forward SIGTERM by default
```

`apps/api/src/index.ts` then does the actual handling:

```ts
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
```

The worker's entrypoint runs the same image under a different command:

```yaml
# infra/compose.vps.yml
command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

— which replaces the Dockerfile's `CMD`, still in exec form, still `node` as
PID 1.

---

## File descriptors

Every open socket, file, pipe and directory is a **file descriptor** — an
integer handle into a per-process table. The soft ceiling is `ulimit -n`,
usually 1024 unless raised.

"Leaking" a descriptor means opening something and never closing it: a `fetch`
whose response body is never consumed, a Redis connection created per request
instead of reused, a log stream nobody drains. Symptoms, in order:

```text
healthy → slightly slow → EMFILE: too many open files → crashed
```

**A leaked descriptor in `lf-web` or `lf-api` is a slow-motion outage on a
2-vCPU box.** The repo bounds the JS heap separately:

```yaml
command: ["node", "--max-old-space-size=256", "dist/worker.js"]
```

`--max-old-space-size=256` caps V8's old-generation heap at 256 MB inside a
container whose `mem_limit` is `384m`. The gap is headroom for code space,
stacks, buffers and descriptors outside the JS heap. Setting the V8 cap
*slightly below* the container limit is the right pattern — V8 throws a catchable
`JavaScript heap out of memory` instead of the kernel OOM-killing the process
with no stack trace at all.

---

## Memory: RAM, swap, and being killed

**RAM** is fast, expensive and volatile. **Swap** is disk space pretending to be
RAM — orders of magnitude slower. When RAM fills, Linux moves cold pages to swap
and everything gets worse, but nothing breaks yet.

**OOM** means Out Of Memory. When the kernel genuinely cannot satisfy an
allocation, it picks a process and kills it. There is no negotiation, no
warning, no exception in your code. The process just vanishes.

```bash
free -h              # total / used / free / available, plus swap
dmesg | grep -i "killed process"    # the OOM killer's decisions
```

### `mem_limit` exists to make that kill predictable and local

```yaml
# infra/compose.vps.yml
lf-web     mem_limit: 768m   mem_reservation: 384m
lf-api     mem_limit: 512m   mem_reservation: 256m
lf-worker  mem_limit: 384m   mem_reservation: 192m
lf-redis   mem_limit: 384m
                           ──
                   total   2048m    = 2 GB of 7.8 GB
```

Without a limit, a memory leak in `lf-web` grows until **the kernel's OOM killer
picks something** — and on a shared box, that something might be another
person's Postgres. With `mem_limit`, the kernel kills `lf-web` specifically. One
container restarts; the blast radius is one container.

Two terms, and the distinction is load-bearing: **`mem_limit` is the hard
ceiling** — exceed it and the kernel OOM-kills the process in that container,
immediately. **`mem_reservation` is a soft floor** — a hint to the scheduler not
to squeeze it below that, which the scheduler may ignore under pressure.

The floor matters on a contended box. Without it, the scheduler can push
`lf-api`'s working set almost entirely to swap while `lf-redis` uses RAM — and
an API that has been swapped to disk on a 2-vCPU box is an API returning 502s.
`docs/DEPLOYMENT.md` §2.10 gives the diagnostic directly:

> **Memory.** ~2 GB of limits on a shared 7.8 GB box. If the API returns 502s
> under load, check `docker stats` first.

`docker stats --no-stream` shows live per-container memory and CPU. It is the
first command in any "the site is up but slow" investigation.

Redis is capped separately, from inside the process:

```yaml
command: ["redis-server", "--appendonly", "yes", "--maxmemory", "256mb",
          "--maxmemory-policy", "noeviction"]
```

`--maxmemory 256mb` sits inside a `mem_limit: 384m` — Redis's own accounting
overhead needs room beyond its data. And `--maxmemory-policy noeviction` means
when Redis hits 256 MB it **refuses the write loudly** instead of silently
deleting keys. `infra/README.md`:

> Redis eviction is off (`--maxmemory-policy noeviction`). That is correct:
> silently evicting a job queue is worse than failing a write. A full Redis will
> error loudly instead.

Those keys are BullMQ jobs and budget reservations. Silently evicting one loses
a customer's agent run. Erroring makes `ensureRedis()` in
`services/budgets/enforce.ts` throw `503 budget_unavailable` — which is correct,
because the alternative is letting a model call through unbudgeted.

---

## CPU and load average

**CPU** is measured in *time*, not percentage of "the CPU". A core spends a
second either running your code or idling. 100% means one core fully busy; 200%
means two.

```bash
nproc                    # how many cores this box has → 2
top                      # per-process %CPU, live
```

### Load average is not CPU percentage

`loadavg` on Linux is **three numbers** — a 1-minute, 5-minute and 15-minute
average of **runnable threads plus uninterruptible sleepers**, sampled once a
minute.

The critical detail: **load is a queue length, not a utilisation.** It counts
how many processes are *waiting for a core*, plus how many are stuck in
uninterruptible I/O. A process can add to load average while using **zero**
CPU — a container blocked on disk, a process waiting on a network socket.

Reading it:

| Reading | On 2 vCPUs | Meaning |
|---|---|---|
| `0.4 0.3 0.2` | idle | Sub-core. Normal for an idle box |
| `1.5 1.4 1.2` | loaded | Queue is shorter than core count — things still start promptly |
| `2.0 2.0 2.0` | saturated | Queue exactly as long as the cores. Run queue is *starting* to form |
| `5.0 4.1 3.0` | overloaded | Three times more work than cores. Latency climbing, **your** processes are being starved alongside everyone else's |
| `21 18 9` | **frozen** | Ten times oversubscribed. The box is not slow, it is stopped |

### The real incident on this box

`docs/DEPLOYMENT.md` §2.4 and `infra/README.md` record it identically:

> A Next.js production build saturated the shared box — load average **21** on
> 2 vCPUs — and froze it for minutes. Other people's services went down with it.

Why it was that bad: a Next production build is not one process. It runs
webpack/turbopack workers across every core, spawns TypeScript type-checking,
minification, and static generation for every route — all at once. On a box you
own, load 21 on 2 cores means your deploy is slow. On **this** box, load 21
means the kernel is time-slicing across every other tenant's processes too, and
`lf-api`'s event loop stalls long enough for the proxy to start returning 502s
to a paying customer.

That is the whole reason `.github/workflows/docker.yml` exists — CI builds, the
VPS pulls a finished image. It is not a stylistic preference; it is a
post-incident control.

```bash
uptime                  # load average and uptime — first thing you run
cat /proc/loadavg       # same three numbers, from the kernel directly
```

---

## Disk

```bash
df -h                   # free space per filesystem
df -h /                 # just the root filesystem
du -sh ~/apps/layerflow # what is using space in the repo
docker system df        # Docker's own accounting — images, containers, volumes, cache
```

`df` matters here for two specific reasons.

**Images accumulate.** Every `docker build` produces layers. `deploy-vps.sh`
ships images with `docker save | gzip | ssh … docker load`, so each deploy leaves
a new image on the box, and the old ones stay until something prunes them.

**Logs accumulate.** `lf-api`, `lf-web` and `lf-worker` all write to stdout,
which Docker captures into JSON log files under `/var/lib/docker/containers/`.
A container in a crash loop can write gigabytes overnight. A 502 loop in the
API, logging a full stack trace per request, is the same thing.

Both are why **you never run `docker system prune -a` on this box**, even though
it would fix the disk problem. The `-a` is what removes unused **images**, not
just dangling build cache — and other people's images are unused *by your
project*, so `-a` deletes them too.

If `/` is genuinely full, the correct move is targeted:

```bash
docker images layerflow/api
docker rmi layerflow/api:<sha-tag>      # targeted, not sweeping
```

---

## A practical tour

The commands you actually need, in the order you tend to need them.

### Get on the box, and see what is running

```bash
ssh lf-vps                        # the alias; override with LF_VPS_HOST
ssh rohit@72.60.99.68             # the address behind it
ssh -t lf-vps 'docker ps'         # run one command and exit

docker ps --filter name=lf-                   # ONLY LayerFlow's — always use this
docker ps --format "{{.Names}} {{.Status}}"   # compact; from infra/README.md
docker inspect -f '{{.State.Status}}' lf-api  # one container's state
```

That filtered `docker ps` is `infra/README.md` §1's very first sanity check.
On a shared box an unfiltered `docker ps` shows you other people's business —
form the habit before you need it.

### What it is doing

```bash
docker logs --tail 50 lf-worker
docker logs -f lf-api                       # follow, like tail -f
docker logs --since 10m lf-api              # last 10 minutes only
docker stats --no-stream                    # live CPU + memory per container
docker exec lf-redis redis-cli ping         # run a command inside
docker exec -it lf-api sh                   # interactive shell inside
```

`--tail` and `--since` are what `scripts/check-vps.sh` and
`scripts/deploy-vps.sh` use. Both scripts deliberately print container logs
**when a check fails** rather than on success:

```bash
ssh "$HOST" "docker logs --tail 30 lf-api" || true
```

### Did the fix work

```bash
docker compose -f docker-compose.vps.yml restart api   # compose SERVICE name
docker compose -f docker-compose.vps.yml up -d
docker ps --filter name=lf-                            # confirm
```

Use the **compose service name** (`api`, `web`, `worker`, `redis`), never the
container name, and never a bare `docker restart` on something you did not
start.

### Talk to it directly

```bash
# from the box — over loopback, which is exactly what Caddy dials
curl -fsS --max-time 10 http://127.0.0.1:3100/health
curl -fsS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:3200/

# from anywhere — through TLS, which is what users get
curl -s https://api.layerflow.dev/health
curl -sI https://layerflow.dev | head -1

# the proxy config itself
curl -fsS -m 5 "http://127.0.0.1:2019/config/"
```

If loopback fails but the public URL works, the problem is between Caddy and the
container. If both fail, the problem is the container. If loopback works and the
public URL fails, the problem is Caddy or DNS.

### Is the machine healthy

```bash
uptime                  # load average
free -h                 # RAM and swap
df -h                   # disk
ss -tlnp | grep -E '3200|3100'   # are our ports still listening
docker system df        # reclaimable Docker space
dmesg | tail            # kernel log — OOM kills, network errors
```

### The runbook

`scripts/check-vps.sh` bundles most of this, and `infra/README.md` §"Checking it
is actually up" explains why each check exists. One line from its header is the
right mental model for the whole chapter:

> Checks the things a `docker ps` cannot. A container can be "Up" for a week
> while the process inside it serves 500s.

---

## A summary to remember

| | |
|---|---|
| **SIGTERM is a request** | Stop accepting → finish in flight → release resources → exit 0 |
| **SIGKILL cannot be caught** | No cleanup, no flush. The reason `kill -9` is a last resort |
| **`apps/api/src/index.ts` handles it** | Guarded, 10 s `unref()`ed timeout, `Promise.allSettled` cleanup |
| **Your app is PID 1** | No default signal handlers. Use exec-form `CMD` — both Dockerfiles do |
| **`rohit` has no sudo** | `/etc/caddy/Caddyfile` is root-owned. Hence the admin API at `127.0.0.1:2019` |
| **Docker needs no sudo here** | `rohit` is in the `docker` group — which is effectively root. Know what you hold |
| **`/etc` config, `/var` logs, `/home` your stuff** | Caddy's log is `/var/log/caddy/layerflow.log`, rotated at 10 MiB × 5 |
| **Env vars are per-process config** | Validated by Zod on boot; `chmod 600 .env`; `.env` is `.dockerignore`d |
| **`127.0.0.1` vs `0.0.0.0`** | Loopback means only this machine can reach it. **Fail closed** |
| **Port 3000 is not yours** | 3200 and 3100 are. Check `ss -tlnp` before changing a number |
| **A container is namespaces + cgroups** | No kernel of its own. Fast, small, and an escape is a kernel bug |
| **`mem_limit` is a cgroup ceiling** | Exceed it and *that container* dies, not a neighbour's |
| **`mem_reservation` is a floor** | Advisory, but keeps `lf-api` from being swapped to disk |
| **V8's cap sits below the container's** | `--max-old-space-size=256` under `mem_limit: 384m`, so the failure is catchable |
| **Load average is a queue length** | Runnable + uninterruptible sleepers. Not CPU% |
| **Load 21 on 2 vCPUs** | A Next build on this box. Other people's services went down with it |
| **Build in CI, pull on the VPS** | Not a preference — a post-incident control |
| **Redis `noeviction`** | A full Redis errors loudly. Silently dropping a queued job is worse |
| **Leaked file descriptors** | `EMFILE` → crash. A slow leak is a slow outage |
| **Never `docker system prune -a`** | It deletes other people's images. Shared box |
| **`docker ps --filter name=lf-`** | Form the habit before you need it |

---

**Next:** [02 — Docker](02-docker.md) →
