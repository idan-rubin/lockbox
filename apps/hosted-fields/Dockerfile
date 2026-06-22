# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/hosted-fields/Dockerfile .
# VITE_* values are inlined at BUILD time — pass them as build args per environment.
# Base images are pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:24-slim@sha256:c2d5ade763cacfb03fe9cb8e8af5d1be5041ff331921fa26a9b231ca3a4f780a AS build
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

# Bake the per-environment CSP into nginx.conf from the same build args: connect-src must
# allow the vault origin the fields POST to, and frame-ancestors only the embedding apps.
RUN FRAME_ANCESTORS="$(printf '%s' "$VITE_ALLOWED_ORIGINS" | tr ',' ' ')" && \
    sed -e "s#https://api.lockbox.example#${VITE_VAULT_API_URL}#" \
        -e "s#frame-ancestors https://tovli.ai https://beelz.ai#frame-ancestors ${FRAME_ANCESTORS}#" \
        apps/hosted-fields/nginx.conf > apps/hosted-fields/nginx.runtime.conf

# nginxinc/nginx-unprivileged runs as a non-root user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.27-alpine@sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0 AS runtime
COPY --from=build /repo/apps/hosted-fields/dist /usr/share/nginx/html
COPY --from=build /repo/apps/hosted-fields/nginx.runtime.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
