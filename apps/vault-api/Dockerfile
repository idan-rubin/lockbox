# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/vault-api/Dockerfile .
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/vault-api build
# Produce a self-contained deployment (prod deps + workspace deps resolved) at /app.
RUN pnpm --filter @lockbox/vault-api deploy --prod /app

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# Migrations are applied on startup when DATABASE_URL is set.
COPY --from=build /repo/apps/vault-api/drizzle /app/drizzle
EXPOSE 8080
USER node
CMD ["node", "dist/index.js"]
