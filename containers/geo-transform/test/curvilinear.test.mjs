// Curvilinear grids: a grid whose cells are placed by two-dimensional latitude and
// longitude arrays, read by its cell centres. First the cell lookup with no file
// (src/ops/curvgrid.mjs), against every cell tried in turn; then the gridded-file ops on the
// fixtures of test/generate/grids.py: a grid turned 25 degrees with stretched columns, in NetCDF
// and Zarr, whose every value names the cell it came from, the WRF-like grid, and a grid with
// nothing to place it by. The same files go through run_geo_op by handle in the geo spec suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getOp } from "../src/ops/index.mjs";
import { decodeDem } from "../src/ops/rasterio.mjs";
import { curvGrid, distanceKm } from "../src/ops/curvgrid.mjs";
import { STORM, ROTATED, POLAR, fixtureBytes } from "./grid-fixtures.mjs";

const run = (id, params, data) => getOp(id)({ params, inputs: { data } });

/** The rotated grid's centres as the file stores them, and the nearest of them to a point by
 *  trying every one: what the lookup has to agree with. */
const R = ROTATED;
const LAT = new Float64Array(R.ny * R.nx), LON = new Float64Array(R.ny * R.nx);
for (let j = 0; j < R.ny; j++) for (let i = 0; i < R.nx; i++) ({ lat: LAT[j * R.nx + i], lon: LON[j * R.nx + i] } = R.centre(j, i));
function nearestByTrying(lat, lon, lats = LAT, lons = LON) {
  let best = -1, km = Infinity;
  for (let c = 0; c < lats.length; c++) {
    const d = distanceKm(lat, lon, lats[c], lons[c]);
    if (d < km) { km = d; best = c; }
  }
  // A point on the boundary of two cells is as near one centre as the other: the lookup, which
  // measures on a plane, may take either. Every cell within 10 m of the nearest is one of them.
  const cells = [];
  for (let c = 0; c < lats.length; c++) if (distanceKm(lat, lon, lats[c], lons[c]) <= km + 0.01) cells.push(c);
  return { cell: best, km, cells };
}

// ── the lookup ───────────────────────────────────────────────────────────────────

test("the grid says its size, its extent and the spacing of its centres", () => {
  const g = curvGrid(LAT, LON, R.ny, R.nx);
  assert.deepEqual([g.width, g.height, g.curvilinear], [16, 12, true]);
  // The rows are 0.08 degrees apart (8.9 km); the columns 0.1 degrees and stretching (median 9.6 to 11 km).
  assert.ok(Math.abs(g.cell[1] - 8.9) < 0.4 && g.cell[0] > 9 && g.cell[0] < 11.5, JSON.stringify(g.cell));
  // The extent holds every centre, and no more than about half a cell beyond the outermost.
  const [w, s, e, n] = g.bbox;
  for (let c = 0; c < LAT.length; c++) assert.ok(LON[c] > w && LON[c] < e && LAT[c] > s && LAT[c] < n);
  assert.ok(Math.min(...LAT) - s < 0.08 && n - Math.max(...LAT) < 0.08, JSON.stringify(g.bbox));
});

test("a point is answered by the cell whose centre is nearest, and off the grid by none", () => {
  const g = curvGrid(LAT, LON, R.ny, R.nx);
  for (let j = 0; j < R.ny; j++) {
    for (let i = 0; i < R.nx; i++) {
      const c = R.centre(j, i);
      const at = g.locate(c.lat, c.lon);
      assert.deepEqual([at?.j, at?.i], [j, i], `the centre of (${j}, ${i})`);
      assert.ok(at.km < 0.001 && Math.abs(at.location.lat - c.lat) < 1e-6 && Math.abs(at.location.lon - c.lon) < 1e-6);
      // A third of the way to the next cell along each side is still this cell.
      if (i + 1 < R.nx && j + 1 < R.ny) {
        const a = R.centre(j, i + 1), b = R.centre(j + 1, i);
        const off = g.locate(c.lat + (a.lat - c.lat) / 3 + (b.lat - c.lat) / 3, c.lon + (a.lon - c.lon) / 3 + (b.lon - c.lon) / 3);
        assert.deepEqual([off?.j, off?.i], [j, i], `a third of the way from (${j}, ${i})`);
      }
    }
  }
  // The corners of the extent that the turned grid does not reach, and places far from it.
  const [w, s, e, n] = g.bbox;
  for (const [lat, lon] of [[s + 0.02, e - 0.02], [n - 0.02, w + 0.02], [45, -93], [40.5, -80], [-40.5, 87], [40.5, 87]]) {
    assert.equal(g.locate(lat, lon), null, `(${lat}, ${lon}) is not on the grid`);
  }
});

test("a box is filled from the nearest centres: every cell agrees with trying them all", () => {
  const g = curvGrid(LAT, LON, R.ny, R.nx);
  const bbox = [-93.6, 39.8, -91.2, 41.8], width = 60, height = 50;
  const plan = g.plan(bbox, width, height);
  let on = 0, off = 0;
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const lat = bbox[3] - ((r + 0.5) * (bbox[3] - bbox[1])) / height, lon = bbox[0] + ((c + 0.5) * (bbox[2] - bbox[0])) / width;
      const want = nearestByTrying(lat, lon), got = plan.map[r * width + c];
      if (got < 0) {
        off++;
        // Left out only when it is further from every centre than half a cell's side.
        assert.ok(want.km > 4, `(${lat}, ${lon}) is ${want.km.toFixed(2)} km from cell ${want.cell} and was left out`);
        continue;
      }
      on++;
      const j = plan.j + Math.floor(got / plan.w), i = plan.i + (got % plan.w);
      assert.ok(want.cells.includes(j * R.nx + i), `(${lat}, ${lon}): cell ${j * R.nx + i}, and the nearest is ${want.cells}`);
      // Taken only within a cell's reach of its centre: half its diagonal, 8 km on this grid.
      assert.ok(want.km < 8.5, `(${lat}, ${lon}) is ${want.km.toFixed(2)} km from its cell`);
    }
  }
  // The box is wider than the grid, which is turned in it: both kinds of cell are there.
  assert.ok(on > 1000 && off > 500, `${on} on the grid, ${off} off it`);
  assert.deepEqual([plan.j, plan.i, plan.h, plan.w], [0, 0, R.ny, R.nx], "the whole grid is the window read");
  // A box that misses the grid has no plan.
  assert.equal(g.plan([-80, 30, -79, 31], 10, 10), null);
});

test("a grid across the date line, and one stored 0 to 360, are found from either way of writing a longitude", () => {
  // 10 columns of half a degree from 177.75 E to 177.75 W, written -180 to 180.
  const ny = 4, nx = 10, lats = new Float64Array(ny * nx), east = new Float64Array(ny * nx), west = new Float64Array(ny * nx);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const lon = 177.75 + 0.5 * i;
    lats[j * nx + i] = 50 + 0.5 * j;
    east[j * nx + i] = lon > 180 ? lon - 360 : lon;
    west[j * nx + i] = lon;
  }
  for (const lons of [east, west]) {
    const g = curvGrid(lats, lons, ny, nx);
    // Its extent is five degrees wide, not the whole circle.
    assert.ok(g.bbox[2] - g.bbox[0] < 6, JSON.stringify(g.bbox));
    for (const [lon, i] of [[179.75, 4], [-179.75, 5], [180.25, 5], [-177.8, 9], [177.8, 0]]) {
      const at = g.locate(50.5, lon);
      assert.deepEqual([at?.j, at?.i], [1, i], `longitude ${lon}`);
      assert.ok(at.location.lon >= -180 && at.location.lon <= 180, `reported as ${at.location.lon}`);
    }
    assert.equal(g.locate(50.5, 0), null);
  }
  // A grid over Iowa stored as 267 to 270.
  const lons360 = Float64Array.from(LON, (v) => v + 360);
  const g = curvGrid(LAT, lons360, R.ny, R.nx);
  const c = R.centre(5, 7);
  assert.deepEqual([g.locate(c.lat, c.lon)?.j, g.locate(c.lat, c.lon + 360)?.i], [5, 7]);
  assert.ok(Math.abs(g.locate(c.lat, c.lon).location.lon - c.lon) < 1e-6);
});

test("a cell with no latitude or longitude has no place, and the rest of the grid is read", () => {
  // Cells (5, 6) to (6, 8) of the turned grid, missing as NaN and as a fill value, as a model
  // that masks its land writes them.
  const lat = Float64Array.from(LAT), lon = Float64Array.from(LON);
  const gone = [[5, 6], [5, 7], [5, 8], [6, 6], [6, 7], [6, 8]];
  gone.forEach(([j, i], k) => { lat[j * R.nx + i] = k % 2 ? NaN : 9.969209968386869e36; lon[j * R.nx + i] = k % 2 ? NaN : 9.969209968386869e36; });
  const g = curvGrid(lat, lon, R.ny, R.nx);
  assert.equal(g.missing, 6);
  // Where a missing cell would have been, no cell answers: a neighbour's centre is a whole cell away.
  for (const [j, i] of gone) assert.equal(g.locate(R.centre(j, i).lat, R.centre(j, i).lon), null, `(${j}, ${i})`);
  // Every other cell is found at its centre, the hole's neighbours among them.
  for (let j = 0; j < R.ny; j++) for (let i = 0; i < R.nx; i++) {
    if (gone.some(([a, b]) => a === j && b === i)) continue;
    const at = g.locate(R.centre(j, i).lat, R.centre(j, i).lon);
    assert.deepEqual([at?.j, at?.i], [j, i], `(${j}, ${i})`);
  }
  // A box over it leaves the hole empty and takes no value from across it.
  const plan = g.plan([-93.4, 39.9, -91.4, 41.6], 40, 34);
  const taken = new Set(Array.from(plan.map).filter((c) => c >= 0).map((c) => (plan.j + Math.floor(c / plan.w)) * R.nx + plan.i + (c % plan.w)));
  for (const [j, i] of gone) assert.ok(!taken.has(j * R.nx + i), `a box cell took the missing (${j}, ${i})`);
  // No cell placed at all, or too few values, is no grid.
  assert.equal(curvGrid(Float64Array.from(LAT, (v) => v + 60), LON, R.ny, R.nx), null, "latitudes past 90");
  assert.equal(curvGrid(new Float64Array(R.ny * R.nx).fill(NaN), LON, R.ny, R.nx), null);
  assert.equal(curvGrid(LAT.subarray(0, 10), LON, R.ny, R.nx), null, "too few values");
});

test("a grid over a pole is found at the pole, across the date line and all the way round", () => {
  const n = POLAR.n, lat = new Float64Array(n * n), lon = new Float64Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) ({ lat: lat[j * n + i], lon: lon[j * n + i] } = POLAR.centre(j, i));
  const g = curvGrid(lat, lon, n, n);
  // Every longitude, and up to the pole: its outermost centres are 1,414 km from it, at 77.3 north.
  assert.deepEqual([g.bbox[0], g.bbox[2], g.bbox[3]], [-180, 180, 90]);
  assert.ok(g.bbox[1] > 76 && g.bbox[1] < 77.3, String(g.bbox[1]));
  assert.ok(Math.abs(g.cell[0] - 100) < 0.5 && Math.abs(g.cell[1] - 100) < 0.5, JSON.stringify(g.cell));
  // The pole, at any longitude, is the middle cell.
  for (const qlon of [0, 137, -90, 180]) assert.deepEqual([g.locate(90, qlon)?.j, g.locate(90, qlon)?.i], [10, 10], `the pole at longitude ${qlon}`);
  // Every cell at its own centre, and a third of the way toward the next, whichever side of the date line.
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const c = POLAR.centre(j, i), at = g.locate(c.lat, c.lon);
    assert.deepEqual([at?.j, at?.i], [j, i], `(${j}, ${i})`);
    assert.ok(at.km < 0.001);
  }
  const west = g.locate(85, 179.5), east = g.locate(85, -179.5);
  assert.deepEqual([west.j, west.i], [east.j, east.i]);
  assert.deepEqual([west.j, west.i], [10, 4], "on the date line, 556 km from the pole");
  // Against trying every cell: a ring of points round the pole and a box across the date line.
  for (let k = 0; k < 360; k += 7) {
    for (const qlat of [89.5, 86, 82, 78.5]) {
      const want = nearestByTrying(qlat, k, lat, lon), at = g.locate(qlat, k);
      // The grid is a square: 78.5 north is on it toward its corners and past its sides (81 north).
      if (want.km < 50) assert.ok(at && want.cells.includes(at.j * n + at.i), `(${qlat}, ${k})`);
      else if (want.km > 75) assert.equal(at, null, `(${qlat}, ${k}) is ${want.km.toFixed(0)} km from the nearest centre`);
    }
  }
  const plan = g.plan([150, 78, 210, 88], 30, 20);
  let on = 0;
  for (let r = 0; r < 20; r++) for (let c = 0; c < 30; c++) {
    const got = plan.map[r * 30 + c];
    const want = nearestByTrying(88 - (r + 0.5) * 0.5, 150 + (c + 0.5) * 2, lat, lon);
    // The box runs past the square's side (81 north on the date line): those cells are left out.
    if (got < 0) { assert.ok(want.km > 50, `row ${r}, column ${c} left out at ${want.km.toFixed(0)} km`); continue; }
    on++;
    assert.ok(want.cells.includes((plan.j + Math.floor(got / plan.w)) * n + plan.i + (got % plan.w)), `row ${r}, column ${c}`);
  }
  assert.ok(on > 400 && on < 600, `${on} of 600 cells of a box across the date line`);
  // South of its edge is off it.
  assert.equal(g.locate(70, 45), null);
  assert.equal(g.locate(-90, 0), null);
});

test("a grid that goes all the way round has no edge in longitude", () => {
  // Two-degree cells over the whole globe, as two-dimensional arrays.
  const ny = 90, nx = 180, lat = new Float64Array(ny * nx), lon = new Float64Array(ny * nx);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { lat[j * nx + i] = -89 + 2 * j; lon[j * nx + i] = -179 + 2 * i; }
  const g = curvGrid(lat, lon, ny, nx);
  assert.deepEqual(g.bbox, [-180, -90, 180, 90]);
  // Between its last column and its first, either side of the date line.
  assert.deepEqual([g.locate(11, 179.9)?.i, g.locate(11, -179.9)?.i, g.locate(11, 180.2)?.i], [179, 0, 0]);
  assert.deepEqual([g.locate(-89.9, 12)?.j, g.locate(89.9, 12)?.j], [0, 89]);
  assert.deepEqual([g.locate(40.3, -91.2)?.j, g.locate(40.3, -91.2)?.i], [65, 44]);
});

test("a large grid is searched through its buckets, not cell by cell", () => {
  // A million cells of 0.01 degrees, turned 30 degrees; a 400 × 400 box is 160,000 lookups.
  const n = 1000, lats = new Float64Array(n * n), lons = new Float64Array(n * n), a = Math.PI / 6;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    lats[j * n + i] = 30 + 0.01 * (i * Math.sin(a) + j * Math.cos(a));
    lons[j * n + i] = -100 + 0.01 * (i * Math.cos(a) - j * Math.sin(a));
  }
  const g = curvGrid(lats, lons, n, n);
  const t = Date.now();
  const plan = g.plan([-102, 32, -96, 40], 400, 400);
  const ms = Date.now() - t;
  assert.ok(ms < 5000, `${ms} ms`);
  // Spot checks against trying every cell.
  for (const [r, c] of [[200, 200], [10, 390], [399, 150], [120, 60]]) {
    const lat = 40 - ((r + 0.5) * 8) / 400, lon = -102 + ((c + 0.5) * 6) / 400;
    const want = nearestByTrying(lat, lon, lats, lons), got = plan.map[r * 400 + c];
    if (got >= 0) assert.ok(want.cells.includes((plan.j + Math.floor(got / plan.w)) * n + plan.i + (got % plan.w)), `(${lat}, ${lon})`);
    else assert.ok(want.km > 0.5, `(${lat}, ${lon}) left out at ${want.km} km`);
  }
});

// ── the ops ──────────────────────────────────────────────────────────────────────

for (const [format, name] of Object.entries(R.files)) {
  test(`${format}: raster.info lists a curvilinear grid's variable, steps, extent and spacing`, async () => {
    const { summary } = await run("raster.info", {}, await fixtureBytes(name));
    assert.deepEqual(summary.variables.map((v) => [v.name, v.units, v.steps, v.first, v.last]), [["tas", "K", 2, R.times[0], R.times[1]]]);
    assert.deepEqual([summary.grid.width, summary.grid.height, summary.grid.crs], [16, 12, "lon/lat, each cell placed by lat and lon"]);
    assert.match(summary.grid.cellUnits, /km between cell centers/);
    const [w, s, e, n] = summary.bbox;
    assert.ok(w < Math.min(...LON) && e > Math.max(...LON) && s < Math.min(...LAT) && n > Math.max(...LAT), JSON.stringify(summary.bbox));
    assert.match(summary.note, /The grid is curvilinear: each cell's place is in the arrays lat and lon.*nothing is interpolated/);
  });

  test(`${format}: raster.extractPoint gives the nearest cell's values, where it is, and how far`, async () => {
    const data = await fixtureBytes(name);
    for (const [j, i] of [[5, 7], [0, 0], [11, 15], [3, 12]]) {
      const c = R.centre(j, i);
      const { summary } = await run("raster.extractPoint", { variable: "tas", lat: c.lat, lon: c.lon }, data);
      assert.deepEqual(summary.timeseries, [{ time: R.times[0], value: R.value(0, j, i) }, { time: R.times[1], value: R.value(1, j, i) }], `cell (${j}, ${i})`);
      assert.ok(Math.abs(summary.location.lat - c.lat) < 1e-6 && Math.abs(summary.location.lon - c.lon) < 1e-6);
    }
    // 3 km east of a centre is that cell, and the reply says how far its centre is.
    const c = R.centre(5, 7);
    const near = await run("raster.extractPoint", { variable: "tas", lat: c.lat, lon: c.lon + 0.035, t1: 1 }, data);
    assert.deepEqual(near.summary.timeseries, [{ time: R.times[1], value: R.value(1, 5, 7) }]);
    assert.match(near.summary.note, /curvilinear: these are the values of the cell whose center is nearest the point, 2\.9\d km from it/);
    // Inside the extent and off the turned grid; and far from it.
    await assert.rejects(run("raster.extractPoint", { variable: "tas", lat: 39.99, lon: -91.5 }, data), /\(39\.99, -91\.5\) is outside this file's grid, which covers lon -93\.4/);
    await assert.rejects(run("raster.extractPoint", { variable: "tas", lat: 2, lon: 3 }, data), /outside this file's grid/);
  });

  test(`${format}: raster.extractGrid and aggregateGrid fill a box from the nearest centres`, async () => {
    const data = await fixtureBytes(name);
    const bbox = [-93.4, 39.9, -91.4, 41.6], width = 25, height = 20;
    const cellOf = (r, c) => {
      const lat = bbox[3] - ((r + 0.5) * (bbox[3] - bbox[1])) / height, lon = bbox[0] + ((c + 0.5) * (bbox[2] - bbox[0])) / width;
      return nearestByTrying(lat, lon);
    };
    const one = await run("raster.extractGrid", { variable: "tas", bbox, size: [width, height], t1: 1 }, data);
    const sum = await run("raster.aggregateGrid", { variable: "tas", bbox, size: [width, height], fn: "sum", t1: 0, t2: 1 }, data);
    const [g1, g2] = [await decodeDem(one.bytes), await decodeDem(sum.bytes)];
    assert.deepEqual([g1.width, g1.height], [width, height]);
    let on = 0, off = 0;
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        const want = cellOf(r, c), v = g1.dem[r * width + c];
        if (Number.isNaN(v)) { off++; assert.ok(want.km > 4, `row ${r}, column ${c}: left out at ${want.km.toFixed(2)} km`); continue; }
        on++;
        const cell = want.cells.find((k) => R.value(1, Math.floor(k / R.nx), k % R.nx) === v);
        assert.ok(cell !== undefined, `row ${r}, column ${c}: ${v} is not the value of the nearest cell (${want.cells})`);
        const j = Math.floor(cell / R.nx), i = cell % R.nx;
        assert.equal(g2.dem[r * width + c], R.value(0, j, i) + R.value(1, j, i), `the sum at row ${r}, column ${c}`);
      }
    }
    assert.ok(on > 150 && off > 100, `${on} cells on the grid, ${off} off it`);
    assert.match(one.summary.note, new RegExp(`${off} of ${width * height} cells are no-data`));
    await assert.rejects(run("raster.extractGrid", { variable: "tas", bbox: [-80, 30, -79, 31], size: [4, 4] }, data), /does not overlap this file's grid/);
  });

  test(`${format}: raster.trim keeps a curvilinear grid's steps and its place, and refuses a box`, async () => {
    const data = await fixtureBytes(name);
    const cut = await run("raster.trim", { variables: ["tas"], t1: 1, t2: 1 }, data);
    assert.deepEqual(cut.summary.steps, [{ variable: "tas", from: R.times[1], to: R.times[1], count: 1 }]);
    // The result is still placed by its lat and lon arrays: the same extent, and the same cell at a point.
    const [before, after] = [await run("raster.info", {}, data), await run("raster.info", {}, cut.bytes)];
    assert.deepEqual(after.summary.bbox, before.summary.bbox);
    assert.deepEqual(after.summary.variables.map((v) => [v.name, v.steps, v.first]), [["tas", 1, R.times[1]]]);
    const c = R.centre(8, 3);
    const { summary } = await run("raster.extractPoint", { variable: "tas", lat: c.lat, lon: c.lon }, cut.bytes);
    assert.deepEqual(summary.timeseries, [{ time: R.times[1], value: R.value(1, 8, 3) }]);
    await assert.rejects(run("raster.trim", { variables: ["tas"], bbox: [-93, 40, -92, 41] }, data), /cannot cut this (NetCDF4|Zarr) file to a box: its grid is curvilinear.*Use raster\.extractGrid for the box/);
  });
}

test("a grid as WRF writes it (XLAT and XLONG, no time coordinate) is read by its cell centres", async () => {
  // curvilinear.nc: T2(Time, south_north, west_east), the storm's cells with each centre moved:
  // XLAT = lat + 0.01 lon, XLONG = lon + 0.01 lat, both on Time as well, as WRF writes them. Its
  // rows are stored south first. QV is on two levels too: T2's value, plus 100 on the upper one.
  const data = await fixtureBytes("curvilinear.nc");
  const { summary } = await run("raster.info", {}, data);
  // XLAT and XLONG place the cells and are not variables; QV's steps are its times by its levels.
  // The dates are WRF's Times, text on the Time dimension ("2024-06-01_00:00:00").
  assert.deepEqual(summary.variables.map((v) => [v.name, v.units, v.steps, v.first, v.last]), [["T2", "K", 3, STORM.times[0], STORM.times[2]], ["QV", "1", 6, STORM.times[0], STORM.times[2]]]);
  assert.deepEqual([summary.grid.width, summary.grid.height, summary.grid.crs], [6, 4, "lon/lat, each cell placed by XLAT and XLONG"]);
  assert.match(summary.note, /The grid is curvilinear.*XLAT and XLONG/);
  assert.doesNotMatch(summary.note, /dates could not be read/);
  for (const [row, col] of [[0, 0], [1, 2], [3, 5]]) {
    const c = STORM.centre(row, col);
    const got = await run("raster.extractPoint", { variable: "T2", lat: c.lat + 0.01 * c.lon, lon: c.lon + 0.01 * c.lat }, data);
    assert.deepEqual(got.summary.timeseries.map((p) => p.value), [0, 1, 2].map((t) => STORM.temp(t, row, col)), `row ${row}, column ${col}`);
  }
  // A variable on levels: a step per time and level, the time outermost, on the same cells.
  const c12 = STORM.centre(1, 2), at12 = { lat: c12.lat + 0.01 * c12.lon, lon: c12.lon + 0.01 * c12.lat };
  const levels = await run("raster.extractPoint", { variable: "QV", ...at12 }, data);
  assert.deepEqual(levels.summary.timeseries.map((p) => p.value), [0, 1, 2].flatMap((t) => [STORM.temp(t, 1, 2), STORM.temp(t, 1, 2) + 100]));
  const upper = await run("raster.extractGrid", { variable: "QV", bbox: [at12.lon - 0.01, at12.lat - 0.01, at12.lon + 0.01, at12.lat + 0.01], size: [1, 1], t1: 3 }, data);
  assert.equal((await decodeDem(upper.bytes)).dem[0], STORM.temp(1, 1, 2) + 100, "step 3 is time 1, level 1");
  const mean = await run("raster.aggregateGrid", { variable: "QV", bbox: [at12.lon - 0.01, at12.lat - 0.01, at12.lon + 0.01, at12.lat + 0.01], size: [1, 1], fn: "mean", t1: 0, t2: 5 }, data);
  assert.equal((await decodeDem(mean.bytes)).dem[0], STORM.temp(1, 1, 2) + 50, "the mean of its six steps");
  // Its steps have dates: a step is picked by one, and a level variable's two fields share it.
  const dated = await run("raster.extractPoint", { variable: "T2", ...at12, date: "2024-06-01T01:00Z" }, data);
  assert.deepEqual(dated.summary.timeseries, [{ time: STORM.times[1], value: STORM.temp(1, 1, 2) }]);
  assert.deepEqual(levels.summary.timeseries.map((p) => p.time), STORM.times.flatMap((t) => [t, t]));
  // Cut by date, and by a step of the level variable: its time is kept whole, both levels.
  const cut = await run("raster.trim", { variables: ["T2"], dateRange: [STORM.times[1], STORM.times[2]] }, data);
  assert.deepEqual(cut.summary.steps, [{ variable: "T2", from: STORM.times[1], to: STORM.times[2], count: 2 }]);
  const back = await run("raster.extractPoint", { variable: "T2", ...at12 }, cut.bytes);
  assert.deepEqual(back.summary.timeseries, [1, 2].map((t) => ({ time: STORM.times[t], value: STORM.temp(t, 1, 2) })));
  const level = await run("raster.trim", { variables: ["QV"], t1: 3, t2: 3 }, data);
  assert.deepEqual(level.summary.steps, [{ variable: "QV", from: STORM.times[1], to: STORM.times[1], count: 2 }]);
  assert.match(level.summary.note, /'QV' has 2 fields at each time \(levels\): every one of them is kept at the times asked for/);
  const kept = await run("raster.extractPoint", { variable: "QV", ...at12 }, level.bytes);
  assert.deepEqual(kept.summary.timeseries.map((p) => p.value), [STORM.temp(1, 1, 2), STORM.temp(1, 1, 2) + 100]);
  // Read as if its rows and columns were degrees, (2, 3) would be one of its 6 by 4 cells. It is in the Atlantic.
  await assert.rejects(run("raster.extractPoint", { variable: "T2", lat: 2, lon: 3 }, data), /\(2, 3\) is outside this file's grid/);
  // The storm's own cell centres are not this grid's. (40.25, -91.25) is the storm's row 3,
  // column 3; here the nearest centre is that of row 1, column 2, moved to (40.3325, -91.3375).
  const moved = await run("raster.extractPoint", { variable: "T2", lat: 40.25, lon: -91.25, t1: 0, t2: 0 }, data);
  assert.equal(moved.summary.timeseries[0].value, STORM.temp(0, 1, 2));
  // The file holds its centres as 32-bit numbers, so to five places.
  const { lat, lon } = moved.summary.location;
  assert.ok(Math.abs(lat - 40.3325) < 1e-5 && Math.abs(lon - -91.3375) < 1e-5, JSON.stringify(moved.summary.location));
  const grid = await run("raster.extractGrid", { variable: "T2", bbox: [-92.6, 39.4, -89.6, 40.8], size: [6, 3], t1: 2 }, data);
  const g = await decodeDem(grid.bytes);
  assert.ok(Array.from(g.dem).filter((v) => !Number.isNaN(v)).every((v) => v >= STORM.temp(2, 0, 0) && v <= STORM.temp(2, 3, 5)), Array.from(g.dem).join(" "));
});

test("a grid with nothing to place it by is listed, and not read by place", async () => {
  // bare.nc: T(y, x), no coordinate for y or x and no latitude or longitude arrays.
  const data = await fixtureBytes("bare.nc");
  const { summary } = await run("raster.info", {}, data);
  assert.deepEqual(summary.variables.map((v) => [v.name, v.units, v.steps]), [["T", "K", 1]]);
  assert.equal(summary.bbox, null);
  assert.deepEqual([summary.grid.width, summary.grid.height, summary.grid.cell], [6, 4, null]);
  assert.match(summary.note, /no coordinate for its columns and rows, and no latitude and longitude arrays.*no point or box can be read/);
  const refusal = /grid has no coordinate for its columns and rows, and no latitude and longitude arrays that place every one of its cells, so a point or a box can't be found on it/;
  await assert.rejects(run("raster.extractPoint", { variable: "T", lat: 41, lon: -92 }, data), refusal);
  // A point whose numbers would land on its 6 by 4 cells if they were taken for degrees.
  await assert.rejects(run("raster.extractPoint", { variable: "T", lat: 2, lon: 3 }, data), refusal);
  await assert.rejects(run("raster.extractGrid", { variable: "T", bbox: STORM.bbox, size: [6, 4] }, data), refusal);
  await assert.rejects(run("raster.aggregateGrid", { variable: "T", bbox: STORM.bbox, size: [6, 4], t1: 0, t2: 0 }, data), refusal);
});

test("a grid over the North Pole with cells that have no place is read through the ops", async () => {
  // polar.nc: 21 by 21 cells of 100 km, cell (10, 10) on the pole, cell (j, i) holding 100 j + i;
  // rows 2 to 4 of columns 14 to 17 have no latitude or longitude.
  const data = await fixtureBytes("polar.nc");
  const { summary } = await run("raster.info", {}, data);
  assert.deepEqual([summary.bbox[0], summary.bbox[2], summary.bbox[3], summary.grid.width, summary.grid.height], [-180, 180, 90, 21, 21]);
  assert.match(summary.note, /The grid is curvilinear.*12 of its 441 cells have no latitude or longitude and are left out/);
  const value = async (lat, lon) => (await run("raster.extractPoint", { variable: "ice", lat, lon }, data)).summary.timeseries[0].value;
  assert.equal(await value(90, 0), POLAR.value(10, 10));
  assert.equal(await value(90, -123), POLAR.value(10, 10));
  // Either side of the date line.
  assert.deepEqual([await value(85, 179.5), await value(85, -179.5)], [POLAR.value(10, 4), POLAR.value(10, 4)]);
  for (const [j, i] of [[0, 0], [20, 20], [3, 9], [15, 2], [1, 14], [5, 17]]) {
    const c = POLAR.centre(j, i);
    assert.equal(await value(c.lat, c.lon), POLAR.value(j, i), `(${j}, ${i})`);
  }
  // Where a cell has no place, and south of the grid's edge.
  const hole = POLAR.centre(3, 15);
  await assert.rejects(run("raster.extractPoint", { variable: "ice", lat: hole.lat, lon: hole.lon }, data), /outside this file's grid, which covers lon -180 to 180/);
  await assert.rejects(run("raster.extractPoint", { variable: "ice", lat: 70, lon: 45 }, data), /outside this file's grid/);
  // A box across the date line: every cell with a value is its nearest centre's, and none is a missing cell's.
  const n = POLAR.n, lat = new Float64Array(n * n), lon = new Float64Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const c = POLAR.centre(j, i);
    lat[j * n + i] = POLAR.masked(j, i) ? NaN : c.lat;
    lon[j * n + i] = POLAR.masked(j, i) ? NaN : c.lon;
  }
  const bbox = [-180, 78, 180, 90], width = 72, height = 12;
  const grid = await decodeDem((await run("raster.extractGrid", { variable: "ice", bbox, size: [width, height] }, data)).bytes);
  let on = 0;
  for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
    const v = grid.dem[r * width + c];
    if (Number.isNaN(v)) continue;
    on++;
    const j = Math.floor(v / 100), i = v % 100;
    assert.ok(!POLAR.masked(j, i), `row ${r}, column ${c} holds the missing cell (${j}, ${i})`);
    // Among the placed cells, the nearest.
    let best = -1, km = Infinity;
    const qlat = 90 - (r + 0.5), qlon = -180 + (c + 0.5) * 5;
    for (let k = 0; k < n * n; k++) { if (Number.isNaN(lat[k])) continue; const d = distanceKm(qlat, qlon, lat[k], lon[k]); if (d < km) { km = d; best = k; } }
    assert.ok(Math.abs(distanceKm(qlat, qlon, lat[j * n + i], lon[j * n + i]) - km) < 0.01, `row ${r}, column ${c}: cell (${j}, ${i}), nearest is ${best}`);
  }
  assert.ok(on > 700, `${on} of ${width * height} cells`);
});
