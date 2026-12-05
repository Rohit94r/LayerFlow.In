# syntax=docker/dockerfile:1
#
# Production image for the LayerFlow API (apps/api). One image, three uses:
#
#   node apps/api/dist/index.js     the Hono HTTP API (default CMD, port 8787)
#   node apps/api/dist/worker.js    the BullMQ worker (health on 9091)
#   node apps/api/migrate.mjs       apply pending DB migrations, then exit
#
# Build with the repository ROOT as the context (pnpm workspace):
#
#   docker build -f apps/api/Dockerfile -t layerflow/api:dev .
#   docker build -f apps/api/Dockerfile --build-arg INSTALL_CHROMIUM=true -t layerflow/api:dev-pdf .
#
# ── WHY pnpm, AND WHY THESE CACHE LAYERS ──
#
# A pnpm install is only reproducible with BOTH pnpm-workspace.yaml and
# pnpm-lock.yaml present. Copying just the lockfile produces a store with no
# workspace definition, and every `@layerflow/*` import then resolves from the
# registry instead of the local source.
#
# ── WHY NO CHROMIUM BY DEFAULT ──
#
# PDF export of agent results needs Chromium (~400 MB with its OS libraries).
# The app treats PDF as optional and skips it when Chromium cannot start, so
# the default image is lean. Build with INSTALL_CHROMIUM=true to get PDFs; that
# also keeps dev dependencies, because `playwright` is a devDependency.

ARG NODE_IMAGE=node:22.23.5-bookworm-slim

# ---------- 1. builder: full install and compile ----------
FROM ${NODE_IMAGE} AS builder
WORKDIR /app

# Corepack provides the pnpm version pinned in package.json's packageManager.
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/

# @playwright/browser-chromium may run its install script (pnpm-workspace.yaml
# allows it for the e2e suite) and would download Chromium here. Never needed
# in this stage.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps/api ./apps/api

# Produces apps/api/dist/index.js and apps/api/dist/worker.js (ESM, node22).
# Workspace packages are bundled in (tsup noExternal), so the runtime only
# needs third-party dependencies.
RUN pnpm --filter @layerflow/api build

# ---------- 2. prod-deps: the node_modules the runtime ships ----------
# A second, production-only install from the same lockfile. Runs in parallel
# with the builder. With INSTALL_CHROMIUM=true it keeps dev dependencies too,
# because `playwright` is a devDependency, and downloads the browser.
FROM ${NODE_IMAGE} AS prod-deps
ARG INSTALL_CHROMIUM=false
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN mkdir -p /ms-playwright \
 && if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      pnpm install --frozen-lockfile \
      && cd apps/api \
      && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD= ./node_modules/.bin/playwright install chromium; \
    else \
      pnpm install --frozen-lockfile --prod; \
    fi

# Even a --prod install carries ~470 MB of tooling: better-auth declares next,
# vitest, react, drizzle-kit and others as optional PEER dependencies, and pnpm
# resolves those peers from the rest of the workspace. The API bundle imports
# none of them (dist/ only imports its own runtime deps; playwright is a lazy,
# optional import), so drop them. The E2E stack boots and uses this image.
RUN cd node_modules/.pnpm \
 && rm -rf next@* @next+* react-dom@* vitest@* @vitest+* vite@* rollup@* @rollup+* \
      happy-dom@* jsdom@* @electric-sql+pglite* @img+* lightningcss* \
      esbuild@* @esbuild+* drizzle-kit@* @playwright+test@* \
 && if [ "$INSTALL_CHROMIUM" != "true" ]; then rm -rf playwright@* playwright-core@*; fi

# ---------- 3. runtime ----------
FROM ${NODE_IMAGE} AS runtime
ARG INSTALL_CHROMIUM=false
ENV NODE_ENV=production \
    PORT=8787 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

# pnpm's layout: apps/api/node_modules holds symlinks into the root
# node_modules/.pnpm store, so both directories are needed.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps /ms-playwright /ms-playwright
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/drizzle ./apps/api/drizzle
COPY infra/docker/api-migrate.mjs ./apps/api/migrate.mjs

# Chromium's OS libraries must be in THIS stage, not the builder: a browser
# binary without its shared libraries fails to launch.
RUN if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      /app/apps/api/node_modules/.bin/playwright install-deps chromium \
      && rm -rf /var/lib/apt/lists/*; \
    fi

# Local-disk uploads land in $PWD/.data/uploads (services/files/storage.ts).
# Create it owned by the runtime user so a named volume mounted here starts
# writable. uid 1000 (`node`) is also what the web image runs as, so one
# volume can be shared by both.
# Security: apply Debian security updates, and drop the npm/npx/corepack bundled
# with the Node image. The runtime only runs `node`; the bundled npm carries
# its own outdated copies of packages (cross-spawn, brace-expansion, …) that
# image scanners flag and nothing here uses.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* \
              /usr/local/bin/yarn /usr/local/bin/yarnpkg

RUN mkdir -p /app/.data/uploads && chown -R node:node /app/.data

USER node
EXPOSE 8787

# Liveness, deliberately /health/live and not /health: restarting the API
# cannot fix a database outage, so a dependency-checking probe would only hide
# the real cause behind restarts. /health and /health/ready are for deploy
# gating (scripts/healthcheck.sh). The worker overrides this in compose
# (it serves /health on 9091 instead).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "apps/api/dist/index.js"]
