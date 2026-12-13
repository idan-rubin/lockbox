# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/vault-api/Dockerfile .
# Base image pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS base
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

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS runtime
# Take the package updates Debian has published since the base image was built; the build
# stops when the package index cannot be read, instead of going on without them. Then remove
# the Node package managers of the base image (npm, npx, corepack, yarn): the vault runs
# `node dist/...` and installs nothing. Debian's own package tools stay, and with them the
# package database that the image scan reads.
RUN apt-get -o APT::Update::Error-Mode=any update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# Migrations are applied on startup when DATABASE_URL is set.
COPY --from=build /repo/apps/vault-api/drizzle /app/drizzle
EXPOSE 8080
USER node
CMD ["node", "dist/index.js"]
