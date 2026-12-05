# scripts/

Ops scripts for the KVM 8, run by hand (or cron) on the box as the deploy
user. The runbook that ties them together is
[`docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md). None of them are needed for
local development. Every script has a usage comment at the top.

| Script | What it does |
| --- | --- |
| `deploy.sh <commit>` | Deploy the images CI built for a commit: preflight, checkout, pull, migrate, up, health gate. Rolls back by itself if the gate fails. Afterwards removes only LayerFlow's own old images, never a host-wide prune (the box is shared). `--rollback`, `--status` |
| `lf-compose.sh <args>` | `docker compose` for the production stack with the right project, file, image tag and profiles (`ps`, `logs`, `exec`, `up -d` …) |
| `healthcheck.sh` | Web, API, worker (+ queue depth), Redis (+ memory), Postgres, Caddy, disk, backup age, TLS expiry, and LayerFlow's own containers' CPU and memory against their limits (never the neighbours'). Exit 0 healthy, 1 down, 2 degraded. `--quiet --alert` for cron, `--e2e` for the local stack, `--no-resources` to skip the usage check |
| `backup.sh` | Nightly `pg_dump` (Neon or local), per-table row counts, uploads, config; age/gpg encryption; retention; rclone off-box copy |
| `restore.sh` | `--drill <dump>`: restore into a throwaway container and compare row counts. `--into <url> --yes-overwrite <dump>`: a real restore |
| `clean.mjs` | `pnpm clean`: removes build output and caches |
| `generate-blog-posts.mjs` | Generates blog markdown into `apps/web/content/blog/` |
| `terminal-agent.mjs` | `pnpm terminal:agent` (owned by the terminal stream) |
| `deploy-vps.sh`, `check-vps.sh` | Legacy shared-box deploy; not used on the KVM 8 (see `infra/README.md`) |
