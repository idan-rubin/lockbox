# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/hosted-fields/Dockerfile .
# VITE_* values are inlined at BUILD time — pass them as build args per environment.
# Base images are pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /repo
COPY package.json ./
RUN npm install --global --ignore-scripts "$(node -p "require('./package.json').packageManager")"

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
        -e "s#frame-ancestors https://app.example#frame-ancestors ${FRAME_ANCESTORS}#" \
        apps/hosted-fields/nginx.conf > apps/hosted-fields/nginx.runtime.conf

# nginxinc/nginx-unprivileged runs as a non-root user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runtime
COPY --from=build /repo/apps/hosted-fields/dist /usr/share/nginx/html
COPY --from=build /repo/apps/hosted-fields/nginx.runtime.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
