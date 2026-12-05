# infra/

How LayerFlow runs on its one Hostinger KVM 8. **The box is shared with the
founder's other projects**, so everything here is bounded (CPU and memory
limits on every container), prefixed (`lf-*` containers, `layerflow_*` volumes
and networks) and polite about ports (only Caddy publishes any, and which ones
is configurable). The step-by-step runbook (first setup, DNS, env, deploy,
admin, backups, rollback, monitoring, the shared-box options) is
[`docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md); this page only says what each
file is.

| File | What it is |
|---|---|
| `bootstrap-vps.sh` | Run once as root on a fresh Ubuntu 24.04 box (safe to re-run): deploy user + SSH keys only, ufw 22/80/443, fail2ban, unattended upgrades, Docker from Docker's repo, swap, sysctls, `/opt/layerflow`, installs the Caddyfile. **On the shared box use `--shared-box`**: it changes nothing host-wide (no ssh, ufw, sysctl, swap or Docker daemon changes) and only creates the deploy user and directories |
| `compose.kvm8.yml` | The production stack: `caddy` (only public ports), `web`, `api`, `worker`, `redis`, `migrate` (one-shot), optional `postgres` (`COMPOSE_PROFILES=localdb`) and `mailpit` (`staging`). Every service has `cpus`, `mem_limit`, `memswap_limit` (= `mem_limit`, no swap), `mem_reservation` and `pids_limit`, each overridable with an `LF_<SERVICE>_CPUS` / `_MEM` / `_MEM_RESERVE` variable; default budget about 3 vCPU and 6 GB, 4 vCPU and 10 GB with Postgres (table in DEPLOYMENT.md §1.13). Run it through `scripts/lf-compose.sh` |
| `Caddyfile` | TLS (automatic), HSTS, security headers, compression (not for SSE), streaming proxy, and `import /etc/caddy/sites.d/*.caddy` so other projects can be routed through this Caddy (option a). Copied root-owned to `/etc/layerflow/Caddyfile`, so the deploy user cannot change routing or TLS |
| `Caddyfile.behind-proxy` | The same routing for when another proxy on the host owns 80/443 and terminates TLS (option b): plain HTTP sites, `auto_https off`, trusts the host proxy's `X-Forwarded-*`. Use with `LF_BIND_ADDR=127.0.0.1`, `LF_HTTP_PORT`, `LF_HTTPS_PORT` |
| `docker/api-migrate.mjs` | Migration runner baked into the API image as `apps/api/migrate.mjs`: Drizzle migrator under a Postgres advisory lock, `lock_timeout` 30 s, fails if any migration is left unapplied |
| `compose.local-e2e.yml` | The whole stack on a laptop or in CI: postgres, redis, mailpit, `tools/mock-llm`, migrate, web, api, worker. No secrets, no provider spend. Web on :3000, mailpit on :8025, mock-llm on :4010 (move them, and bind them to 127.0.0.1, with `LF_E2E_BIND` / `LF_E2E_*_PORT` on a shared box) |
| `compose.loadtest-limits.yml` | A second `-f` for the E2E file that gives each service the same limits it has in production, so a load-test number means something. Used by `tools/loadtest/run-kvm8.sh` |

Common commands, on the box as the deploy user:

```bash
/opt/layerflow/repo/scripts/deploy.sh origin/main     # deploy (see docs/DEPLOYMENT.md §1.5)
/opt/layerflow/repo/scripts/deploy.sh --rollback
/opt/layerflow/repo/scripts/lf-compose.sh ps
/opt/layerflow/repo/scripts/lf-compose.sh logs -f --tail 100 web worker
/opt/layerflow/repo/scripts/healthcheck.sh            # includes LayerFlow's own CPU/memory vs limits
```

On a laptop:

```bash
docker compose -f infra/compose.local-e2e.yml up -d --build --wait
bash scripts/healthcheck.sh --e2e
docker compose -f infra/compose.local-e2e.yml down -v
```

No script here or in `scripts/` runs `docker system prune` (or any host-wide
prune): `deploy.sh` removes only LayerFlow's own old images, by name. CI fails
if one is added.

## Legacy (shared box, before the KVM 8)

`compose.vps.yml`, `Caddyfile.layerflow`, `apply-caddy-route.py` and
`install-caddy-cron.sh` (with `scripts/deploy-vps.sh` and
`scripts/check-vps.sh`) ran LayerFlow on a shared 2-vCPU box whose Caddy
belonged to someone else, by patching routes through Caddy's admin API. None of
it is used on the KVM 8. Kept only until the KVM 8 serves `layerflow.dev`;
then delete them and the `check:prod` script in the root `package.json`.
