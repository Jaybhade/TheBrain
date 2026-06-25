# syntax=docker/dockerfile:1
# Monorepo-aware multi-stage build for @thebrain/admin (Next.js standalone).
# Uses `turbo prune --docker` to produce a lean, app-scoped build context.

FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /app

# ---- Prune: isolate @thebrain/admin and its workspace deps ----
FROM base AS pruner
RUN apk add --no-cache libc6-compat
COPY . .
RUN pnpm dlx turbo@2.10.0 prune @thebrain/admin --docker

# ---- Install + build against the pruned workspace ----
FROM base AS builder
RUN apk add --no-cache libc6-compat
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo run build --filter=@thebrain/admin

# ---- Slim runtime: copy the Next.js standalone output ----
FROM base AS runner
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
USER node
# Standalone server (includes a minimal node_modules), static assets and public dir.
COPY --from=builder --chown=node:node /app/apps/admin/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/admin/.next/static ./apps/admin/.next/static
COPY --from=builder --chown=node:node /app/apps/admin/public ./apps/admin/public
EXPOSE 3000
CMD ["node", "apps/admin/server.js"]
