#!/bin/sh
# Regenerate the gridded-file fixtures in test/data. The reference libraries are
# Python's, so this runs in a throwaway Python container, not in the hydromcp image. From
# containers/geo-transform:
#   sh test/generate/run.sh
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
MSYS_NO_PATHCONV=1 docker run --rm -v "$mount:/t" python:3.12-slim sh -c \
  "pip install -q --no-cache-dir --root-user-action=ignore numpy==2.2.6 netCDF4==1.7.4 zarr==2.18.7 numcodecs==0.15.1 eccodes==2.49.0 pyproj==3.7.1 && mkdir -p /t/data && python /t/generate/grids.py /t/data $*"
