# syntax=docker/dockerfile:1
# Monorepo-aware multi-stage build for @thebrain/api.
# Uses `turbo prune --docker` to produce a lean, app-scoped build context.

FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /app

# ---- Prune: isolate @thebrain/api and its workspace deps ----
FROM base AS pruner
RUN apk add --no-cache libc6-compat
COPY . .
RUN pnpm dlx turbo@2.10.0 prune @thebrain/api --docker

# ---- Install + build against the pruned workspace ----
FROM base AS builder
RUN apk add --no-cache libc6-compat
# Lockfile + package.json files first for a cacheable install layer.
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
# Full pruned source, then build.
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo run build --filter=@thebrain/api

# ---- Slim runtime ----
FROM base AS runner
ENV NODE_ENV=production
# Run as the unprivileged node user shipped with the image.
USER node
COPY --from=builder --chown=node:node /app .
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/index.js"]
