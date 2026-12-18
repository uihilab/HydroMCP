#!/bin/sh
# The hydromcp container's start: seed the datasource catalog (idempotent: it truncates
# and reloads from the endpoint definitions, the curated overlay and the sweep baseline),
# then run the geo-transform op service in the foreground. MCP sessions are separate
# processes the client starts with `docker exec`.
#
# HYDRO_SEED_ON_START=0 skips the seed (e.g. a database seeded some other way).
set -e

# The image runs as the user hydro (uid 10001), not root. What an image from before that wrote
# in the blob folder is root's, on a Linux host and on Docker Desktop alike, and hydro can't
# write it. The folder itself was checked before 2026-10-22; a folder inside it was not, and the
# geo service's _geo_out, made by the old image, refused every decode and clip ("EACCES").
blobs="${HYDRO_BLOB_ROOT:-/data/blobs}"
fix="docker compose run --rm -u 0 --entrypoint chown hydromcp -R $(id -u):$(id -g) $blobs"
if ! touch "$blobs/.writable" 2>/dev/null; then
  echo "[hydromcp] the blob folder ($blobs) cannot be written by uid $(id -u). Give it to that user, from the repository:" >&2
  echo "[hydromcp]   $fix" >&2
  exit 1
fi
rm -f "$blobs/.writable"
# Anything in it this user can't write: a folder can't take new files, and a cached file can't be
# replaced. Listed, with the same fix; the service would fail on them one call at a time.
locked=$(find "$blobs" ! -writable -print 2>/dev/null | head -5)
if [ -n "$locked" ]; then
  echo "[hydromcp] parts of the blob folder cannot be written by uid $(id -u), e.g.:" >&2
  echo "$locked" | sed 's/^/[hydromcp]   /' >&2
  echo "[hydromcp] Give them to that user, from the repository:" >&2
  echo "[hydromcp]   $fix" >&2
  exit 1
fi

if [ "${HYDRO_SEED_ON_START:-1}" = "1" ]; then
  echo "[hydromcp] seeding the datasource catalog"
  node packages/mcp-server/scripts/seed-catalog.ts
fi

# Scheduled cleanup (docs/guides/removing-old-sessions.md): gc.ts --apply once a day, the first
# run a day from now, in the background beside the geo service, deleting sessions idle for HYDRO_GC_IDLE_DAYS (default
# 30) with their blobs. A cutoff under one day runs it every hour; 0 or below turns it off.
node packages/mcp-server/scripts/gc-schedule.ts &

exec node containers/geo-transform/src/server.mjs
