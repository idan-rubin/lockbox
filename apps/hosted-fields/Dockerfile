# syntax=docker/dockerfile:1
# Build context is the repo root: docker build -f apps/hosted-fields/Dockerfile .
# Set VITE_VAULT_API_URL and VITE_ALLOWED_ORIGINS at startup or pass both as build args.
# Base images are pinned by digest (resolved via `docker buildx imagetools inspect`);
# Dependabot (docker ecosystem) keeps the tag+digest current.
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
WORKDIR /repo
COPY package.json ./
RUN npm install --global --ignore-scripts "$(node -p "require('./package.json').packageManager")"

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @lockbox/types build && pnpm --filter @lockbox/hosted-fields build

# nginxinc/nginx-unprivileged runs as a non-root user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runtime
# Take the package updates Alpine has published since the base image was built. That needs
# root for this one step; the image goes back to the base's user right after.
USER root
RUN apk upgrade --no-cache
USER 101
COPY --from=build /repo/apps/hosted-fields/dist/assets /usr/share/nginx/html/assets
COPY --from=build /repo/apps/hosted-fields/dist/index.html /etc/lockbox/index.html
COPY apps/hosted-fields/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/hosted-fields/nginx-headers.conf apps/hosted-fields/nginx-headers.sh apps/hosted-fields/start.sh /etc/lockbox/

# Compose and deploy.sh can still supply validated defaults. Keep these in the
# runtime stage so the same hashed assets work with any pair of origins.
ARG VITE_VAULT_API_URL
ARG VITE_ALLOWED_ORIGINS
ENV VITE_VAULT_API_URL=$VITE_VAULT_API_URL \
    VITE_ALLOWED_ORIGINS=$VITE_ALLOWED_ORIGINS
RUN if [ -n "$VITE_VAULT_API_URL$VITE_ALLOWED_ORIGINS" ]; then \
      sh /etc/lockbox/nginx-headers.sh /etc/lockbox/nginx-headers.conf >/dev/null; \
    fi
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/etc/lockbox/start.sh", "/tmp/lockbox"]
CMD ["nginx", "-g", "daemon off;"]
