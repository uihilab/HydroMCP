#!/bin/sh
# Record what NOAA's own code gives for its LSTM (NOAA-OWP/lstm), for the tests of
# model.noaaLstm (test/noaa-lstm.test.mjs). The repository is taken at the commit the image
# pins (Dockerfile, NOAA_LSTM_COMMIT) and run with the packages it asks for, apart from the
# image: its BMI class, stepped an hour at a time on the sample forcing it ships, as its own
# integration test does. test/generate/noaa_lstm.py writes what went in and what came out to
# test/data/noaa-lstm-reference.json, which is committed. Needs the network. From
# containers/geo-transform:
#   sh test/generate/noaa-lstm.sh
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
commit=$(sed -n 's/^ARG NOAA_LSTM_COMMIT=//p' "$here/../../../Dockerfile")
MSYS_NO_PATHCONV=1 docker run --rm -e NOAA_LSTM_COMMIT="$commit" -v "$mount:/t" python:3.11-slim sh -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null
  apt-get install -y -qq --no-install-recommends git ca-certificates >/dev/null
  pip install -q --no-cache-dir --root-user-action=ignore torch --index-url https://download.pytorch.org/whl/cpu
  pip install -q --no-cache-dir --root-user-action=ignore "numpy~=1.0" pandas pyyaml bmipy netCDF4
  mkdir /src && cd /src && git init -q . && git remote add origin https://github.com/NOAA-OWP/lstm.git
  git fetch -q --depth 1 origin $NOAA_LSTM_COMMIT && git checkout -q FETCH_HEAD
  python -I /t/generate/noaa_lstm.py /src /t/data $NOAA_LSTM_COMMIT
'
