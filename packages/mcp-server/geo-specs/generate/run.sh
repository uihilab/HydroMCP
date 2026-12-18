#!/bin/sh
# Regenerate the geo spec suite's DEM fixtures in the hydromcp image, which has
# GDAL. From packages/mcp-server, after `docker compose build`:
#   sh geo-specs/generate/run.sh
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
# The script imports gdal-async, which lives in the geo service's node_modules.
MSYS_NO_PATHCONV=1 docker run --rm -v "$mount:/specs" -w /app/containers/geo-transform hydromcp:dev \
  sh -c "cp /specs/generate/dems.mjs ./dems.mjs && node dems.mjs /specs/data"
