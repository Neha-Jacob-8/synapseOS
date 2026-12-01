# syntax=docker/dockerfile:1
#
# SynapseOS API — production image (Phase 10).
#
# Built from the REPOSITORY ROOT (it is a pnpm workspace):
#   docker build -f apps/api/Dockerfile -t synapseos-api .
#
# Release order, enforced by the pipeline rather than by the container:
#   1. docker run --rm <env> synapseos-api npx prisma migrate deploy
#   2. start / roll the API containers
# Migrations never run on container start: with several replicas, every one
# would race to migrate, and a failed migration would crash-loop the fleet
# instead of stopping one release job.

FROM node:20.19.5-bookworm-slim AS build
# OpenSSL is how Prisma picks its query engine. Without it here, `prisma
# generate` guesses OpenSSL 1.1 while the runtime image has 3.0, and the API
# dies at boot unable to find an engine.
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo

# Manifests first, so the dependency layer is cached until they change.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --filter "@synapseos/api..."

COPY packages/ packages/
COPY apps/api/ apps/api/
RUN pnpm --filter "./packages/**" build \
 && pnpm --filter @synapseos/api exec prisma generate \
 && pnpm --filter @synapseos/api build \
 && CI=true pnpm install --prod --frozen-lockfile --offline --filter "@synapseos/api..."
# ^ Prune to production dependencies in place. Not `pnpm deploy`: that
# reinstalls from scratch, re-running native install scripts (a build toolchain
# the slim image does not have) and discarding the generated Prisma client.

FROM node:20.19.5-bookworm-slim AS runtime
# ffmpeg normalises meeting audio; tini reaps it and forwards SIGTERM so
# in-flight jobs drain on shutdown.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    FFMPEG_PATH=/usr/bin/ffmpeg
# Same path as the build stage: pnpm's node_modules are relative symlinks.
COPY --from=build --chown=node:node /repo/node_modules /repo/node_modules
COPY --from=build --chown=node:node /repo/package.json /repo/
COPY --from=build --chown=node:node /repo/packages/contracts/package.json /repo/packages/contracts/
COPY --from=build --chown=node:node /repo/packages/contracts/dist /repo/packages/contracts/dist
COPY --from=build --chown=node:node /repo/packages/contracts/node_modules /repo/packages/contracts/node_modules
COPY --from=build --chown=node:node /repo/apps/api/package.json /repo/apps/api/
COPY --from=build --chown=node:node /repo/apps/api/node_modules /repo/apps/api/node_modules
COPY --from=build --chown=node:node /repo/apps/api/dist /repo/apps/api/dist
COPY --from=build --chown=node:node /repo/apps/api/prisma /repo/apps/api/prisma
WORKDIR /repo/apps/api
USER node

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
