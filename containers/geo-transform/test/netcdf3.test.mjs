// The reader of NetCDF's 64-bit offset format (src/remote/netcdf3.mjs), which reads a file in
// place by HTTP ranges: its header, then only the rows a selection asks for.
//
//   - The header of a real file: the first 32 KB of NOAA's geo_em_CONUS.nc (9.6 GB, the
//     geogrid of the National Water Model's 1 km grid), against what netCDF-C lists for it
//     (test/generate/geo_em.py wrote both files).
//   - Values: geogrid.nc, a small file netCDF-C wrote in the same format and layout
//     (test/generate/grids.py), served locally with Range support.
//   - The real file on NOAA's server, against the values netCDF-C read from it. Network-bound,
//     so skipped unless HYDRO_LIVE=1:
//       docker run --rm -e HYDRO_LIVE=1 hydromcp:geo-test node --test test/netcdf3.test.mjs

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import proj4 from "proj4";
import { serve } from "./remote-fixtures.mjs";
import { fixtureBytes, GEOGRID as G, STORM } from "./grid-fixtures.mjs";
import { grid } from "./fixtures.mjs";
import { withStats } from "../src/remote/http.mjs";
import { parseHeader, openNetcdf3, readVariable, HeaderCutShort } from "../src/remote/netcdf3.mjs";
import { wrfGrid } from "../src/remote/dataset.mjs";
import { getOp } from "../src/ops/index.mjs";

const live = process.env.HYDRO_LIVE === "1";
const run = (id, params) => getOp(id)({ params, inputs: {} });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const expected = JSON.parse(await readFile(new URL("./data/geo_em_CONUS.expected.json", import.meta.url), "utf8"));
const head = await fixtureBytes("geo_em_CONUS.head.bin");
const SIZE = { byte: 1, char: 1, short: 2, int: 4, float: 4, double: 8 };
const pad4 = (n) => n + ((4 - (n % 4)) % 4);

let srv;
let cacheDir;
before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "netcdf3-cache-"));
  process.env.HYDRO_REMOTE_CACHE_DIR = cacheDir;
  process.env.HYDRO_REMOTE_HOSTS = "127.0.0.1,www.nco.ncep.noaa.gov";
  srv = await serve(fileURLToPath(new URL("./data", import.meta.url)));
});
after(async () => {
  await srv?.close();
  await rm(cacheDir, { recursive: true, force: true });
});

const geogrid = () => openNetcdf3(`${srv.url}/geogrid.nc`);
/** Every [j, i] of a rows-by-columns window, in the order its values are stored. */
const cells = ([j0, j1], [i0, i1]) => {
  const out = [];
  for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) out.push([j, i]);
  return out;
};

// ── the header of the real file ─────────────────────────────────────────────────────

test("geo_em_CONUS: the header gives the dimensions, attributes and variables netCDF-C lists", () => {
  const h = parseHeader(head);
  assert.equal(h.format, "64-bit offset");
  assert.equal(expected.format, "NETCDF3_64BIT_OFFSET");
  assert.deepEqual(h.dimensions, expected.dimensions);
  assert.equal(h.records, 1);
  assert.deepEqual(h.attributes, expected.attributes);
  assert.equal(h.attributes.MMINLU, "USGS");
  assert.equal(h.variables.length, 50);
  assert.deepEqual(
    h.variables.map(({ name, type, dimensions, shape, attributes }) => ({ name, type, dimensions, shape, attributes })),
    expected.variables,
  );
  assert.ok(h.headerBytes < head.length, `the header (${h.headerBytes} bytes) is inside the 32 KB kept`);
});

test("geo_em_CONUS: the 64-bit offsets account for every byte of the 9.6 GB file", () => {
  const h = parseHeader(head);
  const vars = [...h.variables].sort((a, b) => a.offset - b.offset);
  assert.ok(vars.every((v) => v.record), "a geogrid's variables are all on the record dimension");
  assert.ok(vars[0].offset >= h.headerBytes);
  // One record: each variable's values end where the next one's start, and the last ends the file.
  for (let k = 0; k < vars.length; k++) {
    const values = vars[k].shape.slice(1).reduce((a, b) => a * b, 1);
    const end = vars[k].offset + pad4(values * SIZE[vars[k].type]);
    assert.equal(vars[k].bytes, values * SIZE[vars[k].type], vars[k].name);
    assert.equal(end, k + 1 < vars.length ? vars[k + 1].offset : expected.bytes, `${vars[k].name} ends at ${end}`);
  }
  const past4GB = vars.filter((v) => v.offset >= 2 ** 32);
  assert.ok(past4GB.length > 30, `${past4GB.length} variables start past 4 GB`);
  assert.ok(vars.at(-1).offset > 9e9);
});

test("a header cut short says so, and is not taken for a bad file", () => {
  assert.throws(() => parseHeader(head.subarray(0, 4000)), HeaderCutShort);
  assert.throws(() => parseHeader(head.subarray(0, 3)), HeaderCutShort);
});

test("only the 64-bit offset format is read: the others are refused by name", async () => {
  const classic = await fixtureBytes("storm-classic.nc");
  const netcdf4 = await fixtureBytes("storm.nc");
  assert.throws(() => parseHeader(classic), /classic format \(CDF-1\).*only the 64-bit offset format/s);
  assert.throws(() => parseHeader(netcdf4), /NetCDF-4 \(HDF5\).*only the 64-bit offset format/s);
  assert.throws(() => parseHeader(Uint8Array.from([0x43, 0x44, 0x46, 5, 0, 0, 0, 0])), /64-bit data format \(CDF-5\)/);
  assert.throws(() => parseHeader(new TextEncoder().encode("{\"type\":\"FeatureCollection\"}")), /not a NetCDF file/);
  await assert.rejects(openNetcdf3(`${srv.url}/storm-classic.nc`), /storm-classic\.nc.*classic format \(CDF-1\)/s);
});

// ── a small file in the same format, read over HTTP ranges ──────────────────────────

test("geogrid.nc: dimensions, typed attributes and variables", async () => {
  const f = await geogrid();
  assert.equal(f.records, G.nt);
  assert.deepEqual(f.dimensions, [
    { name: "Time", size: G.nt, record: true },
    { name: "DateStrLen", size: 19, record: false },
    { name: "month", size: G.nm, record: false },
    { name: "south_north", size: G.ny, record: false },
    { name: "west_east", size: G.nx, record: false },
    { name: "west_east_stag", size: G.nx + 1, record: false },
  ]);
  assert.equal(f.attributes.MMINLU, "USGS");
  assert.equal(f.attributes.NUM_LAND_CAT, 24);
  assert.equal(f.attributes.DX, 1000);
  assert.equal(f.attributes.CEN_LAT, Math.fround(G.centre.lat));
  assert.equal(f.attributes.corner_lats.length, 16);
  const v = Object.fromEntries(f.variables.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(v), ["Times", "XLAT_M", "XLONG_M", "LU_INDEX", "GREENFRAC", "SOILCAT", "XLAT_U", "SLOPECAT", "MASK", "HGT"]);
  assert.deepEqual([v.GREENFRAC.type, v.GREENFRAC.dimensions, v.GREENFRAC.shape, v.GREENFRAC.record], ["float", ["Time", "month", "south_north", "west_east"], [G.nt, G.nm, G.ny, G.nx], true]);
  assert.deepEqual([v.SLOPECAT.type, v.SLOPECAT.shape, v.SLOPECAT.record], ["short", [G.ny, G.nx], false]);
  assert.deepEqual([v.MASK.type, v.HGT.type, v.SOILCAT.type, v.Times.type], ["byte", "double", "int", "char"]);
  assert.deepEqual(v.XLAT_M.attributes, { units: "degrees latitude", description: "Latitude on mass grid", FieldType: 104, MemoryOrder: "XY " });
});

test("a window of a record variable holds its cells' values, in every record", async () => {
  const f = await geogrid();
  for (const t of [0, 1]) {
    const got = await readVariable(f, "LU_INDEX", [t, [1, 4], [2, 6]]);
    assert.deepEqual(got.shape, [3, 4]);
    assert.deepEqual(got.dimensions, ["south_north", "west_east"]);
    assert.ok(got.data instanceof Float32Array);
    assert.deepEqual([...got.data], cells([1, 4], [2, 6]).map(([j, i]) => G.luIndex(t, j, i)), `record ${t}`);
  }
});

test("a variable on months: one month's field, and ranges on the leading dimensions", async () => {
  const f = await geogrid();
  const plane = await readVariable(f, "GREENFRAC", [1, 2, [0, G.ny], [0, G.nx]]);
  assert.deepEqual(plane.shape, [G.ny, G.nx]);
  assert.deepEqual([...plane.data], cells([0, G.ny], [0, G.nx]).map(([j, i]) => G.greenfrac(1, 2, j, i)));
  const corner = await readVariable(f, "GREENFRAC", [[0, 2], [1, 3], [4, 5], [6, 7]]);
  assert.deepEqual(corner.shape, [2, 2, 1, 1]);
  assert.deepEqual([...corner.data], [G.greenfrac(0, 1, 4, 6), G.greenfrac(0, 2, 4, 6), G.greenfrac(1, 1, 4, 6), G.greenfrac(1, 2, 4, 6)]);
});

test("fixed variables and every numeric type: short, byte, double, int, and a staggered float", async () => {
  const f = await geogrid();
  const all = cells([0, G.ny], [0, G.nx]);
  const slope = await readVariable(f, "SLOPECAT");
  assert.ok(slope.data instanceof Int16Array);
  assert.deepEqual(slope.shape, [G.ny, G.nx]);
  assert.deepEqual([...slope.data], all.map(([j, i]) => G.slopecat(j, i)));
  const mask = await readVariable(f, "MASK", [[0, 2], null]);
  assert.ok(mask.data instanceof Int8Array);
  assert.deepEqual([...mask.data], cells([0, 2], [0, G.nx]).map(([j, i]) => G.mask(j, i)));
  assert.equal(mask.data[0], -1);
  const hgt = await readVariable(f, "HGT", [[3, 5], [5, 7]]);
  assert.ok(hgt.data instanceof Float64Array);
  assert.deepEqual([...hgt.data], cells([3, 5], [5, 7]).map(([j, i]) => G.hgt(j, i)));
  const soil = await readVariable(f, "SOILCAT", [1, [4, 5], null]);
  assert.ok(soil.data instanceof Int32Array);
  assert.deepEqual([...soil.data], cells([4, 5], [0, G.nx]).map(([j, i]) => G.soilcat(1, j, i)));
  const stag = await readVariable(f, "XLAT_U", [0, null, [G.nx, G.nx + 1]]);
  assert.deepEqual(stag.shape, [G.ny, 1]);
  assert.deepEqual([...stag.data], [0, 1, 2, 3, 4].map((j) => G.xlatU(j, G.nx)));
  // A column of latitudes: one value a row, each about a kilometre north of the last.
  const lat = await readVariable(f, "XLAT_M", [1, null, 0]);
  assert.deepEqual(lat.shape, [G.ny]);
  for (let j = 1; j < G.ny; j++) near(lat.data[j] - lat.data[j - 1], 0.0092, 0.0005);
});

test("a variable on the record dimension alone: its values lie a record apart", async () => {
  // The storm in this format, a CF file: time(time) is stored a value to a record, among the
  // other record variables' values.
  const f = await openNetcdf3(`${srv.url}/storm-64bit.nc`);
  const time = f.variables.find((v) => v.name === "time");
  assert.deepEqual([time.type, time.shape, time.record, time.attributes.units], ["double", [3], true, "hours since 2024-06-01 00:00:00"]);
  const [all, s] = await withStats(() => readVariable(f, "time"));
  assert.deepEqual([[...all.data], all.shape], [[0, 1, 2], [3]]);
  // Three values, a record (8 + 96 + 96 bytes) apart, in one request from the first to the last.
  assert.deepEqual([f.recordBytes, s.requests, s.bytes], [200, 1, 408]);
  assert.deepEqual([...(await readVariable(f, "time", [[1, 3]])).data], [1, 2]);
  assert.deepEqual((await readVariable(f, "time", [2])).data[0], 2);
  const p = await readVariable(f, "precip", [2, 3, null]);
  assert.deepEqual([...p.data], [0, 1, 2, 3, 4, 5].map((c) => STORM.precip(2, 3, c)));
});

test("nothing selected is the whole variable; text comes back as its bytes", async () => {
  const f = await geogrid();
  const lu = await readVariable(f, "LU_INDEX");
  assert.deepEqual(lu.shape, [G.nt, G.ny, G.nx]);
  const want = [];
  for (let t = 0; t < G.nt; t++) for (const [j, i] of cells([0, G.ny], [0, G.nx])) want.push(G.luIndex(t, j, i));
  assert.deepEqual([...lu.data], want);
  const times = await readVariable(f, "Times");
  assert.ok(times.data instanceof Uint8Array);
  assert.deepEqual(times.shape, [G.nt, 19]);
  const text = new TextDecoder().decode(times.data);
  assert.deepEqual([text.slice(0, 19), text.slice(19)], G.times);
});

test("only the selection's rows are fetched, joined into one request when they lie close", async () => {
  const f = await geogrid();
  // One row of four columns: 16 bytes.
  const [row, one] = await withStats(() => readVariable(f, "LU_INDEX", [0, 2, [1, 5]]));
  assert.deepEqual([...row.data], [1, 2, 3, 4].map((i) => G.luIndex(0, 2, i)));
  assert.deepEqual([one.requests, one.bytes], [1, 16]);
  // Three rows of two columns of a seven-column grid: from the first cell to the last is
  // (2 x 7 + 2) cells, and the rows are 20 bytes apart, so they come as one request.
  const want = cells([1, 4], [3, 5]).map(([j, i]) => G.luIndex(1, j, i));
  const [joined, a] = await withStats(() => readVariable(f, "LU_INDEX", [1, [1, 4], [3, 5]]));
  assert.deepEqual([...joined.data], want);
  assert.deepEqual([a.requests, a.bytes], [1, 64]);
  // With no joining across a gap, each row is its own request of 8 bytes.
  const [apart, b] = await withStats(() => readVariable(f, "LU_INDEX", [1, [1, 4], [3, 5]], { gapBytes: 0 }));
  assert.deepEqual([...apart.data], want);
  assert.deepEqual([b.requests, b.bytes], [3, 24]);
  // A request is no longer than spanBytes: 5 rows of 28 bytes, at most 60 bytes each time.
  const [split, c] = await withStats(() => readVariable(f, "LU_INDEX", [0, null, null], { spanBytes: 60 }));
  assert.deepEqual([...split.data], cells([0, G.ny], [0, G.nx]).map(([j, i]) => G.luIndex(0, j, i)));
  assert.deepEqual([c.requests, c.bytes], [3, 140]);
  // The same read again costs no request.
  const [, again] = await withStats(() => readVariable(f, "LU_INDEX", [1, [1, 4], [3, 5]]));
  assert.deepEqual([again.requests, again.cacheHits], [0, 1]);
});

test("a header longer than the first fetch is fetched again, larger", async () => {
  const [f, s] = await withStats(() => openNetcdf3(`${srv.url}/geogrid.nc`, { headBytes: 200 }));
  assert.ok(f.headerBytes > 200, `the header is ${f.headerBytes} bytes`);
  assert.ok(s.requests >= 2, `${s.requests} requests`);
  assert.equal(f.variables.length, 10);
  const got = await readVariable(f, "SLOPECAT", [4, 6]);
  assert.deepEqual([got.shape, [...got.data]], [[], [G.slopecat(4, 6)]]);
});

test("refusals name what was asked for and what the file has", async () => {
  const f = await geogrid();
  await assert.rejects(readVariable(f, "LANDUSE"), /no variable 'LANDUSE'.*Times, XLAT_M, XLONG_M, LU_INDEX/s);
  await assert.rejects(readVariable(f, "LU_INDEX", [2, null, null]), /Time.*index 2.*0 to 1/s);
  await assert.rejects(readVariable(f, "LU_INDEX", [0, [3, 6], null]), /south_north.*\[3, 6\).*5/s);
  await assert.rejects(readVariable(f, "LU_INDEX", [0, [3, 3], null]), /south_north.*\[3, 3\)/s);
  await assert.rejects(readVariable(f, "LU_INDEX", [0, 1, 1, 1]), /3 dimension\(s\).*Time, south_north, west_east.*4/s);
  await assert.rejects(readVariable(f, "LU_INDEX", [0, 1.5, null]), /south_north/);
  // A read over the limit is refused before anything is fetched.
  const [err, s] = await withStats(() => readVariable(f, "GREENFRAC", [], { maxBytes: 100 }).catch((e) => e));
  assert.match(err.message, /GREENFRAC.*840 bytes.*limit.*100/s);
  assert.equal(s.requests, 0);
  await assert.rejects(openNetcdf3(`${srv.url}/nowhere.nc`), /no file at .*nowhere\.nc/);
});

// ── a geogrid's place on the ground ─────────────────────────────────────────────────

/** Longitude and latitude of (x, y) on a grid wrfGrid describes. */
const lonLat = (g, x, y) => proj4(g.proj4, "EPSG:4326", [x, y]);

test("a geogrid's attributes place it: geo_em_CONUS's corners and cells where the file says they are", () => {
  const { attributes } = parseHeader(head);
  const g = wrfGrid(attributes);
  assert.equal(g.proj4, "+proj=lcc +lat_1=30 +lat_2=60 +lat_0=40.00000762939453 +lon_0=-97 +x_0=0 +y_0=0 +a=6370000 +b=6370000 +units=m +no_defs");
  const [nx, ny] = [4608, 3840];
  // corner_lats and corner_lons: the south-west, north-west, north-east and south-east corner
  // of the grid of cell centres, then of the grids staggered in x, in y, and in both.
  const axes = [[g.x(nx), g.y(ny)], [g.x(nx + 1), g.y(ny)], [g.x(nx), g.y(ny + 1)], [g.x(nx + 1), g.y(ny + 1)]];
  axes.forEach(([x, y], k) => {
    const corners = [[x[0], y[0]], [x[0], y.at(-1)], [x.at(-1), y.at(-1)], [x.at(-1), y[0]]];
    // Within 5 m, 2,300 km from the grid's centre.
    corners.forEach(([cx, cy], c) => {
      const [lon, lat] = lonLat(g, cx, cy);
      near(lat, attributes.corner_lats[4 * k + c], 5e-5);
      near(lon, attributes.corner_lons[4 * k + c], 5e-5);
    });
  });
  // Cells inside the grid, against the latitude and longitude netCDF-C read from the file.
  const [x, y] = axes[0];
  const { rows, columns } = expected.window;
  const lats = expected.windows.find((w) => w.variable === "XLAT_M").corner;
  const lons = expected.windows.find((w) => w.variable === "XLONG_M").corner;
  lats.forEach((row, r) => row.forEach((want, c) => {
    const [lon, lat] = lonLat(g, x[columns[0] + c], y[rows[0] + r]);
    near(lat, want, 2e-5);
    near(lon, lons[r][c], 2e-5);
  }));
});

test("a small geogrid's cells are where pyproj put them; other attributes describe no grid", async () => {
  const f = await geogrid();
  const g = wrfGrid(f.attributes);
  assert.equal(g.proj4, G.proj);
  const [x, y] = [g.x(G.nx), g.y(G.ny)];
  const [lat, lon] = await Promise.all([readVariable(f, "XLAT_M", [0]), readVariable(f, "XLONG_M", [0])]);
  for (const [j, i] of cells([0, G.ny], [0, G.nx])) {
    const [lo, la] = lonLat(g, x[i], y[j]);
    near(la, lat.data[j * G.nx + i], 2e-5);
    near(lo, lon.data[j * G.nx + i], 2e-5);
  }
  near(x[1] - x[0], G.dx);
  // The staggered columns are the cell edges: half a cell west of the first centre.
  near(g.x(G.nx + 1)[0], x[0] - G.dx / 2);
  assert.equal(wrfGrid({}), null);
  assert.equal(wrfGrid({ ...f.attributes, MAP_PROJ: 3 }), null);
  assert.equal(wrfGrid({ ...f.attributes, DX: undefined }), null);
});

// ── the file as a store behind the remote ops ───────────────────────────────────────

const geogridStore = () => ({ url: `${srv.url}/geogrid.nc`, format: "netcdf3" });
/** pyproj's latitude and longitude of every cell centre of the small geogrid. */
async function places() {
  const f = await geogrid();
  const [lat, lon] = await Promise.all([readVariable(f, "XLAT_M", [0]), readVariable(f, "XLONG_M", [0])]);
  return (j, i) => ({ lat: lat.data[j * G.nx + i], lon: lon.data[j * G.nx + i] });
}

test("as a store: remoteZarrInfo lists a geogrid's fields, its dated records and its grid", async () => {
  const { summary } = await run("raster.remoteZarrInfo", geogridStore());
  assert.equal(summary.format, "netcdf3");
  const v = Object.fromEntries(summary.variables.map((x) => [x.name, x]));
  // The text variable is left out, and the coordinates made for the rows, columns and records.
  assert.deepEqual(Object.keys(v), ["XLAT_M", "XLONG_M", "LU_INDEX", "GREENFRAC", "SOILCAT", "XLAT_U", "SLOPECAT", "MASK", "HGT"]);
  assert.deepEqual([v.LU_INDEX.dims, v.LU_INDEX.shape, v.LU_INDEX.units, v.LU_INDEX.long_name], [["Time", "south_north", "west_east"], [G.nt, G.ny, G.nx], "category", "Dominant category"]);
  assert.deepEqual(v.GREENFRAC.dims, ["Time", "month", "south_north", "west_east"]);
  assert.deepEqual(v.SLOPECAT.dims, ["south_north", "west_east"]);
  // WRF's text times date the records.
  assert.deepEqual(summary.time, { start: "2000-01-01T00:00:00Z", end: "2000-01-02T00:00:00Z", count: 2, step: "P1D" });
  assert.equal(summary.grid.crs, G.proj);
  assert.equal(summary.attrs.MMINLU, "USGS");
  // The box of the corner cells' centres, as for the other projected stores.
  const at = await places();
  const corners = [at(0, 0), at(0, G.nx - 1), at(G.ny - 1, 0), at(G.ny - 1, G.nx - 1)];
  const [w, s, e, n] = summary.grid.bbox;
  near(w, Math.min(...corners.map((c) => c.lon)), 2e-5);
  near(e, Math.max(...corners.map((c) => c.lon)), 2e-5);
  near(s, Math.min(...corners.map((c) => c.lat)), 2e-5);
  near(n, Math.max(...corners.map((c) => c.lat)), 2e-5);
});

test("as a store: a point is read from the cell it falls in, at the record asked for", async () => {
  const at = await places();
  for (const [j, i] of [[0, 0], [2, 3], [4, 6], [1, 5]]) {
    const p = at(j, i);
    const { summary } = await run("raster.remoteZarrPoint", { ...geogridStore(), variables: ["LU_INDEX", "SOILCAT"], lat: p.lat, lon: p.lon, time: "2000-01-02T00:00:00Z" });
    const got = summary.points[0];
    assert.deepEqual(got.cell, [j, i]);
    assert.deepEqual(got.values, { LU_INDEX: [G.luIndex(1, j, i)], SOILCAT: [G.soilcat(1, j, i)] });
    near(got.lat, p.lat, 2e-5);
    near(got.lon, p.lon, 2e-5);
    assert.deepEqual(summary.times, ["2000-01-02T00:00:00Z"]);
  }
  // 300 m off a centre is still that cell; both records come as a series.
  const p = at(2, 3);
  const both = await run("raster.remoteZarrPoint", { ...geogridStore(), variable: "LU_INDEX", lat: p.lat + 0.0027, lon: p.lon, start: "2000-01-01", end: "2000-01-02" });
  assert.deepEqual(both.summary.points[0].values.LU_INDEX, [G.luIndex(0, 2, 3), G.luIndex(1, 2, 3)]);
  // A month is picked with select; a field with no records has no times.
  const green = await run("raster.remoteZarrPoint", { ...geogridStore(), variable: "GREENFRAC", lat: p.lat, lon: p.lon, time: "2000-01-01", select: { month: 2 } });
  assert.deepEqual(green.summary.points[0].values.GREENFRAC, [G.greenfrac(0, 2, 2, 3)]);
  const fixed = await run("raster.remoteZarrPoint", { ...geogridStore(), variables: ["SLOPECAT", "HGT", "MASK"], lat: p.lat, lon: p.lon });
  assert.deepEqual(fixed.summary.points[0].values, { SLOPECAT: [G.slopecat(2, 3)], HGT: [G.hgt(2, 3)], MASK: [G.mask(2, 3)] });
  assert.deepEqual(fixed.summary.times, []);
  await assert.rejects(run("raster.remoteZarrPoint", { ...geogridStore(), variable: "GREENFRAC", lat: p.lat, lon: p.lon, time: "2000-01-01", select: { month: 3 } }), /select\.month must be 0\.\.2/);
  await assert.rejects(run("raster.remoteZarrPoint", { ...geogridStore(), variable: "LU_INDEX", lat: p.lat + 1, lon: p.lon, time: "2000-01-01" }), /outside the projected grid/);
});

test("as a store: a lon/lat box is a north-up GeoTIFF on the geogrid's own cells", async () => {
  const at = await places();
  // Rows 1 to 3 and columns 2 to 5, with 100 m to spare: the grid is turned a few degrees from
  // north here, and a kilometre between centres leaves room for that.
  const corners = [at(1, 2), at(1, 5), at(3, 2), at(3, 5)];
  const bbox = [Math.min(...corners.map((c) => c.lon)) - 0.001, Math.min(...corners.map((c) => c.lat)) - 0.001, Math.max(...corners.map((c) => c.lon)) + 0.001, Math.max(...corners.map((c) => c.lat)) + 0.001];
  const res = await run("raster.remoteZarrWindow", { ...geogridStore(), variable: "LU_INDEX", bbox, time: "2000-01-01" });
  assert.deepEqual(res.descriptor.shape, [3, 4]);
  assert.equal(res.summary.crs, G.proj);
  const g = await grid(res.bytes);
  // The top row is the northernmost, row 3 as stored; the left column is column 2.
  assert.deepEqual([...g.dem], [3, 2, 1].flatMap((j) => [2, 3, 4, 5].map((i) => G.luIndex(0, j, i))));
  near(g.geoTransform[1], G.dx);
  near(g.geoTransform[5], -G.dx);
  assert.match(g.srsWkt, /Lambert_Conformal_Conic/);
  // The centre of the top-left pixel is where pyproj put cell (3, 2).
  const [lon, lat] = proj4(G.proj, "EPSG:4326", [g.geoTransform[0] + G.dx / 2, g.geoTransform[3] - G.dx / 2]);
  near(lat, at(3, 2).lat, 2e-5);
  near(lon, at(3, 2).lon, 2e-5);
  // Whole rows are fetched: three rows of 28 bytes in one chunk of the store.
  assert.equal(res.summary.chunks, 1);
  // Several fields with no records: a band each.
  const two = await run("raster.remoteZarrWindow", { ...geogridStore(), variables: ["SLOPECAT", "HGT"], bbox });
  assert.deepEqual([two.summary.bands, two.summary.times], [2, [null]]);
  assert.deepEqual(two.summary.variables.map((v) => [v.name, v.stats.min, v.stats.max]), [["SLOPECAT", G.slopecat(1, 2), G.slopecat(3, 5)], ["HGT", G.hgt(1, 2), G.hgt(3, 5)]]);
});

test("as a store: a CF file in the format, with its own time, latitude and longitude", async () => {
  const store = { url: `${srv.url}/storm-64bit.nc`, format: "netcdf3" };
  const { summary: info } = await run("raster.remoteZarrInfo", store);
  assert.deepEqual(info.variables.map((v) => v.name), ["precip", "temp"]);
  assert.deepEqual(info.time, { start: STORM.times[0], end: STORM.times[2], count: 3, step: "PT1H" });
  assert.deepEqual([info.grid.crs, info.grid.bbox], ["EPSG:4326", STORM.bbox]);
  // The cell with the storm's one missing value: a gap in the middle of its series.
  const { row, col } = STORM.missing;
  const { summary } = await run("raster.remoteZarrPoint", { ...store, variables: ["precip", "temp"], ...STORM.centre(row, col), start: STORM.times[0], end: STORM.times[2] });
  assert.deepEqual(summary.points[0].values.precip, [STORM.precip(0, row, col), null, STORM.precip(2, row, col)]);
  assert.deepEqual(summary.points[0].values.temp, [0, 1, 2].map((t) => STORM.temp(t, row, col)));
  assert.deepEqual(summary.times, STORM.times);
  const res = await run("raster.remoteZarrWindow", { ...store, variable: "precip", bbox: STORM.bbox, time: STORM.times[2] });
  const g = await grid(res.bytes);
  assert.deepEqual([g.width, g.height], [STORM.cols, STORM.rows]);
  for (let r = 0; r < STORM.rows; r++) for (let c = 0; c < STORM.cols; c++) assert.equal(g.dem[r * STORM.cols + c], STORM.precip(2, r, c));
});

test("as a store: records with no dates are static fields when there is one, and refused when several", async () => {
  // A real geogrid has one record, dated "0000-00-00_00:00:00". Two files made from the small
  // one's bytes: its dates overwritten with that, and the same with its record count set to 1.
  const bytes = Buffer.from(await fixtureBytes("geogrid.nc"));
  const h = parseHeader(bytes);
  const stamps = h.variables.find((v) => v.name === "Times");
  for (let r = 0; r < h.records; r++) bytes.write("0000-00-00_00:00:00", stamps.offset + r * h.recordBytes, "latin1");
  const one = Buffer.from(bytes);
  one.writeUInt32BE(1, 4);
  const dir = await mkdtemp(join(tmpdir(), "netcdf3-undated-"));
  await writeFile(join(dir, "undated.nc"), bytes);
  await writeFile(join(dir, "static.nc"), one);
  const undated = await serve(dir);
  try {
    await assert.rejects(run("raster.remoteZarrInfo", { url: `${undated.url}/undated.nc`, format: "netcdf3" }), /2 records on 'Time' and nothing that dates them/);
    const store = { url: `${undated.url}/static.nc`, format: "netcdf3" };
    const { summary } = await run("raster.remoteZarrInfo", store);
    // Time is left off the fields, and the store has no time axis.
    const v = Object.fromEntries(summary.variables.map((x) => [x.name, x]));
    assert.deepEqual([v.LU_INDEX.dims, v.LU_INDEX.shape], [["south_north", "west_east"], [G.ny, G.nx]]);
    assert.deepEqual([v.GREENFRAC.dims, v.GREENFRAC.shape], [["month", "south_north", "west_east"], [G.nm, G.ny, G.nx]]);
    assert.equal(summary.time, undefined);
    assert.equal(summary.grid.crs, G.proj);
    const p = (await places())(3, 1);
    const got = await run("raster.remoteZarrPoint", { ...store, variables: ["LU_INDEX", "GREENFRAC", "SLOPECAT"], lat: p.lat, lon: p.lon, select: { month: 1 } });
    assert.deepEqual(got.summary.points[0].values, { LU_INDEX: [G.luIndex(0, 3, 1)], GREENFRAC: [G.greenfrac(0, 1, 3, 1)], SLOPECAT: [G.slopecat(3, 1)] });
    assert.deepEqual([got.summary.times, got.summary.points[0].cell, got.summary.points[0].select], [[], [3, 1], { month: 1 }]);
  } finally {
    await undated.close();
    await undated.cleanup();
  }
  await assert.rejects(run("raster.remoteZarrInfo", { url: `${srv.url}/storm-classic.nc`, format: "netcdf3" }), /classic format \(CDF-1\)/);
  await assert.rejects(run("raster.remoteZarrInfo", { url: `${srv.url}/geogrid.nc`, format: "netcdf4" }), /unknown store format 'netcdf4'.*netcdf3/s);
});

// ── the real file, where it is ──────────────────────────────────────────────────────

test("geo_em_CONUS on NOAA's server: the header kept here is still the file's", { skip: !live }, async () => {
  const [f, s] = await withStats(() => openNetcdf3(expected.url));
  const kept = parseHeader(head);
  assert.deepEqual(f.variables, kept.variables);
  assert.deepEqual(f.attributes, kept.attributes);
  assert.ok(s.bytes <= 65536, `${s.bytes} bytes for the header of a ${expected.bytes}-byte file`);
});

test("geo_em_CONUS on NOAA's server: windows hold what netCDF-C reads there", { skip: !live }, async () => {
  const f = await openNetcdf3(expected.url);
  const { rows, columns } = expected.window;
  for (const w of expected.windows) {
    const [got, s] = await withStats(() => readVariable(f, w.variable, [...w.lead, rows, columns]));
    const label = `${w.variable}[${w.lead}]`;
    assert.deepEqual(got.shape, w.shape, label);
    const data = got.data;
    const nx = w.shape[1];
    let min = Infinity, max = -Infinity, sum = 0;
    const counts = {};
    for (const v of data) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      counts[v] = (counts[v] ?? 0) + 1;
    }
    assert.equal(min, w.min, label);
    assert.equal(max, w.max, label);
    assert.ok(Math.abs(sum - w.sum) <= 1e-9 * Math.abs(w.sum), `${label}: sum ${sum}, netCDF-C's ${w.sum}`);
    assert.deepEqual([0, 1, 2].map((r) => [...data.subarray(r * nx, r * nx + 4)]), w.corner, label);
    assert.equal(data.at(-1), w.last, label);
    if (w.counts) assert.deepEqual(counts, Object.fromEntries(Object.entries(w.counts).map(([k, n]) => [Number(k), n])), label);
    // 120 rows of a 4,608-column grid in one request: 2.2 MB of a 9.6 GB file.
    assert.ok(s.requests === 1 && s.bytes < 2.3e6, `${label}: ${s.requests} request(s), ${s.bytes} bytes`);
  }
});

test("geo_em_CONUS on NOAA's server: single cells at both ends of the file, past 9 GB", { skip: !live }, async () => {
  const f = await openNetcdf3(expected.url);
  for (const c of expected.cells) {
    const [got, s] = await withStats(() => readVariable(f, c.variable, c.index));
    assert.deepEqual([got.shape, got.data[0]], [[], c.value], `${c.variable}[${c.index}]`);
    assert.deepEqual([s.requests, s.bytes], [1, 4], `${c.variable}[${c.index}]`);
  }
  const last = f.variables.find((v) => v.name === expected.cells.at(-1).variable);
  assert.ok(last.offset > 9e9, `${last.name} starts at byte ${last.offset}`);
});

test("geo_em_CONUS as a store: a point by latitude and longitude holds what netCDF-C reads in that cell", { skip: !live }, async () => {
  const store = { url: expected.url, format: "netcdf3" };
  const { summary: info } = await run("raster.remoteZarrInfo", store);
  assert.equal(info.format, "netcdf3");
  assert.equal(info.time, undefined);
  const lu = info.variables.find((v) => v.name === "LU_INDEX");
  assert.deepEqual([lu.dims, lu.shape, lu.units, lu.long_name], [["south_north", "west_east"], [3840, 4608], "category", "Dominant category"]);
  // The grid reaches from Mexico to Canada and past both coasts.
  const [w, s, e, n] = info.grid.bbox;
  assert.ok(w < -133 && e > -61 && s < 20.1 && n > 52.8, JSON.stringify(info.grid.bbox));

  // Each of the twelve cells netCDF-C's values are kept for, asked for by the latitude and
  // longitude the file itself gives its centre.
  const { rows, columns } = expected.window;
  const corner = (name) => expected.windows.find((x) => x.variable === name && x.lead.length === 1).corner;
  const [lats, lons] = [corner("XLAT_M"), corner("XLONG_M")];
  const names = ["LU_INDEX", "HGT_M", "SOILTEMP", "SCT_DOM", "LANDMASK"];
  for (const [r, c] of [[0, 0], [1, 2], [2, 3]]) {
    const { summary } = await run("raster.remoteZarrPoint", { ...store, variables: names, lat: lats[r][c], lon: lons[r][c] });
    const got = summary.points[0];
    assert.deepEqual(got.cell, [rows[0] + r, columns[0] + c]);
    assert.deepEqual(got.values, Object.fromEntries(names.map((v) => [v, [Number(corner(v)[r][c].toPrecision(7))]])));
    assert.deepEqual(summary.times, []);
  }
  // July's green fraction and leaf area, the seventh of twelve months.
  const july = (name) => expected.windows.find((x) => x.variable === name && x.lead[1] === 6).corner[0][0];
  const { summary } = await run("raster.remoteZarrPoint", { ...store, variables: ["GREENFRAC", "LAI12M"], lat: lats[0][0], lon: lons[0][0], select: { month: 6 } });
  assert.deepEqual(summary.points[0].values, { GREENFRAC: [Number(july("GREENFRAC").toPrecision(7))], LAI12M: [Number(july("LAI12M").toPrecision(7))] });
  // One value costs one chunk of whole rows, about 1 MB of the 9.6 GB.
  assert.ok(summary.chunks === 2 && summary.remote.bytes < 2.2e6, JSON.stringify(summary.remote));
});

test("geo_em_CONUS as a store: a lon/lat box over eastern Iowa is the file's own cells", { skip: !live }, async () => {
  const store = { url: expected.url, format: "netcdf3" };
  const corner = (name) => expected.windows.find((x) => x.variable === name && x.lead.length === 1).corner;
  const [lats, lons] = [corner("XLAT_M"), corner("XLONG_M")];
  // A box 100 m around the centres of the first three rows and four columns kept.
  const flat = (a) => a.flat();
  const bbox = [Math.min(...flat(lons)) - 0.001, Math.min(...flat(lats)) - 0.001, Math.max(...flat(lons)) + 0.001, Math.max(...flat(lats)) + 0.001];
  const res = await run("raster.remoteZarrWindow", { ...store, variables: ["LU_INDEX", "HGT_M"], bbox });
  assert.deepEqual([res.descriptor.shape, res.summary.bands], [[3, 4], 2]);
  const g = await grid(res.bytes);
  // North-up: the top row is the third row kept.
  assert.deepEqual([...g.dem], [2, 1, 0].flatMap((r) => corner("LU_INDEX")[r]));
  near(g.geoTransform[1], 1000);
  const [lon, lat] = proj4(res.summary.crs, "EPSG:4326", [g.geoTransform[0] + 500, g.geoTransform[3] - 500]);
  near(lat, lats[2][0], 2e-5);
  near(lon, lons[2][0], 2e-5);
});
