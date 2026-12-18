// The gridded-file ops: raster.info on a GRIB, NetCDF or Zarr file, and
// raster.extractPoint, extractGrid, aggregateGrid and trim. Every format is read with GDAL: GRIB
// in grib.mjs, NetCDF and Zarr in gdalgrid.mjs. Both give the same file interface, and the checks
// are made here, once: the variable, the time steps, the point or box against the grid.
//
// Time steps are counted from 0 in time order, per variable. A date picks the nearest step; a
// date range picks the steps inside it, a date without a time covering its whole day.

import { writeFile, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { encodeRaster, gdal, tmp } from "./rasterio.mjs";
import { gribEdition, openGrib } from "./grib.mjs";
import { openCf, dimRoles } from "./gdalgrid.mjs";
import { histogram, axisProfiles, thumbnail, envInt } from "./picture.mjs";
import { OP_META } from "./meta.mjs";
import { progressMarks } from "../gdal/progress.mjs";

const execFileAsync = promisify(execFile);
const gridMaxCells = () => envInt("HYDRO_GRID_MAX_CELLS", 4_000_000);
const gridMaxTimesteps = () => envInt("HYDRO_GRID_MAX_TIMESTEPS", 366);
const histogramBins = () => envInt("HYDRO_HISTOGRAM_BINS", 12);
const axisProfileMax = () => envInt("HYDRO_AXIS_PROFILE_MAX", 16);
const thumbnailSize = () => envInt("HYDRO_THUMBNAIL_SIZE", 12);

/** The dtype a trimmed file is stored with (packages/mcp-server/src/retrievers/formats.ts). */
const DTYPE = {
  grib1: "application/wmo-grib2", grib2: "application/wmo-grib2",
  netcdf3: "application/x-netcdf", netcdf4: "application/x-netcdf", zarr: "application/zarr",
};
const FORMAT_NAME = { grib1: "GRIB1", grib2: "GRIB2", netcdf3: "NetCDF3", netcdf4: "NetCDF4", zarr: "Zarr" };

const HDF5 = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The names a Zarr store's entries have: version 2's metadata files, version 3's. */
const ZARR_ENTRIES = [".zgroup", ".zarray", ".zmetadata", "zarr.json"];

/**
 * "netcdf3", "netcdf4" or "zarr" by what the bytes begin with, else null. NetCDF classic begins
 * "CDF" and a version byte; NetCDF-4 is an HDF5 file, whose signature is at the start or after a
 * user block of 512 bytes or a doubling of it; a Zarr store comes zipped, and is told from other
 * zips by an entry of a store's metadata.
 */
export function cfFormat(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b[0] === 0x43 && b[1] === 0x44 && b[2] === 0x46 && (b[3] === 1 || b[3] === 2)) return "netcdf3";
  for (let at = 0; at + 8 <= b.length && at <= 1 << 22; at = at ? at * 2 : 512) {
    if (b.subarray(at, at + 8).equals(HDF5)) return "netcdf4";
  }
  if (b[0] === 0x50 && b[1] === 0x4b && ZARR_ENTRIES.some((name) => b.includes(name))) return "zarr";
  return null;
}

/** "grib1", "grib2", "netcdf3", "netcdf4" or "zarr" for a gridded file, else null (a GeoTIFF). */
export async function griddedFormat(bytes) {
  const edition = gribEdition(bytes);
  return edition ? `grib${edition}` : cfFormat(bytes);
}

async function openFile(bytes, op) {
  const format = await griddedFormat(bytes);
  if (!format) {
    const instead = OP_META[op]?.forGeotiff;
    throw new Error(`${op} reads GRIB, NetCDF and Zarr files, and this raster is none of them${instead ? `: ${instead}` : ". A GeoTIFF goes to the other raster ops as it is"}.`);
  }
  return format.startsWith("grib") ? openGrib(bytes) : openNetcdfOrZarr(bytes, format);
}

/**
 * NetCDF and Zarr are read with GDAL (decided 2026-10-09). SciWrid-Toolkit read them
 * until then: it took a projected grid's x and y for longitude and latitude, gave a NetCDF
 * variable on a second time axis the first axis's times, and on the files it read right was 2.4
 * to 74 times slower. It was removed the same day.
 */
async function openNetcdfOrZarr(bytes, format) {
  const file = await openCf(bytes, format);
  if (file) return file;
  throw new Error(
    `no gridded variable was found in this ${FORMAT_NAME[format]} file: none of its arrays has y and x, or latitude and longitude, as its last two dimensions. ` +
    "gdal.mdim.info lists its arrays and their dimensions."
  );
}

/** Run `fn(file)` on an open file and close it. */
async function withFile(bytes, op, fn) {
  const file = await openFile(bytes, op);
  try {
    return await fn(file);
  } finally {
    await file.close();
  }
}

const round = (v) => Number(v.toFixed(4));

/** Several fields at one time (ensemble members, or levels GDAL does not tell apart) are counted
 *  as steps in file order; the reply says so. */
const repeatedTimes = (times) => times.filter(Boolean).length !== new Set(times.filter(Boolean)).size;
const REPEATED = "Some steps share a time: the file holds several fields at one time (ensemble members, or levels the reader does not tell apart), counted as steps in file order.";
const extentText = (grid) =>
  grid.bbox ? `lon ${round(grid.bbox[0])} to ${round(grid.bbox[2])}, lat ${round(grid.bbox[1])} to ${round(grid.bbox[3])}` : "an extent that could not be read";

function findVariable(file, wanted, op) {
  const list = file.variables.map((v) => v.name);
  const shown = list.slice(0, 30).join(", ") + (list.length > 30 ? `, ... (${list.length} in all)` : "");
  if (typeof wanted !== "string" || !wanted.trim()) throw new Error(`${op} needs params.variable, one of: ${shown}`);
  const w = wanted.trim().toLowerCase();
  const exact = file.variables.filter((v) => v.name.toLowerCase() === w);
  if (exact.length === 1) return exact[0];
  const loose = file.variables.filter((v) => [v.element, v.long_name].some((n) => n && n.toLowerCase() === w));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    const how = loose.some((v) => v.accumulationHours !== undefined && v.level === loose[0].level) ? "over several accumulation periods" : "at several levels";
    const names = loose.map((v) => `${v.name}${v.accumulationHours !== undefined ? ` (${v.accumulationHours}-hour totals)` : ""}`);
    throw new Error(`'${wanted}' is in this file ${how}: ${names.join(", ")}. Give one of those names.`);
  }
  throw new Error(`no variable '${wanted}' in this file. It has: ${shown}`);
}

// ── time steps ───────────────────────────────────────────────────────────────────

/** A date as epoch ms (UTC when no zone is given), and whether it had no time of day. */
function parseDate(value, what) {
  const s = String(value ?? "").trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const text = dateOnly ? `${s}T00:00:00Z` : /T\d/.test(s) && !/(Z|[+-]\d\d:?\d\d)$/i.test(s) ? `${s}Z` : s;
  const ms = typeof value === "string" ? Date.parse(text) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`${what} ${JSON.stringify(value)} is not a date. Write it as 2024-06-01 or 2024-06-01T12:00Z.`);
  return { ms, dateOnly };
}

function timeAxis(v, how) {
  const ms = v.times.map((t) => (t ? Date.parse(t) : NaN));
  if (!ms.every(Number.isFinite)) throw new Error(`this file's time axis for '${v.name}' could not be read, so it can't be selected ${how}. Select steps by number (from 0) instead.`);
  return ms;
}

const stepsText = (v) => {
  const n = v.times.length;
  const span = v.times[0] && v.times[n - 1] ? `, ${v.times[0]} to ${v.times[n - 1]}` : "";
  return `'${v.name}' has ${n} time step${n === 1 ? "" : "s"} (0 to ${n - 1}${span})`;
};

function stepNumber(name, value, v) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number from 0; got ${JSON.stringify(value)}`);
  if (value >= v.times.length) throw new Error(`${name} ${value} is past the last time step: ${stepsText(v)}.`);
  return value;
}

/** The step nearest a date; refused when the date is outside the file's steps by more than half a step. */
function nearestStep(v, value, what) {
  const ms = timeAxis(v, "by date");
  const { ms: target, dateOnly } = parseDate(value, what);
  if (dateOnly) {
    const i = ms.findIndex((t) => t >= target && t < target + 86_400_000);
    if (i >= 0) return i;
  }
  let best = 0;
  ms.forEach((t, i) => { if (Math.abs(t - target) < Math.abs(ms[best] - target)) best = i; });
  const gaps = ms.slice(1).map((t, i) => t - ms[i]).sort((a, b) => a - b);
  const slack = gaps.length ? gaps[Math.floor(gaps.length / 2)] / 2 : 12 * 3_600_000;
  if (target < ms[0] - slack || target > ms[ms.length - 1] + slack) throw new Error(`${what} ${value} is outside this file's time steps: ${stepsText(v)}.`);
  return best;
}

/** Steps first..last inside a date range; a date with no time of day covers its whole day. */
function stepsInRange(v, range, what) {
  if (!Array.isArray(range) || range.length !== 2) throw new Error(`${what} must be [start, end], e.g. ["2024-06-01", "2024-06-03"]`);
  const ms = timeAxis(v, "by date range");
  const a = parseDate(range[0], `${what} start`), b = parseDate(range[1], `${what} end`);
  const end = b.dateOnly ? b.ms + 86_400_000 - 1 : b.ms;
  if (end < a.ms) throw new Error(`${what} ends before it starts: ${JSON.stringify(range)}`);
  const inside = ms.map((t, i) => (t >= a.ms && t <= end ? i : -1)).filter((i) => i >= 0);
  if (!inside.length) throw new Error(`no time step from ${range[0]} to ${range[1]}: ${stepsText(v)}.`);
  return [inside[0], inside[inside.length - 1]];
}

/** [t1, t2] from t1/t2, date or dateRange (whichever is given); all steps when none is. */
function stepSpan(v, params, op, { required = false, date = false } = {}) {
  const has = (k) => params[k] !== undefined;
  const ways = [has("t1") || has("t2") ? "t1/t2" : null, has("dateRange") ? "dateRange" : null, date && has("date") ? "date" : null].filter(Boolean);
  if (ways.length > 1) throw new Error(`${op} takes one of ${ways.join(", ")}, not several`);
  if (has("dateRange")) return stepsInRange(v, params.dateRange, "dateRange");
  if (date && has("date")) { const i = nearestStep(v, params.date, "date"); return [i, i]; }
  if (has("t1") || has("t2")) {
    const t1 = has("t1") ? stepNumber("t1", params.t1, v) : 0;
    const t2 = has("t2") ? stepNumber("t2", params.t2, v) : v.times.length - 1;
    if (t2 < t1) throw new Error(`t2 (${t2}) is before t1 (${t1})`);
    return [t1, t2];
  }
  if (required) throw new Error(`${op} needs the time steps to combine: t1 and t2 (counted from 0), or dateRange. ${stepsText(v)}.`);
  return [0, v.times.length - 1];
}

// ── places ───────────────────────────────────────────────────────────────────────

function checkPoint(params, op) {
  const { lat, lon } = params;
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error(`${op} needs params.lat, a latitude from -90 to 90; got ${JSON.stringify(lat)}`);
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 360) throw new Error(`${op} needs params.lon, a longitude from -180 to 180 (or 0 to 360); got ${JSON.stringify(lon)}`);
  return { lat, lon: lon > 180 ? lon - 360 : lon };
}

/** The box as [minLon, minLat, maxLon, maxLat] in -180..180 when it was given in 0..360. */
function checkBox(bbox, op) {
  const ok = Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === "number" && Number.isFinite(n));
  if (!ok || bbox[0] >= bbox[2] || bbox[1] >= bbox[3] || bbox[1] < -90 || bbox[3] > 90) {
    throw new Error(`${op} needs params.bbox as [minLon, minLat, maxLon, maxLat] in degrees, min before max; got ${JSON.stringify(bbox)}`);
  }
  return bbox[0] >= 180 ? [bbox[0] - 360, bbox[1], bbox[2] - 360, bbox[3]] : bbox;
}

/** The output's columns and rows: params.size, [width, height], as GDAL names a target size;
 *  params.width and params.height, the former names, are read too. */
function checkSize(params, op) {
  const size = params.size ?? (params.width !== undefined || params.height !== undefined ? [params.width, params.height] : undefined);
  if (!Array.isArray(size) || size.length !== 2 || !size.every((v) => Number.isInteger(v) && v >= 1)) {
    throw new Error(`${op} needs params.size as [width, height], whole numbers of cells from 1; got ${JSON.stringify(size)}`);
  }
  const [width, height] = size;
  const cells = width * height;
  if (cells > gridMaxCells()) throw new Error(`${width} x ${height} = ${cells} cells is over the limit of ${gridMaxCells()}; ask for fewer cells or a smaller box`);
  return { width, height };
}

function overlaps(grid, [w, s, e, n]) {
  if (!grid.bbox) return true;
  const [W, S, E, N] = grid.bbox;
  if (n <= S || s >= N) return false;
  return [0, 360, -360].some((k) => w + k < E && e + k > W);
}

// ── output ───────────────────────────────────────────────────────────────────────

/** A lon/lat grid as a GeoTIFF handle with no-data tagged as NaN, and the preview fields. */
async function finalizeGrid(data, { bbox, width, height }, summary) {
  const [w, s, e, n] = bbox;
  const geoTransform = [w, (e - w) / width, 0, n, 0, -((n - s) / height)];
  const srsWkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]';
  const { bytes, descriptor } = await encodeRaster(data, { width, height, geoTransform, srsWkt }, { nodata: NaN });
  let missing = 0;
  for (const v of data) if (!Number.isFinite(v)) missing++;
  const notes = [summary.note];
  if (missing === data.length) notes.push("Every cell is no-data: the box holds no values of this variable.");
  else if (missing) notes.push(`${missing} of ${data.length} cells are no-data (missing in the file, or outside its grid).`);
  const { rowProfile, colProfile } = axisProfiles(data, width, height, axisProfileMax());
  return {
    bytes, encoding: "binary", descriptor,
    summary: {
      ...summary, width, height,
      histogram: histogram(data, histogramBins()), rowProfile, colProfile,
      thumbnail: await thumbnail(data, width, height, thumbnailSize()),
      ...(notes.filter(Boolean).length ? { note: notes.filter(Boolean).join(" ") } : {}),
    },
  };
}

/**
 * Cut a NetCDF or Zarr file with GDAL (`gdal mdim convert`): the named variables with their
 * coordinates, each variable's time steps on its own time axis, and the cells overlapping a
 * lon/lat box, all selected by coordinate value so the dimensions keep their names. `cuts` is
 * one { name, span, axis } per variable: span the steps [first, last] to keep, or null for all;
 * axis its time dimension where the file's own attributes do not say which it is (one whose
 * times are written as text, as WRF's are). The
 * result is of the input's kind, compressed when NetCDF4 or Zarr. SciWrid's own NetCDF4 trim
 * writes a file whose dimensions netCDF-C reads as size 0, and its Zarr trim cuts every variable
 * to one range of steps whatever axis it is on.
 */
async function mdimTrim(bytes, format, cuts, bbox, op, progress) {
  const zarr = format === "zarr";
  const inFile = tmp(zarr ? ".zarr.zip" : ".nc"), outFile = tmp(zarr ? ".zarr.zip" : ".nc");
  // GDAL reads and writes a zipped Zarr store in place.
  const [inPath, outPath] = zarr ? [`/vsizip/${inFile}`, `/vsizip/${outFile}`] : [inFile, outFile];
  await writeFile(inFile, bytes);
  try {
    const args = ["mdim", "convert"];
    if (zarr) args.push("--of", "Zarr", "--co", "ARRAY:COMPRESS=ZLIB");
    else args.push("--of", "netCDF", "--co", `FORMAT=${format === "netcdf3" ? "NC" : "NC4"}`);
    if (format === "netcdf4") args.push("--co", "ARRAY:COMPRESS=DEFLATE");
    const ds = gdal.open(inPath, "mr");
    try {
      const strip = (n) => n.replace(/^\//, "");
      const arrays = new Map(ds.root.arrays.map((a) => [strip(a.description), a]));
      const values = (name) => {
        const a = arrays.get(name);
        return a && a.dimensions.count() === 1 ? Array.from(a.read({ origin: [0], span: [a.length], data_type: gdal.GDT_Float64 })) : null;
      };
      // One selection per dimension: a time axis by the steps of the variable on it, x and y by the box.
      const subsets = new Map();
      const views = new Map();
      for (const { name, span, axis } of cuts) {
        const array = arrays.get(name);
        const roles = array ? dimRoles(array, arrays) : [];
        for (const [i, d] of (array?.dimensions.map((x) => x) ?? []).entries()) {
          const dim = strip(d.description), role = roles[i] ?? (dim === axis ? "time" : null);
          if (role === "time" && span) {
            const v = values(dim);
            // No coordinate to select by: by index, which GDAL names the cut dimension for.
            if (v) subsets.set(dim, `${dim}(${v[span[0]]},${v[span[1]]})`);
            // (Times written as text are the dimension's own, and GDAL cuts them with it.)
            else views.set(name, `[${span[0]}:${span[1] + 1}]`);
          }
          if (bbox && (role === "x" || role === "y") && !subsets.has(dim)) {
            const v = values(dim);
            const units = arrays.get(dim)?.unitType ?? "";
            if (!v || !/degree/i.test(units)) throw new Error(`${op} cannot cut this ${FORMAT_NAME[format]} file to a box: its grid is not in lon/lat. Use raster.extractGrid for the box, or trim by variables and time steps.`);
            // The cells that overlap the box: centres within half a cell of it.
            const half = v.length > 1 ? Math.abs(v[1] - v[0]) / 2 : 0;
            let [lo, hi] = role === "x" ? [bbox[0], bbox[2]] : [bbox[1], bbox[3]];
            if (role === "x" && Math.min(...v) >= 0 && lo < 0) { lo += 360; hi += 360; } // a 0-360 file
            subsets.set(dim, `${dim}(${lo - half * 0.999999},${hi + half * 0.999999})`);
          }
        }
      }
      for (const subset of subsets.values()) args.push("--subset", subset);
      for (const { name } of cuts) args.push("--array", views.has(name) && arrays.get(name)?.dimensions.count() > 2 ? `name=${name},view=${views.get(name)}` : name);
      // The latitude and longitude arrays that place a curvilinear variable's cells (CF's
      // coordinates) go along with it: without them the result's cells have no place.
      const placing = new Set();
      for (const { name } of cuts) {
        let named;
        try { named = arrays.get(name).attributes.get("coordinates").value; } catch { /* none named */ }
        for (const c of String(named ?? "").split(" ").filter(Boolean)) {
          if (arrays.has(c) && arrays.get(c).dimensions.count() >= 2 && !cuts.some((x) => x.name === c)) placing.add(c);
        }
      }
      for (const c of placing) args.push("--array", c);
      // A Zarr variable names its projection in another array (CF's grid_mapping), which goes
      // along; GDAL writes a NetCDF's itself.
      if (zarr) {
        const mappings = new Set();
        for (const { name } of cuts) {
          let mapping;
          try { mapping = arrays.get(name).attributes.get("grid_mapping").value; } catch { /* a lon/lat grid */ }
          if (typeof mapping === "string" && arrays.has(mapping) && !cuts.some((c) => c.name === mapping)) mappings.add(mapping);
        }
        for (const mapping of mappings) args.push("--array", mapping);
      }
    } finally {
      ds.close();
    }
    args.push(inPath, outPath);
    // A job's (progress): GDAL's progress marks read as they come.
    const run = progress
      ? new Promise((resolve, reject) => {
          const child = execFile("gdal", args, { maxBuffer: 1 << 20 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve({ stdout, stderr })));
          child.stdout?.on("data", progressMarks(progress));
        })
      : execFileAsync("gdal", args, { maxBuffer: 1 << 20 });
    await run.catch((e) => {
      throw new Error(`${op} could not cut this ${FORMAT_NAME[format]} file: ${String(e.stderr || e.message).replace(/\s+/g, " ").replace(/0\.\.\.10\.\.\..*done\./, "").trim().slice(0, 300)}`);
    });
    return await readFile(outFile);
  } finally {
    await rm(inFile, { force: true });
    await rm(outFile, { force: true });
  }
}

// ── ops ──────────────────────────────────────────────────────────────────────────

/** raster.info for a gridded file: format, variables with units and time steps, grid. No output blob. */
export async function gridInfo(bytes) {
  return withFile(bytes, "raster.info", async (file) => {
    const allTimes = [...new Set(file.variables.flatMap((v) => v.times).filter(Boolean))].sort();
    const variables = file.variables.slice(0, 50).map((v) => ({
      name: v.name, ...(v.long_name ? { long_name: v.long_name } : {}), units: v.units || null,
      ...(v.accumulationHours !== undefined ? { accumulationHours: v.accumulationHours } : {}),
      steps: v.times.length, ...(v.times[0] ? { first: v.times[0], last: v.times[v.times.length - 1] } : {}),
    }));
    const g = file.grid;
    const summary = {
      format: file.format,
      variable_names: file.variables.map((v) => v.name),
      variables,
      ...(file.variables.length > 50 ? { moreVariables: file.variables.length - 50 } : {}),
      times: { count: allTimes.length, values: allTimes.slice(0, 48), ...(allTimes.length > 48 ? { more: allTimes.length - 48 } : {}) },
      ...(allTimes.length ? { timeRange: { start: allTimes[0], end: allTimes[allTimes.length - 1] } } : {}),
      bbox: g.bbox,
      grid: { width: g.width, height: g.height, cell: g.cell, cellUnits: g.cellUnits, crs: g.crs },
    };
    const notes = [];
    if (g.note) notes.push(g.note);
    else if (!g.bbox) notes.push("The file's extent could not be read.");
    if (!g.geographic) notes.push("The grid is projected; bbox is the envelope of its edges in lon/lat.");
    if (file.variables.some((v) => v.times.some((t) => !t))) notes.push("Some time steps' dates could not be read; select those by step number.");
    if (file.variables.some((v) => repeatedTimes(v.times))) notes.push(REPEATED);
    if (notes.length) summary.note = notes.join(" ");
    return { descriptor: { bbox: g.bbox }, summary };
  });
}

/** raster.extractPoint — the values of one variable at the cell holding a point. No output blob. */
export async function extractPoint({ params = {}, inputs }) {
  const op = "raster.extractPoint";
  const { lat, lon } = checkPoint(params, op);
  return withFile(inputs.data, op, async (file) => {
    const v = findVariable(file, params.variable, op);
    const [t1, t2] = stepSpan(v, params, op, { date: true });
    const r = await file.point(v, t1, t2, lat, lon);
    if (!r) throw new Error(`(${lat}, ${lon}) is outside this file's grid, which covers ${extentText(file.grid)}.`);
    const timeseries = r.values.map((value, i) => ({ time: v.times[t1 + i], value }));
    const gaps = timeseries.filter((p) => p.value === null).length;
    const notes = [r.note, gaps ? `${gaps} of ${timeseries.length} values are missing in the file (null).` : null, repeatedTimes(timeseries.map((p) => p.time)) ? REPEATED : null].filter(Boolean);
    return {
      descriptor: null,
      summary: { variable: v.name, units: v.units || null, location: r.location, timeseries, ...(notes.length ? { note: notes.join(" ") } : {}) },
    };
  });
}

/** raster.extractGrid — one variable at one time step over a lon/lat box, as a GeoTIFF handle. */
export async function extractGrid({ params = {}, inputs }) {
  const op = "raster.extractGrid";
  const bbox = checkBox(params.bbox, op);
  const size = checkSize(params, op);
  // The step is t1, as in the other gridded ops; time is its former name.
  params = { ...params, t1: params.t1 ?? params.time };
  if (params.t1 !== undefined && params.date !== undefined) throw new Error(`${op} takes t1 or date, not both`);
  return withFile(inputs.data, op, async (file) => {
    const v = findVariable(file, params.variable, op);
    if (!overlaps(file.grid, bbox)) throw new Error(`the box ${JSON.stringify(params.bbox)} does not overlap this file's grid, which covers ${extentText(file.grid)}.`);
    const step = params.date !== undefined ? nearestStep(v, params.date, "date") : stepNumber("t1", params.t1 ?? 0, v);
    const [data] = await file.windows(v, [step], bbox, size.width, size.height);
    const time = v.times[step];
    const note = v.times.length > 1 && params.t1 === undefined && params.date === undefined
      ? `Time step 0 (${time ?? "date unknown"}) of ${v.times.length}; give t1 or date for another.` : undefined;
    return finalizeGrid(data, { bbox, ...size }, { variable: v.name, units: v.units || null, step, time, note });
  });
}

/**
 * One variable at one time step over the file's whole extent, at most `maxSide` cells on a side,
 * for a map (map.mjs). The variable is params.variable, or the file's first; the step t1 or the
 * one nearest date, else 0. The grid is lon/lat, its box in -180..180.
 */
export async function gridForMap(bytes, params, maxSide) {
  const op = "make_map";
  if (params.t1 !== undefined && params.date !== undefined) throw new Error(`${op} takes t1 or date for a layer, not both`);
  return withFile(bytes, op, async (file) => {
    const v = params.variable !== undefined ? findVariable(file, params.variable, op) : file.variables[0];
    const step = params.date !== undefined ? nearestStep(v, params.date, "date") : stepNumber("t1", params.t1 ?? 0, v);
    const g = file.grid;
    if (!g.bbox) throw new Error("this file's extent could not be read, so it can't be placed on a map.");
    let [w, s, e, n] = g.bbox;
    if (e - w >= 359) [w, e] = [-180, 180];
    else if (w >= 180) [w, e] = [w - 360, e - 360];
    const scale = Math.min(1, maxSide / Math.max(g.width, g.height));
    const width = Math.max(1, Math.round(g.width * scale)), height = Math.max(1, Math.round(g.height * scale));
    const [data] = await file.windows(v, [step], [w, s, e, n], width, height);
    const notes = [];
    if (params.variable === undefined && file.variables.length > 1) {
      notes.push(`Drew '${v.name}', the first of ${file.variables.length} variables (${file.variables.slice(0, 12).map((x) => x.name).join(", ")}${file.variables.length > 12 ? ", ..." : ""}); give variable for another.`);
    }
    if (v.times.length > 1 && params.t1 === undefined && params.date === undefined) {
      notes.push(`Time step 0 (${v.times[0] ?? "date unknown"}) of ${v.times.length}; give t1 or date for another.`);
    }
    return {
      data, width, height, bbox: [w, s, e, n],
      variable: v.name, units: v.units || null, step, time: v.times[step] ?? null, steps: v.times.length,
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  });
}

const REDUCE = ["mean", "sum", "min", "max"];

/** raster.aggregateGrid — one variable reduced over a range of time steps, as a GeoTIFF handle. */
export async function aggregateGrid({ params = {}, inputs, hooks }) {
  const op = "raster.aggregateGrid";
  const bbox = checkBox(params.bbox, op);
  const size = checkSize(params, op);
  // reduce is its former name.
  const reduce = params.fn ?? params.reduce ?? "mean";
  if (!REDUCE.includes(reduce)) throw new Error(`${op} fn must be one of ${REDUCE.join(", ")}; got ${JSON.stringify(reduce)}`);
  return withFile(inputs.data, op, async (file) => {
    const v = findVariable(file, params.variable, op);
    if (!overlaps(file.grid, bbox)) throw new Error(`the box ${JSON.stringify(params.bbox)} does not overlap this file's grid, which covers ${extentText(file.grid)}.`);
    const [t1, t2] = stepSpan(v, params, op, { required: true });
    const steps = Array.from({ length: t2 - t1 + 1 }, (_, i) => t1 + i);
    if (steps.length > gridMaxTimesteps()) throw new Error(`${steps.length} time steps is over the limit of ${gridMaxTimesteps()}; combine a shorter range`);
    const acc = new Float64Array(size.width * size.height).fill(reduce === "min" ? Infinity : reduce === "max" ? -Infinity : 0);
    const counts = new Int32Array(acc.length);
    // A few steps' grids at a time (32 MB of them), so a long range is not all held at once.
    const batch = Math.max(1, Math.floor(8_000_000 / acc.length));
    for (let at = 0; at < steps.length; at += batch) {
      hooks?.progress?.({ done: at, total: steps.length, unit: "time steps" });
      for (const g of await file.windows(v, steps.slice(at, at + batch), bbox, size.width, size.height)) {
        for (let i = 0; i < g.length; i++) {
          const x = g[i];
          if (!Number.isFinite(x)) continue;
          counts[i]++;
          acc[i] = reduce === "min" ? Math.min(acc[i], x) : reduce === "max" ? Math.max(acc[i], x) : acc[i] + x;
        }
      }
    }
    const out = new Float32Array(acc.length);
    let partial = 0;
    for (let i = 0; i < acc.length; i++) {
      out[i] = counts[i] === 0 ? NaN : reduce === "mean" ? acc[i] / counts[i] : acc[i];
      if (counts[i] && counts[i] < steps.length) partial++;
    }
    const note = partial ? `${partial} cells are missing in some steps; their ${reduce} is over the steps that have a value.` : undefined;
    return finalizeGrid(out, { bbox, ...size }, {
      variable: v.name, units: v.units || null, reduce, steps: steps.length, from: v.times[t1], to: v.times[t2], note,
    });
  });
}

/** raster.trim — a smaller file of the same format: the variables and time steps asked for. */
export async function trim({ params = {}, inputs, hooks }) {
  const op = "raster.trim";
  if (!Array.isArray(params.variables) || !params.variables.length || !params.variables.every((n) => typeof n === "string")) {
    throw new Error(`${op} needs params.variables, a list of names from raster.info's variable_names`);
  }
  return withFile(inputs.data, op, async (file) => {
    const vars = [...new Set(params.variables.map((n) => findVariable(file, n, op)))];
    // A variable with several fields at each time (levels) has a step for each, and a file is
    // cut by time: the cut keeps whole times, every field of them.
    const fields = (v) => (file.format.startsWith("grib") ? 1 : v.perTime ?? 1);
    const spans = vars.map((v) => {
      const [a, b] = stepSpan(v, params, op), k = fields(v);
      return k > 1 ? [Math.floor(a / k) * k, (Math.floor(b / k) + 1) * k - 1] : [a, b];
    });
    const name = FORMAT_NAME[file.format];
    let bytes, note;
    if (file.format.startsWith("grib")) {
      if (params.bbox !== undefined) throw new Error(`${op} cannot cut a ${name} file to a box. Use raster.extractGrid for the box, or trim by variables and time steps.`);
      const bands = vars.flatMap((v, i) => v.bands.slice(spans[i][0], spans[i][1] + 1));
      const cut = file.cut(bands);
      bytes = cut.bytes;
      if (cut.extra) note = `${cut.extra} other fields came along: they share a message with the ones asked for.`;
    } else {
      const bbox = params.bbox === undefined ? undefined : checkBox(params.bbox, op);
      // A box of a curvilinear grid is not a range of its rows and columns.
      if (bbox && file.grid.curvilinear) throw new Error(`${op} cannot cut this ${name} file to a box: its grid is curvilinear, each cell placed by latitude and longitude arrays, so a lon/lat box is no range of its rows and columns. Use raster.extractGrid for the box, or trim by variables and time steps.`);
      if (bbox && !overlaps(file.grid, bbox)) throw new Error(`the box ${JSON.stringify(params.bbox)} does not overlap this file's grid, which covers ${extentText(file.grid)}.`);
      const timed = params.t1 !== undefined || params.t2 !== undefined || params.dateRange !== undefined;
      // Cut by GDAL, each variable on its own time axis.
      bytes = await mdimTrim(inputs.data, file.format, vars.map((v, i) => ({ name: v.name, span: timed ? spans[i].map((step) => Math.floor(step / fields(v))) : null, axis: v.timeAxis })), bbox, op, hooks?.progress);
      // The result is read back: a cut the writer could not make shows here, not as an error.
      const out = await openNetcdfOrZarr(bytes, file.format);
      try {
        const same = (a, b) => !a || !b || Date.parse(a) === Date.parse(b);
        for (const [i, v] of vars.entries()) {
          const got = out.variables.find((x) => x.name === v.name);
          const [first, last] = spans[i];
          if (!got || got.times.length !== last - first + 1 || !same(got.times[0], v.times[first]) || !same(got.times[got.times.length - 1], v.times[last])) {
            const have = got ? `${got.times.length} time steps (${got.times[0] ?? "?"} to ${got.times[got.times.length - 1] ?? "?"})` : "no time steps";
            throw new Error(`${op} could not cut this ${name} file as asked: '${v.name}' came out with ${have}, not ${last - first + 1} (${v.times[first] ?? "?"} to ${v.times[last] ?? "?"}).`);
          }
        }
        if (file.grid.bbox && !out.grid.bbox) throw new Error(`${op} could not cut this ${name} file: the result lost its coordinates.`);
      } finally {
        await out.close();
      }
      const notes = [];
      const levelled = vars.filter((v) => fields(v) > 1);
      if (timed && levelled.length) notes.push(`${levelled.map((v) => `'${v.name}' has ${fields(v)} fields at each time (levels)`).join("; ")}: every one of them is kept at the times asked for.`);
      // Step numbers count on each variable's own axis, so on two axes they are two periods.
      if ((params.t1 !== undefined || params.t2 !== undefined) && new Set(vars.map((v) => v.timeAxis).filter(Boolean)).size > 1) {
        notes.push("These variables are on different time axes, and t1 and t2 count steps on each one's own, so they cover different times (see steps). dateRange cuts them to one period.");
      }
      if (notes.length) note = notes.join(" ");
    }
    const summary = {
      format: file.format, variables: vars.map((v) => v.name),
      steps: vars.map((v, i) => ({ variable: v.name, from: v.times[spans[i][0]], to: v.times[spans[i][1]], count: spans[i][1] - spans[i][0] + 1 })),
      inputBytes: inputs.data.length, outputBytes: bytes.length, ...(note ? { note } : {}),
    };
    return { bytes, encoding: "binary", descriptor: { dtype: DTYPE[file.format], kind: "raster" }, summary };
  });
}
