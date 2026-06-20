# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/hosted-fields/Dockerfile .
# VITE_* values are inlined at BUILD time — pass them as build args per environment.
FROM node:24-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /repo

ARG VITE_VAULT_API_URL=http://localhost:8080
ARG VITE_ALLOWED_ORIGINS=http://localhost:3000
ENV VITE_VAULT_API_URL=$VITE_VAULT_API_URL
ENV VITE_ALLOWED_ORIGINS=$VITE_ALLOWED_ORIGINS

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/hosted-fields build

FROM nginx:1.27-alpine AS runtime
COPY --from=build /repo/apps/hosted-fields/dist /usr/share/nginx/html
COPY apps/hosted-fields/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
