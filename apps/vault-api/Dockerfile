# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/vault-api/Dockerfile .
# Base image pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
WORKDIR /repo
COPY package.json ./
RUN npm install --global --ignore-scripts "$(node -p "require('./package.json').packageManager")"

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/vault-api build
# Produce a self-contained deployment (prod deps + workspace deps resolved) at /app.
# --legacy: pnpm 10 otherwise refuses to deploy workspaces without inject-workspace-packages.
RUN pnpm --filter @lockbox/vault-api deploy --prod --legacy /app

FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# Migrations are applied on startup when DATABASE_URL is set.
COPY --from=build /repo/apps/vault-api/drizzle /app/drizzle
EXPOSE 8080
USER node
CMD ["node", "dist/index.js"]
