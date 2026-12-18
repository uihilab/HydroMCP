// The NetCDF and Zarr files GDAL reads in place of SciWrid: variables on two time
// axes, and a grid on projected coordinates. Each answer is the number the fixture was built
// from (test/grid-fixtures.mjs, written by test/generate/grids.py with netCDF-C and zarr-python);
// the projected cells' places are ecCodes' and proj4js's, not GDAL's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm } from "node:fs/promises";
import proj4 from "proj4";
import { getOp } from "../src/ops/index.mjs";
import { decodeDem, gdal, tmp } from "../src/ops/rasterio.mjs";
import { decodeTimes, openCf } from "../src/ops/gdalgrid.mjs";
import { STORM, CLOCKS, LCC, fixtureBytes } from "./grid-fixtures.mjs";

const run = (id, params, data) => getOp(id)({ params, inputs: { data } });
const series = async (params, data) => (await run("raster.extractPoint", params, data)).summary.timeseries.map((p) => [p.time, p.value]);
const H = CLOCKS.hour;

/** The sizes GDAL's multidimensional reader gives a variable's dimensions in a NetCDF or Zarr file. */
async function sizes(bytes, format, variable) {
  const path = tmp(format === "zarr" ? ".zarr.zip" : ".nc");
  await writeFile(path, bytes);
  try {
    const ds = gdal.open(format === "zarr" ? `/vsizip/${path}` : path, "mr");
    try {
      return ds.root.arrays.get(variable).dimensions.map((d) => d.size);
    } finally {
      ds.close();
    }
  } finally {
    await rm(path, { force: true });
  }
}

for (const [format, file] of Object.entries(CLOCKS.files)) {
  const bytes = () => fixtureBytes(file);
  const at = STORM.centre(1, 3);

  test(`${format}, two time axes: each variable has its own steps and times`, async () => {
    const data = await bytes();
    const { summary } = await run("raster.info", {}, data);
    // Before: the NetCDF's soil was given the hourly axis's first four times, 00:00 to 03:00.
    assert.deepEqual(summary.variables.map((v) => [v.name, v.units, v.steps, v.first, v.last]), [["precip", "mm", 8, H(0), H(7)], ["soil", "kg m-2", 4, H(0), H(9)]]);
    assert.deepEqual(summary.bbox, STORM.bbox);
    assert.equal(summary.times.count, 9, "the hours 0 to 7, and 9");
    // Before: one value came back for the NetCDF's soil, not four.
    assert.deepEqual(await series({ variable: "soil", ...at }, data), [0, 1, 2, 3].map((k) => [H(3 * k), CLOCKS.soil(k, 1, 3)]));
    assert.deepEqual(await series({ variable: "soil", ...at, date: "2024-06-01T06:00Z" }, data), [[H(6), CLOCKS.soil(2, 1, 3)]]);
    assert.deepEqual(await series({ variable: "precip", ...at, dateRange: ["2024-06-01T05:00Z", "2024-06-01T09:00Z"] }, data), [5, 6, 7].map((t) => [H(t), CLOCKS.precip(t, 1, 3)]));
    const grid = await run("raster.extractGrid", { variable: "soil", bbox: STORM.bbox, width: 6, height: 4, date: "2024-06-01T09:00Z" }, data);
    const g = await decodeDem(grid.bytes);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 6; c++) assert.equal(g.dem[r * 6 + c], CLOCKS.soil(3, r, c), `soil at 09:00 (${r},${c})`);
  });

  test(`${format}, two time axes: raster.trim cuts each variable on its own axis`, async () => {
    const data = await bytes();
    // 02:00 to 06:00 is five hourly steps and two three-hourly ones. Before: the NetCDF was
    // refused ("Non numeric bound"), and the Zarr's soil came out as 06:00 and 09:00, the hourly
    // steps 2 to 6 counted on its own axis, with the reply saying 03:00 to 06:00.
    const res = await run("raster.trim", { variables: ["precip", "soil"], dateRange: ["2024-06-01T02:00Z", "2024-06-01T06:00Z"] }, data);
    assert.deepEqual(res.summary.steps, [
      { variable: "precip", from: H(2), to: H(6), count: 5 },
      { variable: "soil", from: H(3), to: H(6), count: 2 },
    ]);
    assert.equal(res.summary.note, undefined);
    assert.deepEqual(await series({ variable: "precip", ...at }, res.bytes), [2, 3, 4, 5, 6].map((t) => [H(t), CLOCKS.precip(t, 1, 3)]));
    assert.deepEqual(await series({ variable: "soil", ...at }, res.bytes), [1, 2].map((k) => [H(3 * k), CLOCKS.soil(k, 1, 3)]));
    // Another reader opens the result: GDAL gives each variable its own number of steps.
    assert.deepEqual(await sizes(res.bytes, format, "precip"), [5, 4, 6]);
    assert.deepEqual(await sizes(res.bytes, format, "soil"), [2, 4, 6]);
    // The result is cut again, by time and by box. A store GDAL wrote says in no attribute which
    // dimension is time, y or x: a cut that went by those alone would be left undone.
    const again = await run("raster.trim", { variables: ["soil"], dateRange: ["2024-06-01T06:00Z", "2024-06-01T06:00Z"], bbox: [-92, 40.5, -91, 41.5] }, res.bytes);
    assert.deepEqual(await sizes(again.bytes, format, "soil"), [1, 2, 2]);
    assert.deepEqual(await series({ variable: "soil", ...at }, again.bytes), [[H(6), CLOCKS.soil(2, 1, 3)]]);
  });

  test(`${format}, two time axes: t1 and t2 count on each variable's axis, and the reply says so`, async () => {
    const data = await bytes();
    const res = await run("raster.trim", { variables: ["precip", "soil"], t1: 1, t2: 2 }, data);
    assert.deepEqual(res.summary.steps, [
      { variable: "precip", from: H(1), to: H(2), count: 2 },
      { variable: "soil", from: H(3), to: H(6), count: 2 },
    ]);
    assert.match(res.summary.note, /different time axes.*dateRange cuts them to one period/);
    assert.deepEqual(await series({ variable: "soil", ...at }, res.bytes), [1, 2].map((k) => [H(3 * k), CLOCKS.soil(k, 1, 3)]));
    // One variable, and a box: no note, and the cells that overlap the box.
    const one = await run("raster.trim", { variables: ["soil"], t1: 3, bbox: [-92, 40.5, -91, 41.5] }, data);
    assert.equal(one.summary.note, undefined);
    assert.deepEqual(await sizes(one.bytes, format, "soil"), [1, 2, 2]);
    assert.deepEqual(await series({ variable: "soil", ...at }, one.bytes), [[H(9), CLOCKS.soil(3, 1, 3)]]);
    // A range with none of a variable's steps is refused, naming the variable's steps.
    await assert.rejects(run("raster.trim", { variables: ["precip", "soil"], dateRange: ["2024-06-01T04:00Z", "2024-06-01T05:00Z"] }, data), /no time step from .*'soil' has 4 time steps/);
    await assert.rejects(run("raster.trim", { variables: ["precip", "soil"], t1: 5 }, data), /t1 5 is past the last time step: 'soil' has 4 time steps/);
  });
}

const forward = proj4("+proj=longlat +R=6371229 +no_defs", LCC.proj);

for (const [format, file] of Object.entries(LCC.files)) {
  const bytes = () => fixtureBytes(file);
  const cells = async () => JSON.parse(await readFile(new URL("./data/lambert.grib2.json", import.meta.url), "utf8")).cells;

  test(`${format}, Lambert conformal: each cell's value is found at the lat/lon ecCodes gives it`, async () => {
    const data = await bytes();
    const info = await run("raster.info", {}, data);
    assert.deepEqual([info.summary.grid.width, info.summary.grid.height, info.summary.grid.cellUnits, ...info.summary.grid.cell], [LCC.nx, LCC.ny, "metres", LCC.cell, LCC.cell]);
    assert.match(info.summary.grid.crs, /\+proj=lcc/);
    assert.match(info.summary.note, /The grid is projected/);
    assert.deepEqual(info.summary.variables.map((v) => [v.name, v.units, v.steps, v.first, v.last]), [["temp", "K", 2, ...LCC.times]]);
    // Before: SciWrid took x and y for longitude and latitude. 47 of the NetCDF's 48 cells came
    // back as another cell's value, and every point of the Zarr was refused as off a grid
    // "covering lon 490217 to 514217".
    for (const [k, cell] of (await cells()).entries()) {
      const { summary } = await run("raster.extractPoint", { variable: "temp", lat: cell.lat, lon: cell.lon }, data);
      assert.deepEqual(summary.timeseries, [0, 1].map((t) => ({ time: LCC.times[t], value: LCC.value(t, k) })), `cell ${k} at ${cell.lat}, ${cell.lon}`);
      assert.ok(Math.abs(summary.location.lat - cell.lat) < 1e-4 && Math.abs(summary.location.lon - cell.lon) < 1e-4, JSON.stringify(summary.location));
    }
    // A point 20 km south of the grid is off it.
    await assert.rejects(run("raster.extractPoint", { variable: "temp", lat: LCC.first.lat - 0.2, lon: LCC.first.lon }, data), /outside this file's grid, which covers lon -91\.6\d+ to -91\.3\d+, lat 41\.4\d+ to 41\.6\d+/);
    await assert.rejects(run("raster.extractGrid", { variable: "temp", bbox: [10, 10, 12, 12], width: 2, height: 2 }, data), /does not overlap this file's grid/);
  });

  test(`${format}, Lambert conformal: a lon/lat window holds, in each pixel, the value of the cell under it`, async () => {
    const data = await bytes();
    const all = await cells();
    const lats = all.map((c) => c.lat), lons = all.map((c) => c.lon);
    // Wider than the grid by a tenth of a degree, so the pixels off it are tested too.
    const box = [Math.min(...lons) - 0.1, Math.min(...lats) - 0.1, Math.max(...lons) + 0.1, Math.max(...lats) + 0.1];
    const W = 60, HGT = 40;
    const [x0, y0] = forward.forward([LCC.first.lon, LCC.first.lat]);
    // proj4js places each pixel's centre on the Lambert grid; a pixel within a twentieth of a
    // cell of a cell's edge may fall either side (GDAL's warp approximates the projection).
    const expected = (r, c, t) => {
      const [x, y] = forward.forward([box[0] + ((c + 0.5) * (box[2] - box[0])) / W, box[3] - ((r + 0.5) * (box[3] - box[1])) / HGT]);
      const fx = (x - x0) / LCC.cell + 0.5, fy = (y - y0) / LCC.cell + 0.5;
      if ([fx, fy].some((f) => Math.abs(f - Math.round(f)) < 0.05)) return undefined;
      const i = Math.floor(fx), j = Math.floor(fy);
      return i < 0 || j < 0 || i >= LCC.nx || j >= LCC.ny ? NaN : LCC.value(t, j * LCC.nx + i);
    };
    let checked = 0, inside = 0;
    for (const t of [0, 1]) {
      const res = await run("raster.extractGrid", { variable: "temp", bbox: box, width: W, height: HGT, t1: t }, data);
      assert.equal(res.summary.time, LCC.times[t]);
      const g = await decodeDem(res.bytes, { missing: true });
      for (let r = 0; r < HGT; r++) {
        for (let c = 0; c < W; c++) {
          const want = expected(r, c, t), got = g.dem[r * W + c];
          if (want === undefined) continue;
          checked++;
          if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `step ${t} pixel (${r},${c}) is off the grid, got ${got}`);
          else { inside++; assert.equal(got, want, `step ${t} pixel (${r},${c})`); }
        }
      }
    }
    assert.ok(checked > 3500 && inside > 900, `${checked} pixels checked, ${inside} on the grid`);
    // The mean of the two steps is 50 above the first.
    const mean = await run("raster.aggregateGrid", { variable: "temp", bbox: box, width: W, height: HGT, fn: "mean", t1: 0, t2: 1 }, data);
    const m = await decodeDem(mean.bytes, { missing: true });
    for (let r = 0; r < HGT; r++) for (let c = 0; c < W; c++) {
      const want = expected(r, c, 0);
      if (want !== undefined && !Number.isNaN(want)) assert.equal(m.dem[r * W + c], want + 50, `mean at (${r},${c})`);
    }
  });

  test(`${format}, Lambert conformal: raster.trim cuts the steps, keeps the projection, and refuses a lon/lat box`, async () => {
    const data = await bytes();
    const res = await run("raster.trim", { variables: ["temp"], t1: 1 }, data);
    assert.deepEqual(res.summary.steps, [{ variable: "temp", from: LCC.times[1], to: LCC.times[1], count: 1 }]);
    const info = await run("raster.info", {}, res.bytes);
    assert.match(info.summary.grid.crs, /\+proj=lcc/);
    for (const k of [0, 13, 47]) {
      const cell = (await cells())[k];
      assert.deepEqual(await series({ variable: "temp", lat: cell.lat, lon: cell.lon }, res.bytes), [[LCC.times[1], LCC.value(1, k)]]);
    }
    await assert.rejects(run("raster.trim", { variables: ["temp"], bbox: [-91.6, 41.5, -91.4, 41.6] }, data), /cannot cut this (NetCDF4|Zarr) file to a box: its grid is not in lon\/lat\. Use raster\.extractGrid/);
  });
}

test("a CF time axis is read in the Gregorian calendar, and left unread in another", () => {
  assert.deepEqual(decodeTimes([0, 1.5], "hours since 2024-06-01 00:00:00", "standard"), ["2024-06-01T00:00:00Z", "2024-06-01T01:30:00Z"]);
  assert.deepEqual(decodeTimes([19875], "days since 1970-01-01"), ["2024-06-01T00:00:00Z"]);
  assert.deepEqual(decodeTimes([1717200000], "seconds since 1970-01-01T00:00:00Z", "proleptic_gregorian"), ["2024-06-01T00:00:00Z"]);
  assert.deepEqual(decodeTimes([60], "minutes since 2024-06-01 00:00:0.0 -06:00", "gregorian"), ["2024-06-01T07:00:00Z"]);
  assert.deepEqual(decodeTimes([1091112], "hours since 1900-01-01 00:00:00.0"), ["2024-06-22T00:00:00Z"]);
  // 365-day and 360-day years, and months, are not dates this reads: the steps go by number.
  assert.equal(decodeTimes([0], "days since 2000-01-01", "noleap"), null);
  assert.equal(decodeTimes([0], "days since 2000-01-01", "360_day"), null);
  assert.equal(decodeTimes([0], "months since 2000-01-01"), null);
  assert.equal(decodeTimes([0], "level"), null);
});

/** A small raster written as NetCDF by GDAL: `write(band)` sets what the band carries. */
async function netcdfOf({ width, height, gt, epsg, type, values, write }) {
  const tif = tmp(".tif"), nc = tmp(".nc");
  try {
    const ds = gdal.open(tif, "w", "GTiff", width, height, 1, type);
    ds.geoTransform = gt;
    ds.srs = gdal.SpatialReference.fromEPSG(epsg);
    const band = ds.bands.get(1);
    band.pixels.write(0, 0, width, height, values);
    write?.(band);
    ds.flush();
    gdal.translate(nc, ds, ["-of", "netCDF"]).close();
    ds.close();
    return await readFile(nc);
  } finally {
    await rm(tif, { force: true });
    await rm(nc, { force: true });
  }
}

test("a packed variable on a projected grid is unpacked: scale_factor and add_offset are applied", async () => {
  // 4 by 3 cells of 1 km in UTM 15N; cell k is stored as the integer 10 k and stands for k + 250.
  const stored = Int16Array.from({ length: 12 }, (_, k) => 10 * k);
  const data = await netcdfOf({ width: 4, height: 3, gt: [600000, 1000, 0, 4620000, 0, -1000], epsg: 26915, type: gdal.GDT_Int16, values: stored, write: (b) => { b.scale = 0.1; b.offset = 250; } });
  const info = await run("raster.info", {}, data);
  assert.match(info.summary.grid.crs, /\+proj=utm \+zone=15/);
  const name = info.summary.variable_names[0];
  const toLonLat = proj4("EPSG:4326", "+proj=utm +zone=15 +datum=NAD83 +units=m +no_defs");
  for (const [k, [col, row]] of [[0, [0, 0]], [6, [2, 1]], [11, [3, 2]]]) {
    const [lon, lat] = toLonLat.inverse([600000 + (col + 0.5) * 1000, 4620000 - (row + 0.5) * 1000]);
    const { summary } = await run("raster.extractPoint", { variable: name, lat, lon }, data);
    assert.ok(Math.abs(summary.timeseries[0].value - (k + 250)) < 1e-9, `cell ${k}: ${summary.timeseries[0].value}`);
  }
  const res = await run("raster.extractGrid", { variable: name, bbox: info.summary.bbox, width: 8, height: 6 }, data);
  for (const v of (await decodeDem(res.bytes, { missing: true })).dem) assert.ok(Number.isNaN(v) || (v >= 250 && v <= 261 && Math.abs(v - Math.round(v)) < 1e-4), String(v));
});

test("a lon/lat grid stored 0 to 360 is read by a box and a point in -180 to 180", async () => {
  // The storm's grid with its longitudes as 267 to 270, cell k = row * 6 + col.
  const data = await netcdfOf({ width: 6, height: 4, gt: [267, 0.5, 0, 42, 0, -0.5], epsg: 4326, type: gdal.GDT_Float32, values: Float32Array.from({ length: 24 }, (_, k) => k) });
  const file = await openCf(data, "netcdf4");
  try {
    const v = file.variables[0];
    const [grid] = await file.windows(v, [0], STORM.bbox, 6, 4);
    assert.deepEqual([...grid], Array.from({ length: 24 }, (_, k) => k));
    const p = await file.point(v, 0, 0, STORM.centre(1, 3).lat, STORM.centre(1, 3).lon);
    assert.deepEqual([p.values, p.location], [[9], STORM.centre(1, 3)]);
  } finally {
    await file.close();
  }
});
