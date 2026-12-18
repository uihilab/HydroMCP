// The gridded-file ops on the storm fixtures, called with their data: raster.info,
// extractPoint, extractGrid, aggregateGrid and trim, in each of the four formats, against the
// values the storm was built from (test/grid-fixtures.mjs). All four are read with GDAL since
// 2026-10-09 (NetCDF and Zarr by SciWrid before); the answers must not depend on the format.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm } from "node:fs/promises";
import { getOp } from "../src/ops/index.mjs";
import { decodeDem, gdal, tmp } from "../src/ops/rasterio.mjs";
import { gribMessages } from "../src/ops/grib.mjs";
import { STORM, stormBytes } from "./grid-fixtures.mjs";

const run = (id, params, data) => getOp(id)({ params, inputs: { data } });
const FORMATS = ["netcdf4", "netcdf3", "zarr", "grib2"];
/** The storm's variables as each format names them: GRIB by parameter. */
const NAMES = { netcdf4: ["precip", "temp"], netcdf3: ["precip", "temp"], zarr: ["precip", "temp"], grib2: ["APCP", "TMP"] };
const UNITS = { netcdf4: "mm", netcdf3: "mm", zarr: "mm", grib2: "kg/(m^2)" };

/** Assert a decoded grid holds `want(row, col)`, NaN where `want` is NaN. */
function assertGrid(g, want, label) {
  for (let r = 0; r < g.height; r++) {
    for (let c = 0; c < g.width; c++) {
      const v = g.dem[r * g.width + c], w = want(r, c);
      if (Number.isNaN(w)) assert.ok(Number.isNaN(v), `${label} (${r},${c}) is no-data, got ${v}`);
      else assert.ok(Math.abs(v - w) < 0.005, `${label} (${r},${c}): ${v}, expected ${w}`);
    }
  }
}
const sum = (a) => a.reduce((x, y) => x + y, 0);

/** The sizes GDAL's multidimensional reader gives a NetCDF or Zarr variable's dimensions. */
async function gdalSizes(bytes, variable, format) {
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
const present = (row, col) => [0, 1, 2].map((t) => STORM.precip(t, row, col)).filter((v) => !Number.isNaN(v));

for (const format of FORMATS) {
  const [P, T] = NAMES[format];
  const bytes = () => stormBytes(format);

  test(`${format}: raster.info gives the variables with units and steps, the times and the grid's edges`, async () => {
    const { summary, bytes: out } = await run("raster.info", {}, await bytes());
    assert.equal(out, undefined);
    assert.equal(summary.format, format);
    assert.deepEqual(summary.variable_names, [P, T]);
    assert.equal(summary.variables[0].units, UNITS[format]);
    assert.equal(summary.variables[1].units, "K");
    assert.equal(summary.variables[0].steps, 3);
    assert.deepEqual(summary.times.values, STORM.times);
    assert.deepEqual(summary.bbox, STORM.bbox);
    assert.deepEqual([summary.grid.width, summary.grid.height, ...summary.grid.cell], [6, 4, 0.5, 0.5]);
  });

  test(`${format}: raster.extractPoint gives each step's value at the cell holding the point`, async () => {
    const data = await bytes();
    for (const [row, col] of [[0, 0], [3, 5], [1, 2]]) {
      const { lat, lon } = STORM.centre(row, col);
      // A point inside the cell but off its centre reads the same cell.
      const { summary } = await run("raster.extractPoint", { variable: P, lat: lat + 0.2, lon: lon - 0.2 }, data);
      assert.deepEqual(summary.location, { lat, lon });
      assert.deepEqual(summary.timeseries.map((p) => p.time), STORM.times);
      assert.deepEqual(summary.timeseries.map((p) => p.value), [0, 1, 2].map((t) => (Number.isNaN(STORM.precip(t, row, col)) ? null : STORM.precip(t, row, col))));
      assert.equal(summary.units, UNITS[format]);
    }
    const { summary: missing } = await run("raster.extractPoint", { variable: P, ...STORM.centre(1, 2) }, data);
    assert.match(missing.note, /1 of 3 values are missing/);
    const { summary: temp } = await run("raster.extractPoint", { variable: T, ...STORM.centre(3, 5), t1: 2 }, data);
    assert.deepEqual(temp.timeseries, [{ time: STORM.times[2], value: STORM.temp(2, 3, 5) }]);
  });

  test(`${format}: raster.extractPoint selects steps by number, date and date range, and refuses steps it does not have`, async () => {
    const data = await bytes();
    const at = STORM.centre(0, 0);
    const values = async (params) => (await run("raster.extractPoint", { variable: P, ...at, ...params }, data)).summary.timeseries.map((p) => p.value);
    assert.deepEqual(await values({ t1: 1, t2: 2 }), [100, 200]);
    assert.deepEqual(await values({ date: "2024-06-01T01:10Z" }), [100]);
    assert.deepEqual(await values({ dateRange: ["2024-06-01T01:00Z", "2024-06-01T02:00Z"] }), [100, 200]);
    // A date with no time covers its whole day.
    assert.deepEqual(await values({ dateRange: ["2024-06-01", "2024-06-01"] }), [0, 100, 200]);
    await assert.rejects(run("raster.extractPoint", { variable: P, ...at, t1: 9 }, data), /t1 9 is past the last time step: .* 3 time steps \(0 to 2/);
    await assert.rejects(run("raster.extractPoint", { variable: P, ...at, t1: 2, t2: 1 }, data), /t2 \(1\) is before t1 \(2\)/);
    await assert.rejects(run("raster.extractPoint", { variable: P, ...at, date: "1999-01-01" }, data), /outside this file's time steps/);
    await assert.rejects(run("raster.extractPoint", { variable: P, ...at, t1: 0, dateRange: ["2024-06-01", "2024-06-01"] }, data), /one of t1\/t2, dateRange/);
  });

  test(`${format}: raster.extractPoint refuses a point off the grid and a variable the file lacks`, async () => {
    const data = await bytes();
    await assert.rejects(run("raster.extractPoint", { variable: P, lat: 10, lon: 20 }, data), /outside this file's grid, which covers lon -93 to -90, lat 40 to 42/);
    // Half a cell beyond the edge is off the grid; SciWrid alone would return the edge cell.
    await assert.rejects(run("raster.extractPoint", { variable: P, lat: 41, lon: -89.9 }, data), /outside this file's grid/);
    await assert.rejects(run("raster.extractPoint", { variable: "rain", lat: 41, lon: -92 }, data), new RegExp(`no variable 'rain' in this file. It has: ${P}, ${T}`));
    // Longitude 0 to 360 reads the same cell.
    const { summary } = await run("raster.extractPoint", { variable: P, lat: 41.75, lon: 267.25, t1: 0, t2: 0 }, data);
    assert.equal(summary.timeseries[0].value, 0);
  });

  test(`${format}: raster.extractGrid gives each step's grid, the missing cell tagged no-data`, async () => {
    const data = await bytes();
    for (const t of [0, 1, 2]) {
      const res = await run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, time: t }, data);
      assert.equal(res.descriptor.nodata, "NaN");
      assert.equal(res.descriptor.crs, "EPSG:4326");
      assert.equal(res.summary.time, STORM.times[t]);
      assert.equal(res.summary.units, UNITS[format]);
      assertGrid(await decodeDem(res.bytes, { missing: true }), (r, c) => STORM.precip(t, r, c), `step ${t}`);
    }
    const byDate = await run("raster.extractGrid", { variable: T, bbox: STORM.bbox, width: 6, height: 4, date: "2024-06-01T02:00Z" }, data);
    assertGrid(await decodeDem(byDate.bytes), (r, c) => STORM.temp(2, r, c), "temp by date");
    const first = await run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4 }, data);
    assert.match(first.summary.note, /Time step 0 \(2024-06-01T00:00:00Z\) of 3; give t1 or date/);
  });

  test(`${format}: raster.extractGrid on a window, a finer grid, and a box wider than the file`, async () => {
    const data = await bytes();
    const window = await run("raster.extractGrid", { variable: P, bbox: [-92, 40.5, -91, 41.5], width: 2, height: 2 }, data);
    assertGrid(await decodeDem(window.bytes), (r, c) => STORM.precip(0, r + 1, c + 2), "window");
    const finer = await run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 12, height: 8 }, data);
    assertGrid(await decodeDem(finer.bytes), (r, c) => STORM.precip(0, r >> 1, c >> 1), "finer");
    // Cells off the file are no-data, not the edge value repeated outward.
    const wide = await run("raster.extractGrid", { variable: P, bbox: [-94, 39, -89, 43], width: 10, height: 8 }, data);
    assertGrid(await decodeDem(wide.bytes, { missing: true }), (r, c) => (r < 2 || r > 5 || c < 2 || c > 7 ? NaN : STORM.precip(0, r - 2, c - 2)), "wide");
    assert.match(wide.summary.note, /56 of 80 cells are no-data/);
  });

  test(`${format}: raster.extractGrid refuses a box off the file, a step it lacks and a reversed box`, async () => {
    const data = await bytes();
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: [10, 10, 12, 12], width: 2, height: 2 }, data), /does not overlap this file's grid, which covers lon -93 to -90/);
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, time: 9 }, data), /t1 9 is past the last time step/);
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: [-90, 42, -93, 40], width: 6, height: 4 }, data), /min before max/);
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 6.5, height: 4 }, data), /needs params\.size as \[width, height\], whole numbers of cells from 1; got \[6\.5,4\]/);
    // size is GDAL's name for it; width and height, as above, are the former ones.
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: STORM.bbox, size: [6, 0] }, data), /needs params\.size/);
    await assert.rejects(run("raster.extractGrid", { variable: P, bbox: STORM.bbox }, data), /needs params\.size/);
    const named = await run("raster.extractGrid", { variable: P, bbox: STORM.bbox, size: [6, 4], t1: 1 }, data);
    const former = await run("raster.extractGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, t1: 1 }, data);
    assert.deepEqual([named.descriptor.shape, Buffer.compare(Buffer.from(named.bytes), Buffer.from(former.bytes))], [former.descriptor.shape, 0]);
  });

  test(`${format}: raster.aggregateGrid sums, averages and takes the min and max over steps, skipping the missing cell`, async () => {
    const data = await bytes();
    const reducers = { sum, mean: (a) => sum(a) / a.length, min: (a) => Math.min(...a), max: (a) => Math.max(...a) };
    for (const [reduce, f] of Object.entries(reducers)) {
      const res = await run("raster.aggregateGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, reduce, t1: 0, t2: 2 }, data);
      assertGrid(await decodeDem(res.bytes), (r, c) => f(present(r, c)), reduce);
      assert.deepEqual([res.summary.steps, res.summary.from, res.summary.to], [3, STORM.times[0], STORM.times[2]]);
      assert.match(res.summary.note, /1 cells are missing in some steps/);
    }
    const day = await run("raster.aggregateGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, reduce: "max", dateRange: ["2024-06-01", "2024-06-01"] }, data);
    assertGrid(await decodeDem(day.bytes), (r, c) => STORM.precip(2, r, c), "whole day");
    await assert.rejects(run("raster.aggregateGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, t1: 0, t2: 9 }, data), /t2 9 is past the last time step/);
    await assert.rejects(run("raster.aggregateGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4 }, data), /needs the time steps to combine/);
    await assert.rejects(run("raster.aggregateGrid", { variable: P, bbox: STORM.bbox, width: 6, height: 4, t1: 0, t2: 1, reduce: "median" }, data), /fn must be one of mean, sum, min, max/);
  });

  test(`${format}: raster.trim keeps the variables and steps asked for, and the result reads the same`, async () => {
    const data = await bytes();
    const res = await run("raster.trim", { variables: [P], t1: 1, t2: 2 }, data);
    // A NetCDF4 file written by netCDF-C has more header than this 6x4 storm has data.
    if (format !== "netcdf4") assert.ok(res.bytes.length < data.length);
    assert.deepEqual(res.summary.steps, [{ variable: P, from: STORM.times[1], to: STORM.times[2], count: 2 }]);
    const info = await run("raster.info", {}, res.bytes);
    assert.deepEqual(info.summary.variable_names, [P]);
    assert.deepEqual(info.summary.bbox, STORM.bbox);
    const { summary } = await run("raster.extractPoint", { variable: P, ...STORM.centre(1, 3) }, res.bytes);
    assert.deepEqual(summary.timeseries.map((p) => [p.time, p.value]), [[STORM.times[1], 113], [STORM.times[2], 213]]);
    await assert.rejects(run("raster.trim", { variables: [P], t1: 9 }, data), /t1 9 is past the last time step/);
    if (format === "grib2") {
      await assert.rejects(run("raster.trim", { variables: [P], bbox: [-92, 40.5, -91, 41.5] }, data), /cannot cut a GRIB2 file to a box. Use raster.extractGrid/);
    } else {
      const boxed = await run("raster.trim", { variables: [P], bbox: [-92, 40.5, -91, 41.5] }, data);
      const p = await run("raster.extractPoint", { variable: P, ...STORM.centre(1, 3), t1: 0, t2: 0 }, boxed.bytes);
      assert.equal(p.summary.timeseries[0].value, 13);
      // Cut to the cells that overlap the box (SciWrid cut a Zarr store to whole storage chunks).
      assert.deepEqual(await gdalSizes(boxed.bytes, P, format), [3, 2, 2]);
    }
    // Another tool can open the trimmed file: GDAL (netCDF-C) reads its dimensions.
    if (format !== "grib2") assert.deepEqual(await gdalSizes(res.bytes, P, format), [2, 4, 6]);
  });
}

test("GRIB2: a variable is also found by its long name, and the messages are cut whole", async () => {
  const data = await stormBytes("grib2");
  const { summary } = await run("raster.extractPoint", { variable: "Total precipitation", ...STORM.centre(0, 1), t1: 2, t2: 2 }, data);
  assert.equal(summary.variable, "APCP");
  assert.equal(summary.timeseries[0].value, 201);
  assert.deepEqual(gribMessages(data).map((m) => m.fields), [1, 1, 1, 1, 1, 1]);
});

test("Lambert conformal GRIB2 (HRRR's projection): each cell's value is found at the lat/lon ecCodes gives it", async () => {
  const data = await readFile(new URL("./data/lambert.grib2", import.meta.url));
  const { nx, ny, cells } = JSON.parse(await readFile(new URL("./data/lambert.grib2.json", import.meta.url), "utf8"));
  const info = await run("raster.info", {}, data);
  assert.deepEqual([info.summary.grid.width, info.summary.grid.height, info.summary.grid.cellUnits], [nx, ny, "metres"]);
  assert.match(info.summary.grid.crs, /\+proj=lcc/);
  for (const cell of cells) {
    const { summary } = await run("raster.extractPoint", { variable: "TMP", lat: cell.lat, lon: cell.lon }, data);
    assert.equal(summary.timeseries[0].value, cell.value, `cell at ${cell.lat}, ${cell.lon}`);
    assert.ok(Math.abs(summary.location.lat - cell.lat) < 1e-4 && Math.abs(summary.location.lon - cell.lon) < 1e-4, JSON.stringify(summary.location));
  }
  // A point 20 km south of the grid is off it.
  await assert.rejects(run("raster.extractPoint", { variable: "TMP", lat: cells[0].lat - 0.2, lon: cells[0].lon }, data), /outside this file's grid/);
  // The window over the grid's cells: every cell value appears, none invented.
  const lats = cells.map((c) => c.lat), lons = cells.map((c) => c.lon);
  const box = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const res = await run("raster.extractGrid", { variable: "TMP", bbox: box, width: 8, height: 6 }, data);
  const g = await decodeDem(res.bytes, { missing: true });
  for (const v of g.dem) assert.ok(Number.isNaN(v) || (v >= 1000 && v <= 1047 && Number.isInteger(v)), String(v));
});

test("a gridded-file op on a GeoTIFF says it reads GRIB, NetCDF and Zarr, and what does the job for a GeoTIFF", async () => {
  const { demBytes } = await import("./fixtures.mjs");
  await assert.rejects(
    run("raster.extractPoint", { variable: "x", lat: 41.9, lon: -91.9 }, await demBytes(4, 4, () => 1)),
    /reads GRIB, NetCDF and Zarr files, and this raster is none of them: gdal\.raster\.pixel-info gives a GeoTIFF's value at a point/
  );
});

test("an op that reads a GeoTIFF refuses a GRIB, NetCDF or Zarr file, pointing to raster.extractGrid", async () => {
  const { demBytes } = await import("./fixtures.mjs");
  const dem = await demBytes(6, 4, () => 1, { gt: [-93, 0.5, 0, 42, 0, -0.5] });
  const polygon = Buffer.from(JSON.stringify({ type: "Polygon", coordinates: [[[-93, 40], [-90, 40], [-90, 42], [-93, 42], [-93, 40]]] }));
  // Before: GDAL ran a GRIB on its first field, and a NetCDF failed with an empty message.
  for (const [format, name] of [["grib2", "GRIB2"], ["netcdf4", "NetCDF-4"], ["netcdf3", "NetCDF"], ["zarr", "Zarr"]]) {
    const data = await stormBytes(format);
    for (const [id, inputs] of [["raster.slope", { data }], ["raster.fillSinks", { data }], ["raster.zonalStats", { data, other: polygon }], ["raster.reproject", { data }]]) {
      await assert.rejects(getOp(id)({ params: { dstCrs: "EPSG:3857" }, inputs }), new RegExp(`${id} reads a GeoTIFF, and this handle is a ${name} file\\. .*raster\\.extractGrid`), `${id} on ${format}`);
    }
    await assert.rejects(getOp("raster.algebra")({ params: { op: "+" }, inputs: { data: dem, other: data } }), new RegExp(`handleB is a ${name} file`));
  }
  // raster.info reads both.
  assert.equal((await run("raster.info", {}, await stormBytes("grib2"))).summary.format, "grib2");
});

test("raster.decode, the gridded retrievers' warp, takes the GRIB2 that raster.reproject refuses, and is not listed", async () => {
  // MRMS and ECMWF open data decode their GRIB2 through it; from 2026-10-07 to 2026-10-15 they
  // called raster.reproject, which the check above refused, and every such retrieval failed.
  const { OP_META } = await import("../src/ops/meta.mjs");
  const res = await run("raster.decode", { "output-crs": "EPSG:4326", bbox: STORM.bbox, size: [6, 4] }, await stormBytes("grib2"));
  assert.equal(res.bytes.toString("latin1", 0, 2), "II");
  const g = await decodeDem(res.bytes);
  assert.equal(g.dem.length, 24);
  assert.equal(OP_META["raster.decode"].internal, true);
});

test("GRIB2: an hourly and a run-total accumulation are two variables, not one variable's steps", async () => {
  // accum.grib2: APCP 0-1 h (1 mm), 1-2 h (2 mm) and 0-2 h (3 mm), as HRRR writes it (template 4.8).
  const data = await readFile(new URL("./data/accum.grib2", import.meta.url));
  const info = await run("raster.info", {}, data);
  assert.deepEqual(info.summary.variable_names, ["APCP01", "APCP02"]);
  assert.deepEqual(info.summary.variables.map((v) => [v.name, v.accumulationHours, v.steps]), [["APCP01", 1, 2], ["APCP02", 2, 1]]);
  // Before, `reduce: sum` over 'APCP' added the run total to the hourly totals: 6 mm, not 3.
  const sum = await run("raster.aggregateGrid", { variable: "APCP01", reduce: "sum", t1: 0, t2: 1, bbox: STORM.bbox, width: 6, height: 4 }, data);
  for (const v of (await decodeDem(sum.bytes, { missing: true })).dem) assert.equal(v, 3);
  await assert.rejects(run("raster.extractPoint", { variable: "APCP", ...STORM.centre(0, 0) }, data), /'APCP' is in this file over several accumulation periods: APCP01 \(1-hour totals\), APCP02 \(2-hour totals\)/);
  // The storm's APCP is written as instantaneous fields (template 4.0): GDAL's "01 hr" there is the
  // forecast hour, and its three steps stay one variable.
  assert.deepEqual((await run("raster.info", {}, await stormBytes("grib2"))).summary.variable_names, ["APCP", "TMP"]);
});

test("a NetCDF file with no gridded variable is refused, pointing to gdal.mdim.info", async () => {
  // stations.nc: flow(time, station), a table in a NetCDF file. It was never a grid to read by guess.
  const bytes = await readFile(new URL("./data/stations.nc", import.meta.url));
  for (const [id, params] of [["raster.info", {}], ["raster.extractPoint", { variable: "flow", lat: 41, lon: -92 }], ["raster.trim", { variables: ["flow"] }]]) {
    await assert.rejects(run(id, params, bytes), /no gridded variable was found in this NetCDF4 file: none of its arrays has y and x.*gdal.mdim.info lists its arrays/, id);
  }
});

// A grid placed by two-dimensional latitude and longitude arrays, and one with nothing to place it
// by, are in curvilinear.test.mjs.

test("raster.trim by dateRange cuts NetCDF and Zarr too, and the gridded ops take their params' former names", async () => {
  for (const format of ["netcdf4", "zarr", "grib2"]) {
    const data = await stormBytes(format);
    const res = await run("raster.trim", { variables: [format === "grib2" ? "APCP" : "precip"], dateRange: ["2024-06-01T01:00Z", "2024-06-01T02:00Z"] }, data);
    assert.equal(res.summary.steps[0].count, 2, format);
  }
  const data = await stormBytes("netcdf4");
  const byFn = await run("raster.aggregateGrid", { variable: "precip", bbox: STORM.bbox, width: 6, height: 4, t1: 0, t2: 2, fn: "max" }, data);
  const byReduce = await run("raster.aggregateGrid", { variable: "precip", bbox: STORM.bbox, width: 6, height: 4, t1: 0, t2: 2, reduce: "max" }, data);
  assert.deepEqual([...(await decodeDem(byFn.bytes)).dem], [...(await decodeDem(byReduce.bytes)).dem]);
  const t1 = await run("raster.extractGrid", { variable: "precip", bbox: STORM.bbox, width: 6, height: 4, t1: 2 }, data);
  const time = await run("raster.extractGrid", { variable: "precip", bbox: STORM.bbox, width: 6, height: 4, time: 2 }, data);
  assert.equal(t1.summary.step, 2);
  assert.equal(time.summary.step, 2);
});

test("raster.render refuses a gridded file, which drew its first field", async () => {
  await assert.rejects(run("raster.render", {}, await stormBytes("grib2")), /raster\.render reads a GeoTIFF, and this handle is a GRIB2 file\..*raster\.extractGrid/s);
});
