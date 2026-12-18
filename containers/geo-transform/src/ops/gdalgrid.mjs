// A gridded file read through GDAL's raster model: a grid with a CRS, and a band per field. The
// GRIB reader (grib.mjs) is built on the three functions at the top. Below them, NetCDF and Zarr
// read the same way: a lon/lat grid, one on projected coordinates (the National
// Water Model, Daymet, HRRR's Zarr archive), or a curvilinear one, placed by two-dimensional
// latitude and longitude arrays (WRF's own output; curvgrid.mjs), each variable on its own time
// axis.

import { writeFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gdal, tmp } from "./rasterio.mjs";
import { transformer } from "./crs.mjs";
import { curvGrid } from "./curvgrid.mjs";

const execFileAsync = promisify(execFile);
const WGS84 = gdal.SpatialReference.fromProj4("+proj=longlat +datum=WGS84 +no_defs");

/** The grid of a dataset: size, CRS, and its extent in lon/lat (cell edges; for a projected grid
 *  the envelope of its boundary, which a Lambert grid's corners do not give). */
export function gridOf(ds) {
  const { x: width, y: height } = ds.rasterSize;
  const gt = ds.geoTransform;
  const srs = ds.srs ?? WGS84;
  const geographic = srs.isGeographic();
  let bbox;
  if (geographic) {
    bbox = [gt[0], gt[3] + height * gt[5], gt[0] + width * gt[1], gt[3]];
  } else {
    const toLonLat = transformer(srs, WGS84);
    const lons = [], lats = [];
    const N = 64;
    for (let i = 0; i <= N; i++) {
      for (const [px, py] of [[(width * i) / N, 0], [(width * i) / N, height], [0, (height * i) / N], [width, (height * i) / N]]) {
        const [lon, lat] = toLonLat(gt[0] + px * gt[1], gt[3] + py * gt[5]);
        lons.push(lon); lats.push(lat);
      }
    }
    bbox = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  }
  return {
    width, height, geographic, srs, gt,
    bbox: bbox.map((v) => Number(v.toFixed(6))),
    cell: [gt[1], -gt[5]].map((v) => Number(v.toPrecision(10))),
    cellUnits: geographic ? "degrees" : "metres",
    crs: geographic ? "lon/lat" : srs.toProj4().trim(),
  };
}

/** A Float32 cell as the shortest number that is that cell: 280.16, not 280.1600036621094. */
function short32(v) {
  for (let digits = 7; digits <= 9; digits++) {
    const s = Number(v.toPrecision(digits));
    if (Math.fround(s) === v) return s;
  }
  return v;
}

/** How a variable's stored values stand for numbers: its no-data value, its packing (NetCDF's
 *  scale_factor and add_offset, which GDAL reports and does not apply), and whether it is Float32.
 *  Read from a band or from a multidimensional array, which name them alike. */
const packingOf = (source) => ({
  nodata: source.noDataValue ?? null, scale: source.scale ?? 1, offset: source.offset ?? 0,
  float32: source.dataType === gdal.GDT_Float32,
});

/** A value at a point: null for no-data, unpacked, a Float32 as the shortest number it is. */
const pointValue = ({ nodata, scale, offset, float32 }) => (v) => {
  if (!Number.isFinite(v) || (nodata !== null && v === nodata)) return null;
  if (scale !== 1 || offset !== 0) return v * scale + offset;
  return float32 ? short32(v) : v;
};

/** A cell of a grid read as Float32: NaN for no-data, unpacked. */
const gridValue = ({ nodata, scale, offset }) => {
  const missing = nodata === null ? null : Math.fround(nodata);
  const packed = scale !== 1 || offset !== 0;
  return (v) => (!Number.isFinite(v) || v === missing ? NaN : packed ? v * scale + offset : v);
};

/** The cell holding (lat, lon): its column and row from the north-west corner, and its centre in
 *  lon/lat; null off the grid. */
export function locate(grid, lat, lon) {
  let x = lon, y = lat;
  if (!grid.geographic) [x, y] = transformer(WGS84, grid.srs)(lon, lat);
  const gt = grid.gt;
  const index = (xx) => [Math.floor((xx - gt[0]) / gt[1]), Math.floor((y - gt[3]) / gt[5])];
  let [px, py] = index(x);
  // A lon/lat grid may run 0 to 360 or -180 to 180; try the point both ways.
  if (grid.geographic && (px < 0 || px >= grid.width)) {
    for (const shift of [360, -360]) {
      const [qx] = index(x + shift);
      if (qx >= 0 && qx < grid.width) { px = qx; break; }
    }
  }
  if (px < 0 || py < 0 || px >= grid.width || py >= grid.height) return null;
  let cx = gt[0] + (px + 0.5) * gt[1], cy = gt[3] + (py + 0.5) * gt[5];
  if (!grid.geographic) [cx, cy] = transformer(grid.srs, WGS84)(cx, cy);
  if (cx > 180) cx -= 360;
  return { px, py, location: { lat: Number(cy.toFixed(6)), lon: Number(cx.toFixed(6)) } };
}

/** The cell holding (lat, lon): its centre and the value in each of `bands`; null off the grid. */
export function cellValues(ds, grid, bands, lat, lon) {
  const at = locate(grid, lat, lon);
  if (!at) return null;
  const values = bands.map((id) => {
    const band = ds.bands.get(id);
    return pointValue(packingOf(band))(band.pixels.get(at.px, at.py));
  });
  return { location: at.location, values };
}

/** On a lon/lat grid whose rows and columns run with latitude and longitude, a window is read
 *  cell by cell with no warp. */
const sampled = (grid) => grid.geographic && !grid.gt[2] && !grid.gt[4];

/**
 * How to fill a width × height lon/lat grid over `bbox` from a lon/lat file, each cell with the
 * file's cell under its centre: the file's column for each output column and its row for each
 * output row (-1 off the file), and the window of the file those fall in. Null when no output
 * cell is on the file. This is what a nearest-cell warp gives, without the warp: timed on 240
 * steps of 600 × 400 cells, a third to an eighth of its time.
 */
function samplePlan(grid, bbox, width, height) {
  let [w, s, e, n] = bbox;
  // A grid stored 0 to 360: the box is asked for on the file's own longitudes.
  const [W, , E] = grid.bbox;
  const overlap = (k) => Math.min(e + k, E) - Math.max(w + k, W);
  const k = [0, 360, -360].reduce((best, c) => (overlap(c) > overlap(best) ? c : best), 0);
  w += k; e += k;
  const gt = grid.gt, dx = (e - w) / width, dy = (n - s) / height;
  const cols = new Int32Array(width), rows = new Int32Array(height);
  let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
  for (let c = 0; c < width; c++) {
    const i = Math.floor((w + (c + 0.5) * dx - gt[0]) / gt[1]);
    cols[c] = i >= 0 && i < grid.width ? i : -1;
    if (cols[c] >= 0) { x0 = Math.min(x0, i); x1 = Math.max(x1, i); }
  }
  for (let r = 0; r < height; r++) {
    const j = Math.floor((n - (r + 0.5) * dy - gt[3]) / gt[5]);
    rows[r] = j >= 0 && j < grid.height ? j : -1;
    if (rows[r] >= 0) { y0 = Math.min(y0, j); y1 = Math.max(y1, j); }
  }
  if (x1 < 0 || y1 < 0) return null;
  return { cols, rows, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** One output grid from the plan's window of the file, as read. */
function sample(plan, window, width, height, cell) {
  const out = new Float32Array(width * height);
  for (let r = 0; r < height; r++) {
    const j = plan.rows[r];
    if (j < 0) { out.fill(NaN, r * width, (r + 1) * width); continue; }
    const base = (j - plan.y) * plan.w - plan.x;
    for (let c = 0; c < width; c++) {
      const i = plan.cols[c];
      out[r * width + c] = i < 0 ? NaN : cell(window[base + i]);
    }
  }
  return out;
}

const empty = (width, height) => new Float32Array(width * height).fill(NaN);

/** Each of `bands` on a width × height lon/lat grid over `bbox`, each cell the file's cell under
 *  its centre; cells the file does not cover are NaN. Read cell by cell from a lon/lat file,
 *  warped from a projected one. */
export async function bandWindows(ds, grid, bands, bbox, width, height) {
  if (!sampled(grid)) return warpWindows(ds, grid, bands, bbox, width, height);
  const plan = samplePlan(grid, bbox, width, height);
  const out = [];
  for (const id of bands) {
    if (!plan) { out.push(empty(width, height)); continue; }
    const band = ds.bands.get(id);
    const cell = gridValue(packingOf(band));
    const window = new Float32Array(plan.w * plan.h);
    await band.pixels.readAsync(plan.x, plan.y, plan.w, plan.h, window);
    out.push(sample(plan, window, width, height, cell));
  }
  return out;
}

/** Each of `bands` warped onto a width × height lon/lat grid over `bbox`, nearest cell; cells
 *  the file does not cover are NaN. The bands are read from the dataset before the first warp
 *  starts: gdal-async holds a dataset while a warp of it runs. */
export function warpWindows(ds, grid, bands, bbox, width, height) {
  const cells = bands.map((band) => gridValue({ ...packingOf(ds.bands.get(band)), nodata: null }));
  return Promise.all(bands.map((band, i) => warpWindow(ds, band, bbox, width, height, cells[i])));
}

async function warpWindow(ds, band, bbox, width, height, cell) {
  const out = tmp(".tif");
  try {
    const dst = await gdal.warpAsync(out, null, [ds], [
      "-srcband", String(band), "-t_srs", "+proj=longlat +datum=WGS84 +no_defs",
      "-te", ...bbox.map(String), "-ts", String(width), String(height),
      "-r", "near", "-ot", "Float32", "-dstnodata", "nan",
    ]);
    const data = new Float32Array(width * height);
    await dst.bands.get(1).pixels.readAsync(0, 0, width, height, data);
    dst.close();
    for (let i = 0; i < data.length; i++) data[i] = cell(data[i]);
    return data;
  } finally {
    await rm(out, { force: true });
  }
}

// ── NetCDF and Zarr ──────────────────────────────────────────────────────────────

const MS = { ms: 1, millisecond: 1, s: 1000, sec: 1000, second: 1000, min: 60_000, minute: 60_000, h: 3_600_000, hr: 3_600_000, hour: 3_600_000, d: 86_400_000, day: 86_400_000 };
const GREGORIAN = new Set(["", "standard", "gregorian", "proleptic_gregorian"]);

/**
 * A CF time axis ("hours since 2024-06-01 00:00:00") as ISO times, or null when it can't be read
 * as dates: another calendar (noleap, 360_day), a unit of months or years, no reference date. A
 * variable on such an axis has its steps selected by number.
 */
export function decodeTimes(values, units, calendar) {
  const m = /^\s*([a-z]+)\s+since\s+(.+?)\s*$/i.exec(String(units ?? ""));
  const unit = m?.[1].toLowerCase();
  const step = m && (MS[unit] ?? MS[unit.replace(/s$/, "")]);
  if (!step || !GREGORIAN.has(String(calendar ?? "").toLowerCase())) return null;
  // "2024-06-01", "2024-06-01 00:00:00", "2024-06-01T00:00:00Z", "1900-01-01 00:00:0.0 +00:00".
  const ref = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?)?\s*(Z|UTC|[+-]\d{1,2}(?::?\d{2})?)?$/i.exec(m[2]);
  if (!ref) return null;
  const [, Y, M, D, h = "0", mi = "0", sec = "0", zone] = ref;
  let origin = Date.UTC(+Y, +M - 1, +D, +h, +mi, 0) + Number(sec) * 1000;
  const off = zone && /^([+-])(\d{1,2}):?(\d{2})?$/.exec(zone);
  if (off) origin -= (off[1] === "-" ? -1 : 1) * (+off[2] * 3_600_000 + +(off[3] ?? 0) * 60_000);
  return values.map((v) => {
    const t = origin + v * step;
    return Number.isFinite(t) ? new Date(Math.round(t / 1000) * 1000).toISOString().replace(".000Z", "Z") : null;
  });
}

const Y_NAMES = /^(y|lat|latitude|rlat|yc|south_north|northing)$/i;
const X_NAMES = /^(x|lon|long|longitude|rlon|xc|west_east|easting)$/i;
const strip = (name) => name.replace(/^\//, "");
const attr = (array, name) => { try { return array.attributes.get(name).value; } catch { return undefined; } };

/**
 * What each dimension of an array is: "time", "y", "x" or null, by what GDAL makes of the file's
 * attributes. Where a file gives a dimension none (a store GDAL itself wrote keeps no
 * standard_name), time is told by its coordinate's units, and y and x, the last two dimensions,
 * by name or by the array naming a CRS (CF's grid_mapping, GDAL's _CRS). `byName` is the file's
 * arrays by name. The array's own `srs` is not read: gdal-async's getter leaves a stale wrapper
 *.
 */
export function dimRoles(array, byName) {
  const dims = array.dimensions.map((d) => ({ name: strip(d.description), type: d.type }));
  const n = dims.length;
  const placed = attr(array, "grid_mapping") !== undefined || attr(array, "_CRS") !== undefined;
  return dims.map((d, i) => {
    if (d.type === "TEMPORAL") return "time";
    if (d.type === "HORIZONTAL_Y") return "y";
    if (d.type === "HORIZONTAL_X") return "x";
    if (d.type) return null;
    if (/ since /i.test(byName.get(d.name)?.unitType ?? "")) return "time";
    if (i === n - 2 && (Y_NAMES.test(d.name) || placed)) return "y";
    if (i === n - 1 && (X_NAMES.test(d.name) || placed)) return "x";
    return null;
  });
}

/** Has the dataset coordinates for its columns and rows? GDAL gives one without them no
 *  geotransform, or the identity (a cell per unit from 0, 0). */
function placed(ds) {
  const gt = ds.geoTransform;
  return !!gt && !(gt[0] === 0 && gt[1] === 1 && gt[2] === 0 && gt[3] === 0 && gt[4] === 0 && Math.abs(gt[5]) === 1 && !ds.srs);
}

/** The grid of a variable whose cells have no place: its size, and nothing to find a point by. */
function unplacedGrid(width, height) {
  return { width, height, geographic: true, unplaced: true, bbox: null, cell: null, cellUnits: null, crs: null, note: UNPLACED_NOTE };
}
const UNPLACED_NOTE =
  "The grid has no coordinate for its columns and rows, and no latitude and longitude arrays that place every one of its cells, so its cells can't be placed: " +
  "the variables and time steps are listed, and no point or box can be read.";
const UNPLACED =
  "this file's grid has no coordinate for its columns and rows, and no latitude and longitude arrays that place every one of its cells, so a point or a box can't be found on it. " +
  "gdal.mdim.info lists its arrays.";
const CURVILINEAR_NOTE = (lat, lon) =>
  `The grid is curvilinear: each cell's place is in the arrays ${lat} and ${lon}, not in a coordinate for its rows and columns. bbox is the extent of its cells. ` +
  "A point is read from the cell whose center is nearest, and a box cell by cell from the nearest centers; nothing is interpolated.";

/**
 * The two-dimensional latitude and longitude arrays that place the cells of an array whose last
 * two dimensions are `dims`' last two, or null: the ones its `coordinates` attribute names (CF),
 * told apart by their units, their standard_name or their names, else the file's arrays on those
 * rows and columns that say they are latitude and longitude. WRF writes XLAT and XLONG on a time
 * dimension as well; their last two dimensions are what must match.
 */
function geolocation(a, dims, arrays, byName) {
  const want = dims.slice(-2).map((d) => d.name).join("|");
  const fits = (c) => c !== a && c.dimensions.count() >= 2 && c.dimensions.map((d) => strip(d.description)).slice(-2).join("|") === want;
  const named = String(attr(a, "coordinates") ?? "").split(/\s+/).map((name) => byName.get(name)).filter((c) => c && fits(c));
  const isLat = (c) => /^degrees?_?n/i.test(c.unitType ?? "") || attr(c, "standard_name") === "latitude";
  const isLon = (c) => /^degrees?_?e/i.test(c.unitType ?? "") || attr(c, "standard_name") === "longitude";
  const lat = named.find(isLat) ?? named.find((c) => /lat/i.test(strip(c.description))) ?? arrays.find((c) => fits(c) && isLat(c));
  const lon = named.find(isLon) ?? named.find((c) => /lon/i.test(strip(c.description))) ?? arrays.find((c) => fits(c) && isLon(c));
  return lat && lon && lat !== lon ? { lat, lon } : null;
}

/** The most values read from an array at once (32 MB as Float32): a longer run of steps is read
 *  in several goes. */
const SLAB_VALUES = 8_000_000;

/**
 * The data variables of a file opened with GDAL's multidimensional reader: the arrays whose last
 * two dimensions are y and x, each with a step per value of its other dimensions and the times of
 * those steps. A variable on time and level counts a step per time and level, time outermost, as
 * GDAL orders its bands; the steps of one time then share it.
 *
 * A variable on (time, y, x) or (y, x) alone, with a y coordinate that says which way its rows
 * run, also gets `slab`: its steps and cells can then be read from the array itself, several
 * steps to a read. Read a band at a time, a store chunked along time is decoded once per step
 *: 240 steps of a Zarr store took 2.4 s that way and 0.2 s in slabs.
 *
 * A variable whose rows and columns have no coordinate of their own, and whose cells are placed
 * by two-dimensional latitude and longitude arrays, gets `geo`, those two arrays: a curvilinear
 * grid, whatever its last two dimensions are called.
 */
function describe(md) {
  const arrays = md.root.arrays.map((a) => a);
  const byName = new Map(arrays.map((a) => [strip(a.description), a]));
  const ends = (name) => {
    const c = byName.get(name);
    if (!c || c.dimensions.count() !== 1 || c.length < 2) return null;
    const first = c.read({ origin: [0], span: [1], data_type: gdal.GDT_Float64 })[0];
    const last = c.read({ origin: [c.length - 1], span: [1], data_type: gdal.GDT_Float64 })[0];
    return Number.isFinite(first) && Number.isFinite(last) && first !== last ? [first, last] : null;
  };
  const oneD = (name) => byName.get(name)?.dimensions.count() === 1;
  const variables = [];
  for (const a of arrays) {
    const dims = a.dimensions.map((d) => ({ name: strip(d.description), size: d.size }));
    const roles = dimRoles(a, byName);
    const n = dims.length;
    if (n < 2) continue;
    // Each cell's latitude and longitude, which a projected file may carry beside its data.
    if (/^degrees?_?(n|e)/i.test(a.unitType ?? "")) continue;
    const geo = !oneD(dims[n - 2].name) && !oneD(dims[n - 1].name) ? geolocation(a, dims, arrays, byName) : null;
    if (!geo && (roles[n - 2] !== "y" || roles[n - 1] !== "x")) continue;
    const extra = dims.slice(0, -2);
    const steps = extra.reduce((p, d) => p * d.size, 1);
    const ti = roles.indexOf("time");
    let times = new Array(steps).fill(null);
    if (ti >= 0) {
      const axis = byName.get(extra[ti].name);
      const decoded = axis && axis.dimensions.count() === 1
        ? decodeTimes(Array.from(axis.read({ origin: [0], span: [axis.length], data_type: gdal.GDT_Float64 })), axis.unitType, attr(axis, "calendar"))
        : null;
      const inner = extra.slice(ti + 1).reduce((p, d) => p * d.size, 1);
      if (decoded) times = times.map((_, i) => decoded[Math.floor(i / inner) % extra[ti].size]);
    }
    // No time axis of numbers: times written as text on the first dimension, as WRF writes its
    // Times ("2008-10-26_12:00:00"). Read when the file is opened (textTimes).
    let text = null;
    if (ti < 0 && extra.length) {
      const held = arrays.find((c) => c.dimensions.count() === 1 && strip(c.dimensions.map((d) => d)[0].description) === extra[0].name && /string/i.test(String(c.dataType)));
      if (held) text = { array: strip(held.description), dim: extra[0].name, size: extra[0].size, inner: extra.slice(1).reduce((p, d) => p * d.size, 1) };
    }
    // x in metres, where the file names no CRS for the grid; one that does is told from its dataset.
    const metres = !/degree/i.test(byName.get(dims[n - 1].name)?.unitType ?? "degrees");
    // GDAL's dataset has the north row first and x rising; the array has them as stored.
    const ys = ends(dims[n - 2].name), xs = ends(dims[n - 1].name);
    const plain = n === 2 || (n === 3 && roles[0] === "time");
    const slab = plain && ys && xs && xs[1] > xs[0] ? { timed: n === 3, ny: dims[n - 2].size, southFirst: ys[1] > ys[0], packing: packingOf(a) } : null;
    variables.push({
      name: strip(a.description), long_name: attr(a, "long_name") ?? "", units: a.unitType ?? "",
      times, timeAxis: ti >= 0 ? extra[ti].name : null, textAxis: text, metres, array: a, slab: geo ? null : slab,
      // How many steps share each time (a variable on levels), where time is the outermost of them.
      perTime: ti === 0 || text ? extra.slice(1).reduce((p, d) => p * d.size, 1) : 1,
      geo, ny: dims[n - 2].size, nx: dims[n - 1].size, extra: extra.map((d) => d.size),
    });
  }
  // An array that places another's cells is not a variable of its own (one with no units to say so).
  const placing = new Set(variables.flatMap((v) => (v.geo ? [v.geo.lat, v.geo.lon] : [])));
  return variables.filter((v) => !placing.has(v.array));
}

/** A time written as text, "2008-10-26_12:00:00" or with a space or a T, as an ISO time in UTC. */
const textTime = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[_T ](\d{2}):(\d{2}):(\d{2})/.exec(String(s).trim());
  return m && Number.isFinite(Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`)) ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
};

/**
 * Give the variables whose times are written as text their dates. gdal-async does not read an
 * array of text ("Reading of extended data types is not supported yet"), so GDAL's command line
 * reads it: one short run for a file that has such an array, none for one that has not. A file
 * whose text is not dates keeps its steps undated.
 */
async function textTimes(variables, path) {
  for (const name of new Set(variables.map((v) => v.textAxis?.array).filter(Boolean))) {
    let values;
    try {
      const { stdout } = await execFileAsync("gdal", ["mdim", "info", "--detailed", "--array", name, path], { maxBuffer: 1 << 24, timeout: 20_000 });
      const info = JSON.parse(stdout);
      values = info.values ?? info.dimensions?.[0]?.indexing_variable?.[name]?.values;
    } catch {
      continue;
    }
    const times = Array.isArray(values) ? values.map(textTime) : [];
    if (!times.length || times.some((t) => !t)) continue;
    for (const v of variables) {
      const axis = v.textAxis;
      if (axis?.array !== name || axis.size !== times.length) continue;
      v.times = v.times.map((_, i) => times[Math.floor(i / axis.inner) % times.length]);
      v.timeAxis = axis.dim;
    }
  }
}

/** A curvilinear variable's steps `first`..`first + count - 1` over the rows and columns of a
 *  window as stored (j, i, h × w), step after step. Steps are counted over the dimensions before
 *  the last two, the first of them outermost; several are read at once when there is one. */
async function readCells(v, first, count, j, i, h, w, type) {
  if (v.extra.length <= 1) {
    const lead = v.extra.length ? [[first], [count]] : [[], []];
    return v.array.readAsync({ origin: [...lead[0], j, i], span: [...lead[1], h, w], data_type: type });
  }
  const out = new (type === gdal.GDT_Float64 ? Float64Array : Float32Array)(count * h * w);
  for (let k = 0; k < count; k++) {
    const at = [];
    for (let d = v.extra.length - 1, rest = first + k; d >= 0; d--) { at[d] = rest % v.extra[d]; rest = Math.floor(rest / v.extra[d]); }
    out.set(await v.array.readAsync({ origin: [...at, j, i], span: [...at.map(() => 1), h, w], data_type: type }), k * h * w);
  }
  return out;
}

/**
 * `count` steps from step `first` of a variable over a window of its cells (x, y from the
 * north-west corner, w × h), as one typed array, step after step, north row first.
 */
async function readSlab(v, first, count, x, y, w, h, type) {
  const { timed, ny, southFirst } = v.slab;
  const row = southFirst ? ny - (y + h) : y;
  const data = await v.array.readAsync({ origin: timed ? [first, row, x] : [row, x], span: timed ? [count, h, w] : [h, w], data_type: type });
  if (southFirst && h > 1) {
    const line = data.slice(0, w);
    for (let k = 0; k < count; k++) {
      for (let top = k * h * w, bottom = top + (h - 1) * w; top < bottom; top += w, bottom -= w) {
        line.set(data.subarray(top, top + w));
        data.copyWithin(top, bottom, bottom + w);
        data.set(line, bottom);
      }
    }
  }
  return data;
}

/**
 * Open NetCDF or Zarr bytes with GDAL. The result lists the variables and reads points and
 * windows as openGrib's does. Null when GDAL finds no gridded variable in it. Close it when done.
 */
export async function openCf(bytes, format) {
  const zarr = format === "zarr";
  const file = tmp(zarr ? ".zarr.zip" : ".nc");
  await writeFile(file, bytes);
  const root = zarr ? `/vsizip/${file}` : file;
  const opened = [];
  const close = async () => {
    for (const ds of opened.splice(0)) { try { ds.close(); } catch { /* closed already */ } }
    await rm(file, { force: true });
  };
  let variables = [];
  try {
    const md = gdal.open(root, "mr");
    opened.push(md);
    variables = describe(md);
  } catch {
    variables = [];
  }
  if (!variables.length) {
    await close();
    return null;
  }
  await textTimes(variables, root);
  /** A variable's own dataset, a band per step, opened when first read: its grid, and its bands
   *  for a variable not read in slabs. */
  const dsOf = (v) => {
    if (!v.ds) {
      v.ds = gdal.open(zarr ? `ZARR:"${root}":/${v.name}` : `NETCDF:"${file}":${v.name}`);
      opened.push(v.ds);
    }
    return v.ds;
  };
  /** A curvilinear grid, by the two arrays that place its cells: variables on one grid share it. */
  const curvGrids = new Map();
  const curvOf = (v) => {
    const names = [v.geo.lat, v.geo.lon].map((c) => strip(c.description));
    const key = `${names.join("|")}|${v.ny}x${v.nx}`;
    if (!curvGrids.has(key)) {
      // The first of any dimensions before the last two (WRF's XLAT is on time as well).
      const read = (c) => {
        const lead = c.dimensions.count() - 2;
        return c.read({ origin: [...new Array(lead).fill(0), 0, 0], span: [...new Array(lead).fill(1), v.ny, v.nx], data_type: gdal.GDT_Float64 });
      };
      const grid = curvGrid(read(v.geo.lat), read(v.geo.lon), v.ny, v.nx);
      curvGrids.set(key, grid ? { ...grid, crs: `lon/lat, each cell placed by ${names[0]} and ${names[1]}`, note: CURVILINEAR_NOTE(names[0], names[1]) + (grid.missing ? ` ${grid.missing} of its ${v.ny * v.nx} cells have no latitude or longitude and are left out.` : "") } : unplacedGrid(v.nx, v.ny));
    }
    return curvGrids.get(key);
  };
  /** A variable's grid, worked out when first asked for. */
  const gridFor = (v) => {
    if (!v.grid) {
      if (v.geo) v.grid = curvOf(v);
      else {
        const ds = dsOf(v);
        v.grid = placed(ds) ? gridOf(ds) : unplacedGrid(ds.rasterSize.x, ds.rasterSize.y);
      }
    }
    return v.grid;
  };
  /** The variable's dataset, for reading by place: refused when the grid has no place. */
  const placedDs = (v) => {
    if (gridFor(v).unplaced) throw new Error(UNPLACED);
    return dsOf(v);
  };
  try {
    gridFor(variables[0]);
  } catch (e) {
    await close();
    throw new Error(`GDAL could not read this ${zarr ? "Zarr" : "NetCDF"} file (${e.message})`);
  }

  return {
    format,
    reader: "gdal",
    variables,
    grid: variables[0].grid,

    /** The cell holding (lat, lon) and its values over steps t1..t2; null off the grid. */
    async point(v, t1, t2, lat, lon) {
      if (gridFor(v).curvilinear) {
        const at = v.grid.locate(lat, lon);
        if (!at) return null;
        const column = await readCells(v, t1, t2 - t1 + 1, at.j, at.i, 1, 1, gdal.GDT_Float64);
        const km = at.km < 10 ? Number(at.km.toFixed(2)) : Math.round(at.km);
        return {
          location: at.location, values: Array.from(column, pointValue(packingOf(v.array))),
          note: `The grid is curvilinear: these are the values of the cell whose center is nearest the point, ${km} km from it (location).`,
        };
      }
      const ds = placedDs(v);
      if (!v.slab) return cellValues(ds, v.grid, Array.from({ length: t2 - t1 + 1 }, (_, i) => t1 + i + 1), lat, lon);
      const at = locate(v.grid, lat, lon);
      if (!at) return null;
      // The cell's column through time, in one read.
      const column = await readSlab(v, t1, t2 - t1 + 1, at.px, at.py, 1, 1, gdal.GDT_Float64);
      return { location: at.location, values: Array.from(column, pointValue(v.slab.packing)) };
    },

    /** One lon/lat grid per step over `bbox`, each cell the file's cell under its centre; NaN
     *  outside the file's grid. */
    async windows(v, steps, bbox, width, height) {
      if (gridFor(v).curvilinear) {
        const plan = v.grid.plan(bbox, width, height);
        if (!plan) return steps.map(() => empty(width, height));
        const cell = gridValue(packingOf(v.array));
        const size = plan.h * plan.w, most = v.extra.length === 1 ? Math.max(1, Math.floor(SLAB_VALUES / size)) : 1;
        const grids = [];
        for (let i = 0; i < steps.length;) {
          let count = 1;
          while (i + count < steps.length && count < most && steps[i + count] === steps[i] + count) count++;
          const cells = await readCells(v, steps[i], count, plan.j, plan.i, plan.h, plan.w, gdal.GDT_Float32);
          for (let k = 0; k < count; k++) {
            const out = new Float32Array(width * height), from = k * size;
            for (let c = 0; c < out.length; c++) out[c] = plan.map[c] < 0 ? NaN : cell(cells[from + plan.map[c]]);
            grids.push(out);
          }
          i += count;
        }
        return grids;
      }
      const ds = placedDs(v);
      if (!v.slab || !sampled(v.grid)) return bandWindows(ds, v.grid, steps.map((step) => step + 1), bbox, width, height);
      const plan = samplePlan(v.grid, bbox, width, height);
      if (!plan) return steps.map(() => empty(width, height));
      const cell = gridValue(v.slab.packing);
      const size = plan.w * plan.h, most = Math.max(1, Math.floor(SLAB_VALUES / size));
      const grids = [];
      // Steps that follow one another are read together.
      for (let i = 0; i < steps.length;) {
        let count = 1;
        while (i + count < steps.length && count < most && steps[i + count] === steps[i] + count) count++;
        const slab = await readSlab(v, steps[i], count, plan.x, plan.y, plan.w, plan.h, gdal.GDT_Float32);
        for (let k = 0; k < count; k++) grids.push(sample(plan, slab.subarray(k * size, (k + 1) * size), width, height, cell));
        i += count;
      }
      return grids;
    },

    close,
  };
}
