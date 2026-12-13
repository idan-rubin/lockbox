# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/hosted-fields/Dockerfile .
# VITE_* values are inlined at BUILD time — pass them as build args per environment.
# Base images are pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
WORKDIR /repo
COPY package.json ./
RUN npm install --global --ignore-scripts "$(node -p "require('./package.json').packageManager")"

ARG VITE_VAULT_API_URL=http://localhost:8080
ARG VITE_ALLOWED_ORIGINS=http://localhost:3000
ENV VITE_VAULT_API_URL=$VITE_VAULT_API_URL
ENV VITE_ALLOWED_ORIGINS=$VITE_ALLOWED_ORIGINS

COPY . .

# The same two build args go into the Content-Security-Policy nginx sends: connect-src takes
# the vault origin the fields POST to, frame-ancestors the embedding apps. The script stops
# the build, before anything else is built, on a value that is not a plain origin.
RUN sh apps/hosted-fields/nginx-headers.sh apps/hosted-fields/nginx-headers.conf \
      > apps/hosted-fields/nginx-headers.runtime.conf

RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/hosted-fields build

# nginxinc/nginx-unprivileged runs as a non-root user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runtime
# Take the package updates Alpine has published since the base image was built. That needs
# root for this one step; the image goes back to the base's user right after.
USER root
RUN apk upgrade --no-cache
USER 101
COPY --from=build /repo/apps/hosted-fields/dist /usr/share/nginx/html
COPY --from=build /repo/apps/hosted-fields/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/hosted-fields/nginx-headers.runtime.conf /etc/nginx/lockbox-headers.conf
EXPOSE 8080
