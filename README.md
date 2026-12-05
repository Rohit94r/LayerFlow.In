# LayerFlow

**Think. Build. Automate.** A persistent AI development workspace: start
anywhere, continue anywhere.

LayerFlow gives a developer three connected ways to work on one project:

- **Chat** in the browser: plan, ask about the repo, stream answers.
- **Terminal**: `lf`, a coding agent that reads and edits files and runs
  commands on your own machine, with your approval for every change.
- **Agents**: scheduled cloud jobs that monitor, research and report on the
  project.

All three share the project's context (brief, memories, chats, agent results)
and use managed AI access through LayerFlow, so users need no provider keys
(bringing your own stays optional). Spend is metered and hard-capped.

The full product spec is [`docs/PRODUCT-V1.md`](docs/PRODUCT-V1.md). How the
pieces fit is [`ARCHITECTURE.md`](ARCHITECTURE.md).

---

## Repo map

| Folder | What it is |
|---|---|
| `apps/web/` | Next.js web app: pages, dashboard, `/admin`. Also serves the API in-process |
| `apps/api/` | Hono API and BullMQ worker (TypeScript), Drizzle schema and migrations |
| `packages/` | Shared code: `contracts` (Zod wire format) and `model-registry` (models and prices) |
| `terminal/` | `lf`, the Go CLI and TUI. Built with Go, not pnpm |
| `infra/` | Production Docker Compose, Caddyfile, VPS bootstrap, local E2E stack |
| `scripts/` | Deploy, rollback, health check, backup and restore scripts for the VPS |
| `tools/` | Mock LLM, E2E acceptance script, k6 load tests, coding benchmark |
| `docs/` | Spec, deployment runbook, API, security, business docs, learning course |
| `.github/` | CI, image builds, CLI releases |

---

## Local development

You need Node 22+, pnpm 10, Docker (for Postgres and Redis) and Go 1.25 for
the CLI. Use pnpm only; npm and yarn do not understand this workspace.

```bash
pnpm install
docker compose up -d                          # Postgres (pgvector) + Redis
cp apps/api/.env.example apps/api/.env        # then set BETTER_AUTH_SECRET and PROVIDER_KEYS_KEK
pnpm --filter @layerflow/api db:migrate       # apply migrations
pnpm dev                                      # web :3000, api :8787, worker
```

Email and password sign-in works locally with no setup. For Google sign-in,
see the notes in `apps/web/.env.example`.

Other commands:

```bash
pnpm lint                 # eslint
pnpm typecheck            # every workspace
pnpm build                # build the web app
pnpm clean                # remove build output and caches (--all also removes node_modules)

cd terminal && make build # build lf into terminal/bin/lf
```

Run one workspace with `pnpm --filter <package> <script>`, for example
`pnpm --filter @layerflow/api test`. The order matters: the other way round
re-runs the root script.

---

## Tests

```bash
pnpm test                 # web unit tests
pnpm test:api             # API tests (Redis on :6379; Postgres falls back to PGlite)
pnpm test:registry        # model registry
pnpm test:e2e             # Playwright, web
pnpm test:all             # every workspace that has tests
cd terminal && go build ./... && go vet ./... && go test ./...
```

The whole stack, with a mock LLM and no secrets or spend:

```bash
docker compose -f infra/compose.local-e2e.yml up -d --build --wait
bash scripts/healthcheck.sh --e2e
docker compose -f infra/compose.local-e2e.yml down -v
```

No Docker? `bash tools/e2e/native-stack.sh build && bash tools/e2e/native-stack.sh up` runs
the same stack as native processes ([`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) §1.11).

The V1 acceptance scenario runs against that stack; see
[`docs/V1-PLAN.md`](docs/V1-PLAN.md) §5–6.

---

## Deploy

Production is one Hostinger KVM 8 VPS running Docker Compose with Caddy in
front. There is no other host.

1. CI builds the `layerflow-web` and `layerflow-api` images for every push to
   `main` and tags them `sha-<commit>`.
2. First time only: run `infra/bootstrap-vps.sh` on a fresh Ubuntu 24.04 box,
   point DNS at it, and fill `/opt/layerflow/.env` from
   [`.env.production.example`](.env.production.example).
3. Every release, on the box: `/opt/layerflow/repo/scripts/deploy.sh origin/main`.
   It pulls the images, runs migrations, starts the new containers, and rolls
   back by itself if the health check fails.

The step-by-step runbook (setup, DNS, env, admin, backups, rollback,
monitoring) is [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). What each file in
`infra/` does is in [`infra/README.md`](infra/README.md).

---

## More docs

[`docs/README.md`](docs/README.md) lists every doc and the order to read them in.
