#!/bin/sh
set -e

echo "[entrypoint] Applying database migrations..."
# Not `npx prisma`: if the image's own CLI were missing, npx would fetch some other Prisma.
node_modules/.bin/prisma migrate deploy --schema packages/db/prisma/schema.prisma

echo "[entrypoint] Starting NotReclaim API on ${HOST:-127.0.0.1}:${PORT:-3000}..."
exec node packages/server/dist/server.js
