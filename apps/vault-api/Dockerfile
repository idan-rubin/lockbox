# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/vault-api/Dockerfile .
# Base image pinned by digest (resolved via `docker buildx imagetools inspect node:24-slim`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:24-slim@sha256:c2d5ade763cacfb03fe9cb8e8af5d1be5041ff331921fa26a9b231ca3a4f780a AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/vault-api build
# Produce a self-contained deployment (prod deps + workspace deps resolved) at /app.
# --legacy: pnpm 10 otherwise refuses to deploy workspaces without inject-workspace-packages.
RUN pnpm --filter @lockbox/vault-api deploy --prod --legacy /app

FROM node:24-slim@sha256:c2d5ade763cacfb03fe9cb8e8af5d1be5041ff331921fa26a9b231ca3a4f780a AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# Migrations are applied on startup when DATABASE_URL is set.
COPY --from=build /repo/apps/vault-api/drizzle /app/drizzle
EXPOSE 8080
USER node
CMD ["node", "dist/index.js"]
