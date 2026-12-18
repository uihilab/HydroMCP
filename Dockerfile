# HydroMCP: one image for the MCP server and the geo-transform service.
#
# The container's main process is the geo-transform op service (POST /op on :8808). The MCP
# server is not a long-running service: the MCP client starts one server process per
# connection inside the running container (`docker exec -i hydromcp node
# packages/mcp-server/src/server.ts`), so both share this filesystem and the blob root.
#
# One GDAL. The image is the official GDAL image, pinned to a release, with Node
# copied in: the full build, because its drivers include NetCDF and HDF5, which the small one
# lacks. The geo service runs GDAL's own algorithms through its `gdal` command line, whose
# catalog (`gdal --json-usage`) is where those ops' descriptions come from, and gdal-async is
# compiled against the same libgdal instead of bundling its own. GDAL_IMAGE is set in both
# stages that use it: the one that compiles gdal-async and the one that runs it must be the
# same GDAL.
#
# Node 24 for both: the server runs its TypeScript directly (no build step).

ARG GDAL_IMAGE=ghcr.io/osgeo/gdal:ubuntu-full-3.13.3

# PyTorch for the neural-network functions, chosen by whoever builds
# the image: `cpu` adds the CPU build (0.9 GB), `gpu` the CUDA build (5.3 GB), which also runs
# on a machine with no GPU, and `none` leaves it out, where the functions say so when called.
# Compose passes HYDRO_TORCH from the .env beside docker-compose.yml. The choice names a stage
# below, and only that stage is built.
ARG TORCH=cpu
ARG TORCH_VERSION=2.14.1

# The npm workspace: MCP server, workspace store, vendored HydroLang. Its native packages
# (the chart renderer) ship prebuilt binaries; nothing compiles here.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Manifests before sources, so a source edit doesn't reinstall dependencies.
COPY package.json package-lock.json ./
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/workspace-store/package.json packages/workspace-store/
COPY packages/hydrolang-core/package.json packages/hydrolang-core/
RUN npm ci --omit=dev --no-audit --no-fund

# The geo service's dependencies, built on the GDAL image so gdal-async links its libgdal.
# geo-transform keeps its own lock (it is not a workspace, so the Windows host never builds
# gdal-async); see containers/geo-transform/README.md. The compiler is for gdal-async, and
# does not reach the final image.
FROM ${GDAL_IMAGE} AS geo-deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
WORKDIR /app/containers/geo-transform
COPY containers/geo-transform/package.json containers/geo-transform/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
# Rebuild gdal-async against the image's GDAL. In GDAL 3.13 GetMetadata() returns CSLConstList
# where gdal-async 3.12 expects char**; the list is only read, so a cast is safe. Remove the
# patch when gdal-async releases a version for GDAL 3.13 (the grep fails once nothing matches).
# Its bundled GDAL sources and build objects are not needed once it links the system library;
# linked so, it leaves GDAL and PROJ to find their own data. Its loader still looks for the
# bundled data folders (and points GRIB at its tables there), so those paths link to the
# system GDAL's own data.
RUN sed -i -E 's/(raw->GetMetadata\(domain\.empty\(\) \? (nullptr|NULL) : domain\.c_str\(\)\))/const_cast<char **>(\1)/' \
      node_modules/gdal-async/src/gdal_dataset.cpp node_modules/gdal-async/src/gdal_driver.cpp node_modules/gdal-async/src/gdal_rasterband.cpp \
 && grep -q "const_cast<char \*\*>(raw->GetMetadata" node_modules/gdal-async/src/gdal_rasterband.cpp \
 && npm rebuild gdal-async --build-from-source --shared_gdal \
 && rm -rf node_modules/gdal-async/deps node_modules/gdal-async/build \
 && mkdir -p node_modules/gdal-async/deps/libgdal/gdal/frmts/grib node_modules/gdal-async/deps/libproj/proj \
 && ln -s "$(gdal-config --datadir)" node_modules/gdal-async/deps/libgdal/gdal/data \
 && ln -s "$(gdal-config --datadir)" node_modules/gdal-async/deps/libgdal/gdal/frmts/grib/data \
 && ln -s /usr/local/gdal-internal/share/proj node_modules/gdal-async/deps/libproj/proj/data \
 && node -e "import('gdal-async').then((m) => { if (m.default.bundled) process.exit(1); console.log('gdal-async on GDAL', m.default.version); })"

# Noah-MP, NCAR's land surface model, inside the driver that runs it offline (HRLDAS), compiled
# from source at one commit of each: HRLDAS names Noah-MP's commit as its
# submodule. Serial, optimised, and writing its output in NetCDF's 64-bit offset format, which
# the service's own reader reads (WRFIO_NCD_LARGE_FILE_SUPPORT). HRLDAS_forcing, which decodes
# GRIB with jasper, is not built: the service writes the forcing files itself. The compiler
# does not reach the final image; the binary, its tables and the two licences do.
FROM ${GDAL_IMAGE} AS noahmp
ARG HRLDAS_COMMIT=cd96df470220f7d7133cdbccd5f9c5355cf173e2
RUN apt-get update \
 && apt-get install -y --no-install-recommends gfortran make cpp git ca-certificates libnetcdff-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/NCAR/hrldas.git \
 && git fetch -q --depth 1 origin ${HRLDAS_COMMIT} \
 && git checkout -q FETCH_HEAD \
 && git submodule update -q --init --depth 1
RUN cd hrldas \
 && cp arch/user_build_options.gfortran.serial user_build_options \
 && sed -i -E \
      -e "s|^ F90FLAGS .*| F90FLAGS       =       -O2 -fconvert=big-endian -fno-range-check -fallow-argument-mismatch|" \
      -e "s|^ CPPFLAGS .*| CPPFLAGS       =       -P -traditional -D_GFORTRAN_ -DWRFIO_NCD_LARGE_FILE_SUPPORT|" \
      -e "s|^ NETCDFMOD .*| NETCDFMOD      =      -I$(nf-config --includedir)|" \
      -e "s|^ NETCDFLIB .*| NETCDFLIB      =      -lnetcdff -lnetcdf|" user_build_options \
 && for d in Utility_routines ../noahmp/utility ../noahmp/src ../noahmp/drivers/hrldas ../urban/wrf IO_code run; do make -C $d || exit 1; done \
 && mkdir -p /opt/noahmp/tables \
 && cp run/hrldas.exe /opt/noahmp/hrldas.exe \
 && cp -L run/*.TBL run/snicar_*.nc /opt/noahmp/tables/ \
 && cp ../LICENSE.txt /opt/noahmp/LICENSE.hrldas.txt \
 && cp ../noahmp/LICENSE.txt /opt/noahmp/LICENSE.noahmp.txt \
 && printf 'hrldas %s\nnoahmp %s\n' "$(git rev-parse HEAD)" "$(git -C ../noahmp rev-parse HEAD)" > /opt/noahmp/VERSION

# PyTorch, one stage per value of TORCH. Each leaves /opt/torch with a BUILD file that says
# which it is, so the service can tell a caller what the image holds without loading anything.
# The GDAL image has Python and numpy and no pip; pip stays in these stages. Installed into a
# folder of its own, not the system's packages: a process that needs it puts /opt/torch on
# PYTHONPATH, and GDAL's own Python is left as it is.
FROM ${GDAL_IMAGE} AS torch-none
RUN mkdir -p /opt/torch && echo "none" > /opt/torch/BUILD

FROM ${GDAL_IMAGE} AS torch-pip
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

FROM torch-pip AS torch-cpu
ARG TORCH_VERSION
RUN python3 -m pip install --no-cache-dir --target /opt/torch torch==${TORCH_VERSION} \
      --index-url https://download.pytorch.org/whl/cpu \
 && echo "cpu ${TORCH_VERSION}" > /opt/torch/BUILD

FROM torch-pip AS torch-gpu
ARG TORCH_VERSION
RUN python3 -m pip install --no-cache-dir --target /opt/torch torch==${TORCH_VERSION} \
 && echo "gpu ${TORCH_VERSION}" > /opt/torch/BUILD

FROM torch-${TORCH} AS torch

# NOAA's LSTM for streamflow (NOAA-OWP/lstm, Apache-2.0), at one commit: the
# trained model the repository ships, the class that defines its network, and its licence.
# The model's two YAML files are made one JSON file here, so that nothing reads YAML when it
# runs. It runs on the PyTorch above; in an image built without, the function says so.
FROM ${GDAL_IMAGE} AS noaa-lstm
ARG NOAA_LSTM_COMMIT=9d21f2c2a5c93dae8a33796ed9bf63b790762e3c
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3-yaml \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/NOAA-OWP/lstm.git \
 && git fetch -q --depth 1 origin ${NOAA_LSTM_COMMIT} \
 && git checkout -q FETCH_HEAD
RUN model=$(ls -d trained_neuralhydrology_models/*/ | head -1) \
 && mkdir -p /opt/noaa-lstm \
 && python3 -c "import json, sys, yaml; d = sys.argv[1]; c = yaml.safe_load(open(d + 'config.yml')); s = yaml.safe_load(open(d + 'train_data/train_data_scaler.yml')); \
keep = ['dynamic_inputs', 'static_attributes', 'target_variables', 'hidden_size', 'epochs', 'seq_length', 'forcings', 'number_of_basins', 'train_start_date', 'train_end_date', 'package_version', 'experiment_name']; \
json.dump({'name': d.rstrip('/').split('/')[-1], 'commit': sys.argv[2], 'weights': 'model_epoch%03d.pt' % c['epochs'], **{k: c[k] for k in keep}, \
'center': {**{k: v['data'] for k, v in s['xarray_feature_center']['data_vars'].items()}, **s['attribute_means']}, \
'scale': {**{k: v['data'] for k, v in s['xarray_feature_scale']['data_vars'].items()}, **s['attribute_stds']}}, open('/opt/noaa-lstm/model.json', 'w'), indent=1)" "$model" "$(git rev-parse HEAD)" \
 && cp "$model"model_epoch*.pt /opt/noaa-lstm/ \
 && rm -f /opt/noaa-lstm/optimizer_state_epoch*.pt \
 && cp lstm/nextgen_cuda_lstm.py LICENSE /opt/noaa-lstm/ \
 && cat /opt/noaa-lstm/model.json

FROM ${GDAL_IMAGE} AS app
WORKDIR /app
# The OS certificate store: the server adds it to Node's roots (src/lib/tls-ca.ts). A font for
# chart text: make_chart's PNG renderer (resvg) uses system fonts, so labels would be blank
# without one. NetCDF's Fortran library: the model binary below links it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates fonts-dejavu-core libnetcdff7 \
 && rm -rf /var/lib/apt/lists/*
# Not root: the service and the MCP sessions (docker exec runs as the image's user) run as
# this one. The blob folder is the one place both write; containers/start.sh checks it can.
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin hydro \
 && mkdir -p /data/blobs && chown hydro /data/blobs
COPY --from=noahmp /opt/noahmp /opt/noahmp
COPY --from=torch /opt/torch /opt/torch
COPY --from=noaa-lstm /opt/noaa-lstm /opt/noaa-lstm
# Node from the build stage: the same binary the dependencies were installed with.
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
# node_modules (with the workspace symlinks) from the build stages, then the sources over them.
COPY --from=deps /app /app
COPY --from=geo-deps /app/containers/geo-transform /app/containers/geo-transform
COPY packages ./packages
COPY containers/geo-transform/src ./containers/geo-transform/src
COPY containers/start.sh ./containers/start.sh
COPY containers/certs ./containers/certs

# Inside the container both processes use these; docker-compose.yml sets DATABASE_URL.
# extra-ca.pem holds intermediates some vendors don't send (containers/certs/).
ENV HYDRO_BLOB_ROOT=/data/blobs \
    GEO_CONTAINER_URL=http://localhost:8808 \
    PORT=8808 \
    NODE_EXTRA_CA_CERTS=/app/containers/certs/extra-ca.pem
EXPOSE 8808

USER hydro
CMD ["sh", "containers/start.sh"]

# Geo-transform op tests: the app image plus their test/, never shipped. `npm run test:geo`.
FROM app AS geo-test
COPY containers/geo-transform/test ./containers/geo-transform/test
WORKDIR /app/containers/geo-transform
CMD ["node", "--test", "test/*.test.mjs"]

# The default target (last stage) is the service image itself.
FROM app
