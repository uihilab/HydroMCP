#!/bin/sh
# Record what netCDF-C reads from NOAA's geo_em_CONUS.nc (test/generate/geo_em.py), for the
# classic-format reader's tests. Needs the network; reads a few MB of the 9.6 GB file. From
# containers/geo-transform:
#   sh test/generate/geo_em.sh
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
MSYS_NO_PATHCONV=1 docker run --rm -v "$mount:/t" python:3.12-slim sh -c \
  "pip install -q --no-cache-dir --root-user-action=ignore numpy==2.2.6 netCDF4==1.7.4 && python /t/generate/geo_em.py /t/data"
