// Shared raster I/O for the raster ops: GeoTIFF decode/encode via gdal-async, and
// descriptor helpers. The geoprocessor's pure-JS algorithms operate on a decoded
// { dem: Float32Array, width, height, geoTransform } grid; these helpers bridge
// GeoTIFF bytes <-> that grid, preserving geotransform + CRS.

import gdal from "gdal-async";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkCells, memoryBytes } from "./memory.mjs";

// GDAL converts some GRIB units by default (kelvin to Celsius) without changing what the file
// says they are. Every op, raster.reproject on a GRIB included, keeps the values as the file
// stores them, which is what its units say and what the retrievers label them with.
gdal.config.set("GRIB_NORMALIZE_UNITS", "NO");

// GDAL keeps the blocks it has decoded in a cache of 5% of the machine's memory, and in a
// container it reads the host's: 1.6 GB on a 33 GB Docker VM, whatever the container may use.
// The same 5% of what the service may use (memory.mjs), in megabytes, and no less than 64.
gdal.config.set("GDAL_CACHEMAX", String(Math.max(64, Math.round((memoryBytes() * 0.05) / 2 ** 20))));

const tmp = (ext) => join(tmpdir(), `${randomUUID()}${ext}`);

/** Write bytes to a temp .tif, run fn(path), always clean up. */
export async function withTempTiff(bytes, fn) {
  const inPath = tmp(".tif");
  await writeFile(inPath, bytes);
  try {
    return await fn(inPath);
  } finally {
    await rm(inPath, { force: true });
  }
}

/** EPSG string for a dataset's SRS, or null. */
export function epsgOf(ds) {
  try {
    const srs = ds.srs;
    if (!srs) return null;
    const code = srs.getAuthorityCode(null);
    return code ? `EPSG:${code}` : null;
  } catch {
    return null;
  }
}

/** [minX, minY, maxX, maxY] from a dataset's geotransform + size. */
export function bboxOf(ds) {
  const gt = ds.geoTransform;
  if (!gt) return null;
  const { x: w, y: h } = ds.rasterSize;
  const xs = [gt[0], gt[0] + w * gt[1] + h * gt[2]];
  const ys = [gt[3], gt[3] + w * gt[4] + h * gt[5]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Band 1's no-data value, or null when the file tags none. */
export function nodataOf(ds) {
  try { return ds.bands.get(1).noDataValue; } catch { return null; }
}

/**
 * What a grid holds, for the reply: the range and mean of its values and how many cells have
 * none (NaN, or the tagged no-data value). A caller never sees the grid, so without this a
 * slope raster of 90 degrees in every cell looks like any other.
 */
export function gridStats(values, nodata) {
  const tag = typeof nodata === "number" && !Number.isNaN(nodata) ? Math.fround(nodata) : undefined;
  let min = Infinity, max = -Infinity, sum = 0, valid = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || v === tag) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    valid++;
  }
  return { min: valid ? min : null, max: valid ? max : null, mean: valid ? sum / valid : null, cells: values.length, noData: values.length - valid };
}

/** gridStats of band 1 of an open dataset (a GDAL warp's output). */
export function datasetStats(ds) {
  const { x: width, y: height } = ds.rasterSize;
  const values = new Float32Array(width * height);
  ds.bands.get(1).pixels.read(0, 0, width, height, values);
  return gridStats(values, nodataOf(ds));
}

/** Mean Earth radius (m), for cell sizes on lon/lat grids. */
export const EARTH_RADIUS = 6371008.8;
const sig = (v) => Number(v.toPrecision(6));

/**
 * A cell's width and height in the CRS's units, and where those aren't metres, in metres on the
 * ground too (a lon/lat cell at the raster's middle latitude). A caller who asked for 10 m cells
 * and got 10.22 m ones can tell, and an area is count × this, not count × what was asked.
 * Null for a rotated grid; units "unknown" with no CRS.
 */
export function cellSizeOf(ds) {
  const gt = ds.geoTransform;
  if (!gt || gt[2] !== 0 || gt[4] !== 0) return null;
  const x = sig(Math.abs(gt[1])), y = sig(Math.abs(gt[5]));
  let srs = null;
  try { srs = ds.srs; } catch { /* no CRS */ }
  if (!srs) return { x, y, units: "unknown" };
  if (srs.isGeographic()) {
    const midLat = ((gt[3] + (gt[5] * ds.rasterSize.y) / 2) * Math.PI) / 180;
    const perDegree = (Math.PI / 180) * EARTH_RADIUS;
    return { x, y, units: "degree", metres: [sig(x * perDegree * Math.cos(midLat)), sig(y * perDegree)] };
  }
  const { value, units } = srs.getLinearUnits();
  return value === 1 ? { x, y, units: "metre" } : { x, y, units, metres: [sig(x * value), sig(y * value)] };
}

/** Standard raster descriptor: crs, bbox, shape [h,w], cellSize, bands, and the no-data value
 *  when the file tags one ("NaN" in words: JSON has no NaN). `noCrs` when the file has no CRS at
 *  all (crs is also null for a CRS with no EPSG code). */
export function descriptorOf(ds) {
  const { x: w, y: h } = ds.rasterSize;
  const nodata = nodataOf(ds);
  let noCrs = false;
  try { noCrs = !ds.srs; } catch { /* keep */ }
  const cellSize = cellSizeOf(ds);
  return {
    crs: epsgOf(ds), bbox: bboxOf(ds), shape: [h, w], ...(cellSize ? { cellSize } : {}), bands: ds.bands.count(),
    ...(nodata === null ? {} : { nodata: Number.isNaN(nodata) ? "NaN" : nodata }),
    ...(noCrs ? { noCrs: true } : {}),
  };
}

/**
 * Decode a GeoTIFF's first band into a grid + georeferencing. `nodata` is the value the file
 * tags as missing (null when none) and `bands` how many bands the file has.
 *
 * With `missing: true` the no-data cells come back as NaN, so arithmetic on them stays missing
 * instead of treating -9999 as a value. The HydroLang hydrology ops read the grid as it is
 *.
 *
 * `cost` is what the op needs per cell (memory.mjs): a raster too large for the service's memory
 * is refused before it is read.
 */
export async function decodeDem(bytes, { missing = false, cost = "grid" } = {}) {
  return withTempTiff(bytes, async (inPath) => {
    const ds = await gdal.openAsync(inPath);
    try {
      const { x: width, y: height } = ds.rasterSize;
      checkCells(width, height, cost);
      const dem = new Float32Array(width * height);
      await ds.bands.get(1).pixels.readAsync(0, 0, width, height, dem);
      const nodata = nodataOf(ds);
      if (missing && nodata !== null && !Number.isNaN(nodata)) {
        const nd = Math.fround(nodata);
        for (let i = 0; i < dem.length; i++) if (dem[i] === nd) dem[i] = NaN;
      }
      let srsWkt = null;
      try { srsWkt = ds.srs ? ds.srs.toWKT() : null; } catch { /* no srs */ }
      return { dem, width, height, geoTransform: ds.geoTransform ?? [0, 1, 0, 0, 0, 1], srsWkt, crs: epsgOf(ds), nodata, bands: ds.bands.count() };
    } finally {
      ds.close();
    }
  });
}

/**
 * Encode a grid back to single-band GeoTIFF bytes, preserving geoTransform + CRS.
 * Any typed array is coerced to Float32 (masks 0/1 encode losslessly as float).
 * `nodata` tags that value as missing in the file (NaN for grids from `decodeDem` with
 * `missing`). Returns { bytes, descriptor }.
 */
export async function encodeRaster(arr, geo, { nodata } = {}) {
  const { width, height, geoTransform, srsWkt } = geo;
  const data = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  const outPath = tmp(".tif");
  try {
    const ds = gdal.open(outPath, "w", "GTiff", width, height, 1, gdal.GDT_Float32);
    ds.geoTransform = geoTransform;
    if (srsWkt) { try { ds.srs = gdal.SpatialReference.fromWKT(srsWkt); } catch { /* keep unset */ } }
    if (nodata !== undefined && nodata !== null) ds.bands.get(1).noDataValue = nodata;
    ds.bands.get(1).pixels.write(0, 0, width, height, data);
    ds.flush();
    const descriptor = descriptorOf(ds);
    ds.close();
    return { bytes: await readFile(outPath), descriptor };
  } finally {
    await rm(outPath, { force: true });
  }
}

export { gdal, tmp };
