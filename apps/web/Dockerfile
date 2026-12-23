# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/db/package.json packages/db/package.json
COPY apps/runner/package.json apps/runner/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY apps/web apps/web
RUN pnpm --filter @shipqueue/contracts build \
  && pnpm --filter @shipqueue/db build \
  && pnpm --filter @shipqueue/web build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
RUN addgroup -S shipqueue && adduser -S shipqueue -G shipqueue
COPY --from=builder --chown=shipqueue:shipqueue /app/apps/web/.next/standalone ./
COPY --from=builder --chown=shipqueue:shipqueue /app/apps/web/.next/static ./apps/web/.next/static
USER shipqueue
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
