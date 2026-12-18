// The remote ops against the real vendor stores the host's gridded retrievers use.
// Network-bound, so skipped unless HYDRO_LIVE=1:
//   docker run --rm -e HYDRO_LIVE=1 hydromcp:geo-test node --test test/remote-live.test.mjs
// Expected values were read independently (zarrita/hyparquet/GDAL scripts, 2026-09-25).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOp } from "../src/ops/index.mjs";
import { grid } from "./fixtures.mjs";

const live = process.env.HYDRO_LIVE === "1";
const run = (id, params) => getOp(id)({ params, inputs: {} });
if (live) process.env.HYDRO_REMOTE_CACHE_DIR ??= await mkdtemp(join(tmpdir(), "remote-live-"));

const AORC = "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/2020.zarr";
const NWM30 = "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr/chrtout.zarr";
const NLDAS_H = "https://nasa-waterinsight.s3.amazonaws.com/virtual/nldas3_hourly.parq";

test("AORC: hourly precipitation at a point (Zarr v2, zstd)", { skip: !live }, async () => {
  const { summary } = await run("raster.remoteZarrPoint", { url: AORC, variable: "APCP_surface", lat: 40.7128, lon: -74.006, start: "2020-01-01T00:00:00Z", end: "2020-01-01T05:00:00Z" });
  assert.deepEqual(summary.points[0].values.APCP_surface, [0, 0, 0.6, 0.3, 0, 0]);
  assert.equal(summary.variables[0].units, "kg/m^2");
  assert.equal(summary.chunks, 1);
});

test("AORC: a window is a north-up GeoTIFF at 1/120 degree", { skip: !live }, async () => {
  const res = await run("raster.remoteZarrWindow", { url: AORC, variable: "TMP_2maboveground", bbox: [-75, 40, -74.5, 40.5], time: "2020-01-01T00:00:00Z" });
  const g = await grid(res.bytes);
  assert.ok(Math.abs(g.geoTransform[1] - 1 / 120) < 1e-6);
  assert.ok(res.summary.stats.min > 250 && res.summary.stats.max < 300, JSON.stringify(res.summary.stats));
});

test("NWM v3.0 chrtout: a reach by COMID and nearest to lat/lon", { skip: !live }, async () => {
  const { summary } = await run("raster.remoteZarrPoint", { url: NWM30, variable: "streamflow", featureId: 4512772, start: "2020-06-01T00:00:00Z", end: "2020-06-01T02:00:00Z" });
  assert.deepEqual(summary.points[0].values.streamflow, [302.69, 302.28, 301.82]);
  const nearest = await run("raster.remoteZarrPoint", { url: NWM30, variable: "streamflow", lat: 38.9482, lon: -77.1297, time: "2020-06-01T00:00:00Z" });
  assert.equal(nearest.summary.points[0].featureId, 4512772);
});

test("NLDAS-3 hourly via kerchunk parquet references (shuffle + zlib HDF5 chunks)", { skip: !live }, async () => {
  const { summary } = await run("raster.remoteZarrPoint", { url: NLDAS_H, format: "kerchunk", variable: "Tair", lat: 40.7128, lon: -74.006, start: "2015-01-31T12:00:00Z", end: "2015-01-31T14:00:00Z" });
  assert.deepEqual(summary.points[0].values.Tair, [261.1055, 261.3428, 262.1415]);
});

test("NLDAS-3 monthly via GDAL HDF5 over /vsicurl", { skip: !live }, async () => {
  const { summary } = await run("raster.remoteZarrPoint", {
    url: "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/monthly/{YYYY}/NLDAS_FOR0010_M.A{YYYY}{MM}.030.beta.nc",
    format: "hdf5-series",
    series: { start: "2001-01-01", end: "2023-12-01", step: "P1M", probe: "2015-01-01", variables: ["Tair"], coords: { lat: "lat", lon: "lon" } },
    variable: "Tair", lat: 40.7128, lon: -74.006, time: "2015-01-01",
  });
  assert.deepEqual(summary.points[0].values.Tair, [270.0999]);
});
