# syntax=docker/dockerfile:1
#
# Production image for the LayerFlow web app (apps/web) — Next.js. It also
# serves the whole API: Next mounts the Hono app in-process under /api/* and
# /v1/*, so this one container is what browsers and the `lf` CLI talk to.
#
#   docker build -f apps/web/Dockerfile -t layerflow/web:dev .   # from repo root
#
# ── WHY standalone ──
#
# A normal `next build` leaves a node_modules next to the app and expects it to
# be installed at runtime. `output: "standalone"` emits a self-contained server
# with only the files actually imported, which is typically 5-10× smaller and
# starts faster. The setting is applied via an env var here rather than by
# editing next.config.mjs, so a plain `pnpm build` on a laptop still produces
# the usual `.next` for local use.

ARG NODE_IMAGE=node:22.23.5-bookworm-slim

# ---------- 1. deps ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app

RUN corepack enable

# Same requirement as the API image: a pnpm install needs BOTH the workspace
# definition and the lockfile, or `@layerflow/*` resolves from the registry.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/

# web depends on @layerflow/api (it mounts the Hono app same-origin), so the
# whole workspace has to be installed even though only some of it ships.
# @playwright/browser-chromium would download a browser during install (it is
# allowed to run scripts for the e2e suite); the image never needs it.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN pnpm install --frozen-lockfile

# ---------- 2. build ----------
FROM ${NODE_IMAGE} AS builder
WORKDIR /app

RUN corepack enable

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

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/api ./apps/api

ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT=standalone

RUN pnpm --filter @layerflow/web build

# ---------- 3. runtime ----------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
# Next's standalone server binds to $HOSTNAME. Docker sets that to the
# container ID, so without this it listens on a single interface and a
# loopback healthcheck fails while the container is serving perfectly.
ENV HOSTNAME=0.0.0.0
WORKDIR /app

# Runs as the image's built-in `node` user (uid 1000) — the same uid as the API
# image, so both can share the uploads volume. Next writes its cache under
# .next, so everything is owned by that user.
COPY --from=builder --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
# Public assets (favicon, og image) are not part of `standalone`, and forgetting
# them produces a site that loads but 404s on every icon and social card.
COPY --from=builder --chown=node:node /app/apps/web/public ./apps/web/public

# The CLI installer scripts, for /install, /install.sh and /install.ps1.
#
# These are NOT public assets and NOT in standalone either — they live in
# terminal/scripts/ and are read at request time by lib/server/install-scripts.ts.
# Copy them to /app/terminal/scripts, which is the path that loader resolves
# from WORKDIR /app. Taken from the build context, not the builder stage (the
# builder has no terminal/ directory). .dockerignore keeps terminal/bin and
# terminal/dist out of the context but lets terminal/scripts through.
COPY --chown=node:node terminal/scripts ./terminal/scripts

# Local-disk uploads. The standalone server chdirs to apps/web, and the API
# code it runs stores files under $PWD/.data/uploads. Pre-create it owned by
# `node` so a named volume mounted here starts writable.
# Security: apply Debian security updates, and drop the npm/npx/corepack bundled
# with the Node image. The runtime only runs `node`; the bundled npm carries
# its own outdated copies of packages (cross-spawn, brace-expansion, …) that
# image scanners flag and nothing here uses.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* \
              /usr/local/bin/yarn /usr/local/bin/yarnpkg

RUN mkdir -p /app/apps/web/.data/uploads && chown -R node:node /app/apps/web/.data

USER node
EXPOSE 3000

# Liveness only: the home page renders. Dependency health is /api/lf-health,
# used by scripts/healthcheck.sh rather than by Docker restarts.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "apps/web/server.js"]
