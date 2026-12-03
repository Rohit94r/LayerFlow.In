# infra/

How LayerFlow runs on its one Hostinger KVM 8. The step-by-step runbook (first
setup, DNS, env, deploy, admin, backups, rollback, monitoring) is
[`docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md); this page only says what each
file is.

| File | What it is |
|---|---|
| `bootstrap-vps.sh` | Run once as root on a fresh Ubuntu 24.04 box (safe to re-run): deploy user + SSH keys only, ufw 22/80/443, fail2ban, unattended upgrades, Docker from Docker's repo, swap, sysctls, `/opt/layerflow`, installs the Caddyfile |
| `compose.kvm8.yml` | The production stack: `caddy` (only public ports), `web`, `api`, `worker`, `redis`, `migrate` (one-shot), optional `postgres` (`COMPOSE_PROFILES=localdb`) and `mailpit` (`staging`). Limits per overall.md §8.3. Run it through `scripts/lf-compose.sh` |
| `Caddyfile` | TLS (automatic), HSTS, security headers, compression (not for SSE), streaming proxy. Copied root-owned to `/etc/layerflow/Caddyfile`, so the deploy user cannot change routing or TLS |
| `docker/api-migrate.mjs` | Migration runner baked into the API image as `apps/api/migrate.mjs`: Drizzle migrator under a Postgres advisory lock, `lock_timeout` 30 s, fails if any migration is left unapplied |
| `compose.local-e2e.yml` | The whole stack on a laptop or in CI: postgres, redis, mailpit, `tools/mock-llm`, migrate, web, api, worker. No secrets, no provider spend. Web on :3000, mailpit on :8025, mock-llm on :4010 |

Common commands, on the box as the deploy user:

```bash
/opt/layerflow/repo/scripts/deploy.sh origin/main     # deploy (see docs/DEPLOYMENT.md §1.5)
/opt/layerflow/repo/scripts/deploy.sh --rollback
/opt/layerflow/repo/scripts/lf-compose.sh ps
/opt/layerflow/repo/scripts/lf-compose.sh logs -f --tail 100 web worker
/opt/layerflow/repo/scripts/healthcheck.sh
```

On a laptop:

```bash
docker compose -f infra/compose.local-e2e.yml up -d --build --wait
bash scripts/healthcheck.sh --e2e
docker compose -f infra/compose.local-e2e.yml down -v
```

## Legacy (shared box, before the KVM 8)

`compose.vps.yml`, `Caddyfile.layerflow`, `apply-caddy-route.py` and
`install-caddy-cron.sh` (with `scripts/deploy-vps.sh` and
`scripts/check-vps.sh`) ran LayerFlow on a shared 2-vCPU box whose Caddy
belonged to someone else, by patching routes through Caddy's admin API. None of
it is used on the KVM 8. Kept only until the move is done; then delete them,
and the `deploy:vps` / `check:vps` scripts in the root `package.json`.
