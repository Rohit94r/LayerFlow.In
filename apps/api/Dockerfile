# syntax=docker/dockerfile:1
#
# Production image for the LayerFlow API (apps/api) — serves BOTH the Hono HTTP
# API (`dist/index.js`) and the BullMQ worker (`dist/worker.js`) from one image.
#
# IMPORTANT: build with the repository ROOT as the build context. This is a pnpm
# workspace monorepo and apps/api bundles @layerflow/contracts and
# @layerflow/model-registry from packages/.
#
#   docker build -f apps/api/Dockerfile -t layerflow/api:latest .   # from repo root
#
# ── WHY pnpm, AND WHY THESE CACHE LAYERS ──
#
# A pnpm install is only reproducible with BOTH pnpm-workspace.yaml and
# pnpm-lock.yaml present. Copying just the lockfile produces a store with no
# workspace definition, and every `@layerflow/*` import then resolves from the
# registry instead of the local source — which fails at build time or, worse,
# silently bundles a published version instead of the code in this commit.

# ---------- 1. builder: install ALL deps and compile ----------
FROM node:22-slim AS builder
WORKDIR /app

# Corepack provides the pnpm version declared in package.json's
# `packageManager` field, so the image cannot drift from CI or from a
# developer's machine.
RUN corepack enable

# Manifests first, so the (slow) install layer is reused until a dependency
# actually changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/model-registry/package.json ./packages/model-registry/

# Full install including dev deps (tsup, drizzle-kit, tsx) for the build and
# the release-migration step.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN pnpm install --frozen-lockfile

# Chromium for server-side PDF export (agent results).
#
# The Playwright *package* lands in node_modules, but the browser binary does
# not — it is downloaded to a cache directory outside it. An image that copies
# node_modules therefore has the JavaScript and not the browser, and the first
# PDF export fails with "Executable doesn't exist", which does not mention that.
# Fixed path so the runtime stage can copy it in one line.
RUN pnpm --filter @layerflow/api exec playwright install --with-deps chromium

# Copy sources needed to build the API bundle. tsup resolves the API's own
# apps/api/tsconfig.json; there is deliberately no repo-root tsconfig.
COPY packages ./packages
COPY apps/api ./apps/api

# Produces apps/api/dist/index.js and apps/api/dist/worker.js (ESM, node22).
RUN pnpm --filter @layerflow/api build

# ---------- 2. runtime ----------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
ENV PORT=8787
# Same path the builder installed to. Without this Playwright looks in its
# default cache, finds nothing, and every export fails.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

RUN corepack enable

# Dev deps are kept deliberately: the image must be able to run
# `pnpm --filter @layerflow/api db:migrate` without a second image, so
# migrations can be applied as an explicit deploy step.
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

# The chromium binary, from the fixed path set above.
COPY --from=builder /ms-playwright /ms-playwright

# Drop root privileges (the `node` user ships with the base image).
USER node

EXPOSE 8787

# Container-level liveness probe.
#
# Liveness, deliberately — /health/live, not /health.
#
# A container healthcheck answers "should this process be restarted?". Restarting
# the API cannot fix a Neon outage, so probing the dependency-checking /health
# would only mark the container unhealthy and hide the real cause. /health/live
# reports whether the process itself is up; /health and /health/ready report
# dependencies and are what deploy gating and `pnpm check:vps` should use.
#
# NOTE: this probes the API port. The worker process does not listen on 8787,
# so when the image runs as the worker this reports unhealthy forever. The
# compose file disables the healthcheck for that reason rather than leaving a
# permanently-red status on a container that is working fine.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Default command runs the API; the worker overrides this in compose.vps.yml.
CMD ["node", "apps/api/dist/index.js"]