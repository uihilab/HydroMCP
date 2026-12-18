// Raster arithmetic, reprojection and polygon ops: bandMath, mask, algebra, reproject,
// clipToPolygon, zonalStats. Inputs are the generated valleys in
// geo-specs/data (generate/dems.mjs), whose every cell value is known: cell (x, y) is
// 100 + 3·|x − 10| + (20 − y). The right answers follow from that.

import { type GeoOpSpec, type Output } from "../lib/spec.ts";

const W = 21, H = 21;
const valley = (x: number, y: number) => 100 + 3 * Math.abs(x - 10) + (20 - y);
const at = (o: Output, x: number, y: number) => Number(o.raster!.values[y * o.raster!.width + x]);
const all = (o: Output) => Array.from(o.raster!.values as ArrayLike<number>, Number);
const near = (got: number, want: number, tol: number, what: string) => (Math.abs(got - want) <= tol ? null : `${what}: ${got}, expected ${want} (within ${tol})`);
const cells = (keep: (x: number, y: number) => boolean) => {
  const out: number[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (keep(x, y)) out.push(valley(x, y));
  return out;
};
const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;

const NODATA_DEM = "valley-nodata-utm.tif";
const BORDER = (x: number, y: number) => x < 2 || y < 2 || x > 18 || y > 18;

// The lon/lat valley's grid, and a triangle over it: apex at the top centre, base along the
// bottom edge. No cell centre lies on its edge.
const LX = -91.6, LY = 41.7, C = 0.0003;
const polygon = (ring: number[][], crs?: string) => ({
  type: "FeatureCollection",
  ...(crs ? { crs: { type: "name", properties: { name: crs } } } : {}),
  features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }],
});
const TRIANGLE = polygon([[LX + 10.5 * C, LY], [LX + 21 * C, LY - 21 * C], [LX, LY - 21 * C], [LX + 10.5 * C, LY]]);
const inTriangle = (x: number, y: number) => Math.abs(x + 0.5 - 10.5) <= ((y + 0.5) / 21) * 10.5;
const box = (w: number, s: number, e: number, n: number, crs?: string) => polygon([[w, s], [e, s], [e, n], [w, n], [w, s]], crs);

// The watershed above the valley's mid-point (10, 10) is its upper 11 rows; raster.vectorize
// traces it in the DEM's CRS (UTM 15N).
const UPPER = (_x: number, y: number) => y <= 10;
const UPPER_OUTLINE = { op: "raster.vectorize", input: { op: "raster.watershed", params: { pourPoint: { x: 10, y: 10 } }, input: "valley-utm.tif" } };
const UTM15 = "urn:ogc:def:crs:EPSG::26915";

/** The stats zonalStats must return for the valley cells `keep` selects. */
const zone = (keep: (x: number, y: number) => boolean) => (o: Output) => {
  const v = cells(keep), s = o.inline;
  if (!s) return `no inline result: ${o.text.slice(0, 120)}`;
  if (s.count !== v.length) return `count ${s.count}, expected ${v.length} (the cells whose centre is inside)`;
  return near(s.mean, mean(v), 1e-6, "mean") ?? near(s.min, Math.min(...v), 1e-6, "min") ?? near(s.max, Math.max(...v), 1e-6, "max") ?? near(s.sum, v.reduce((a, b) => a + b, 0), 1e-3, "sum");
};

export const RASTER: GeoOpSpec[] = [
  {
    id: "raster.info",
    source: "containers/geo-transform/src/ops/raster.mjs info (GDAL); gridded.mjs gridInfo for GRIB, NetCDF and Zarr",
    consumes: "any raster: a GeoTIFF, or a GRIB, NetCDF or Zarr file",
    produces: "inline: CRS, extent, shape, bands and no-data value; for a gridded file its variables, steps and grid",
    params: [],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) => {
        const s = o.inline;
        if (!s) return `no inline result: ${o.text.slice(0, 120)}`;
        if (s.crs !== "EPSG:26915" || JSON.stringify(s.shape) !== "[21,21]" || s.bands !== 1) return `crs ${s.crs}, shape ${JSON.stringify(s.shape)}, bands ${s.bands}`;
        return JSON.stringify(s.bbox) === "[620000,4614370,620630,4615000]" ? null : `extent ${JSON.stringify(s.bbox)}`;
      },
    },
    cases: [
      { id: "no-data-value", desc: "a raster's tagged no-data value is reported", input: NODATA_DEM, expect: "ok", check: (o) => (o.inline?.nodata === -9999 ? null : `nodata is ${o.inline?.nodata}`) },
      { id: "no-no-data-value", desc: "a raster with none reports none", expect: "ok", check: (o) => (o.inline?.nodata === undefined ? null : `nodata is ${o.inline?.nodata}`) },
      // The storm fixtures (specs/gridded.ts): 6x4 cells of 0.5 degrees over lon -93..-90, lat 40..42, three hourly steps.
      ...([["storm.nc", "netcdf4", "precip", "mm"], ["storm-classic.nc", "netcdf3", "precip", "mm"], ["storm.zarr.zip", "zarr", "precip", "mm"], ["storm.grib2", "grib2", "APCP", "kg/(m^2)"]] as const).map(([file, format, name, units]) => ({
        id: `gridded:${format}`,
        desc: `a ${format} file: its variables with units and steps, and the grid's edges, not its cell centres`,
        input: { grid: file },
        expect: "ok" as const,
        check: (o: Output) => {
          const s = o.inline;
          if (s?.format !== format) return `format ${s?.format}: ${o.text.slice(0, 120)}`;
          const v = s.variables?.[0];
          if (v?.name !== name || v.units !== units || v.steps !== 3) return `first variable ${JSON.stringify(v)}`;
          if (JSON.stringify(s.bbox) !== "[-93,40,-90,42]") return `extent ${JSON.stringify(s.bbox)}`;
          return s.grid?.width === 6 && s.grid?.height === 4 && s.times?.count === 3 ? null : `grid ${JSON.stringify(s.grid)}, times ${JSON.stringify(s.times)}`;
        },
      })),
      {
        id: "gridded:lambert",
        desc: "a Lambert conformal GRIB2 (HRRR's projection): projected grid, 3000 m cells",
        input: { grid: "lambert.grib2" },
        expect: "ok",
        check: (o) => (o.inline?.grid?.cellUnits === "metres" && o.inline.grid.cell?.[0] === 3000 && /lcc/.test(o.inline.grid.crs) ? null : `grid ${JSON.stringify(o.inline?.grid)}`),
      },
    ],
  },
  {
    id: "raster.clipToPixelWindow",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs clipToPixelWindow",
    consumes: "any raster (band 1)",
    produces: "the cells of a window of columns and rows",
    params: [{ name: "window", type: "array", required: true, units: "cells", example: [2, 3, 6, 7], wrongValue: "top left", misspelling: "bbox", note: "[minCol,minRow,maxCol,maxRow]; the max column and row are left out" }],
    baseline: {
      input: "valley-utm.tif",
      params: { window: [2, 3, 6, 7] },
      check: (o) => (o.raster!.width !== 4 || o.raster!.height !== 4 ? `output is ${o.raster!.width}x${o.raster!.height}, expected 4x4` : all(o).every((v, i) => v === valley(2 + (i % 4), 3 + Math.floor(i / 4))) ? null : "the cells aren't those of columns 2-5, rows 3-6"),
    },
    cases: [
      { id: "window-off-the-raster", desc: "a window larger than the raster gives the part on it", params: { window: [0, 0, 100, 100] }, expect: "ok", check: (o) => (o.raster!.width === W && o.raster!.height === H ? null : `output is ${o.raster!.width}x${o.raster!.height}`) },
      { id: "window-inside-out", desc: "max before min", params: { window: [5, 5, 2, 2] }, expect: "reject", mentions: /empty/ },
      {
        id: "no-data-kept",
        desc: "the window of a raster with a no-data value keeps the value tagged, and the reply counts those cells",
        input: NODATA_DEM,
        params: { window: [0, 0, 5, 5] },
        expect: "ok",
        check: (o) => (o.raster!.nodata !== -9999 ? `tagged no-data is ${o.raster!.nodata}` : /25 cells, 16 no-data/.test(o.text) ? null : `the reply doesn't count the no-data cells: ${o.text.slice(0, 200)}`),
      },
    ],
  },
  {
    id: "raster.render",
    source: "containers/geo-transform/src/ops/picture.mjs render",
    consumes: "any GeoTIFF raster (band 1)",
    produces: "a PNG picture, one pixel per cell, coloured by value",
    params: [
      { name: "ramp", type: "string", default: "viridis", allowed: ["viridis", "plasma", "grayscale", "RdBu"], example: "grayscale", wrongValue: "jet", misspelling: "colormap" },
      { name: "vmin", type: "number", example: 0, wrongValue: "low", misspelling: "min" },
      { name: "vmax", type: "number", example: 500, wrongValue: "high", misspelling: "max" },
    ],
    baseline: {
      input: "valley-utm.tif",
      params: {},
      check: (o) =>
        o.kind !== "artifact" ? `the result is a ${o.kind}`
        : !/A 21x21 picture; its colours \(viridis\) run from 100 to 150\. Shown below\./.test(o.text) ? `the reply doesn't say what the colours span: ${o.text.slice(0, 200)}`
        : o.images?.length !== 1 || o.images[0].mimeType !== "image/png" || o.images[0].width !== 21 || o.images[0].height !== 21 ? `the reply doesn't show the 21x21 picture: ${JSON.stringify(o.images)}`
        : null,
    },
    cases: [
      { id: "no-data-out-of-the-colours", desc: "a -9999 border is not the bottom of the colour range", input: NODATA_DEM, expect: "ok", check: (o) => (/run from 102 to 142\./.test(o.text) ? null : `colour range: ${o.text.slice(0, 200)}`) },
      { id: "a-given-range", desc: "vmin and vmax set what the colours span", params: { vmin: 0, vmax: 500 }, expect: "ok", check: (o) => (/run from 0 to 500\./.test(o.text) ? null : `colour range: ${o.text.slice(0, 200)}`) },
      {
        id: "a-large-raster-shown-smaller",
        desc: "a raster over 1024 cells on a side is stored a pixel per cell and shown averaged down to 1024, in the full raster's colours",
        input: { op: "raster.reproject", params: { "output-crs": "EPSG:26915", size: [2100, 1050 ]}, input: "valley-utm.tif" },
        expect: "ok",
        check: (o) =>
          !/A 2100x1050 picture; its colours \(viridis\) run from 100 to 150\. Shown below at 1024x512, each pixel the mean of the cells it covers\./.test(o.text) ? `reply: ${o.text.slice(0, 300)}`
          : o.images?.length !== 1 || o.images[0].width !== 1024 || o.images[0].height !== 512 ? `shown: ${JSON.stringify(o.images)}`
          : null,
      },
      { id: "a-gridded-file-straight-in", desc: "a GRIB2 file is refused, pointing to raster.extractGrid (it drew the file's first field)", input: { grid: "storm.grib2" }, expect: "reject", mentions: /raster\.render reads a GeoTIFF, and this handle is a GRIB2 file\..*raster\.extractGrid/s },
    ],
  },
  {
    id: "raster.bandMath",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs bandMath",
    consumes: "any raster (band 1)",
    produces: "the raster with one arithmetic operation applied to every cell; no-data stays no-data",
    params: [
      { name: "op", type: "string", required: true, example: "*", wrongValue: "sqrt", misspelling: "operation", note: "+ - * / pow min max abs log clamp" },
      { name: "operand", type: "number", example: 2, wrongValue: "three", misspelling: "value", note: "a number; [low, high] for clamp; none for abs and log" },
    ],
    baseline: { input: "valley-utm.tif", params: { op: "*", operand: 2 }, check: (o) => (all(o).every((v, i) => v === 2 * valley(i % W, Math.floor(i / W))) ? null : "not every cell is doubled") },
    cases: [
      {
        id: "clamp-takes-a-range",
        desc: "clamp with [low, high] limits every cell to the range",
        params: { op: "clamp", operand: [105, 110] },
        expect: "ok",
        check: (o) => (all(o).every((v, i) => v === Math.min(Math.max(valley(i % W, Math.floor(i / W)), 105), 110)) ? null : `values range ${Math.min(...all(o))} to ${Math.max(...all(o))}, expected each cell limited to 105-110`),
      },
      { id: "clamp-needs-a-range", desc: "clamp with one number has no range to limit to", params: { op: "clamp", operand: 105 }, expect: "reject", mentions: /\[low, high\]/ },
      { id: "abs-takes-no-operand", desc: "abs runs without an operand", params: { op: "abs" }, expect: "ok", check: (o) => near(at(o, 0, 0), valley(0, 0), 0, "abs of cell (0, 0)") },
      { id: "times-needs-a-number", desc: "'*' without an operand", params: { op: "*" }, expect: "reject", mentions: /operand/ },
      { id: "division-by-zero", desc: "dividing every cell by 0 is refused, not returned as zeros", params: { op: "/", operand: 0 }, expect: "reject", mentions: /divide by 0/ },
      {
        id: "no-data-stays-no-data",
        desc: "a -9999 border is not multiplied into -19998",
        input: NODATA_DEM,
        expect: "ok",
        check: (o) => (!Number.isNaN(at(o, 0, 0)) ? `no-data cell (0, 0) came out as ${at(o, 0, 0)}` : near(at(o, 5, 5), 2 * valley(5, 5), 0, "cell (5, 5)")),
      },
      {
        id: "no-result-is-no-data",
        desc: "the log of a negative raster has no values, and the reply says so",
        input: { op: "raster.bandMath", params: { op: "*", operand: -1 }, input: "valley-utm.tif" },
        params: { op: "log" },
        expect: "ok",
        check: (o) => (all(o).some(Number.isFinite) ? "a cell has a value" : /Every cell of the result is no-data/.test(o.text) ? null : `the reply doesn't say the result is empty: ${o.text.slice(0, 160)}`),
      },
    ],
  },
  {
    id: "raster.mask",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs mask",
    consumes: "any raster (band 1)",
    produces: "the raster with the cells outside the range as no-data",
    params: [
      { name: "min", type: "number", example: 100, wrongValue: "low", misspelling: "minimum" },
      { name: "max", type: "number", example: 110, wrongValue: "high", misspelling: "maximum" },
      { name: "binary", type: "boolean", default: false, example: true, wrongValue: "yes", misspelling: "binarize", note: "1 in the range, 0 outside it" },
      { name: "nodata", type: "number", example: -1, wrongValue: "none", misspelling: "no_data", note: "written in the removed cells instead of NaN" },
    ],
    baseline: {
      input: "valley-utm.tif",
      params: { min: 100, max: 110 },
      check: (o) => {
        const v = all(o), want = cells((x, y) => valley(x, y) <= 110).length;
        if (v.includes(0)) return "removed cells were written as 0, which reads as a value";
        if (v.filter(Number.isFinite).length !== want) return `${v.filter(Number.isFinite).length} cells kept, expected ${want}`;
        if (!Number.isNaN(Number(o.raster!.nodata))) return `the output tags ${o.raster!.nodata} as no-data, expected NaN`;
        return v.every((x, i) => Number.isNaN(x) || x === valley(i % W, Math.floor(i / W))) ? null : "a kept cell changed value";
      },
    },
    cases: [
      { id: "one-bound", desc: "max alone keeps everything up to it", params: { max: 110 }, expect: "ok", check: (o) => (all(o).filter(Number.isFinite).length === cells((x, y) => valley(x, y) <= 110).length ? null : "wrong cells kept") },
      { id: "no-bound", desc: "with neither min nor max there is no range", params: {}, expect: "reject", mentions: /min/ },
      {
        id: "binary-mask",
        desc: "binary writes 1 at 140 m and above and 0 below: a 0/1 mask with nothing tagged as no-data",
        params: { min: 140, binary: true },
        expect: "ok",
        check: (o) => (o.raster!.nodata != null ? `the mask tags ${o.raster!.nodata} as no-data` : all(o).every((v, i) => v === (valley(i % W, Math.floor(i / W)) >= 140 ? 1 : 0)) ? null : "not 1 in the range and 0 outside it"),
      },
      {
        id: "binary-mask-of-nothing",
        desc: "a range no cell is in gives a mask of zeros, and the reply says what the raster's values are",
        params: { min: 900, binary: true },
        expect: "ok",
        check: (o) => (/No cell is within the range: the raster's values run from 100 to 150/.test(o.text) ? null : `the reply doesn't say the mask is empty: ${o.text.slice(0, 200)}`),
      },
      {
        id: "a-number-for-no-data",
        desc: "nodata=-1 writes -1 in the removed cells and tags it",
        params: { min: 100, max: 110, nodata: -1 },
        expect: "ok",
        check: (o) => (o.raster!.nodata !== -1 ? `tagged no-data is ${o.raster!.nodata}` : all(o).includes(-1) ? null : "no cell holds -1"),
      },
      { id: "nodata-inside-the-range", desc: "nodata=105 inside [100, 110] would mark the kept 105 m cells no-data: refused", params: { min: 100, max: 110, nodata: 105 }, expect: "reject", mentions: /nodata \(105\) is inside the range kept/ },
    ],
  },
  {
    id: "raster.algebra",
    source: "containers/geo-transform/src/ops/geoprocessor.mjs algebra",
    consumes: "any raster (band 1)",
    produces: "the two rasters combined cell by cell; no-data where either is no-data or a division is by 0",
    params: [{ name: "op", type: "string", required: true, allowed: ["+", "-", "*", "/"], example: "-", wrongValue: "pow", misspelling: "operator" }],
    baseline: {
      // The pit DEM filled, minus the pit DEM: the fill depth. The 3x3 pit is 5 m deep and
      // spills at 108 m, so cell (10, 10), at 105 m, is filled by 3 m, and nothing else changes
      // outside the pit.
      input: { op: "raster.fillSinks", input: "valley-pit-utm.tif" },
      inputB: "valley-pit-utm.tif",
      params: { op: "-" },
      check: (o) => near(at(o, 10, 10), 3, 1e-4, "fill depth at (10, 10)") ?? near(at(o, 3, 5), 0, 1e-4, "fill depth outside the pit"),
    },
    cases: [
      { id: "different-crs", desc: "a UTM raster and a lon/lat one of the same shape are not the same cells, and the refusal names gdal.raster.reproject with like (it named raster.reproject, which cannot match a projected grid)", input: "valley-utm.tif", inputB: "valley-wgs84.tif", params: { op: "-" }, expect: "reject", mentions: /same grid.*gdal\.raster\.reproject \(like: this raster's handle\)/s },
      { id: "second-input-is-a-vector", desc: "handleB is a vector layer", input: "valley-utm.tif", inputB: { kind: "vector" }, params: { op: "-" }, expect: "reject", mentions: /handleB is a vector handle.*raster\.algebra needs a raster there/s },
      {
        id: "different-size",
        desc: "a raster and a window of it",
        input: "valley-utm.tif",
        inputB: { op: "raster.clipToPixelWindow", params: { window: [0, 0, 5, 5] }, input: "valley-utm.tif" },
        params: { op: "-" },
        expect: "reject",
        mentions: /same grid/,
      },
      {
        id: "division-by-zero",
        desc: "divided by a raster of zeros there is no value anywhere, and the reply says so",
        input: "valley-utm.tif",
        inputB: { op: "raster.bandMath", params: { op: "*", operand: 0 }, input: "valley-utm.tif" },
        params: { op: "/" },
        expect: "ok",
        check: (o) => (all(o).some(Number.isFinite) ? `a cell divided by 0 has the value ${all(o).find(Number.isFinite)}` : /Every cell of the result is no-data/.test(o.text) ? null : "the reply doesn't say the result is empty"),
      },
      {
        id: "no-data-stays-no-data",
        desc: "no-data plus a value is no-data",
        input: NODATA_DEM,
        inputB: "valley-utm.tif",
        params: { op: "+" },
        expect: "ok",
        check: (o) => (!Number.isNaN(at(o, 0, 0)) ? `no-data cell (0, 0) came out as ${at(o, 0, 0)}` : near(at(o, 5, 5), 2 * valley(5, 5), 0, "cell (5, 5)")),
      },
    ],
  },
  {
    id: "raster.reproject",
    source: "containers/geo-transform/src/ops/raster.mjs reproject (GDAL warp)",
    consumes: "any raster with a CRS",
    produces: "the raster in the target CRS, optionally on a given extent and size",
    params: [
      { name: "output-crs", type: "string", required: true, example: "EPSG:26915", wrongValue: 4326, misspelling: "crs", note: "GDAL's name; toCrs and dstCrs, its former names, still work" },
      { name: "resampling", type: "string", default: "nearest", allowed: ["nearest", "bilinear", "cubic", "cubicspline", "lanczos", "average", "rms", "mode", "min", "max", "med", "q1", "q3", "sum"], example: "bilinear", wrongValue: "bilinaer", misspelling: "resample" },
      { name: "size", type: "array", units: "cells", example: [30, 30], wrongValue: [2.5, 30], misspelling: "dims", note: "[width, height], GDAL's name; width and height, the former ones, still work" },
      { name: "bbox", type: "array", units: "degrees", example: [LX, LY - 21 * C, LX + 21 * C, LY], wrongValue: "Iowa", misspelling: "extent", note: "[minLon,minLat,maxLon,maxLat], lon/lat whatever the target CRS" },
      { name: "output-data-type", type: "string", allowed: ["UInt8", "Int16", "UInt16", "Int32", "UInt32", "Float32", "Float64"], example: "Float32", wrongValue: "float", misspelling: "dtype", note: "GDAL's name and type names; outputType and 'Byte' still work" },
    ],
    baseline: {
      input: "valley-wgs84.tif",
      params: { "output-crs": "EPSG:26915" },
      check: (o) => (o.raster!.epsg !== 26915 ? `output CRS is EPSG:${o.raster!.epsg}` : all(o).some((v) => v >= 100 && v <= 150) ? null : "no elevation survived"),
    },
    cases: [
      {
        id: "lonlat-bbox-for-a-projected-target",
        desc: "the DEM's own lon/lat extent as bbox, target UTM: the output covers the DEM, not a 1x1 corner of UTM",
        params: { "output-crs": "EPSG:26915", bbox: [LX, LY - 21 * C, LX + 21 * C, LY] },
        expect: "ok",
        check: (o) => (o.raster!.width >= 15 && o.raster!.height >= 15 ? null : `output is ${o.raster!.width}x${o.raster!.height} cells: the bbox was read as UTM metres`),
      },
      {
        id: "width-alone",
        desc: "a width with 0 for the height: the height follows from the extent (square cells in, square out)",
        params: { "output-crs": "EPSG:4326", size: [42, 0] },
        expect: "ok",
        check: (o) => (o.raster!.width === 42 && o.raster!.height === 42 ? null : `output is ${o.raster!.width}x${o.raster!.height}, expected 42x42`),
      },
      {
        id: "ground-the-source-does-not-cover",
        desc: "a target grid 5 cells wider than the DEM on every side: its cells stay where they were, and the rest is no-data, not 0",
        params: { "output-crs": "EPSG:4326", bbox: [LX - 5 * C, LY - 26 * C, LX + 26 * C, LY + 5 * C], size: [31, 31 ]},
        expect: "ok",
        check: (o) => {
          for (let y = 0; y < 31; y++) for (let x = 0; x < 31; x++) {
            const inside = x >= 5 && x < 26 && y >= 5 && y < 26, v = at(o, x, y);
            if (inside ? v !== valley(x - 5, y - 5) : !Number.isNaN(v)) return `cell (${x}, ${y}) is ${v}, expected ${inside ? valley(x - 5, y - 5) : "no-data"}`;
          }
          return null;
        },
      },
      { id: "unknown-crs", desc: "an EPSG code that doesn't exist", params: { "output-crs": "EPSG:999999" }, expect: "reject", mentions: /unknown CRS/ },
      {
        id: "former-names",
        desc: "the names and values these params had before they took GDAL's still work: toCrs, width alone, near, outputType Byte",
        params: { toCrs: "EPSG:4326", width: 42, resampling: "near", outputType: "Byte" },
        expect: "ok",
        check: (o) => (o.raster!.width === 42 && o.raster!.height === 42 ? null : `output is ${o.raster!.width}x${o.raster!.height}, expected 42x42`),
      },
      { id: "size-of-nothing", desc: "a size of [0, 0] names no size and is refused", params: { "output-crs": "EPSG:4326", size: [0, 0] }, expect: "reject", mentions: /size must be \[width, height\]/ },
      {
        id: "integer-raster-without-no-data",
        desc: "the same wider grid from an Int16 copy with no no-data value: the margin is no-data in a Float32 result, not untagged 0s, and the reply says why",
        input: { op: "gdal.raster.set-type", params: { "output-data-type": "Int16" }, input: "valley-wgs84.tif" },
        params: { dstCrs: "EPSG:4326", bbox: [LX - 5 * C, LY - 26 * C, LX + 26 * C, LY + 5 * C], width: 31, height: 31 },
        expect: "ok",
        check: (o) => (Number.isNaN(at(o, 0, 0)) && at(o, 15, 25) === valley(10, 20) ? null : `corner ${at(o, 0, 0)}, cell (15, 25) ${at(o, 15, 25)}`)
          ?? (/Int16 with no no-data value, so the result is Float32/.test(o.text) ? null : `the reply doesn't say: ${o.text.slice(0, 200)}`),
      },
    ],
  },
  {
    id: "raster.clipToPolygon",
    source: "containers/geo-transform/src/ops/raster.mjs clipToPolygon (GDAL warp with a cutline)",
    consumes: "any raster with a CRS",
    produces: "the raster's cells whose centre is inside the polygon, on the same grid; the rest no-data",
    params: [],
    baseline: {
      input: "valley-wgs84.tif",
      inputB: { vector: TRIANGLE },
      params: {},
      check: (o) => {
        if (o.raster!.width !== W || o.raster!.height !== H) return `output is ${o.raster!.width}x${o.raster!.height}, expected the DEM's ${W}x${H}`;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const v = at(o, x, y);
          if (inTriangle(x, y) ? v !== valley(x, y) : !Number.isNaN(v)) return `cell (${x}, ${y}) is ${v}, expected ${inTriangle(x, y) ? valley(x, y) : "no-data"}`;
        }
        return null;
      },
    },
    cases: [
      {
        id: "outline-traced-on-a-projected-dem",
        desc: "a UTM DEM cut to the watershed outline raster.vectorize traced on it (coordinates in UTM metres)",
        input: "valley-utm.tif",
        inputB: UPPER_OUTLINE,
        expect: "ok",
        check: (o) => (o.raster!.width !== W || o.raster!.height !== 11 ? `output is ${o.raster!.width}x${o.raster!.height}, expected 21x11` : all(o).every((v, i) => v === valley(i % W, Math.floor(i / W))) ? null : "a cell changed value"),
      },
      {
        id: "lonlat-polygon-on-a-projected-dem",
        desc: "a lon/lat box around the whole valley, on the UTM DEM: every cell is kept",
        input: "valley-utm.tif",
        inputB: { vector: box(-91.57, 41.66, -91.54, 41.69) },
        expect: "ok",
        check: (o) => (all(o).filter(Number.isFinite).length === W * H ? null : `${all(o).filter(Number.isFinite).length} cells kept, expected all ${W * H}`),
      },
      { id: "second-input-is-points", desc: "handleB holds points, not a polygon", inputB: { kind: "vector" }, expect: "reject", mentions: /polygon/i },
      { id: "second-input-is-a-raster", desc: "handleB is a raster: refused before anything is sent, saying what it is and what is needed", inputB: "valley-wgs84.tif", expect: "reject", mentions: /wasn't run.*handleB is a raster handle \(image\/tiff\); raster\.clipToPolygon needs a vector there/s },
      { id: "polygon-off-the-raster", desc: "a polygon nowhere near the DEM", inputB: { vector: box(10, 10, 11, 11) }, expect: "reject", mentions: /overlap/ },
    ],
  },
  {
    id: "raster.zonalStats",
    source: "containers/geo-transform/src/ops/raster.mjs zonalStats (clipToPolygon + a reduce)",
    consumes: "any raster with a CRS (band 1)",
    produces: "inline {count, sum, mean, min, max} over the cells whose centre is inside the polygon",
    params: [{ name: "keepRaster", type: "boolean", example: true, wrongValue: "yes", misspelling: "keep" }],
    baseline: { input: "valley-wgs84.tif", inputB: { vector: TRIANGLE }, params: {}, check: zone(inTriangle) },
    cases: [
      { id: "outline-traced-on-a-projected-dem", desc: "mean elevation of the watershed above (10, 10), from raster.vectorize's outline in UTM metres", input: "valley-utm.tif", inputB: UPPER_OUTLINE, expect: "ok", check: zone(UPPER) },
      {
        id: "on-a-grid-from-a-gridded-file",
        desc: "on raster.extractGrid's grid from a NetCDF file: the storm's top row (precip 0 to 5) averages 2.5",
        input: { op: "raster.extractGrid", params: { variable: "precip", bbox: [-93, 40, -90, 42], size: [6, 4 ]}, input: { grid: "storm.nc" } },
        inputB: { vector: box(-93, 41.5, -90, 42) },
        expect: "ok",
        check: (o) => (o.inline?.count === 6 && o.inline.mean === 2.5 && o.inline.min === 0 && o.inline.max === 5 ? null : `got ${JSON.stringify(o.inline)}`),
      },
      { id: "lonlat-polygon-on-a-projected-dem", desc: "a lon/lat box around the whole valley, on the UTM DEM", input: "valley-utm.tif", inputB: { vector: box(-91.57, 41.66, -91.54, 41.69) }, expect: "ok", check: zone(() => true) },
      {
        id: "no-data-cells-left-out",
        desc: "on the DEM with a -9999 border, the border is not averaged in",
        input: NODATA_DEM,
        inputB: { vector: box(619000, 4614000, 621000, 4616000, UTM15) },
        expect: "ok",
        check: zone((x, y) => !BORDER(x, y)),
      },
      {
        id: "in-the-raster-units",
        desc: "the mean of a slope in percent is said in %",
        input: { op: "gdal.raster.slope", params: { unit: "percent" }, input: "valley-utm.tif" },
        inputB: UPPER_OUTLINE,
        expect: "ok",
        check: (o) => (o.inline?.units === "%" ? null : `units ${JSON.stringify(o.inline?.units)}`),
      },
      { id: "second-input-is-points", desc: "handleB holds points, not a polygon", inputB: { kind: "vector" }, expect: "reject", mentions: /polygon/i },
      {
        id: "several-polygons-are-one-zone",
        desc: "two sub-basins (the valley's columns 0-9 and 11-20) give one result over both, and the reply says so and names the op that gives one each",
        input: "valley-utm.tif",
        inputB: { vector: { ...box(620000, 4614370, 620300, 4615000, UTM15), features: [...box(620000, 4614370, 620300, 4615000).features, ...box(620330, 4614370, 620630, 4615000).features] } },
        expect: "ok",
        check: (o) => zone((x) => x !== 10)(o) ?? (/2 polygons, and these statistics are over all of them as one zone.*gdal\.raster\.zonal-stats/.test(o.text) ? null : `the reply doesn't say: ${o.text.slice(0, 240)}`),
      },
      {
        id: "utm-polygon-that-names-no-crs",
        desc: "UTM coordinates in a GeoJSON with no crs member read as lon/lat: refused saying so and how to name the CRS, not GDAL's 'Error transforming point'",
        input: "valley-utm.tif",
        inputB: { vector: box(620000, 4614370, 620630, 4615000) },
        expect: "reject",
        mentions: /handleB's coordinates \(x 620000 to 620630.*are not longitude and latitude.*crs member/s,
      },
      {
        id: "a-gridded-file-straight-in",
        desc: "a GRIB2 file's handle, not a grid taken out of it: refused, pointing to raster.extractGrid (GDAL would read its first field, whatever was wanted)",
        input: { grid: "storm.grib2" },
        inputB: { vector: box(-93, 40, -90, 42) },
        expect: "reject",
        mentions: /raster\.zonalStats reads a GeoTIFF, and this handle is a GRIB2 file\..*raster\.extractGrid/s,
      },
      {
        id: "a-netcdf-file-straight-in",
        desc: "the same with a NetCDF file, which failed with an empty message",
        input: { grid: "storm.nc" },
        inputB: { vector: box(-93, 40, -90, 42) },
        expect: "reject",
        mentions: /this handle is a NetCDF-4 file\..*raster\.extractGrid/s,
      },
    ],
  },
];
