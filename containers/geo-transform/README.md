[HydroMCP](../../README.md) › Geo service

# geo-transform service

A Node service that runs HydroMCP's raster, vector and table ops and GDAL's own algorithms,
and reads gridded files (GRIB, NetCDF and Zarr, all with GDAL).
The model never sees it. The MCP server's `run_geo_op` tool and its gridded retrievers call
it, and payloads pass through a shared blob folder, not over HTTP.

It is not an npm workspace package, so `npm install` on a Windows host never builds
`gdal-async`. In the image, `gdal-async` is compiled against the GDAL image's own `libgdal`, so
the service and GDAL's command line run one GDAL (see the root `Dockerfile`).

## Interface

```
GET  /health                       -> { status, gdal, ops[], limits }
GET  /ops                          -> { ops: OpDescriptor[] }   (?all=1 includes internal ops)
POST /op { op, params, inputRefs } -> { descriptor, summary, outputRef?, encoding? }
                                   -> { error: { message, op } }   (400)
```

`inputRefs` and `outputRef` are paths under the blob folder (`HYDRO_BLOB_ROOT`, `/data/blobs`
in the container). Op ids are `<namespace>.<op>`, for example `raster.reproject`, and
`gdal.<group>.<name>` for GDAL's own algorithms. A two-input op reads its second input from
`inputRefs.other`. `limits` is the largest raster each kind of op accepts with the memory this
machine gives the service.

Our ops' descriptors live in [`src/ops/meta.mjs`](src/ops/meta.mjs); GDAL's are built from its
catalog. An op of either kind is added with one file in [`src/ops/added/`](src/ops/added/) and taken out
with one line in [`src/ops/removed.mjs`](src/ops/removed.mjs), as described in the development guide's
[Geo ops](../../docs/guides/development/geo-ops.md) page. `GET /ops` is the live list.

## Source layout

```
src/server.mjs           the HTTP service: takes calls and hands the ops to workers
src/pool.mjs             the op workers: a few processes, one op each at a time; an op past its time
                         or without its caller is ended
src/op-worker.mjs        one worker
src/run-op.mjs           one op run: inputs read, the op called, its output checked and written
src/blobs.mjs            reading inputs and writing outputs under the blob folder
src/checks.mjs           whose fault an error is, and the notes on an output (no CRS, all no-data)
src/ops/index.mjs        op registry and renamed-id aliases
src/ops/added/           one file for each op added: of our own, one of GDAL's algorithms, or the
                         work of a remote analysis function; _template*.mjs to copy
src/ops/added.mjs        loads them, for the modules below to add after their own entries
src/ops/removed.mjs      the ops taken out, one line each
src/ops/meta.mjs         op descriptors, the groups and keywords the ops are found by, the delisted ops
src/ops/gdal-relay.mjs   our summary of each of GDAL's offered algorithms and the keywords we add to
                         them, put on where the ops are listed; GDAL's own line kept beside it,
                         src/gdal/ untouched
src/ops/memory.mjs       the cells each op takes with the memory the service has, and the refusal
src/ops/raster.mjs       GDAL ops: info, reproject, clipToPolygon, zonalStats
src/ops/rasterio.mjs     GeoTIFF decode and encode, no-data
src/ops/crs.mjs          CRS parsing and transforms, the CRS a GeoJSON carries
src/ops/compare.mjs      the comparison behind table.filter and vector.attribute-filter
src/ops/geoprocessor.mjs hydrology and terrain ops, ported from HydroLang
src/ops/gridded.mjs      the gridded-file ops and their checks: info, extractPoint, extractGrid, aggregateGrid, trim
src/ops/grib.mjs         GRIB editions 1 and 2 through GDAL
src/ops/curvgrid.mjs     a curvilinear grid, placed by 2-D latitude and longitude arrays: the cell nearest
                         a point, and a lon/lat box filled from the nearest centres
src/ops/gdalgrid.mjs     a grid, a point and a window read from a GDAL dataset; the NetCDF and Zarr
                         reader
src/ops/picture.mjs      raster.render and the grid previews: the colour ramps, and the PNG written by GDAL
src/ops/remote.mjs       remote store reads
src/ops/vector.mjs       turf ops
src/ops/table.mjs        arquero ops
src/ops/layers.mjs       table.to-vector and vector.to-table
src/remote/              remote dataset and HTTP range access; netcdf3.mjs reads NetCDF's 64-bit
                         offset format in place, over HTTP or from disk
src/model/               the model the image holds as a compiled binary: noahmp.mjs runs Noah-MP in
                         HRLDAS on one column (the internal op model.noahmp), cdf2.mjs writes the
                         NetCDF files it reads. And a network trained on series and
                         run: nn.mjs (the internal ops model.nnTrain and model.nnPredict) runs
                         nn.py, which is PyTorch's work, where the image was built with PyTorch
                         (the Dockerfile's TORCH). And NOAA's trained
                         LSTM for streamflow: noaa-lstm.mjs (the internal op model.noaaLstm) runs
                         noaa_lstm.py on the model the image holds in /opt/noaa-lstm
src/gdal/                GDAL's own algorithms: catalog.mjs reads `gdal --json-usage`, catalog.json is
                         that catalog (generated by scripts/gdal-catalog.mjs), listing.mjs which are offered,
                         describe.mjs each one's descriptor from the catalog, overlay.mjs the hydrology
                         group, keywords, example and pitfalls added to it, ops.mjs runs each offered one
                         as the op gdal.<group>.<name>
```

## Remote stores

The `remoteZarr*` ops take a store URL instead of an input blob and fetch only the chunks a
selection touches: a store's facts, a point's series, a window as a raster, the mean over a
polygon or a box at each step, and a table of features. They are internal: the server's gridded retrievers call them through
`packages/mcp-server/src/gridded/remote-zarr.ts`. Five store formats, each presented to
`zarrita` as a Zarr v2 store:

| Format | What | Used by |
|---|---|---|
| `zarr` | Consolidated Zarr v2 over HTTP, with zstd, blosc or lz4 chunks | AORC, NWM v3.0, v2.1, v2.0 |
| `kerchunk` | Kerchunk references (parquet or JSON). Chunks are byte ranges into HDF5 files | NLDAS-3 hourly and daily |
| `hdf5-series` | One HDF5 or NetCDF4 file per timestep, the URL templated by date, read by GDAL over `/vsicurl` | NLDAS-3 monthly, NWM v2.1 and v1.2 NetCDF |
| `hdf5` | One HDF5 or NetCDF4 file, its named fields read by GDAL's HDF5 driver over `/vsicurl`; a WRF file placed by its global attributes | The NWM's setup file, `wrfinput_CONUS.nc` |
| `netcdf3` | One file in NetCDF's 64-bit offset format, read by byte ranges with our own reader (`src/remote/netcdf3.mjs`). The format has no chunks: whole rows are fetched, about 1 MB at a time. A WRF geogrid is placed by its global attributes | NWM's static fields (`geo_em_CONUS.nc`) |

Limits are checked before any chunk is fetched:

| Env var | Default | Limits |
|---|---|---|
| `HYDRO_REMOTE_MAX_CHUNKS` | 256 | Chunks per request. `params.maxChunks` can lower it |
| `HYDRO_REMOTE_MAX_DECODED_MB` | 4096 | Decoded bytes per request |
| `HYDRO_REMOTE_CACHE_MAX_MB` | 4096 | Chunk cache under `_gridded_cache/remote/`. Oldest evicted |
| `HYDRO_REMOTE_HOSTS` | `*.amazonaws.com,www.nco.ncep.noaa.gov` | Allowed hosts, https only: Amazon's buckets, and NOAA's code tree, which holds the National Water Model's geogrid |

Further caps (`HYDRO_REMOTE_MAX_CELLS`, `_BANDS`, `_POINTS`, `_POINT_VALUES`, `_FEATURES`,
`_ROWS`) and tuning (`HYDRO_REMOTE_TIMEOUT_MS`, `HYDRO_REMOTE_CONCURRENCY`,
`HYDRO_REMOTE_PARALLEL`, `HYDRO_REMOTE_CACHE_DIR`) are read in `src/ops/remote.mjs` and
`src/remote/`.

The caps on decoded grids (`HYDRO_GRID_MAX_CELLS` and others) are listed in the root
[`.env.example`](../../.env.example).

## Build and run

The service is the main process of the `hydromcp` image, built from the repo-root
[`Dockerfile`](../../Dockerfile). From the repo root:

```bash
docker compose up -d --build
curl -s localhost:8808/health
```

If the service is down, the MCP server's geo tools fail with "geo runtime unavailable" and
store nothing.

## Test

From the repo root:

```bash
npm run test:geo
```

This builds the Dockerfile's `geo-test` stage (the service image plus `test/`) and runs it.

| Covered | By |
|---|---|
| Raster, vector and table ops on synthetic inputs, called with their data. Known answers for no-data, cell size on lon/lat rasters, zonal statistics and CRS | `test/raster.test.mjs`, `test/vector-table.test.mjs` |
| The gridded-file ops on the storm in NetCDF4, NetCDF3, Zarr and GRIB2, and on a Lambert conformal GRIB2, against the values they were built from; a file with no grid and a grid with no row and column coordinates, refused | `test/gridded.test.mjs` |
| The fixtures in `test/data` hold those values, read with GDAL | `test/grid-fixtures.test.mjs` |
| The NetCDF and Zarr files GDAL reads: variables on two time axes, a Lambert conformal grid against ecCodes' and proj4js's cell places, a packed variable, a grid stored 0 to 360 | `test/gridded-gdal.test.mjs` |
| Curvilinear grids, placed by 2-D latitude and longitude arrays: the cell lookup against trying every cell, and the gridded ops on a turned grid in NetCDF and Zarr and on a WRF-like file | `test/curvilinear.test.mjs` |
| The op workers: a long op beside a quick one, the time limit, a caller gone, a process dead | `test/pool.test.mjs` |
| The ops added as files in `src/ops/added/`: each one's group, keywords and cases, and the two templates | `test/added-ops.test.mjs` |
| GDAL's own algorithms as ops: every offered one described and registered, runs of each shape, no path in what they say | `test/gdal-ops.test.mjs` |
| The committed GDAL catalog is what the image's GDAL describes, and every algorithm has a listing decision | `test/gdal-catalog.test.mjs` |
| A table made a layer and a layer made a table | `test/layers.test.mjs` |
| The land surface model on NCAR's Bondville case, against what NCAR's own build wrote for it; the NetCDF files written for the model, read back by our reader and by GDAL; the three ways a run ends badly; every refusal | `test/noahmp.test.mjs` |
| A network trained on series and run: a model with weights set by hand against an LSTM written out from its equations; a relation learned, a seed repeated, a stored model scoring as its run said; a run too long refused and one cut short kept; each bad ending; an image without PyTorch. The tests that need PyTorch are skipped where the image has none | `test/nn.test.mjs` |
| NOAA's LSTM on the sample forcing its repository ships, against what NOAA's own code gave for it hour by hour, and the 24 values NOAA's own test expects; the cold start; the refusals; an image without the model | `test/noaa-lstm.test.mjs` |
| Jobs: an op run past the call that started it, asked after and stopped | `test/jobs.test.mjs` |
| `map.layer`: a raster or vector made ready for a web map, against known corners, values and places | `test/map.test.mjs` |
| Pictures of a grid, against the colours a ramp gives at known places, and telling the gridded formats apart | `test/picture.test.mjs` |
| Whose fault an error is, the notes on an output, the size limit | `test/checks.test.mjs` |
| The HTTP contract: `/health`, `/ops`, `POST /op`, error codes, paths that escape the blob folder | `test/server.test.mjs` |
| Remote stores served locally with Range support | `test/remote.test.mjs` |
| The real vendor stores (AORC, NWM, NLDAS-3). Needs the network | `test/remote-live.test.mjs` |
| The reader of NetCDF's 64-bit offset format, by HTTP ranges, and the same files as a store behind the info, point and window ops: the header of NOAA's 9.6 GB `geo_em_CONUS.nc` against netCDF-C's listing, its grid against the corners the file gives, values on two small files netCDF-C wrote, and, with the network (`HYDRO_LIVE=1`), windows and points of the real file against netCDF-C's | `test/netcdf3.test.mjs` |

`sh test/generate/run.sh` regenerates the gridded-file fixtures; it needs Docker and the
network, and writes them with Python's reference libraries (netCDF4, zarr, ecCodes, pyproj).
With file names after it (`sh test/generate/run.sh lcc.nc lcc.zarr.zip`) it writes only those.
`sh test/generate/geo_em.sh` records what netCDF-C reads from NOAA's `geo_em_CONUS.nc` in
place (its first 32 KB, and a JSON of its listing and of the values in a window); its path
carries the model's version, so a new release needs the URL changed and a new run.
`sh test/generate/noahmp.sh` records what NCAR's own build of HRLDAS/Noah-MP reads and writes
for its Bondville case: it compiles the commit the Dockerfile pins (`HRLDAS_COMMIT`) with
NCAR's flags in a throwaway container, so a new pin needs a new run.
`sh test/generate/noaa-lstm.sh` records what NOAA's own code gives for its LSTM on the sample
forcing its repository ships: it runs the commit the Dockerfile pins (`NOAA_LSTM_COMMIT`) with
the packages NOAA's code asks for, in a throwaway container, so a new pin needs a new run.

## Live tests

Run the live remote tests with:

```bash
docker run --rm -e HYDRO_LIVE=1 hydromcp:geo-test node --test test/remote-live.test.mjs
```

## Updating dependencies

`package-lock.json` pins every dependency and the image installs with `npm ci`. To change a
version, edit `package.json`, then regenerate the lock in the same Linux base image the build
uses, not with the host's npm. From this folder in PowerShell:

```powershell
docker run --rm -v "${PWD}:/w" -w /w node:24-bookworm-slim sh -c `
  "apt-get update -qq && apt-get install -y -qq git >/dev/null && npm install --package-lock-only --omit=dev --no-audit --no-fund"
```

Then run `npm run test:geo` from the repo root and commit both files.

## See also

- [Geo ops](../../docs/guides/development/geo-ops.md) in the development guide, for adding and removing an op
- [The MCP server](../../packages/mcp-server/README.md), which calls this service
- [Configuration](../../docs/guides/configuration.md), for the memory limit and PyTorch
