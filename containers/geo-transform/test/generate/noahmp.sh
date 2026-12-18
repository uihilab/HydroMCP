#!/bin/sh
# Record what NCAR's own build of HRLDAS/Noah-MP gives for its own single-point case
# (Bondville, Illinois, 1998), for the tests of model.noahmp (test/noahmp.test.mjs). The model
# is compiled here from the same commit the image pins (Dockerfile, HRLDAS_COMMIT), with the
# flags NCAR ships for gfortran and on another distribution's compiler, and the forcing and
# setup files are written by NCAR's create_point_data. test/generate/noahmp.py then puts what
# the model read and what it wrote into test/data/noahmp-bondville.json, which is committed.
# Needs the network. From containers/geo-transform:
#   sh test/generate/noahmp.sh
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
commit=$(sed -n 's/^ARG HRLDAS_COMMIT=//p' "$here/../../../Dockerfile")
MSYS_NO_PATHCONV=1 docker run --rm -e HRLDAS_COMMIT="$commit" -v "$mount:/t" python:3.12-slim sh -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null
  apt-get install -y -qq --no-install-recommends gfortran make cpp git ca-certificates libnetcdff-dev >/dev/null
  pip install -q --no-cache-dir --root-user-action=ignore numpy==2.2.6 netCDF4==1.7.4
  mkdir /src && cd /src && git init -q . && git remote add origin https://github.com/NCAR/hrldas.git
  git fetch -q --depth 1 origin $HRLDAS_COMMIT && git checkout -q FETCH_HEAD && git submodule update -q --init --depth 1
  cd hrldas
  cp arch/user_build_options.gfortran.serial user_build_options
  sed -i "s|^ NETCDFMOD .*| NETCDFMOD      =      -I$(nf-config --includedir)|; s|^ NETCDFLIB .*| NETCDFLIB      =      -lnetcdff -lnetcdf|" user_build_options
  for d in Utility_routines ../noahmp/utility ../noahmp/src ../noahmp/drivers/hrldas ../urban/wrf IO_code run; do make -C $d >/tmp/make.log 2>&1 || { tail -40 /tmp/make.log; exit 1; }; done
  (cd HRLDAS_forcing/run/examples/single_point && make >/tmp/make.log 2>&1 && ./create_point_data.exe >/dev/null)
  python -I /t/generate/noahmp.py /src /t/data "$(gfortran -dumpfullversion) on $(. /etc/os-release && echo $PRETTY_NAME)"
'
