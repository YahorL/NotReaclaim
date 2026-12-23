# syntax=docker/dockerfile:1

###############################################################################
# Stage 1: build — install workspace deps, generate the Prisma client, compile
# every package in dependency order, and build the web SPA.
# glibc (Debian bookworm) base: Prisma query/migration engines and the
# @node-rs/argon2 *-linux-x64-gnu prebuilt binary both load without a toolchain.
###############################################################################
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Copy manifests first so `npm ci` is cached until a package.json changes.
COPY package.json package-lock.json ./
COPY packages/core/package.json       packages/core/package.json
COPY packages/scheduler/package.json  packages/scheduler/package.json
COPY packages/google/package.json     packages/google/package.json
COPY packages/db/package.json         packages/db/package.json
COPY packages/server/package.json     packages/server/package.json
COPY packages/web/package.json        packages/web/package.json
RUN npm ci
# The root package.json overrides Prisma's config-loader deps; if the lockfile ever stops honouring
# that (invalid/missing package), fail the image build here rather than the container start.
RUN npm ls --all > /dev/null

# Copy the rest of the source.
COPY . .

# Generate the Prisma client (both the db tsc build and runtime migrate need it).
RUN CHECKPOINT_DISABLE=1 npm run prisma:generate -w @notreclaim/db

# Build identity, baked into the SPA bundle so the deployed app can show which
# commit it runs (Vite inlines VITE_* into import.meta.env at build time).
ARG GIT_SHA=dev
ARG BUILD_DATE=unknown

# Compile in dependency order, then build the SPA (outputs packages/web/dist).
RUN npm run build -w @notreclaim/scheduler \
 && npm run build -w @notreclaim/db \
 && npm run build -w @notreclaim/core \
 && npm run build -w @notreclaim/google \
 && npm run build -w @notreclaim/server \
 && VITE_APP_VERSION="$GIT_SHA" VITE_BUILD_DATE="$BUILD_DATE" npm run build -w @notreclaim/web

###############################################################################
# Stage 2: prod-deps — only what the server needs at run time (no vitest, vite or
# web packages), from the same lockfile. Installing server brings its workspace
# packages (scheduler, db, core, google) and their dependencies.
###############################################################################
FROM node:22-bookworm-slim AS prod-deps
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json       packages/core/package.json
COPY packages/scheduler/package.json  packages/scheduler/package.json
COPY packages/google/package.json     packages/google/package.json
COPY packages/db/package.json         packages/db/package.json
COPY packages/server/package.json     packages/server/package.json
COPY packages/web/package.json        packages/web/package.json
# The Prisma CLI is a devDependency of db, but also an optional peer of @prisma/client: npm marks it
# devOptional and --omit=dev keeps it. The check below fails the build if that ever changes.
RUN npm ci --omit=dev -w @notreclaim/server -w @notreclaim/db
RUN npm ls --all --omit=dev -w @notreclaim/server -w @notreclaim/db > /dev/null
# The entrypoint runs /app/node_modules/.bin/prisma (the server stage copies this node_modules):
# require it here, at the client's locked version, rather than fail at container start.
RUN { test -x node_modules/.bin/prisma || { echo "Dockerfile: /app/node_modules/.bin/prisma is missing" >&2; exit 1; }; } \
 && node -e 'const v=(p)=>{try{return require(p+"/package.json").version}catch{return "missing"}};const cli=v("prisma"),client=v("@prisma/client");if(cli==="missing"||cli!==client){console.error("Dockerfile: prisma CLI at /app is "+cli+", @prisma/client at /app is "+client+"; they must be the same locked version");process.exit(1)}'

###############################################################################
# Stage 3: server — Node runtime for the Fastify API. Retains the Prisma CLI so
# the entrypoint can run `prisma migrate deploy`.
###############################################################################
FROM node:22-bookworm-slim AS server
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
# The API binds to loopback unless HOST is set; in the container it must listen on all its
# interfaces so Caddy can reach server:3000 over the compose network (3000 is never published).
ENV HOST=0.0.0.0
# The entrypoint's `prisma migrate deploy` (Prisma 6) otherwise calls checkpoint.prisma.io at
# every start and, on a restart, prints an "Update available" box to stderr.
ENV CHECKPOINT_DISABLE=1
COPY --from=prod-deps /app ./
# The generated Prisma client, with its query engine.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/packages/scheduler/dist ./packages/scheduler/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/google/dist ./packages/google/dist
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY packages/db/prisma ./packages/db/prisma
COPY packages/server/scripts ./packages/server/scripts
COPY docker/server-entrypoint.sh /usr/local/bin/server-entrypoint.sh
RUN chmod +x /usr/local/bin/server-entrypoint.sh
# A deploy has no health gate: prove here that this pruned image can start.
COPY docker/image-check.mjs ./image-check.mjs
RUN node image-check.mjs
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/server-entrypoint.sh"]

###############################################################################
# Stage 4: web — Caddy serving the built SPA + reverse-proxying the API.
###############################################################################
FROM caddy:2.8-alpine AS web
COPY --from=build /app/packages/web/dist /srv
COPY docker/Caddyfile /etc/caddy/Caddyfile
EXPOSE 8080
