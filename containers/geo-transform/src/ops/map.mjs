// map.layer (internal): a stored raster or vector made ready to draw on a web map, for the
// host's make_map. A web map is in Web Mercator (EPSG:3857) and places a picture by
// its two corners, so a raster is warped to it here, coloured as raster.render colours, and
// given with a small grid of its values for the value under the pointer. A vector goes to
// lon/lat, as GeoJSON always is, simplified to what a screen shows.
//
// A raster is a GeoTIFF or any raster GDAL reads, or one variable at one time step of a GRIB,
// NetCDF or Zarr file (gridded.mjs). A vector is GeoJSON or a zipped shapefile.

import { readFile, rm, writeFile } from "node:fs/promises";
import { gdal, tmp } from "./rasterio.mjs";
import { griddedFormat, gridForMap } from "./gridded.mjs";
import { drawClassesPng, drawPng, envInt, RAMPS } from "./picture.mjs";
import { classesOf } from "./classes.mjs";
import { LONLAT, crsName, geojsonCrs, parseCrs, transformer } from "./crs.mjs";

/** The picture's longest side, and the value grid's, in pixels: defaults, set by the machine's
 *  owner. A source smaller than the picture is drawn at its own size. */
const pictureSide = () => envInt("HYDRO_MAP_PIXELS", 1024);
const valueSide = () => envInt("HYDRO_MAP_VALUE_PIXELS", 256);

/** Web Mercator stops here: the poles are at infinity in it. */
const MERCATOR_LAT = 85.0511287798;
const R = 6378137;
const mercX = (lon) => (R * lon * Math.PI) / 180;
const mercY = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

export async function mapLayer({ params = {}, inputs }) {
  const bytes = inputs.data;
  if (!bytes) throw new Error("map.layer needs an input");
  if (params.kind === "vector") return vectorLayer(bytes, params);
  if (params.kind === "raster") return rasterLayer(bytes, params);
  throw new Error(`map.layer draws a raster or a vector; got kind ${JSON.stringify(params.kind)}`);
}

// ── rasters ──────────────────────────────────────────────────────────────────────

/** A dataset's extent in lon/lat, from points along each edge (a projected grid's edges curve). */
function lonLatBox(ds) {
  const gt = ds.geoTransform;
  const { x: w, y: h } = ds.rasterSize;
  const to = transformer(ds.srs, parseCrs(LONLAT));
  const lons = [], lats = [];
  const N = 20;
  for (let i = 0; i <= N; i++) {
    for (const [px, py] of [[(w * i) / N, 0], [(w * i) / N, h], [0, (h * i) / N], [w, (h * i) / N]]) {
      const [lon, lat] = to(gt[0] + px * gt[1] + py * gt[2], gt[3] + px * gt[4] + py * gt[5]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) { lons.push(lon); lats.push(lat); }
    }
  }
  if (!lons.length) throw new Error("this raster's extent could not be put in lon/lat, so it can't be placed on a map.");
  return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
}

/** A lon/lat grid (from a gridded file) as a GeoTIFF at `path`, no-data NaN. */
function writeLonLat(path, { data, width, height, bbox: [w, s, e, n] }) {
  const ds = gdal.open(path, "w", "GTiff", width, height, 1, gdal.GDT_Float32);
  ds.geoTransform = [w, (e - w) / width, 0, n, 0, -((n - s) / height)];
  ds.srs = parseCrs(LONLAT);
  ds.bands.get(1).noDataValue = NaN;
  ds.bands.get(1).pixels.write(0, 0, width, height, data instanceof Float32Array ? data : Float32Array.from(data));
  ds.close();
}

/** The nearest value to each cell of a grid at most `side` on a side: a value read off the
 *  picture is one the raster has, not an average of neighbours (flow directions are codes). */
function sampleNearest(data, width, height, side) {
  const scale = Math.min(1, side / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  if (w === width && h === height) return { data, width, height };
  const out = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const sr = Math.min(height - 1, Math.floor(((r + 0.5) * height) / h));
    for (let c = 0; c < w; c++) out[r * w + c] = data[sr * width + Math.min(width - 1, Math.floor(((c + 0.5) * width) / w))];
  }
  return { data: out, width: w, height: h };
}

async function rasterLayer(bytes, params) {
  if (params.ramp !== undefined && !RAMPS[params.ramp]) throw new Error(`ramp must be one of ${Object.keys(RAMPS).join(", ")}; got ${JSON.stringify(params.ramp)}`);
  const inPath = tmp(".tif"), outPath = tmp(".tif");
  const notes = [];
  let about = {};
  try {
    const format = await griddedFormat(bytes);
    if (format) {
      const g = await gridForMap(bytes, params, pictureSide());
      writeLonLat(inPath, g);
      const { data, width, height, note, ...rest } = g;
      about = rest;
      if (note) notes.push(note);
    } else {
      await writeFile(inPath, bytes);
    }
    const src = await gdal.openAsync(inPath);
    let band, bands, srcCrs, box, size, sourceRange;
    // What the source band says of itself, read before it is closed: its colour table and
    // category names (a classed raster's), and the variable and units the retrievals write.
    let srcBand = null, meta = {};
    try {
      bands = src.bands.count();
      band = params.band ?? 1;
      if (!Number.isInteger(band) || band < 1 || band > bands) throw new Error(`band must be a whole number from 1 to ${bands}; got ${JSON.stringify(params.band)}`);
      const b = src.bands.get(band);
      try { meta = b.getMetadata() ?? {}; } catch { /* none */ }
      // Copied out while the file is open: gdal-async's colour table goes with its dataset.
      let colorTable = null, categoryNames = [];
      try {
        const ct = b.colorTable;
        if (ct) colorTable = Array.from({ length: ct.count() }, (_, i) => { const c = ct.get(i); return [c.c1, c.c2, c.c3]; });
      } catch { /* none */ }
      try { categoryNames = b.categoryNames ?? []; } catch { /* none */ }
      srcBand = { colorTable, categoryNames };
      let srs = null;
      try { srs = src.srs; } catch { /* none */ }
      if (!srs) throw new Error("this raster has no coordinate system, so it can't be placed on a map. Give it one with gdal.raster.edit (crs), then draw that handle.");
      srcCrs = crsName(srs);
      const ll = lonLatBox(src);
      box = [Math.max(-180, ll[0]), Math.max(ll[1], -MERCATOR_LAT), Math.min(180, ll[2]), Math.min(ll[3], MERCATOR_LAT)];
      if (ll[1] < -MERCATOR_LAT || ll[3] > MERCATOR_LAT) notes.push("Beyond 85° of latitude is left out: a web map's projection does not reach the poles.");
      if (box[1] >= box[3] || box[0] >= box[2]) throw new Error("this raster lies beyond 85° of latitude, where a web map does not reach.");
      // The picture's size along the longer side, in the shape the box has in Web Mercator. A
      // source with fewer cells is drawn larger, so each cell spans many pixels: drawn at about
      // its own size, a cell here and there took two pixels to its neighbours' one (the nearest
      // cell, on a grid that Mercator stretches north-south), and its rows came out uneven.
      const mw = mercX(box[2]) - mercX(box[0]), mh = mercY(box[3]) - mercY(box[1]);
      const side = pictureSide();
      size = mw >= mh ? [side, Math.max(1, Math.round((side * mh) / mw))] : [Math.max(1, Math.round((side * mw) / mh)), side];
      // The colours run between the source's own values, as raster.render's do: the picture's
      // nearest cells may miss its lowest or highest.
      try {
        const st = src.bands.get(band).computeStatistics(false);
        if (Number.isFinite(st.min) && Number.isFinite(st.max)) sourceRange = [st.min, st.max];
      } catch { /* no values: the picture's own */ }
      const args = [
        "-t_srs", "EPSG:3857", "-te_srs", "EPSG:4326", "-te", ...box.map(String), "-ts", String(size[0]), String(size[1]),
        "-r", "near", "-ot", "Float32", "-dstnodata", "nan", "-b", String(band),
      ];
      const dst = await gdal.warpAsync(outPath, null, [src], args);
      dst.close();
    } finally {
      src.close();
    }
    const out = await gdal.openAsync(outPath);
    const [width, height] = size;
    const data = new Float32Array(width * height);
    try {
      await out.bands.get(1).pixels.readAsync(0, 0, width, height, data);
    } finally {
      out.close();
    }
    let lo = Infinity, hi = -Infinity, sum = 0, count = 0;
    for (const v of data) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; sum += v; count++; }
    if (!count) notes.push("Every cell drawn is no-data: there is nothing to see on the map.");
    // A raster of classes (land use, soil texture, a mask) gets a colour a class, not a ramp.
    const variable = about.variable ?? meta.variable;
    const classed = classesOf(data, { given: params.classes, band: srcBand, variable });
    if (classed) notes.push(`Drawn as ${classed.classes.length} class(es), from ${classed.from}.`);
    const ramp = params.ramp ?? "viridis";
    const vmin = params.vmin ?? sourceRange?.[0] ?? (count ? lo : 0), vmax = params.vmax ?? sourceRange?.[1] ?? (count ? hi : 0);
    const png = classed ? await drawClassesPng(data, width, height, classed.classes) : await drawPng(data, width, height, { ramp, vmin, vmax });
    const values = sampleNearest(data, width, height, valueSide());
    return {
      descriptor: null,
      summary: {
        kind: "raster",
        bounds: box,
        width, height,
        png: png.toString("base64"),
        values: { width: values.width, height: values.height, data: Buffer.from(values.data.buffer, values.data.byteOffset, values.data.byteLength).toString("base64") },
        ...(classed ? { classes: classed.classes, classesFrom: classed.from } : { ramp, colours: RAMPS[ramp], vmin, vmax }),
        ...(variable && !about.variable ? { variable } : {}),
        ...(meta.units && !about.units ? { units: meta.units } : {}),
        stats: count ? { min: lo, max: hi, mean: sum / count, cells: count } : null,
        band, bands, crs: srcCrs,
        ...about,
        ...(notes.length ? { note: notes.join(" ") } : {}),
      },
    };
  } finally {
    await rm(inPath, { force: true });
    await rm(outPath, { force: true });
  }
}

// ── vectors ──────────────────────────────────────────────────────────────────────

/** Coordinates rounded to what the simplification keeps: a smaller reply, the same drawing. */
function rounder(tolerance) {
  const digits = Math.min(7, Math.max(4, Math.ceil(-Math.log10(tolerance || 1e-6)) + 1));
  const f = 10 ** digits;
  const round = (c) => (typeof c[0] === "number" ? c.map((v) => Math.round(v * f) / f) : c.map(round));
  return (geometry) => {
    if (geometry.type === "GeometryCollection") return { ...geometry, geometries: geometry.geometries.map(rounder(tolerance)) };
    return { ...geometry, coordinates: round(geometry.coordinates) };
  };
}

const vertexCount = (c) => (typeof c?.[0] === "number" ? 1 : Array.isArray(c) ? c.reduce((n, x) => n + vertexCount(x), 0) : 0);

/** Whether a zip holds a .prj, the file that gives a shapefile its CRS. */
function hasPrj(zipPath) {
  const walk = (dir) => gdal.fs.readDir(dir).flatMap((n) => (/\.[^/]+$/.test(n) ? [`${dir}/${n}`] : walk(`${dir}/${n}`)));
  try { return walk(`/vsizip/${zipPath}`).some((f) => f.toLowerCase().endsWith(".prj")); } catch { return false; }
}

async function vectorLayer(bytes, params) {
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  const path = tmp(zip ? ".zip" : ".geojson"), out = tmp(".geojson");
  await writeFile(path, bytes);
  const source = zip ? `/vsizip/${path}` : path;
  try {
    // A GeoJSON is lon/lat unless its crs member says otherwise (crs.mjs).
    let crs = null;
    if (!zip) {
      try { crs = geojsonCrs(JSON.parse(bytes.toString("utf8"))); } catch { throw new Error("this vector could not be read as GeoJSON."); }
    }
    const open = async () => {
      try { return await gdal.openAsync(source); } catch {
        throw new Error(zip ? "no layer GDAL reads was found in this zip (a shapefile's .shp with its .shx and .dbf)." : "this vector could not be read as GeoJSON.");
      }
    };
    const ds = await open();
    let names;
    try { names = Array.from({ length: ds.layers.count() }, (_, i) => ds.layers.get(i).name); } finally { ds.close(); }
    if (!names.length) throw new Error("this vector holds no layer.");
    const which = params.layer ?? 0;
    const name = typeof which === "number" ? names[which] : names.find((n) => n === which);
    if (name === undefined) throw new Error(`no layer ${JSON.stringify(which)}; this file has ${names.length}: ${names.join(", ")}`);
    const notes = [];
    if (names.length > 1 && params.layer === undefined) notes.push(`Drew layer '${name}', the first of ${names.length}; give layer for another.`);
    // To lon/lat by GDAL's ogr2ogr. A layer that names no CRS can't be moved: it is taken as lon/lat.
    const translate = async (args) => {
      const src = await open();
      try { (await gdal.vectorTranslateAsync(out, src, ["-f", "GeoJSON", ...args, name])).close(); } finally { src.close(); }
    };
    if (zip && !hasPrj(path)) {
      await translate([]);
      notes.push("The layer names no coordinate system (no .prj); it is taken as lon/lat.");
      crs = LONLAT;
    } else {
      if (zip) {
        // The CRS's name, as GDAL's shapefile reader identifies it from the .prj and writes it in
        // a GeoJSON's crs member. Not gdal-async's Layer.srs, which files its wrapper under a
        // pointer that outlives it (raster.test.mjs).
        await translate([]);
        crs = geojsonCrs(JSON.parse(await readFile(out, "utf8")));
        await rm(out, { force: true });
      }
      await translate(crs === LONLAT ? [] : ["-t_srs", "EPSG:4326"]);
    }
    const gj = JSON.parse(await readFile(out, "utf8"));

    const kept = [];
    let skipped = 0;
    for (const f of gj.features ?? []) {
      if (!f.geometry) { skipped++; continue; }
      kept.push(f);
    }
    if (!kept.length) throw new Error(`this layer has no geometry to draw${skipped ? ` (${skipped} features without one)` : ""}.`);
    const env = [Infinity, Infinity, -Infinity, -Infinity];
    const grow = (c) => {
      if (typeof c[0] === "number") { env[0] = Math.min(env[0], c[0]); env[1] = Math.min(env[1], c[1]); env[2] = Math.max(env[2], c[0]); env[3] = Math.max(env[3], c[1]); }
      else c.forEach(grow);
    };
    const coordsOf = (g) => (g.type === "GeometryCollection" ? g.geometries.map(coordsOf) : g.coordinates);
    kept.forEach((f) => grow(coordsOf(f.geometry)));
    // Half a pixel of the picture across the layer's extent: finer than a screen shows.
    const tolerance = Math.max(env[2] - env[0], env[3] - env[1]) / (pictureSide() * 2);
    const round = rounder(tolerance);
    let before = 0, after = 0;
    const features = kept.map((f) => {
      before += vertexCount(coordsOf(f.geometry));
      let drawn = f.geometry;
      if (!/point/i.test(f.geometry.type) && tolerance > 0) {
        const simple = gdal.Geometry.fromGeoJson(f.geometry).simplifyPreserveTopology(tolerance).toObject();
        if (simple.coordinates?.length || simple.geometries?.length) drawn = simple;
      }
      const geometry = round(drawn);
      after += vertexCount(coordsOf(geometry));
      return { type: "Feature", properties: f.properties ?? {}, geometry };
    });
    const geometryTypes = [...new Set(features.map((f) => f.geometry.type))];
    const properties = [...new Set(features.flatMap((f) => Object.keys(f.properties ?? {})))].slice(0, 20);
    if (skipped) notes.push(`${skipped} feature(s) without a geometry are left out.`);
    return {
      descriptor: null,
      summary: {
        kind: "vector",
        geojson: { type: "FeatureCollection", features },
        bounds: env,
        features: features.length, geometryTypes, properties, crs,
        vertices: { stored: before, drawn: after },
        ...(notes.length ? { note: notes.join(" ") } : {}),
      },
    };
  } finally {
    await rm(path, { force: true });
    await rm(out, { force: true });
  }
}
