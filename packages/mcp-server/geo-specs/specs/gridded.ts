// The gridded-file ops: extractPoint, extractGrid, aggregateGrid and trim. Inputs
// are the storm fixtures in containers/geo-transform/test/data, one small storm in NetCDF4,
// NetCDF3, Zarr and GRIB2 written by each format's reference library, whose every value is known:
// 6 columns by 4 rows of 0.5° cells over lon -93..-90, lat 40..42, three hourly steps from
// 2024-06-01T00:00Z, precip = 100·t + 10·row + col (rows from the north), missing at t=1, row 1,
// col 2. And lambert.grib2: HRRR's Lambert conformal projection, each cell's lat/lon from ecCodes.

import { readFileSync } from "node:fs";
import { type GeoOpSpec, type GeoCase, type Output } from "../lib/spec.ts";

const NC = { grid: "storm.nc" } as const;
const FILES = { netcdf4: { grid: "storm.nc" }, netcdf3: { grid: "storm-classic.nc" }, zarr: { grid: "storm.zarr.zip" }, grib2: { grid: "storm.grib2" } } as const;
/** GRIB names the storm's variables by parameter. */
const PRECIP = { netcdf4: "precip", netcdf3: "precip", zarr: "precip", grib2: "APCP" } as const;
const BOX = [-93, 40, -90, 42];
const TIMES = ["2024-06-01T00:00:00Z", "2024-06-01T01:00:00Z", "2024-06-01T02:00:00Z"];
const precip = (t: number, row: number, col: number) => (t === 1 && row === 1 && col === 2 ? NaN : 100 * t + 10 * row + col);
const centre = (row: number, col: number) => ({ lat: 41.75 - 0.5 * row, lon: -92.75 + 0.5 * col });

const DTYPE = { netcdf4: "application/x-netcdf", netcdf3: "application/x-netcdf", zarr: "application/zarr", grib2: "application/wmo-grib2" } as const;
const values = (o: Output) => Array.from(o.raster!.values as ArrayLike<number>, Number);
const same = (got: unknown, want: unknown, what: string): string | null =>
  JSON.stringify(got) === JSON.stringify(want) ? null : `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`;
/** The raster holds want(row, col) on a width × height grid, NaN where want is NaN. */
const grid = (width: number, height: number, want: (row: number, col: number) => number) => (o: Output) => {
  if (!o.raster) return `no raster: ${o.text.slice(0, 120)}`;
  if (o.raster.width !== width || o.raster.height !== height) return `output is ${o.raster.width}x${o.raster.height}, expected ${width}x${height}`;
  const v = values(o);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const got = v[r * width + c], w = want(r, c);
      if (Number.isNaN(w) ? !Number.isNaN(got) : Math.abs(got - w) > 0.005) return `cell (${r},${c}) is ${got}, expected ${w}`;
    }
  }
  return o.raster.nodata === undefined || o.raster.nodata === null || !Number.isNaN(o.raster.nodata) ? `no-data is tagged ${o.raster.nodata}, expected NaN` : null;
};
/** An inline point series with these values. */
const series = (want: (number | null)[], times = TIMES) => (o: Output) => {
  const ts = o.inline?.timeseries;
  if (!Array.isArray(ts)) return `no timeseries: ${o.text.slice(0, 160)}`;
  const got = ts.map((p: any) => [p.time, p.value]);
  return JSON.stringify(got) === JSON.stringify(want.map((v, i) => [times[i], v])) ? null : `got ${JSON.stringify(got)}`;
};
const steps = (t: number) => (r: number, c: number) => precip(t, r, c);

/** One case per format: the same call on each storm file must give the same answer. */
const eachFormat = (id: string, desc: string, params: (name: string) => Record<string, unknown>, check: (o: Output) => string | null): GeoCase[] =>
  (Object.keys(FILES) as (keyof typeof FILES)[]).map((f) => ({ id: `${id}:${f}`, desc: `${desc} (${f})`, input: FILES[f], params: params(PRECIP[f]), expect: "ok", check }));

const LAMBERT = JSON.parse(readFileSync(new URL("../../../../containers/geo-transform/test/data/lambert.grib2.json", import.meta.url), "utf8")) as { cells: { lat: number; lon: number; value: number }[] };

// The files GDAL reads in place of SciWrid. clocks.*: the storm's grid with precip
// on eight hourly steps (100·t + 10·row + col) and soil on four three-hourly ones (1000·k + 10·row
// + col). lcc.*: lambert.grib2's grid as CF NetCDF and Zarr on x and y in metres, two hourly
// steps, cell k holding 1000 + k + 100·t.
const CLOCKS = { netcdf4: { grid: "clocks.nc" }, zarr: { grid: "clocks.zarr.zip" } } as const;
const LCC = { netcdf4: { grid: "lcc.nc" }, zarr: { grid: "lcc.zarr.zip" } } as const;
const LCC_TIMES = TIMES.slice(0, 2);
const hour = (h: number) => `2024-06-01T0${h}:00:00Z`;
const both = <T extends Record<"netcdf4" | "zarr", unknown>>(files: T, each: (format: "netcdf4" | "zarr", input: T["netcdf4" | "zarr"]) => GeoCase[]): GeoCase[] =>
  (["netcdf4", "zarr"] as const).flatMap((f) => each(f, files[f]));
const TWO_AXES = "These variables are on different time axes, and t1 and t2 count steps on each one's own";

export const GRIDDED: GeoOpSpec[] = [
  {
    id: "raster.extractPoint",
    source: "containers/geo-transform/src/ops/gridded.mjs extractPoint (GRIB: grib.mjs, GDAL; NetCDF, Zarr: gdalgrid.mjs, also for a projected grid or several time axes)",
    consumes: "a gridded file: GRIB, NetCDF or Zarr",
    produces: "inline: the units, the cell centre used, and a {time, value} per step",
    params: [
      { name: "variable", type: "string", required: true, example: "precip", wrongValue: 5, misspelling: "var" },
      { name: "lat", type: "number", required: true, units: "degrees", example: 41.75, wrongValue: 95, misspelling: "latitude" },
      { name: "lon", type: "number", required: true, units: "degrees", example: -92.75, wrongValue: "west", misspelling: "lng" },
      { name: "t1", type: "integer", example: 1, wrongValue: -1, misspelling: "start" },
      { name: "t2", type: "integer", example: 1, wrongValue: 1.5, misspelling: "end" },
      { name: "date", type: "string", example: "2024-06-01T01:00Z", wrongValue: "yesterday", misspelling: "time" },
      { name: "dateRange", type: "array", example: ["2024-06-01", "2024-06-01"], wrongValue: "2024-06-01", misspelling: "dates" },
    ],
    baseline: { input: NC, params: { variable: "precip", ...centre(0, 0) }, check: series([0, 100, 200]) },
    cases: [
      ...eachFormat("each-format", "the missing cell's series, read off-centre", (v) => ({ variable: v, lat: 41.4, lon: -91.9 }), series([12, null, 212])),
      { id: "step-range", desc: "t1 and t2 pick steps 1 to 2", params: { variable: "precip", ...centre(3, 5), t1: 1, t2: 2 }, expect: "ok", check: series([135, 235], TIMES.slice(1)) },
      { id: "date", desc: "a date picks the nearest step", params: { variable: "precip", ...centre(3, 5), date: "2024-06-01T01:10Z" }, expect: "ok", check: series([135], TIMES.slice(1, 2)) },
      { id: "day", desc: "a date range of one day without times covers the whole day", params: { variable: "precip", ...centre(3, 5), dateRange: ["2024-06-01", "2024-06-01"] }, expect: "ok", check: series([35, 135, 235]) },
      { id: "lon-0-360", desc: "longitude given 0 to 360 reads the same cell", params: { variable: "precip", lat: 41.75, lon: 267.25 }, expect: "ok", check: series([0, 100, 200]) },
      { id: "off-grid", desc: "a point off the grid is refused, not given the edge cell's value", params: { variable: "precip", lat: 41, lon: -89.9 }, expect: "reject", mentions: /outside this file's grid, which covers lon -93 to -90/ },
      { id: "step-past-end", desc: "a step past the last is refused, naming the steps there are", params: { variable: "precip", lat: 41, lon: -92, t1: 9 }, expect: "reject", mentions: /t1 9 is past the last time step: .*3 time steps \(0 to 2/ },
      { id: "date-outside", desc: "a date far outside the file's steps is refused", params: { variable: "precip", lat: 41, lon: -92, date: "1999-01-01" }, expect: "reject", mentions: /outside this file's time steps/ },
      { id: "unknown-variable", desc: "a variable the file lacks is refused with the ones it has", params: { variable: "rain", lat: 41, lon: -92 }, expect: "reject", mentions: /no variable 'rain' in this file. It has: precip, temp/ },
      {
        // As two models called it in the evaluation of 2026-10-08: a DEM's value at a gauge, the
        // params a GeoTIFF would need. The input is what's wrong, so that is said first.
        id: "a-geotiff",
        desc: "a GeoTIFF is refused before its params, naming gdal.raster.pixel-info",
        input: "valley-utm.tif", params: { point: { lon: -91.5, lat: 41.6 } }, expect: "reject",
        mentions: /wasn't run:\n- raster\.extractPoint reads GRIB, NetCDF and Zarr files, and this handle is a GeoTIFF: gdal\.raster\.pixel-info gives a GeoTIFF's value at a point/,
      },
      { id: "grib-long-name", desc: "a GRIB variable is also found by its long name", input: FILES.grib2, params: { variable: "Total precipitation", ...centre(0, 1), t1: 2 }, expect: "ok", check: series([201], TIMES.slice(2)) },
      ...LAMBERT.cells.filter((_, i) => i % 9 === 0).map((cell): GeoCase => ({
        id: `lambert:${cell.value}`,
        desc: `HRRR's Lambert projection: the cell ecCodes puts at ${cell.lat}, ${cell.lon} holds ${cell.value}`,
        input: { grid: "lambert.grib2" }, params: { variable: "TMP", lat: cell.lat, lon: cell.lon }, expect: "ok",
        check: (o) => (o.inline?.timeseries?.[0]?.value === cell.value ? null : `got ${JSON.stringify(o.inline?.timeseries)}`),
      })),
      ...(Object.keys(FILES) as (keyof typeof FILES)[]).map((f): GeoCase => ({
        id: `trimmed:${f}`, desc: `a ${f} file cut by raster.trim to steps 1-2 reads back the original's values`,
        input: { op: "raster.trim", params: { variables: [PRECIP[f]], t1: 1, t2: 2 }, input: FILES[f] },
        params: { variable: PRECIP[f], ...centre(1, 3) }, expect: "ok", check: series([113, 213], TIMES.slice(1)),
      })),
      { id: "geotiff", desc: "a GeoTIFF is refused: these ops read GRIB, NetCDF and Zarr", input: "valley-wgs84.tif", params: { variable: "precip", lat: 41.69, lon: -91.59 }, expect: "reject", mentions: /reads GRIB, NetCDF and Zarr files/ },
      {
        id: "zarr-box-exact", desc: "a Zarr store cut by raster.trim to a box holds the cells that overlap it and no others: a point outside the box is off its grid (SciWrid's cut kept whole storage chunks, the whole grid here)",
        input: { op: "raster.trim", params: { variables: ["precip"], bbox: [-92, 40.5, -91, 41.5] }, input: FILES.zarr },
        params: { variable: "precip", ...centre(0, 0) }, expect: "reject", mentions: /outside this file's grid, which covers lon -92 to -91, lat 40\.5 to 41\.5/,
      },
      {
        id: "no-grid", desc: "a NetCDF file holding a table, flow(time, station), is refused as having no gridded variable, pointing to gdal.mdim.info",
        input: { grid: "stations.nc" }, params: { variable: "flow", lat: 41, lon: -92 }, expect: "reject", mentions: /no gridded variable was found in this NetCDF4 file.*gdal\.mdim\.info/s,
      },
      {
        id: "grid-without-coordinates", desc: "a grid with nothing to place it by, T(y, x) with no coordinates and no latitude or longitude arrays, is not read by place: taken for degrees, its 6 by 4 cells would answer a point at lat 2, lon 3",
        input: { grid: "bare.nc" }, params: { variable: "T", lat: 2, lon: 3 }, expect: "reject", mentions: /grid has no coordinate for its columns and rows, and no latitude and longitude arrays that place every one of its cells/,
      },
      {
        id: "wrf-grid-off-it", desc: "a model's own grid, placed by XLAT and XLONG: lat 2, lon 3 would be one of its 6 by 4 cells if they were taken for degrees, and is nowhere near it",
        input: { grid: "curvilinear.nc" }, params: { variable: "T2", lat: 2, lon: 3 }, expect: "reject", mentions: /\(2, 3\) is outside this file's grid/,
      },
      {
        id: "wrf-grid", desc: "the same grid at one of its cell centres (the storm's row 1, column 2, moved to 40.3325, -91.3375): that cell's three steps, dated by the file's Times, which WRF writes as text",
        input: { grid: "curvilinear.nc" }, params: { variable: "T2", lat: 40.3325, lon: -91.3375 }, expect: "ok",
        check: (o) => same(o.inline?.timeseries?.map((p: any) => p.value), [281, 282, 283], "T2")
          ?? (/curvilinear: these are the values of the cell whose centre is nearest the point/.test(o.inline?.note ?? "") ? null : `no note that the grid is curvilinear: ${o.inline?.note}`),
      },
      ...(["rotated.nc", "rotated.zarr.zip"] as const).flatMap((grid) => [
        {
          id: `curvilinear:${grid}`, desc: `a grid turned 25 degrees and placed by two-dimensional lat and lon arrays (${grid}): the point is in cell (5, 7), whose values are 507 and 10507`,
          input: { grid }, params: { variable: "tas", lat: 40.679064, lon: -92.490223 }, expect: "ok" as const,
          check: (o: Output) => same(o.inline?.timeseries, [{ time: "2024-06-01T00:00:00Z", value: 507 }, { time: "2024-06-01T01:00:00Z", value: 10507 }], "tas")
            ?? same(o.inline?.location, { lat: 40.679064, lon: -92.490223 }, "the cell's centre"),
        },
        {
          id: `curvilinear-off-the-grid:${grid}`, desc: "a point inside the grid's extent that the turned grid does not reach is refused, not given a far cell's value",
          input: { grid }, params: { variable: "tas", lat: 39.99, lon: -91.5 }, expect: "reject" as const, mentions: /outside this file's grid/,
        },
      ]),
      ...both(CLOCKS, (f, input) => [
        {
          id: `second-time-axis:${f}`, desc: `a variable on a file's second time axis has that axis's times and all its steps (${f}; the NetCDF's gave one value, at the first axis's times)`,
          input, params: { variable: "soil", ...centre(1, 3) }, expect: "ok", check: series([13, 1013, 2013, 3013], [0, 3, 6, 9].map(hour)),
        },
        {
          id: `second-time-axis-by-date:${f}`, desc: `a date picks the step on the variable's own axis (${f})`,
          input, params: { variable: "soil", ...centre(1, 3), date: "2024-06-01T06:00Z" }, expect: "ok", check: series([2013], [hour(6)]),
        },
        {
          id: `trimmed-two-axes:${f}`, desc: `a ${f} file cut by raster.trim to 02:00-06:00 holds each variable's own steps of that period (soil came out as 06:00 and 09:00)`,
          input: { op: "raster.trim", params: { variables: ["precip", "soil"], dateRange: ["2024-06-01T02:00Z", "2024-06-01T06:00Z"] }, input },
          params: { variable: "soil", ...centre(1, 3) }, expect: "ok", check: series([1013, 2013], [hour(3), hour(6)]),
        },
      ]),
      ...both(LCC, (f, input) => [
        ...LAMBERT.cells.map((cell, k) => ({ cell, k })).filter(({ k }) => k % 9 === 0).map(({ cell, k }): GeoCase => ({
          id: `projected:${f}:${k}`,
          desc: `a Lambert conformal ${f} grid: the cell ecCodes puts at ${cell.lat}, ${cell.lon} holds ${1000 + k} and ${1100 + k} (SciWrid took x and y for lon and lat)`,
          input, params: { variable: "temp", lat: cell.lat, lon: cell.lon }, expect: "ok", check: series([1000 + k, 1100 + k], LCC_TIMES),
        })),
        { id: `projected-off-grid:${f}`, desc: `a point south of a projected ${f} grid is refused, with the grid's extent in lon/lat`, input, params: { variable: "temp", lat: 41.3, lon: -91.6 }, expect: "reject", mentions: /outside this file's grid, which covers lon -91\.6\d* to -91\.3\d*, lat 41\.4\d* to 41\.6\d*/ },
      ]),
    ],
  },
  {
    id: "raster.extractGrid",
    source: "containers/geo-transform/src/ops/gridded.mjs extractGrid",
    consumes: "a gridded file: GRIB, NetCDF or Zarr",
    produces: "a GeoTIFF in lon/lat on the grid asked for; cells without a value, or off the file, are NaN",
    params: [
      { name: "variable", type: "string", required: true, example: "precip", wrongValue: 5, misspelling: "var" },
      { name: "bbox", type: "array", required: true, units: "degrees", example: BOX, wrongValue: "Iowa", misspelling: "extent" },
      { name: "size", type: "array", required: true, units: "cells", example: [6, 4], wrongValue: [6.5, 0], misspelling: "dims", note: "[width, height], GDAL's name for a target size; width and height still work" },
      { name: "t1", type: "integer", default: 0, example: 1, wrongValue: -1, misspelling: "step", note: "the time step; time, its former name, still works" },
      { name: "date", type: "string", example: "2024-06-01T02:00Z", wrongValue: "noon", misspelling: "when" },
    ],
    baseline: { input: NC, params: { variable: "precip", bbox: BOX, size: [6, 4 ]}, check: grid(6, 4, steps(0)) },
    cases: [
      ...eachFormat("each-format", "step 1 on the file's own grid, the missing cell no-data", (v) => ({ variable: v, bbox: BOX, size: [6, 4], time: 1 }), grid(6, 4, steps(1))),
      { id: "by-date", desc: "date picks the step", params: { variable: "precip", bbox: BOX, size: [6, 4], date: "2024-06-01T02:00Z" }, expect: "ok", check: grid(6, 4, steps(2)) },
      { id: "window", desc: "a window of 2x2 cells", params: { variable: "precip", bbox: [-92, 40.5, -91, 41.5], size: [2, 2 ]}, expect: "ok", check: grid(2, 2, (r, c) => precip(0, r + 1, c + 2)) },
      {
        id: "wider-box", desc: "a box wider than the file: the cells off it are no-data, not the edge repeated", input: FILES.grib2,
        params: { variable: "APCP", bbox: [-94, 39, -89, 43], size: [10, 8 ]}, expect: "ok",
        check: grid(10, 8, (r, c) => (r < 2 || r > 5 || c < 2 || c > 7 ? NaN : precip(0, r - 2, c - 2))),
      },
      { id: "off-the-file", desc: "a box that misses the file is refused", params: { variable: "precip", bbox: [10, 10, 12, 12], size: [2, 2 ]}, expect: "reject", mentions: /does not overlap this file's grid/ },
      { id: "step-past-end", desc: "a step past the last is refused", params: { variable: "precip", bbox: BOX, size: [6, 4], t1: 9 }, expect: "reject", mentions: /t1 9 is past the last time step/ },
      { id: "former-name-time", desc: "time, the step's former name, and width and height, the size's, are still taken", params: { variable: "precip", bbox: BOX, width: 6, height: 4, time: 2 }, expect: "ok", check: grid(6, 4, steps(2)) },
      { id: "reversed-box", desc: "a box with min after max is refused", params: { variable: "precip", bbox: [-90, 42, -93, 40], size: [6, 4 ]}, expect: "reject", mentions: /min before max/ },
      ...both(CLOCKS, (f, input) => [{
        id: `second-time-axis:${f}`, desc: `the last step of a variable on a file's second time axis, by its date (${f})`,
        input, params: { variable: "soil", bbox: BOX, size: [6, 4], date: "2024-06-01T09:00Z" }, expect: "ok", check: grid(6, 4, (r, c) => 3000 + 10 * r + c),
      }]),
      ...both(LCC, (f, input) => [{
        id: `projected:${f}`, desc: `a Lambert conformal ${f} grid warped onto lon/lat: every one of its 48 cells is there at step 1, and nothing else`,
        input, params: { variable: "temp", bbox: [-91.72, 41.37, -91.22, 41.75], size: [60, 40], t1: 1 }, expect: "ok",
        check: (o) => {
          if (!o.raster) return `no raster: ${o.text.slice(0, 120)}`;
          const seen = new Set(values(o).filter((v) => !Number.isNaN(v)));
          const want = Array.from({ length: 48 }, (_, k) => 1100 + k);
          const stray = [...seen].filter((v) => !want.includes(v)), lost = want.filter((v) => !seen.has(v));
          return stray.length || lost.length ? `values not in the file: ${stray.slice(0, 5)}; cells not found: ${lost.slice(0, 5)}` : values(o).some(Number.isNaN) ? null : "no cell off the grid is no-data";
        },
      }]),
    ],
  },
  {
    id: "raster.aggregateGrid",
    source: "containers/geo-transform/src/ops/gridded.mjs aggregateGrid",
    consumes: "a gridded file: GRIB, NetCDF or Zarr",
    produces: "a GeoTIFF of the variable reduced over the steps at each cell",
    params: [
      { name: "variable", type: "string", required: true, example: "precip", wrongValue: 5, misspelling: "var" },
      { name: "bbox", type: "array", required: true, units: "degrees", example: BOX, wrongValue: "Iowa", misspelling: "extent" },
      { name: "size", type: "array", required: true, units: "cells", example: [6, 4], wrongValue: [6.5, 0], misspelling: "dims", note: "[width, height], GDAL's name for a target size; width and height still work" },
      { name: "fn", type: "string", default: "mean", allowed: ["mean", "sum", "min", "max"], example: "sum", wrongValue: "median", misspelling: "how", note: "reduce, its former name, still works" },
      { name: "t1", type: "integer", example: 1, wrongValue: -1, misspelling: "start" },
      { name: "t2", type: "integer", example: 2, wrongValue: 1.5, misspelling: "end" },
      { name: "dateRange", type: "array", example: ["2024-06-01", "2024-06-01"], wrongValue: "2024-06-01", misspelling: "dates", replaces: ["t1", "t2"] },
    ],
    baseline: {
      input: NC, params: { variable: "precip", bbox: BOX, size: [6, 4], fn: "sum", t1: 0, t2: 2 },
      check: grid(6, 4, (r, c) => [0, 1, 2].map((t) => precip(t, r, c)).filter((v) => !Number.isNaN(v)).reduce((a, b) => a + b, 0)),
    },
    cases: [
      ...eachFormat("each-format", "the mean over the three steps, the missing cell left out", (v) => ({ variable: v, bbox: BOX, size: [6, 4], fn: "mean", t1: 0, t2: 2 }),
        grid(6, 4, (r, c) => (r === 1 && c === 2 ? (12 + 212) / 2 : 100 + 10 * r + c))),
      { id: "whole-day", desc: "a date range of one day without times takes all three steps", params: { variable: "precip", bbox: BOX, size: [6, 4], fn: "max", dateRange: ["2024-06-01", "2024-06-01"] }, expect: "ok", check: grid(6, 4, steps(2)) },
      { id: "former-name-reduce", desc: "reduce, fn's former name, and width and height, the size's, are still taken", params: { variable: "precip", bbox: BOX, width: 6, height: 4, reduce: "max", t1: 0, t2: 2 }, expect: "ok", check: grid(6, 4, steps(2)) },
      { id: "no-range", desc: "without t1/t2 or dateRange it is refused, saying what to give", params: { variable: "precip", bbox: BOX, size: [6, 4 ]}, expect: "reject", mentions: /needs the time steps to combine: t1 and t2/ },
      { id: "step-past-end", desc: "a range past the last step is refused, not filled with the last step", params: { variable: "precip", bbox: BOX, size: [6, 4], t1: 0, t2: 9 }, expect: "reject", mentions: /t2 9 is past the last time step/ },
      // accum.grib2: APCP as HRRR writes it (template 4.8), the hourly totals 0-1 h (1 mm) and
      // 1-2 h (2 mm), and the run total 0-2 h (3 mm) beside the second.
      {
        id: "hourly-and-run-totals-apart",
        desc: "summing a GRIB file's hourly totals gives 3 mm; the run total is its own variable, not a step added in (which gave 6)",
        input: { grid: "accum.grib2" },
        params: { variable: "APCP01", bbox: BOX, size: [6, 4], fn: "sum", t1: 0, t2: 1 },
        expect: "ok",
        check: grid(6, 4, () => 3),
      },
      {
        id: "accumulation-period-asked-for",
        desc: "'APCP' on a file with hourly and 2-hour totals is refused, naming each with its period",
        input: { grid: "accum.grib2" },
        params: { variable: "APCP", bbox: BOX, size: [6, 4], fn: "sum", t1: 0, t2: 1 },
        expect: "reject",
        mentions: /over several accumulation periods: APCP01 \(1-hour totals\), APCP02 \(2-hour totals\)/,
      },
    ],
  },
  {
    id: "raster.trim",
    source: "containers/geo-transform/src/ops/gridded.mjs trim",
    consumes: "a gridded file: GRIB, NetCDF or Zarr",
    produces: "a file of the same format holding the variables and steps asked for",
    params: [
      { name: "variables", type: "array", required: true, example: ["precip"], wrongValue: "precip", misspelling: "vars" },
      { name: "t1", type: "integer", example: 1, wrongValue: -1, misspelling: "start" },
      { name: "t2", type: "integer", example: 2, wrongValue: 1.5, misspelling: "end" },
      { name: "dateRange", type: "array", example: ["2024-06-01T01:00Z", "2024-06-01T02:00Z"], wrongValue: "2024-06-01", misspelling: "dates", replaces: ["t1", "t2"] },
      { name: "bbox", type: "array", units: "degrees", example: [-92, 40.5, -91, 41.5], wrongValue: "Iowa", misspelling: "extent" },
    ],
    baseline: { input: NC, params: { variables: ["precip"] }, check: (o) => (o.kind === "raster" && o.dtype === DTYPE.netcdf4 ? null : `kind ${o.kind}, dtype ${o.dtype}`) },
    cases: [
      ...(Object.keys(FILES) as (keyof typeof FILES)[]).map((f): GeoCase => ({
        id: `same-format:${f}`, desc: `a ${f} file comes back as ${f}, smaller`, input: FILES[f], params: { variables: [PRECIP[f]], t1: 1, t2: 2 }, expect: "ok",
        check: (o) => (o.kind === "raster" && o.dtype === DTYPE[f] ? null : `kind ${o.kind}, dtype ${o.dtype}`),
      })),
      { id: "grib-box", desc: "a box on a GRIB file is refused, pointing to extractGrid", input: FILES.grib2, params: { variables: ["APCP"], bbox: [-92, 40.5, -91, 41.5] }, expect: "reject", mentions: /cannot cut a GRIB2 file to a box. Use raster.extractGrid/ },
      { id: "step-past-end", desc: "a step past the last is refused, not ignored", params: { variables: ["precip"], t1: 9 }, expect: "reject", mentions: /t1 9 is past the last time step/ },
      { id: "by-date-range", desc: "the last two hours by dateRange: NetCDF used to be cut to no time at all and refused", params: { variables: ["precip"], dateRange: ["2024-06-01T01:00Z", "2024-06-01T02:00Z"] }, expect: "ok", check: (o) => (o.kind === "raster" && o.dtype === DTYPE.netcdf4 ? null : `kind ${o.kind}, dtype ${o.dtype}`) }, // trim reads its result back and refuses a cut with the wrong steps; the service test counts them
      ...both(CLOCKS, (f, input) => [
        {
          id: `two-axes-by-step:${f}`, desc: `t1 and t2 on variables of two time axes count on each one's own, and the reply says they cover different times (${f})`,
          input, params: { variables: ["precip", "soil"], t1: 1, t2: 2 }, expect: "ok", check: (o) => (o.dtype !== DTYPE[f] ? `dtype ${o.dtype}` : o.text.includes(TWO_AXES) ? null : `no note on the two axes: ${o.text}`),
        },
        {
          id: `two-axes-by-date:${f}`, desc: `a date range cuts both to one period, with no note (${f}; the NetCDF was refused with GDAL's "Non numeric bound")`,
          input, params: { variables: ["precip", "soil"], dateRange: ["2024-06-01T02:00Z", "2024-06-01T06:00Z"] }, expect: "ok", check: (o) => (o.dtype !== DTYPE[f] ? `dtype ${o.dtype}` : o.text.includes(TWO_AXES) ? `a note it doesn't need: ${o.text}` : null),
        },
        {
          id: `two-axes-no-steps:${f}`, desc: `a period with none of one variable's steps is refused, naming that variable's steps (${f})`,
          input, params: { variables: ["precip", "soil"], dateRange: ["2024-06-01T04:00Z", "2024-06-01T05:00Z"] }, expect: "reject", mentions: /no time step from .*'soil' has 4 time steps/,
        },
      ]),
      ...both(LCC, (f, input) => [
        { id: `projected-steps:${f}`, desc: `a projected ${f} grid is cut by time step`, input, params: { variables: ["temp"], t1: 1 }, expect: "ok", check: (o) => (o.dtype === DTYPE[f] ? null : `dtype ${o.dtype}`) },
        { id: `projected-box:${f}`, desc: `a lon/lat box on a projected ${f} grid is refused, pointing to extractGrid`, input, params: { variables: ["temp"], bbox: [-91.6, 41.5, -91.4, 41.6] }, expect: "reject", mentions: /its grid is not in lon\/lat\. Use raster\.extractGrid/ },
      ]),
    ],
  },
];
