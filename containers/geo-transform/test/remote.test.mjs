// The remote cloud-native ops (src/ops/remote.mjs) against small stores served locally
// with Range support (remote-fixtures.mjs): Zarr v2 over HTTP, a kerchunk JSON reference
// set with HDF5-style shuffle+zlib chunks, and a series of NetCDF4 files read by GDAL
// over /vsicurl. The kerchunk *parquet* layout and the real vendor stores are covered by
// remote-live.test.mjs (HYDRO_LIVE=1).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixtures, serve, GRID, REACH, MONTHLY, WRF } from "./remote-fixtures.mjs";
import proj4 from "proj4";
import { parseTimeUnits, timeIndex } from "../src/remote/dataset.mjs";
import { getOp } from "../src/ops/index.mjs";
import { grid } from "./fixtures.mjs";
import { gdal, tmp } from "../src/ops/rasterio.mjs";
import { writeFile } from "node:fs/promises";

let srv;
let cacheDir;
const run = (id, params) => getOp(id)({ params, inputs: {} });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "remote-cache-"));
  process.env.HYDRO_REMOTE_CACHE_DIR = cacheDir;
  process.env.HYDRO_REMOTE_HOSTS = "127.0.0.1";
  srv = await serve(await buildFixtures());
});

after(async () => {
  await srv?.close();
  await srv?.cleanup();
  await rm(cacheDir, { recursive: true, force: true });
});

const gridStore = () => ({ url: `${srv.url}/grid.zarr`, format: "zarr" });
const reachStore = () => ({ url: `${srv.url}/reach.zarr`, format: "zarr" });
const monthly = () => ({
  url: `${srv.url}/monthly/T_{YYYY}{MM}.nc`,
  format: "hdf5-series",
  series: { start: "2020-01-01", end: "2020-03-01", step: "P1M", variables: ["Tair"], coords: { lat: "lat", lon: "lon" } },
});

test("CF time units parse to an epoch and a scale", () => {
  assert.deepEqual(parseTimeUnits("hours since 1979-02-01T01:00:00"), { scale: 3.6e6, epoch: Date.UTC(1979, 1, 1, 1) });
  assert.deepEqual(parseTimeUnits("seconds since 1970-01-01"), { scale: 1e3, epoch: 0 });
  assert.deepEqual(parseTimeUnits("days since 2001-1-1 00:00:00"), { scale: 8.64e7, epoch: Date.UTC(2001, 0, 1) });
  assert.throws(() => parseTimeUnits("furlongs"), /not CF/);
});

test("timeIndex finds ge/le/nearest on regular and irregular axes", async () => {
  const regular = { n: 10, at: async (i) => i * 10 };
  assert.equal(await timeIndex(regular, 35, "ge"), 4);
  assert.equal(await timeIndex(regular, 35, "le"), 3);
  assert.equal(await timeIndex(regular, 36, "nearest"), 4);
  assert.equal(await timeIndex(regular, 40, "ge"), 4);
  assert.equal(await timeIndex(regular, 500, "ge"), 10);
  assert.equal(await timeIndex(regular, -5, "le"), -1);
  const vals = [0, 1, 2, 10, 11, 50, 51, 52];
  const irregular = { n: vals.length, at: async (i) => vals[i] };
  assert.equal(await timeIndex(irregular, 12, "ge"), 5);
  assert.equal(await timeIndex(irregular, 12, "le"), 4);
  assert.equal(await timeIndex(irregular, 30, "nearest"), 4);
});

test("remoteZarrInfo lists variables, time coverage and grid extent", async () => {
  const { summary } = await run("raster.remoteZarrInfo", gridStore());
  assert.deepEqual(summary.variables.map((v) => v.name), ["tmp", "pr"]);
  const v = summary.variables[0];
  assert.equal(v.units, "K");
  assert.equal(v.codec, "zstd");
  assert.deepEqual(v.chunks, [4, 2, 4]);
  assert.deepEqual(summary.time, { start: "2020-01-01T00:00:00Z", end: "2020-01-01T09:00:00Z", count: 10, step: "PT1H" });
  assert.deepEqual(summary.grid.bbox, [-75.05, 39.95, -74.45, 40.45]);
  assert.ok(summary.attrs.history.length < 320, "long attributes are trimmed");
});

test("remoteZarrPoint reads the nearest cell across time chunks, scaled, and caches chunks", async () => {
  const params = { ...gridStore(), variable: "tmp", lat: 40.21, lon: -74.79, start: "2020-01-01T02:00:00Z", end: "2020-01-01T05:00:00Z" };
  const { summary } = await run("raster.remoteZarrPoint", params);
  assert.deepEqual(summary.times, ["2020-01-01T02:00:00Z", "2020-01-01T03:00:00Z", "2020-01-01T04:00:00Z", "2020-01-01T05:00:00Z"]);
  const p = summary.points[0];
  assert.deepEqual([p.lat, p.lon], [40.2, -74.8]);
  // raw = t*100 + y*10 + x at (y=2, x=2), times 0.1
  assert.deepEqual(p.values.tmp, [22.2, 32.2, 42.2, 52.2]);
  assert.equal(summary.variables[0].units, "K");
  assert.equal(summary.chunks, 2);
  assert.ok(summary.remote.requests > 0);

  const again = await run("raster.remoteZarrPoint", params);
  assert.deepEqual(again.summary.points[0].values.tmp, p.values.tmp);
  assert.equal(again.summary.remote.requests, 0, "second read served from the chunk cache");
  assert.ok(again.summary.remote.cacheHits >= 2);
});

test("remoteZarrPoint: an absent chunk reads as missing, not zero", async () => {
  const { summary } = await run("raster.remoteZarrPoint", { ...gridStore(), variable: "tmp", lat: 40.4, lon: -74.5, start: "2020-01-01T07:00:00Z", end: "2020-01-01T09:00:00Z" });
  // t=7 is in time block 1 (present); t=8,9 are in the absent block (2,2,1).
  assert.deepEqual(summary.points[0].values.tmp, [74.5, null, null]);
});

test("remoteZarrPoint refuses points off the grid and ranges outside coverage", async () => {
  await assert.rejects(run("raster.remoteZarrPoint", { ...gridStore(), variable: "tmp", lat: 10, lon: -74.8, time: "2020-01-01T00:00:00Z" }), /outside the grid/);
  await assert.rejects(run("raster.remoteZarrPoint", { ...gridStore(), variable: "tmp", lat: 40.2, lon: -74.8, start: "2021-01-01", end: "2021-01-02" }), /outside the store's coverage \(2020-01-01T00:00:00Z \.\. 2020-01-01T09:00:00Z\)/);
  await assert.rejects(run("raster.remoteZarrPoint", { ...gridStore(), variable: "nope", lat: 40.2, lon: -74.8, time: "2020-01-01" }), /not in this store; it has: tmp, pr/);
});

test("the chunk cap is checked before anything is fetched", async () => {
  const before = srv.hits.length;
  await assert.rejects(
    run("raster.remoteZarrPoint", { ...gridStore(), variable: "tmp", lat: 40.2, lon: -74.8, start: "2020-01-01T00:00:00Z", end: "2020-01-01T09:00:00Z", maxChunks: 2 }),
    /needs 3 chunks, over the cap of 2/
  );
  assert.ok(srv.hits.slice(before).every((h) => !/\/tmp\//.test(h)), "no data chunk was requested");
});

test("a read that may run as a job (unbounded) has no chunk cap or decoded-bytes budget, and its dry run says so", async () => {
  const sel = { ...gridStore(), variable: "tmp", lat: 40.2, lon: -74.8, start: "2020-01-01T00:00:00Z", end: "2020-01-01T09:00:00Z", maxChunks: 2 };
  const { summary } = await run("raster.remoteZarrPoint", { ...sel, unbounded: true });
  assert.equal(summary.times.length, 10, "read whole, past the cap of 2 it was given");
  const planned = (await run("raster.remoteZarrPoint", { ...sel, unbounded: true, plan: true })).summary.plan;
  assert.deepEqual([planned.chunks, planned.maxChunks, planned.maxDecodedBytes, planned.over], [3, null, null, false]);
});

// The mean over an area. Cells are (y, x) on the fixture's grid: lat 40 + 0.1y, lon -75 + 0.1x.
const box = (w, s, e, n) => [[w, s], [e, s], [e, n], [w, n], [w, s]];
const hours = { start: "2020-01-01T02:00:00Z", end: "2020-01-01T05:00:00Z" };
const cosLat = (y) => Math.cos((GRID.lat[y] * Math.PI) / 180);
// The mean of y over rows, each row counted by the cosine of its latitude times its cells.
const meanRow = (rows) => rows.reduce((a, [y, n]) => a + cosLat(y) * n * y, 0) / rows.reduce((a, [y, n]) => a + cosLat(y) * n, 0);

test("remoteZarrZonal: the mean of the cells whose centre is in a polygon, each by its ground", async () => {
  // Centres x = 1..3, y = 1..3: nine cells.
  const polygon = { type: "Polygon", coordinates: [box(-74.95, 40.05, -74.65, 40.35)] };
  const { summary, descriptor } = await run("raster.remoteZarrZonal", { ...gridStore(), variables: ["pr", "tmp"], polygon, ...hours });
  assert.equal(descriptor, null);
  assert.deepEqual(summary.times, ["2020-01-01T02:00:00Z", "2020-01-01T03:00:00Z", "2020-01-01T04:00:00Z", "2020-01-01T05:00:00Z"]);
  assert.equal(summary.step, "PT1H");
  assert.equal(summary.cells, 9);
  assert.deepEqual(summary.window, { width: 3, height: 3 });
  assert.deepEqual(summary.bbox, [-74.9, 40.1, -74.7, 40.3]);
  assert.deepEqual(summary.fewestCells, { pr: 9, tmp: 9 });
  assert.match(summary.weighted, /cosine of its latitude/);
  assert.equal(summary.nearest, undefined);
  // pr = t + x: the rows weigh differently but each row's mean of x is 2.
  assert.deepEqual(summary.values.pr, [4, 5, 6, 7]);
  // tmp = 10t + y + 0.1x: the mean of y leans to the southern rows, which cover more ground.
  const y = meanRow([[1, 3], [2, 3], [3, 3]]);
  assert.ok(y < 2 && y > 1.99);
  summary.values.tmp.forEach((v, i) => near(v, 10 * (i + 2) + y + 0.2, 1e-5));
  assert.deepEqual(summary.variables.map((v) => [v.name, v.units]), [["pr", "mm"], ["tmp", "K"]]);
  // Nine cells of 0.1 degree at about 40.2 N.
  near(summary.areaKm2, 9 * 11.1195 ** 2 * Math.cos((40.2 * Math.PI) / 180), 0.1);
  assert.equal(summary.chunks, 2 * 2 * 2, "two variables, two time blocks, two latitude blocks, one longitude block");

  // The same cells from a Feature, a FeatureCollection and a MultiPolygon in two parts.
  const feature = { type: "Feature", properties: {}, geometry: polygon };
  const parts = { type: "MultiPolygon", coordinates: [[box(-74.95, 40.05, -74.65, 40.15)], [box(-74.95, 40.15, -74.65, 40.35)]] };
  for (const shape of [feature, { type: "FeatureCollection", features: [feature] }, parts]) {
    const again = await run("raster.remoteZarrZonal", { ...gridStore(), variables: ["pr", "tmp"], polygon: shape, ...hours });
    assert.deepEqual(again.summary.values, summary.values);
    assert.equal(again.summary.cells, 9);
  }
});

test("remoteZarrZonal: a slanted edge and a hole decide by the cell's centre", async () => {
  // Under the line from (-75.05, 40.45) to (-74.45, 39.95): 5, 4, 3, 2 and 1 cells in rows 0..4.
  const triangle = { type: "Polygon", coordinates: [[[-75.05, 39.95], [-74.45, 39.95], [-75.05, 40.45], [-75.05, 39.95]]] };
  const t = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", polygon: triangle, time: "2020-01-01T01:00:00Z" })).summary;
  assert.equal(t.cells, 15);
  assert.deepEqual(t.times, ["2020-01-01T01:00:00Z"]);
  const rows = [[0, 5], [1, 4], [2, 3], [3, 2], [4, 1]];
  const weight = rows.reduce((a, [y, n]) => a + cosLat(y) * n, 0);
  // The mean of x in a row of n cells from x = 0 is (n - 1) / 2.
  const x = rows.reduce((a, [y, n]) => a + cosLat(y) * n * ((n - 1) / 2), 0) / weight;
  near(t.values.tmp[0], 10 + meanRow(rows) + 0.1 * x, 1e-5);

  // The nine cells without the one in the middle.
  const ring = { type: "Polygon", coordinates: [box(-74.95, 40.05, -74.65, 40.35), box(-74.85, 40.15, -74.75, 40.25)] };
  const r = (await run("raster.remoteZarrZonal", { ...gridStore(), variables: ["pr", "tmp"], polygon: ring, ...hours })).summary;
  assert.equal(r.cells, 8);
  assert.deepEqual(r.values.pr, [4, 5, 6, 7]);
  near(r.values.tmp[0], 20 + meanRow([[1, 3], [2, 2], [3, 3]]) + 0.2, 1e-5);
});

test("remoteZarrZonal: a box is its cells; an area inside one cell is that cell", async () => {
  const b = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "pr", bbox: [-74.95, 40.05, -74.65, 40.35], ...hours })).summary;
  assert.equal(b.cells, 9);
  assert.deepEqual(b.values.pr, [4, 5, 6, 7]);

  // The same box in longitudes from 0 to 360: the same cells.
  const east = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "pr", polygon: { type: "Polygon", coordinates: [box(285.05, 40.05, 285.35, 40.35)] }, ...hours })).summary;
  assert.equal(east.cells, 9);
  assert.deepEqual(east.values.pr, [4, 5, 6, 7]);
  assert.equal(b.beyond, undefined, "inside the grid");
  // A box reaching west of the grid: its cells there are none, the mean is of the rest, and the reply has the grid's extent.
  const off = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "pr", bbox: [-75.5, 40.05, -74.85, 40.35], ...hours })).summary;
  assert.equal(off.cells, 6);
  assert.deepEqual(off.beyond, [-75.05, 39.95, -74.45, 40.45]);

  const small = { type: "Polygon", coordinates: [box(-74.78, 40.22, -74.76, 40.24)] };
  const s = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", polygon: small, ...hours })).summary;
  assert.equal(s.cells, 1);
  assert.equal(s.nearest, true);
  assert.deepEqual(s.bbox, [-74.8, 40.2, -74.8, 40.2]);
  assert.deepEqual(s.values.tmp, [22.2, 32.2, 42.2, 52.2]);
});

test("remoteZarrZonal: a cell with no value is left out of that step's mean, and a step with none is missing", async () => {
  const late = { start: "2020-01-01T07:00:00Z", end: "2020-01-01T09:00:00Z" };
  // Rows 3 and 4, columns 3..5: at t = 8 and 9 the cells (4, 4) and (4, 5) are in the absent chunk.
  const six = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", bbox: [-74.75, 40.25, -74.45, 40.45], ...late })).summary;
  assert.equal(six.cells, 6);
  assert.deepEqual(six.fewestCells, { tmp: 4 });
  near(six.values.tmp[0], 70 + meanRow([[3, 3], [4, 3]]) + 0.4, 1e-5);
  const w = 3 * cosLat(3) + cosLat(4);
  for (const i of [1, 2]) near(six.values.tmp[i], 10 * (7 + i) + (3 * cosLat(3) * 3 + cosLat(4) * 4) / w + 0.1 * ((3 * cosLat(3) * 4 + cosLat(4) * 3) / w), 1e-5);

  // Only the two cells of the absent chunk.
  const none = (await run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", bbox: [-74.65, 40.35, -74.45, 40.45], ...late })).summary;
  assert.equal(none.cells, 2);
  assert.deepEqual(none.values.tmp, [74.45, null, null]);
  assert.deepEqual(none.fewestCells, { tmp: 0 });
});

test("remoteZarrZonal: a dry run counts the chunks and reads none; refusals name what to give", async () => {
  const polygon = { type: "Polygon", coordinates: [box(-74.95, 40.05, -74.65, 40.35)] };
  const before = srv.hits.length;
  const { summary } = await run("raster.remoteZarrZonal", { ...gridStore(), variables: ["pr", "tmp"], polygon, start: "2020-01-01T00:00:00Z", end: "2020-01-01T09:00:00Z", plan: true, maxChunks: 4 });
  assert.equal(summary.plan.chunks, 12);
  assert.equal(summary.plan.over, true);
  assert.deepEqual([summary.plan.steps, summary.plan.cells, summary.plan.variables], [10, 9, 2]);
  await assert.rejects(
    run("raster.remoteZarrZonal", { ...gridStore(), variables: ["pr", "tmp"], polygon, start: "2020-01-01T00:00:00Z", end: "2020-01-01T09:00:00Z", maxChunks: 4 }),
    /this average over an area needs \d+ chunks, over the cap of 4/
  );
  assert.ok(srv.hits.slice(before).every((h) => !/\/(tmp|pr)\//.test(h)), "no data chunk was requested");

  await assert.rejects(run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", ...hours }), /requires params\.polygon .* or params\.bbox/);
  await assert.rejects(run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", polygon: { type: "Point", coordinates: [-74.8, 40.2] }, ...hours }), /holds no polygon/);
  const metres = { type: "Polygon", coordinates: [box(500000, 4400000, 510000, 4410000)] };
  await assert.rejects(run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", polygon: metres, ...hours }), /not longitudes and latitudes: reproject the layer to EPSG:4326/);
  await assert.rejects(run("raster.remoteZarrZonal", { ...gridStore(), variable: "tmp", bbox: [-100, 10, -99, 11], ...hours }), /outside the grid/);
  await assert.rejects(run("raster.remoteZarrZonal", { ...gridStore(), variable: "nope", polygon, ...hours }), /not in this store; it has: tmp, pr/);
});

test("hdf5: one NetCDF4 file placed by WRF's attributes, read at a point and over a box", async () => {
  const store = { url: `${srv.url}/wrf.nc`, format: "hdf5" };
  // The cell 1 row up from the south and 3 columns in from the west: its centre in lon/lat.
  const lcc = "+proj=lcc +lat_1=30 +lat_2=60 +lat_0=40 +lon_0=-97 +x_0=0 +y_0=0 +a=6370000 +b=6370000 +units=m +no_defs";
  const [lon, lat] = proj4(lcc, "EPSG:4326", [(3 - (WRF.w - 1) / 2) * 1000, (1 - (WRF.h - 1) / 2) * 1000]);
  const { summary: s } = await run("raster.remoteZarrPoint", { ...store, variables: ["TMN"], lat, lon });
  const p = s.points[0];
  assert.deepEqual(p.cell, [1, 3]);
  assert.deepEqual(p.values.TMN, [WRF.value(1, 3)]);
  near(p.lat, lat, 1e-4);
  assert.equal(s.variables[0].units, "K");

  const res = await run("raster.remoteZarrWindow", { ...store, variables: ["TMN"], bbox: [-97.1, 39.9, -96.9, 40.1], output: "geotiff" });
  assert.deepEqual(res.descriptor.shape, [WRF.h, WRF.w]);
  assert.deepEqual([res.summary.stats.min, res.summary.stats.max], [WRF.value(0, 0), WRF.value(WRF.h - 1, WRF.w - 1)]);
  assert.match(res.summary.crs, /\+proj=lcc \+lat_1=30 \+lat_2=60/);

  await assert.rejects(run("raster.remoteZarrPoint", { ...store, variables: ["NOPE"], lat, lon }), /NOPE/);
  await assert.rejects(run("raster.remoteZarrPoint", { ...store, lat, lon }), /needs params\.variables|variable/);
});

test("remoteZarrWindow writes a north-up GeoTIFF, one band per step", async () => {
  const res = await run("raster.remoteZarrWindow", { ...gridStore(), variable: "tmp", bbox: [-74.95, 40.05, -74.65, 40.25], start: "2020-01-01T00:00:00Z", end: "2020-01-01T01:00:00Z" });
  assert.equal(res.descriptor.dtype, "image/tiff");
  assert.deepEqual(res.descriptor.shape, [2, 3]);
  assert.equal(res.descriptor.bands, 2);
  assert.equal(res.summary.bands, 2);
  assert.deepEqual(res.summary.times, ["2020-01-01T00:00:00Z", "2020-01-01T01:00:00Z"]);
  const g = await grid(res.bytes);
  // Top-left cell = northernmost row (y=2, lat 40.2), westernmost column (x=1, lon -74.9).
  near(g.dem[0], 2.1);
  near(g.dem[3], 1.1); // second row: lat 40.1
  near(g.geoTransform[0], -74.95);
  near(g.geoTransform[3], 40.25);
  assert.equal(g.crs, "EPSG:4326");
});

test("remoteZarrWindow reduces over time and strides cells", async () => {
  const res = await run("raster.remoteZarrWindow", { ...gridStore(), variable: "tmp", bbox: [-75, 40, -74.5, 40.4], start: "2020-01-01T00:00:00Z", end: "2020-01-01T03:00:00Z", reduce: "mean", stride: 2 });
  assert.equal(res.summary.bands, 1);
  assert.deepEqual(res.descriptor.shape, [3, 3]);
  const g = await grid(res.bytes);
  // Top-left = (y=4, x=0), mean over t=0..3 of (t*100 + 40)*0.1 = 19.
  near(g.dem[0], 19, 1e-4);
  near(g.geoTransform[1], 0.2);
});

test("remoteZarrWindow bins steps (bin + reduce) and can write NetCDF", async () => {
  const res = await run("raster.remoteZarrWindow", { ...gridStore(), variable: "tmp", bbox: [-74.8, 40.2, -74.8, 40.2], start: "2020-01-01T00:00:00Z", end: "2020-01-01T05:00:00Z", bin: "PT3H", reduce: "sum", output: "netcdf" });
  assert.equal(res.descriptor.dtype, "application/x-netcdf");
  assert.deepEqual(res.summary.times, ["2020-01-01T00:00:00Z", "2020-01-01T03:00:00Z"]);
  const path = tmp(".nc");
  await writeFile(path, res.bytes);
  const ds = gdal.open(path);
  assert.equal(ds.driver.description, "netCDF");
  assert.equal(ds.bands.count(), 2);
  // (y=2,x=2): sum over t=0..2 of (t*100+22)*0.1 = 36.6
  near(ds.bands.get(1).pixels.read(0, 0, 1, 1)[0], 36.6, 1e-4);
  assert.match(JSON.stringify(ds.getMetadata()), /time#units/);
  ds.close();
  await rm(path, { force: true });
});

test("remoteZarrWindow stacks several variables, each with its own reduce", async () => {
  const res = await run("raster.remoteZarrWindow", { ...gridStore(), variables: ["tmp", "pr"], bbox: [-74.8, 40.2, -74.8, 40.2], start: "2020-01-01T00:00:00Z", end: "2020-01-01T01:00:00Z", reduce: { pr: "sum", default: "mean" } });
  assert.equal(res.summary.bands, 2);
  assert.deepEqual(res.summary.variables.map((v) => [v.name, v.units, v.reduce]), [["tmp", "K", "mean"], ["pr", "mm", "sum"]]);
  const path = tmp(".tif");
  await writeFile(path, res.bytes);
  const ds = gdal.open(path);
  near(ds.bands.get(1).pixels.read(0, 0, 1, 1)[0], 7.2, 1e-4); // mean of 2.2 and 12.2
  near(ds.bands.get(2).pixels.read(0, 0, 1, 1)[0], 5); // (0+2) + (1+2)
  assert.equal(ds.bands.get(2).getMetadata().variable, "pr");
  ds.close();
  await rm(path, { force: true });
  await assert.rejects(run("raster.remoteZarrWindow", { ...gridStore(), variables: ["tmp", "pr"], bbox: [-75, 40, -74.5, 40.4], time: "2020-01-01", output: "netcdf" }), /NetCDF output holds one variable/);
});

test("remoteZarrInfo HEADs files without opening them", async () => {
  const { summary } = await run("raster.remoteZarrInfo", { headUrls: [`${srv.url}/refs.bin`, `${srv.url}/nope.nc`] });
  assert.ok(summary.files[0].bytes > 0);
  assert.equal(summary.files[1].missing, true);
});

test("remoteZarrPoint on a feature store: by id, and nearest by lat/lon", async () => {
  const byId = await run("raster.remoteZarrPoint", { ...reachStore(), variable: "streamflow", featureId: 409, start: "2020-06-01T03:00:00Z", end: "2020-06-01T06:00:00Z" });
  const p = byId.summary.points[0];
  assert.equal(p.featureId, 409);
  assert.equal(p.index, 3);
  assert.deepEqual(p.values.streamflow, [30.03, 30.04, 30.05, 30.06]);
  const nearest = await run("raster.remoteZarrPoint", { ...reachStore(), variable: "streamflow", points: [{ lat: 32.1, lon: -90.01 }], time: "2020-06-01T00:00:00Z" });
  assert.equal(nearest.summary.points[0].featureId, 511);
  assert.ok(nearest.summary.points[0].distanceKm < 12);
  await assert.rejects(run("raster.remoteZarrPoint", { ...reachStore(), variable: "streamflow", featureId: 999, time: "2020-06-01" }), /feature_id 999 is not in this store/);
});

test("remoteZarrFeatures returns a table for a bbox, grouped reads, binned", async () => {
  const res = await run("raster.remoteZarrFeatures", { ...reachStore(), variables: ["streamflow"], bbox: [-91, 30.9, -89, 32.1], start: "2020-06-01T00:00:00Z", end: "2020-06-01T11:00:00Z", bin: "PT6H", reduce: "max" });
  assert.equal(res.encoding, "json");
  assert.equal(res.descriptor.kind, "table");
  const rows = JSON.parse(res.bytes.toString());
  assert.deepEqual([...new Set(rows.map((r) => r.feature_id))], [307, 409, 511]);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[0], { feature_id: 307, latitude: 31, longitude: -90, time: "2020-06-01T00:00:00Z", streamflow: 20.05 });
  assert.equal(rows[1].streamflow, 20.11);
  assert.deepEqual(res.summary.columns, ["feature_id", "latitude", "longitude", "time", "streamflow"]);
  const byIds = await run("raster.remoteZarrFeatures", { ...reachStore(), variables: "streamflow", featureIds: [101, 715], time: "2020-06-01T11:00:00Z" });
  assert.deepEqual(JSON.parse(byIds.bytes.toString()).map((r) => r.streamflow), [0.11, 60.11]);
});

test("kerchunk JSON references: byte ranges decoded through shuffle + zlib", async () => {
  const { summary } = await run("raster.remoteZarrPoint", { url: `${srv.url}/refs.json`, format: "kerchunk", variable: "Tair", lat: 12, lon: 22, start: "2001-01-01", end: "2001-01-03" });
  // 200 + t*10 + y + x/10 at y=2, x=2
  assert.deepEqual(summary.points[0].values.Tair, [202.2, 212.2, 222.2]);
  assert.deepEqual(summary.times, ["2001-01-01T00:00:00Z", "2001-01-02T00:00:00Z", "2001-01-03T00:00:00Z"]);
});

test("hdf5-series: a point across monthly NetCDF4 files over /vsicurl; a missing file is missing", async () => {
  const { summary } = await run("raster.remoteZarrPoint", { ...monthly(), variable: "Tair", lat: 36, lon: -99, start: "2020-01-01", end: "2020-03-01" });
  assert.deepEqual(summary.times, ["2020-01-01T00:00:00Z", "2020-02-01T00:00:00Z", "2020-03-01T00:00:00Z"]);
  // month*100 + y*10 + x at y=2 (lat 36), x=2 (lon -99)
  assert.deepEqual(summary.points[0].values.Tair, [122, 222, null]);
  assert.equal(summary.variables[0].units, "K");
  const info = await run("raster.remoteZarrInfo", { ...monthly(), head: true });
  assert.equal(info.summary.format, "hdf5-series");
  assert.equal(info.summary.time.step, "P1M");
  assert.equal(info.summary.files.count, 3);
  assert.ok(info.summary.files.probe.bytes > 0);
  assert.deepEqual(info.summary.grid.lat.first, MONTHLY.lat[0]);
});

test("hdf5-series window: north-up regardless of the file's row order", async () => {
  const res = await run("raster.remoteZarrWindow", { ...monthly(), variable: "Tair", bbox: [-100, 35, -98, 36.5], time: "2020-02-01" });
  assert.deepEqual(res.descriptor.shape, [4, 5]);
  const g = await grid(res.bytes);
  assert.equal(g.dem[0], 230); // north-west: y=3, x=0
  assert.equal(g.dem[3 * 5 + 4], 204); // south-east: y=0, x=4
});

test("hosts outside HYDRO_REMOTE_HOSTS are refused", async () => {
  await assert.rejects(run("raster.remoteZarrInfo", { url: "https://example.com/x.zarr" }), /not in HYDRO_REMOTE_HOSTS/);
  await assert.rejects(run("raster.remoteZarrInfo", { url: "file:///etc/passwd" }), /HYDRO_REMOTE_HOSTS|only https/);
});

test("raster.reproject can write Float32", async () => {
  const { valleyBytes } = await import("./fixtures.mjs");
  const res = await getOp("raster.reproject")({ params: { dstCrs: "EPSG:4326", outputType: "Float32" }, inputs: { data: await valleyBytes() } });
  const path = tmp(".tif");
  await writeFile(path, res.bytes);
  const ds = gdal.open(path);
  assert.equal(ds.bands.get(1).dataType, "Float32");
  ds.close();
  await rm(path, { force: true });
  await assert.rejects(getOp("raster.reproject")({ params: { dstCrs: "EPSG:4326", outputType: "Float128" }, inputs: { data: await valleyBytes() } }), /output-data-type must be one of UInt8/);
});

void GRID;
void REACH;
