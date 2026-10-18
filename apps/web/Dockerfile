# syntax=docker/dockerfile:1
#
# Production image for the LayerFlow web app (apps/web) — Next.js.
#
#   docker build -f apps/web/Dockerfile -t layerflow/web:latest .   # from repo root
#
# ── WHY standalone ──
#
# A normal `next build` leaves a node_modules next to the app and expects it to
# be installed at runtime. `output: "standalone"` emits a self-contained server
# with only the files actually imported, which is typically 5-10× smaller and
# starts faster. The setting is applied via an env var here rather than by
# editing next.config.mjs, so a plain `pnpm build` on a laptop still produces
# the usual `.next` for local use.

# ---------- 1. deps ----------
FROM node:22-slim AS deps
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
RUN pnpm install --frozen-lockfile

# ---------- 2. build ----------
FROM node:22-slim AS builder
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
FROM node:22-slim AS runtime
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
# Next's standalone server binds to $HOSTNAME. Docker sets that to the
# container ID, so without this it listens on a single interface and a
# loopback healthcheck fails while the container is serving perfectly.
ENV HOSTNAME=0.0.0.0
WORKDIR /app

# curl is here for the healthcheck below. The slim image does not ship it, and
# adding it costs one layer — cheaper than a Node one-liner that reimplements
# an HTTP client badly.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nodejs \
 && useradd --system --uid 1001 --gid nodejs nextjs

# Next writes its cache under .next; both must be owned by the runtime user or
# the first request after a cold start fails on a permission error.
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static
# Public assets (favicon, og image) are not part of `standalone`, and forgetting
# them produces a site that loads but 404s on every icon and social card.
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/public ./apps/web/public

# The CLI installer scripts, for /install, /install.sh and /install.ps1.
#
# These are NOT public assets and NOT in standalone either — they live in
# terminal/scripts/ and are read at request time by lib/server/install-scripts.ts.
# `outputFileTracingIncludes` covers Vercel, but the Docker runtime image gets
# only the three COPY lines above, so the read found nothing and every install
# route 500'd. Copy them to /app/terminal/scripts, which is the path that loader
# resolves from WORKDIR /app.
#
# Taken from the build context, not the builder stage: the builder never has a
# terminal/ directory (it COPYs only packages/, apps/web and apps/api), so
# `--from=builder /app/terminal/scripts` failed the build outright with
# "/app/terminal/scripts: not found". .dockerignore keeps terminal/bin and
# terminal/dist out of the context but lets terminal/scripts through.
COPY --chown=nextjs:nodejs terminal/scripts ./terminal/scripts

USER nextjs

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/" >/dev/null || exit 1

CMD ["node", "apps/web/server.js"]