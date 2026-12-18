// raster.* namespace — GDAL-backed ops (metadata + warp). The geoprocessor's
// pure-JS hydrology + terrain ops are in geoprocessor.mjs and the gridded-file ops
// (GRIB, NetCDF, Zarr) in gridded.mjs; all are merged
// into this namespace by ops/index.mjs.

import { readFile, writeFile, rm } from "node:fs/promises";
import { gdal, tmp, withTempTiff, decodeDem, descriptorOf, nodataOf, datasetStats, EARTH_RADIUS } from "./rasterio.mjs";
import { griddedFormat, gridInfo } from "./gridded.mjs";
import { normalizeCrs, parseCrs, transformer, geojsonCrs } from "./crs.mjs";

/** raster.info — read metadata only; no output raster. A GRIB, NetCDF or Zarr file goes to
 *  gridded.mjs, a GeoTIFF to GDAL here. The format is sniffed from the bytes, not
 *  taken from how the handle was classified when it was stored. */
async function info({ inputs }) {
  if (await griddedFormat(inputs.data)) return gridInfo(inputs.data);
  return withTempTiff(inputs.data, async (inPath) => {
    const ds = await gdal.openAsync(inPath);
    try {
      const d = descriptorOf(ds);
      return { descriptor: d, summary: { ...d, driver: ds.driver.description } };
    } finally {
      ds.close();
    }
  });
}

const isFloat = (band) => /^Float/.test(band.dataType);
const nodataArg = (v) => (Number.isNaN(v) ? "nan" : String(v));

/** raster.reproject — GDAL warp to params["output-crs"] (e.g. "EPSG:4326"). Optional
 *  params.size ([width, height]) and params.bbox regrid to an explicit target grid
 *  (reuses warp's own resampling rather than a new op). The params are named as
 *  GDAL's `gdal raster reproject` names them; the former names (toCrs and dstCrs, width and
 *  height, outputType, 'near' and 'Byte') are read too. */
const OUTPUT_TYPES = new Set(["UInt8", "Int16", "UInt16", "Int32", "UInt32", "Float32", "Float64"]);
const RESAMPLING = new Set(["nearest", "bilinear", "cubic", "cubicspline", "lanczos", "average", "rms", "mode", "min", "max", "med", "q1", "q3", "sum"]);
async function reproject({ params, inputs }) {
  const toCrs = params?.["output-crs"] ?? params?.toCrs ?? params?.dstCrs;
  if (!toCrs || typeof toCrs !== "string") throw new Error("reproject requires params['output-crs'], e.g. 'EPSG:4326'");
  const dstCrs = normalizeCrs(toCrs);
  const dstSrs = parseCrs(dstCrs);
  const { bbox } = params;
  const resampling = params.resampling === "near" ? "nearest" : params.resampling;
  if (resampling !== undefined && !RESAMPLING.has(resampling)) throw new Error(`reproject resampling must be one of ${[...RESAMPLING].join("|")}; got '${resampling}'`);
  // [width, height]; 0 or nothing for one of them, and GDAL works it out from the extent.
  const size = params.size ?? (params.width !== undefined || params.height !== undefined ? [params.width ?? 0, params.height ?? 0] : undefined);
  if (size !== undefined && !(Array.isArray(size) && size.length === 2 && size.every((v) => Number.isInteger(v) && v >= 0) && (size[0] > 0 || size[1] > 0))) {
    throw new Error(`reproject size must be [width, height] in whole cells, 0 for one that is to follow from the extent; got ${JSON.stringify(size)}`);
  }
  const outputType = params["output-data-type"] === "Byte" || params.outputType === "Byte" ? "UInt8" : params["output-data-type"] ?? params.outputType;
  if (bbox !== undefined && !(Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === "number" && Number.isFinite(n)) && bbox[0] < bbox[2] && bbox[1] < bbox[3])) {
    throw new Error(`reproject bbox must be [minLon,minLat,maxLon,maxLat] in degrees; got ${JSON.stringify(bbox)}`);
  }
  if (outputType !== undefined && !OUTPUT_TYPES.has(outputType)) throw new Error(`output-data-type must be one of ${[...OUTPUT_TYPES].join("|")}`);
  return withTempTiff(inputs.data, async (inPath) => {
    const src = await gdal.openAsync(inPath);
    const outPath = tmp(".tif");
    try {
      const args = ["-t_srs", dstCrs];
      // gdalwarp's own spellings of the two values GDAL's newer command line renamed.
      if (resampling) args.push("-r", resampling === "nearest" ? "near" : resampling);
      if (size) args.push("-ts", String(size[0]), String(size[1]));
      if (bbox) {
        args.push("-te", ...bbox.map(String));
        // The bbox is lon/lat. GDAL reads -te in the target CRS, so for a projected target it
        // has to be told; for a lon/lat target the two are the same thing.
        if (!dstSrs.isGeographic()) args.push("-te_srs", "EPSG:4326");
      }
      // GDAL keeps the source's data type; a GRIB2 source decodes as Float64, twice the
      // bytes of the Float32 most callers want.
      if (outputType !== undefined) args.push("-ot", outputType === "UInt8" ? "Byte" : outputType);
      // A reprojected grid has corners the source doesn't cover. GDAL fills them with the
      // source's no-data value, or with 0 when it has none, and a 0 reads as a value. A float
      // output can say "missing", so an integer source without a no-data value is written as
      // Float32 (as clipToPolygon does), unless the caller asked for an integer type.
      const band = src.bands.get(1);
      let note;
      if (nodataOf(src) === null) {
        if (outputType ? /^Float/.test(outputType) : isFloat(band)) args.push("-dstnodata", "nan");
        else if (!outputType) {
          args.push("-ot", "Float32", "-dstnodata", "nan");
          note = `The source is ${band.dataType} with no no-data value, so the result is Float32: the cells it doesn't cover are no-data (NaN), not 0.`;
        } else note = `${outputType} with no no-data value: the cells the source doesn't cover are 0, which reads as a value. Leave output-data-type out to get Float32 with them as no-data.`;
      }
      const dst = await gdal.warpAsync(outPath, null, [src], args);
      const descriptor = descriptorOf(dst);
      const stats = datasetStats(dst);
      dst.close();
      const bytes = await readFile(outPath);
      return { bytes, encoding: "binary", descriptor, summary: { ...descriptor, toCrs: dstCrs, stats, ...(note ? { note } : {}) } };
    } finally {
      src.close();
      await rm(outPath, { force: true });
    }
  });
}

/** The cutline as GeoJSON with at least one polygon, or a refusal that says what was given. */
function cutlineOf(bytes) {
  let gj;
  try { gj = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { gj = null; }
  if (!gj || typeof gj !== "object" || Array.isArray(gj) || !gj.type) throw new Error("handleB must be a vector polygon (GeoJSON); this isn't GeoJSON");
  const geometries = gj.type === "FeatureCollection" ? (gj.features ?? []).map((f) => f?.geometry) : [gj.type === "Feature" ? gj.geometry : gj];
  const types = [...new Set(geometries.map((g) => g?.type).filter(Boolean))];
  if (!types.some((t) => /Polygon$/.test(t))) throw new Error(`handleB must hold a polygon; it holds ${types.join(", ") || "no geometry"}`);
  return gj;
}

/**
 * The part of the source grid the cutline covers, as whole source cells:
 * { te: [minX, minY, maxX, maxY], cols, rows }, or null for a grid this can't snap (rotated or
 * south-up). Warping onto it keeps every output cell exactly one source cell. GDAL's own
 * -crop_to_cutline starts the output at the polygon's edge instead, half a cell off the source
 * grid or wherever the polygon happens to begin, and resamples onto that.
 *
 * The cutline's CRS and extent are read from its GeoJSON, not from GDAL's layer: gdal-async files
 * a layer's `srs` wrapper under the layer's own pointer, and after the layer's dataset closes a
 * new CRS allocated at that address gets the stale wrapper back. A UTM cutline then read as
 * lon/lat, and the transformation failed with "Error transforming point", now and then, as
 * garbage collection and allocation happened to fall.
 */
function cutlineWindow(src, cutline) {
  const gt = src.geoTransform;
  if (!gt || gt[2] !== 0 || gt[4] !== 0 || !(gt[1] > 0) || !(gt[5] < 0)) return null;
  const e = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const walk = (c) => {
    if (typeof c?.[0] === "number") { e.minX = Math.min(e.minX, c[0]); e.maxX = Math.max(e.maxX, c[0]); e.minY = Math.min(e.minY, c[1]); e.maxY = Math.max(e.maxY, c[1]); } else if (Array.isArray(c)) c.forEach(walk);
  };
  const features = cutline.type === "FeatureCollection" ? cutline.features ?? [] : [cutline];
  for (const f of features) walk((f?.type === "Feature" ? f.geometry : f)?.coordinates);
  const cutCrs = geojsonCrs(cutline);
  const cutSrs = parseCrs(cutCrs);
  // Projected coordinates in a GeoJSON that names no CRS read as lon/lat, which no transformation
  // takes; say what happened instead.
  if (cutSrs.isGeographic() && (e.minX < -360 || e.maxX > 360 || e.minY < -90 || e.maxY > 90)) {
    throw new Error(`handleB's coordinates (x ${e.minX} to ${e.maxX}, y ${e.minY} to ${e.maxY}) are not longitude and latitude, which a GeoJSON that names no CRS is. ` +
      "Give it a crs member naming its CRS (urn:ogc:def:crs:EPSG::26915 for UTM 15N), or put it in lon/lat with vector.reproject (input-crs, and output-crs: 'EPSG:4326').");
  }
  const srcSrs = src.srs;
  // The corners and edge midpoints of the cutline's extent, in the raster's CRS.
  const px = [e.minX, (e.minX + e.maxX) / 2, e.maxX], py = [e.minY, (e.minY + e.maxY) / 2, e.maxY];
  const same = !srcSrs || srcSrs.isSame(cutSrs);
  const to = same ? (x, y) => [x, y] : transformer(cutSrs, srcSrs);
  const xs = [], ys = [];
  for (const x of px) for (const y of py) { const [X, Y] = to(x, y); xs.push(X); ys.push(Y); }
  const { x: w, y: h } = src.rasterSize;
  // In the raster's own CRS the extent snaps to the cells it touches (an edge on a cell boundary
  // adds no cell: 1e-9 absorbs the arithmetic). A reprojected extent's edges bow, so it gets a
  // cell of margin, which the cutline masks.
  const pad = same ? 0 : 1, eps = 1e-9;
  const col0 = Math.max(0, Math.floor((Math.min(...xs) - gt[0]) / gt[1] + eps) - pad), col1 = Math.min(w, Math.ceil((Math.max(...xs) - gt[0]) / gt[1] - eps) + pad);
  const row0 = Math.max(0, Math.floor((gt[3] - Math.max(...ys)) / -gt[5] + eps) - pad), row1 = Math.min(h, Math.ceil((gt[3] - Math.min(...ys)) / -gt[5] - eps) + pad);
  if (col1 <= col0 || row1 <= row0) {
    throw new Error(`the polygon doesn't overlap the raster, which covers x ${gt[0]} to ${gt[0] + w * gt[1]}, y ${gt[3] + h * gt[5]} to ${gt[3]}${src.srs ? "" : " (it has no CRS)"}`);
  }
  return { te: [gt[0] + col0 * gt[1], gt[3] + row1 * gt[5], gt[0] + col1 * gt[1], gt[3] + row0 * gt[5]], cols: col1 - col0, rows: row1 - row0 };
}

/**
 * raster.clipToPolygon — cut a raster to a vector polygon (GeoJSON in inputs.other) via GDAL
 * warp. A cell is kept when its centre is inside the polygon; the rest of the polygon's
 * bounding box is no-data: the source's no-data value when it tags one, else NaN (an integer
 * source without one is written as Float32, which can hold NaN). The cutline may be in another
 * CRS than the raster: lon/lat unless its GeoJSON says otherwise (ops/crs.mjs).
 */
async function clipToPolygon({ inputs }) {
  if (!inputs.other) throw new Error("clipToPolygon requires a cutline polygon (provide handleB)");
  const cutline = cutlineOf(inputs.other);
  return withTempTiff(inputs.data, async (inPath) => {
    const src = await gdal.openAsync(inPath);
    const cutPath = tmp(".geojson");
    const outPath = tmp(".tif");
    try {
      await writeFile(cutPath, JSON.stringify(cutline));
      const args = ["-cutline", cutPath];
      const win = cutlineWindow(src, cutline);
      if (win) args.push("-te", ...win.te.map(String), "-ts", String(win.cols), String(win.rows));
      else args.push("-crop_to_cutline");
      const nodata = nodataOf(src);
      if (nodata !== null) args.push("-dstnodata", nodataArg(nodata));
      else {
        if (!isFloat(src.bands.get(1))) args.push("-ot", "Float32");
        args.push("-dstnodata", "nan");
      }
      const dst = await gdal.warpAsync(outPath, null, [src], args);
      const descriptor = descriptorOf(dst);
      const stats = datasetStats(dst);
      dst.close();
      const bytes = await readFile(outPath);
      return { bytes, encoding: "binary", descriptor, summary: { ...descriptor, stats } };
    } finally {
      src.close();
      await rm(cutPath, { force: true });
      await rm(outPath, { force: true });
    }
  });
}

/**
 * The ground area (km²) of the cells counted, by row: on a lon/lat grid a row's cells are the
 * strip between two latitudes on a sphere (R² · Δλ · (sin φ₁ − sin φ₂)), elsewhere width × height
 * in metres. Null when the cell size isn't known in metres (no CRS, a rotated grid).
 */
function areaOfCells(perRow, cellSize, gt) {
  if (!cellSize || cellSize.units === "unknown") return null;
  let m2 = 0;
  if (cellSize.units === "degree") {
    const rad = Math.PI / 180;
    for (const [row, n] of perRow) {
      const top = gt[3] + row * gt[5], bottom = top + gt[5];
      m2 += n * EARTH_RADIUS ** 2 * Math.abs(gt[1]) * rad * Math.abs(Math.sin(top * rad) - Math.sin(bottom * rad));
    }
  } else {
    const [mx, my] = cellSize.metres ?? [Math.abs(gt[1]), Math.abs(gt[5])];
    for (const n of perRow.values()) m2 += n * mx * my;
  }
  return m2 / 1e6;
}

/**
 * raster.zonalStats — count, sum, mean, min and max of the raster's cells within a vector
 * polygon (GeoJSON in inputs.other): the cells whose centre is inside it, leaving out the
 * raster's own no-data cells. clipToPolygon, then a reduce over what it kept. Works on any
 * raster (a GeoTIFF, or an extractGrid/aggregateGrid output). No output blob unless
 * params.keepRaster is set.
 */
async function zonalStats({ params, inputs }) {
  const clipped = await clipToPolygon({ inputs });
  const { dem, width, geoTransform } = await decodeDem(clipped.bytes, { missing: true });
  let min = Infinity, max = -Infinity, sum = 0, count = 0;
  const perRow = new Map();
  for (let i = 0; i < dem.length; i++) {
    const v = dem[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    count++;
    const row = Math.floor(i / width);
    perRow.set(row, (perRow.get(row) ?? 0) + 1);
  }
  const cellSize = clipped.descriptor.cellSize;
  const area = areaOfCells(perRow, cellSize, geoTransform);
  const summary = {
    count, sum: count ? sum : null, mean: count ? sum / count : null,
    min: count ? min : null, max: count ? max : null,
    ...(area === null ? {} : { areaKm2: Number(area.toPrecision(6)) }),
    ...(cellSize ? { cellSize } : {}),
  };
  const notes = [];
  if (!count) notes.push("No cell with a value has its center inside the polygon: it is smaller than a cell, or covers only no-data.");
  // Several polygons are one zone here (the cells inside any of them); a caller with two
  // sub-basins wants one result each.
  const gj = cutlineOf(inputs.other);
  const polygons = (gj.type === "FeatureCollection" ? gj.features ?? [] : [gj]).filter((f) => /Polygon$/.test((f?.type === "Feature" ? f.geometry : f)?.type ?? "")).length;
  if (polygons > 1) notes.push(`handleB has ${polygons} polygons, and these statistics are over all of them as one zone. For each polygon's own, use gdal.raster.zonal-stats.`);
  if (params?.keepRaster) {
    // The reply is a handle then, so the statistics asked for go in its note.
    if (count) notes.unshift(`In the polygon: ${count} cell(s), mean ${summary.mean}, min ${min}, max ${max}, sum ${sum}${summary.areaKm2 === undefined ? "" : `, covering ${summary.areaKm2} km²`}.`);
    return { bytes: clipped.bytes, encoding: "binary", descriptor: clipped.descriptor, summary: { ...summary, note: notes.join(" "), stats: clipped.summary.stats } };
  }
  if (notes.length) summary.note = notes.join(" ");
  return { descriptor: null, summary };
}

export const raster = { info, reproject, clipToPolygon, zonalStats };
