// Remote gridded datasets read in place, one chunk at a time (the container
// owns every gridded codec). Five kinds of store, all presented to zarrita as a Zarr v2
// store so one selection engine serves them:
//
//   zarr        — a consolidated Zarr v2 store over HTTP (<url>/.zmetadata + chunk keys).
//                 AORC, NWM retrospective.
//   kerchunk    — kerchunk references to byte ranges inside HDF5/NetCDF4 files: a parquet
//                 reference directory (<url>/.zmetadata + <var>/refs.<n>.parq, fsspec's
//                 LazyReferenceMapper layout) or a JSON reference file (<url> ending .json).
//                 Chunks are the files' own HDF5 chunks, decoded by the filter pipeline
//                 the references declare (shuffle + zlib for NLDAS-3). NLDAS-3.
//   hdf5-series — a time series of HDF5/NetCDF4 files, one timestep per file, URL
//                 templated by time ({YYYY} {MM} {DD} {HH}). GDAL's HDF5 driver reads them
//                 over /vsicurl, fetching only the B-tree pages and chunks it needs, and a
//                 synthesized Zarr view exposes each file's chunks as chunks of one array.
//                 NLDAS-3 monthly, NWM NetCDF retrospectives.
//   hdf5        — one HDF5/NetCDF4 file, read as hdf5-series reads one of its files. A WRF
//                 file is placed by its global attributes. The NWM's wrfinput_CONUS.nc.
//   netcdf3     — one file in NetCDF's 64-bit offset format, which has no chunks: whole
//                 rows are fetched by byte range (netcdf3.mjs). A WRF geogrid is placed by
//                 its global attributes. The National Water Model's geo_em_CONUS.nc.
//
// Time and coordinate arrays are cached in-process (they are re-read by every request
// against a store); data chunks are cached on disk by http.mjs.

import * as zarr from "zarrita";
import zlib from "node:zlib";
import proj4 from "proj4";
import { parquetRead } from "hyparquet";
import gdal from "gdal-async";
import { httpGet, httpHead, assertAllowed, countFileOpen } from "./http.mjs";
import { openNetcdf3, readVariable } from "./netcdf3.mjs";

const META_TTL_MS = 6 * 3600_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Python-written JSON (xarray, kerchunk) carries bare NaN/Infinity. */
export const parseJsonLoose = (text) => JSON.parse(text.replace(/\bNaN\b/g, "null").replace(/-?\bInfinity\b/g, "null"));

/** A tiny LRU map. */
class Lru {
  constructor(max, onEvict) {
    this.max = max;
    this.onEvict = onEvict;
    this.map = new Map();
  }
  get(k) {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k, v) {
    this.map.delete(k);
    this.map.set(k, v);
    while (this.map.size > this.max) {
      const [ok, ov] = this.map.entries().next().value;
      this.map.delete(ok);
      this.onEvict?.(ov);
    }
  }
}

/** Store key → metadata key ("/Tair/.zarray" → "Tair/.zarray"). */
const clean = (key) => key.replace(/^\/+/, "");
const isMetaKey = (k) => /(^|\/)(\.zarray|\.zattrs|\.zgroup|\.zmetadata|zarr\.json)$/.test(k);

/** Split a chunk key into [arrayName, chunkIndices] using the known array names. */
function splitChunkKey(meta, k) {
  // Longest array-name prefix wins, so both "." and "/" separators work.
  let best = null;
  for (let i = k.length; i > 0; i--) {
    if (k[i] !== "/" && i !== k.length) continue;
    const name = k.slice(0, i);
    if (meta[`${name}/.zarray`]) {
      best = name;
      break;
    }
  }
  if (!best) return null;
  const rest = k.slice(best.length + 1);
  return [best, rest.split(/[./]/).map(Number)];
}

// ── zarr ─────────────────────────────────────────────────────────────────────────

async function openZarr(spec) {
  const url = spec.url.replace(/\/+$/, "");
  const raw = await httpGet(`${url}/.zmetadata`, { ttlMs: META_TTL_MS });
  if (!raw) throw new Error(`no consolidated metadata at ${url}/.zmetadata (only consolidated Zarr v2 stores are read)`);
  const meta = parseJsonLoose(dec.decode(raw)).metadata;
  const ttlMs = spec.ttlHours ? spec.ttlHours * 3600_000 : undefined;
  return {
    id: `zarr|${url}`,
    kind: "zarr",
    url,
    meta,
    store: {
      async get(key) {
        const k = clean(key);
        if (k in meta) return enc.encode(JSON.stringify(meta[k]));
        if (isMetaKey(k)) return undefined;
        return httpGet(`${url}/${k}`, { ttlMs });
      },
    },
  };
}

// ── kerchunk ─────────────────────────────────────────────────────────────────────

/** s3://bucket/key → https://bucket.s3.amazonaws.com/key; relative → against the refs URL. */
function resolveTarget(target, base) {
  if (/^s3:\/\//.test(target)) return target.replace(/^s3:\/\/([^/]+)\//, "https://$1.s3.amazonaws.com/");
  if (/^https?:\/\//.test(target)) return target;
  return new URL(target, base.endsWith("/") ? base : `${base}/`).href;
}

const PARQUET_COMPRESSORS = {
  ZSTD: (input) => new Uint8Array(zlib.zstdDecompressSync(input)),
  GZIP: (input) => new Uint8Array(zlib.gunzipSync(input)),
  BROTLI: (input) => new Uint8Array(zlib.brotliDecompressSync(input)),
};

/** Parsed reference files, columnar to keep them small: { path[], offset, size, raw[] }. */
const refFiles = new Lru(12);

async function loadRefFile(url, ttlMs) {
  let hit = refFiles.get(url);
  if (hit) return hit;
  hit = (async () => {
    const bytes = await httpGet(url, { ttlMs });
    if (!bytes) throw new Error(`kerchunk reference file missing: ${url}`);
    let rows;
    await parquetRead({
      file: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      compressors: PARQUET_COMPRESSORS,
      utf8: false,
      onComplete: (r) => (rows = r),
    });
    const n = rows.length;
    const out = { path: new Array(n), offset: new Float64Array(n), size: new Float64Array(n), raw: new Array(n) };
    for (let i = 0; i < n; i++) {
      const [p, o, s, r] = rows[i];
      out.path[i] = p == null ? null : typeof p === "string" ? p : dec.decode(p);
      out.offset[i] = Number(o ?? 0);
      out.size[i] = Number(s ?? 0);
      out.raw[i] = r ?? null;
    }
    return out;
  })();
  refFiles.set(url, hit);
  try {
    return await hit;
  } catch (e) {
    refFiles.map.delete(url);
    throw e;
  }
}

async function readRef(target, offset, size, base, ttlMs) {
  const url = resolveTarget(target, base);
  if (size > 0) return httpGet(url, { range: [offset, offset + size - 1], ttlMs });
  return httpGet(url, { ttlMs });
}

async function openKerchunk(spec) {
  const url = spec.url.replace(/\/+$/, "");
  const ttlMs = (spec.ttlHours ?? 24 * 30) * 3600_000;
  if (url.endsWith(".json")) {
    const raw = await httpGet(url, { ttlMs: META_TTL_MS });
    if (!raw) throw new Error(`kerchunk reference file not found: ${url}`);
    const doc = parseJsonLoose(dec.decode(raw));
    const refs = doc.refs ?? doc;
    const templates = doc.templates ?? {};
    const expand = (s) => s.replace(/\{\{(\w+)\}\}/g, (_, n) => templates[n] ?? "");
    const meta = {};
    for (const [k, v] of Object.entries(refs)) if (isMetaKey(k)) meta[k] = typeof v === "string" ? parseJsonLoose(v) : v;
    const base = url.slice(0, url.lastIndexOf("/") + 1);
    return {
      id: `kerchunk|${url}`,
      kind: "kerchunk",
      url,
      meta,
      store: {
        async get(key) {
          const k = clean(key);
          if (k in meta) return enc.encode(JSON.stringify(meta[k]));
          const r = refs[k];
          if (r === undefined) return undefined;
          if (typeof r === "string") return r.startsWith("base64:") ? new Uint8Array(Buffer.from(r.slice(7), "base64")) : enc.encode(r);
          const [target, offset = 0, size = 0] = r;
          return readRef(expand(target), offset, size, base, ttlMs);
        },
      },
    };
  }

  const raw = await httpGet(`${url}/.zmetadata`, { ttlMs: META_TTL_MS });
  if (!raw) throw new Error(`no kerchunk .zmetadata at ${url}`);
  const doc = parseJsonLoose(dec.decode(raw));
  const meta = doc.metadata;
  const recordSize = doc.record_size;
  if (!meta || !recordSize) throw new Error(`${url}/.zmetadata is not a kerchunk parquet reference set (no metadata/record_size)`);
  return {
    id: `kerchunk|${url}`,
    kind: "kerchunk",
    url,
    meta,
    store: {
      async get(key) {
        const k = clean(key);
        if (k in meta) return enc.encode(JSON.stringify(meta[k]));
        if (isMetaKey(k)) return undefined;
        const split = splitChunkKey(meta, k);
        if (!split) return undefined;
        const [name, idx] = split;
        const za = meta[`${name}/.zarray`];
        const grid = za.shape.map((s, i) => Math.ceil(s / za.chunks[i]));
        let flat = 0;
        for (let i = 0; i < idx.length; i++) flat = flat * grid[i] + idx[i];
        const file = await loadRefFile(`${url}/${name}/refs.${Math.floor(flat / recordSize)}.parq`, ttlMs);
        const row = flat % recordSize;
        if (file.raw[row]) return file.raw[row];
        if (!file.path[row]) return undefined;
        return readRef(file.path[row], file.offset[row], file.size[row], url, ttlMs);
      },
    },
  };
}

// ── hdf5-series ──────────────────────────────────────────────────────────────────

const GDAL_TO_ZARR = {
  Byte: "|u1", Int8: "|i1", UInt16: "<u2", Int16: "<i2", UInt32: "<u4", Int32: "<i4",
  Float32: "<f4", Float64: "<f8", Int64: "<i8", UInt64: "<u8",
};
const TYPED = { "|u1": Uint8Array, "|i1": Int8Array, "<u2": Uint16Array, "<i2": Int16Array, "<u4": Uint32Array, "<i4": Int32Array, "<f4": Float32Array, "<f8": Float64Array, "<i8": BigInt64Array, "<u8": BigUint64Array };

/** ISO-8601 duration → { months, ms } (P1M, P1D, PT1H, PT3H, PT30M). */
export function parseDuration(d) {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(d ?? ""));
  if (!m || d === "P" || d === "PT") throw new Error(`not an ISO-8601 duration: '${d}' (e.g. PT1H, P1D, P1M)`);
  const [, Y, Mo, D, H, Mi, S] = m.map((x) => Number(x ?? 0));
  return { months: Y * 12 + Mo, ms: ((D * 24 + H) * 60 + Mi) * 60_000 + S * 1000 };
}

function addDuration(ms, dur, k) {
  if (dur.months) {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + dur.months * k, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
  }
  return ms + dur.ms * k;
}

const pad = (n, w = 2) => String(n).padStart(w, "0");
function fillTemplate(template, ms) {
  const d = new Date(ms);
  return template
    .replace(/\{YYYY\}/g, String(d.getUTCFullYear()))
    .replace(/\{MM\}/g, pad(d.getUTCMonth() + 1))
    .replace(/\{DD\}/g, pad(d.getUTCDate()))
    .replace(/\{HH\}/g, pad(d.getUTCHours()))
    .replace(/\{mm\}/g, pad(d.getUTCMinutes()));
}

/** Open GDAL datasets, one per (file, variable); closed on eviction. */
const gdalHandles = new Lru(16, (p) => p.then((ds) => ds?.close()).catch(() => {}));

const vsi = (url) => `/vsicurl/${url}`;
const isMissing = (e) => /404|not found|No such file|does not exist/i.test(e?.message ?? "");

function configureVsicurl() {
  gdal.config.set("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR");
  gdal.config.set("GDAL_HTTP_MAX_RETRY", "2");
  gdal.config.set("GDAL_HTTP_RETRY_DELAY", "1");
  gdal.config.set("CPL_VSIL_CURL_CHUNK_SIZE", String(1 << 20));
}

async function openVar(url, variable) {
  const key = `${url}|${variable}`;
  let p = gdalHandles.get(key);
  if (!p) {
    assertAllowed(url);
    configureVsicurl();
    countFileOpen();
    p = gdal.openAsync(`HDF5:"${vsi(url)}"://${variable}`).catch((e) => {
      gdalHandles.map.delete(key);
      if (isMissing(e)) return null;
      throw new Error(`reading ${variable} from ${url}: ${e.message}`);
    });
    gdalHandles.set(key, p);
  }
  return p;
}

function numericAttrs(md) {
  const out = {};
  for (const [k, v] of Object.entries(md ?? {})) {
    if (k.startsWith("_Netcdf4") || k === "DIMENSION_LIST" || k.endsWith("REFERENCE_LIST")) continue;
    const n = Number(v);
    out[k] = v !== "" && Number.isFinite(n) ? n : v;
  }
  return out;
}

/**
 * spec: { url: template, start, end, step, variables: [...], coords?: { lat, lon } |
 *         { feature: "feature_id" }, probe?: ISO time of a file known to exist }
 */
async function openHdf5Series(spec) {
  const dur = parseDuration(spec.step);
  const start = Date.parse(spec.start);
  const end = Date.parse(spec.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("hdf5-series needs start <= end (ISO dates)");
  const times = [];
  for (let k = 0, t = start; t <= end; t = addDuration(start, dur, ++k)) {
    times.push(t);
    if (times.length > 2_000_000) throw new Error("hdf5-series has too many timesteps");
  }
  if (!spec.variables?.length) throw new Error("hdf5-series needs params.variables (the arrays each file holds)");
  const probeUrl = fillTemplate(spec.url, spec.probe ? Date.parse(spec.probe) : times[0]);
  const coords = spec.coords ?? {};
  const meta = { ".zgroup": { zarr_format: 2 }, ".zattrs": {} };
  const fileShape = {};

  // Coordinate arrays (1-D datasets in the probe file).
  const coordNames = [coords.lat, coords.lon, coords.feature, ...(coords.featureCoords ?? [])].filter(Boolean);
  for (const c of coordNames) {
    const ds = await openVar(probeUrl, c);
    if (!ds) throw new Error(`probe file ${probeUrl} does not exist`);
    const b = ds.bands.get(1);
    const n = ds.rasterSize.x * ds.rasterSize.y;
    meta[`${c}/.zarray`] = { zarr_format: 2, shape: [n], chunks: [n], dtype: GDAL_TO_ZARR[b.dataType] ?? "<f8", compressor: null, filters: null, fill_value: null, order: "C" };
    meta[`${c}/.zattrs`] = { ...numericAttrs(b.getMetadata()), _ARRAY_DIMENSIONS: [coords.featureCoords?.includes(c) ? coords.feature : c] };
  }
  meta["time/.zarray"] = { zarr_format: 2, shape: [times.length], chunks: [times.length], dtype: "<f8", compressor: null, filters: null, fill_value: null, order: "C" };
  meta["time/.zattrs"] = { units: "milliseconds since 1970-01-01T00:00:00Z", calendar: "proleptic_gregorian", _ARRAY_DIMENSIONS: ["time"] };

  // Open every variable at once: GDAL's /vsicurl block cache shares the file's header
  // pages between the handles, and serial opens cost seconds each on a big file.
  const opened = await Promise.all(spec.variables.map((v) => openVar(probeUrl, v)));
  for (const [k, v] of spec.variables.entries()) {
    const ds = opened[k];
    if (!ds) throw new Error(`probe file ${probeUrl} does not exist`);
    const b = ds.bands.get(1);
    const { x: W, y: H } = ds.rasterSize;
    if (ds.bands.count() !== 1) throw new Error(`hdf5-series expects one timestep per file; ${v} has ${ds.bands.count()} bands`);
    const block = b.blockSize;
    const oneD = H === 1;
    const dims = oneD ? ["time", coords.feature ?? "feature"] : ["time", coords.lat ?? "y", coords.lon ?? "x"];
    fileShape[v] = { W, H, bx: block.x, by: block.y, oneD, dtype: GDAL_TO_ZARR[b.dataType] ?? "<f4" };
    meta[`${v}/.zarray`] = {
      zarr_format: 2,
      shape: oneD ? [times.length, W] : [times.length, H, W],
      chunks: oneD ? [1, block.x] : [1, block.y, block.x],
      dtype: fileShape[v].dtype,
      compressor: null, filters: null, fill_value: null, order: "C",
    };
    meta[`${v}/.zattrs`] = { ...numericAttrs(b.getMetadata()), _ARRAY_DIMENSIONS: dims };
  }

  const timeBytes = new Uint8Array(Float64Array.from(times).buffer);
  return {
    id: `hdf5|${spec.url}|${spec.start}|${spec.end}|${spec.step}`,
    kind: "hdf5-series",
    url: spec.url,
    meta,
    timesMs: times,
    fileFor: (i) => fillTemplate(spec.url, times[i]),
    store: {
      async get(key) {
        const k = clean(key);
        if (k in meta) return enc.encode(JSON.stringify(meta[k]));
        if (isMetaKey(k)) return undefined;
        const split = splitChunkKey(meta, k);
        if (!split) return undefined;
        const [name, idx] = split;
        if (name === "time") return timeBytes;
        if (coordNames.includes(name)) {
          const ds = await openVar(probeUrl, name);
          const { x, y } = ds.rasterSize;
          const arr = await ds.bands.get(1).pixels.readAsync(0, 0, x, y);
          return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        }
        const fs = fileShape[name];
        const ds = await openVar(fillTemplate(spec.url, times[idx[0]]), name);
        if (!ds) return undefined; // missing file → fill value
        const Typed = TYPED[fs.dtype];
        const b = ds.bands.get(1);
        let chunk;
        if (fs.oneD) {
          const x0 = idx[1] * fs.bx;
          const w = Math.min(fs.bx, fs.W - x0);
          const part = await b.pixels.readAsync(x0, 0, w, 1);
          chunk = new Typed(fs.bx);
          chunk.set(part.subarray(0, w));
        } else {
          const y0 = idx[1] * fs.by;
          const x0 = idx[2] * fs.bx;
          const w = Math.min(fs.bx, fs.W - x0);
          const h = Math.min(fs.by, fs.H - y0);
          const part = await b.pixels.readAsync(x0, y0, w, h);
          chunk = new Typed(fs.bx * fs.by);
          for (let r = 0; r < h; r++) chunk.set(part.subarray(r * w, r * w + w), r * fs.bx);
        }
        return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      },
    },
  };
}

// ── hdf5: one file ───────────────────────────────────────────────────────────────

/**
 * One HDF5/NetCDF4 file, its named variables read through GDAL's HDF5 driver over /vsicurl
 * as hdf5-series reads a file of its series, a chunk being a block of the file's own. Its
 * variables are 2-D fields, or 3-D with one record (WRF's Time), the record left off. A WRF
 * file's rows and columns are placed by its global attributes, as a geogrid's are: the
 * National Water Model's wrfinput_CONUS.nc, the model's own setup.
 *
 * spec: { url, format: "hdf5", variables: [...] }
 */
async function openHdf5File(spec) {
  const url = spec.url;
  if (!spec.variables?.length) throw new Error("an hdf5 store needs params.variables (the fields to read from the file)");
  assertAllowed(url);
  configureVsicurl();
  countFileOpen();
  const root = await gdal.openAsync(vsi(url), "r", ["HDF5"]).catch((e) => {
    throw new Error(`opening ${url}: ${e.message}`);
  });
  const attrs = numericAttrs(root.getMetadata());
  root.close();
  const grid = wrfGrid(attrs);
  const meta = { ".zgroup": { zarr_format: 2 }, ".zattrs": { ...attrs, ...(grid ? { proj4: grid.proj4 } : {}) } };
  const made = {};
  const shapes = {};
  const opened = await Promise.all(spec.variables.map((v) => openVar(url, v)));
  for (const [k, v] of spec.variables.entries()) {
    const ds = opened[k];
    // The file opened: a field that does not is not in it.
    if (!ds) throw new Error(`variable '${v}' is not in ${url}`);
    if (ds.bands.count() !== 1) throw new Error(`${v} in ${url} has ${ds.bands.count()} records; this store reads fields of one`);
    const b = ds.bands.get(1);
    const { x: W, y: H } = ds.rasterSize;
    const block = b.blockSize;
    shapes[v] = { W, H, bx: block.x, by: block.y, dtype: GDAL_TO_ZARR[b.dataType] ?? "<f4" };
    meta[`${v}/.zarray`] = { zarr_format: 2, shape: [H, W], chunks: [block.y, block.x], dtype: shapes[v].dtype, compressor: null, filters: null, fill_value: null, order: "C" };
    const md = numericAttrs(b.getMetadata());
    meta[`${v}/.zattrs`] = { ...(md.description && !md.long_name ? { long_name: md.description } : {}), ...md, _ARRAY_DIMENSIONS: ["south_north", "west_east"] };
    if (grid && !made.south_north) {
      for (const [dim, n, role] of [["south_north", H, "y"], ["west_east", W, "x"]]) {
        made[dim] = grid[role](n);
        meta[`${dim}/.zarray`] = { zarr_format: 2, shape: [n], chunks: [n], dtype: "<f8", compressor: null, filters: null, fill_value: null, order: "C" };
        meta[`${dim}/.zattrs`] = { standard_name: `projection_${role}_coordinate`, units: "m", _ARRAY_DIMENSIONS: [dim] };
      }
    }
  }
  return {
    id: `hdf5|${url}`,
    kind: "hdf5",
    url,
    meta,
    store: {
      async get(key) {
        const k = clean(key);
        if (k in meta) return enc.encode(JSON.stringify(meta[k]));
        if (isMetaKey(k)) return undefined;
        const split = splitChunkKey(meta, k);
        if (!split) return undefined;
        const [name, idx] = split;
        if (made[name]) return new Uint8Array(made[name].buffer);
        const fs = shapes[name];
        const ds = await openVar(url, name);
        const y0 = idx[0] * fs.by;
        const x0 = idx[1] * fs.bx;
        const w = Math.min(fs.bx, fs.W - x0);
        const h = Math.min(fs.by, fs.H - y0);
        const part = await ds.bands.get(1).pixels.readAsync(x0, y0, w, h);
        const chunk = new TYPED[fs.dtype](fs.bx * fs.by);
        for (let r = 0; r < h; r++) chunk.set(part.subarray(r * w, r * w + w), r * fs.bx);
        return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      },
    },
  };
}

// ── netcdf3 ──────────────────────────────────────────────────────────────────────

const NC3_DTYPE = { byte: "|i1", short: "<i2", int: "<i4", float: "<f4", double: "<f8" };
const NC3_CHUNK_BYTES = 1 << 20;
const WRF_SPHERE = 6370000;

/**
 * The grid of a WRF geogrid (a geo_em file) from its global attributes, which are all that
 * place it: the file has no coordinate for its rows and columns. A Lambert conformal grid
 * (MAP_PROJ 1) on WRF's sphere, centred on CEN_LAT/CEN_LON. Returns the proj4 definition and,
 * for a row or column dimension of `n` points, their y or x in metres: the cell centres for
 * the grid's own n, the cell edges for a staggered dimension's n + 1. Null when the attributes
 * describe no such grid.
 */
export function wrfGrid(attrs) {
  const num = (k) => (typeof attrs?.[k] === "number" && Number.isFinite(attrs[k]) ? attrs[k] : undefined);
  const [dx, dy, lat1, lat2, lon0, cenLat, cenLon] = ["DX", "DY", "TRUELAT1", "TRUELAT2", "STAND_LON", "CEN_LAT", "CEN_LON"].map(num);
  if (attrs?.MAP_PROJ !== 1 || [dx, dy, lat1, lat2, lon0, cenLat, cenLon].some((v) => v === undefined)) return null;
  const proj = `+proj=lcc +lat_1=${lat1} +lat_2=${lat2} +lat_0=${num("MOAD_CEN_LAT") ?? cenLat} +lon_0=${lon0} +x_0=0 +y_0=0 +a=${WRF_SPHERE} +b=${WRF_SPHERE} +units=m +no_defs`;
  const [xc, yc] = proj4("EPSG:4326", proj, [cenLon, cenLat]);
  const axis = (centre, step) => (n) => Float64Array.from({ length: n }, (_, i) => centre + (i - (n - 1) / 2) * step);
  return { proj4: proj, x: axis(xc, dx), y: axis(yc, dy) };
}

/** The rows-and-columns dimensions a geogrid has, and which run west to east. */
const WRF_DIMS = { south_north: "y", south_north_stag: "y", west_east: "x", west_east_stag: "x" };

/**
 * A file in NetCDF's 64-bit offset format (netcdf3.mjs), read by HTTP ranges and presented
 * as a Zarr v2 store. The format has no chunks, so they are made here: whole rows, as many
 * as come to about 1 MB, which is one range request each.
 *
 *   - Text variables are left out: nothing here reads them as data.
 *   - A record dimension with no coordinate of its own, as WRF writes: its records are dated
 *     from the text in `Times` ("2024-06-01_00:00:00") when that holds dates. When it does
 *     not and there is one record, the dimension is left off the variables: a geogrid's
 *     Time is such a one ("0000-00-00_00:00:00"), and its fields are static.
 *   - A WRF geogrid's rows and columns get the coordinates its attributes imply (wrfGrid),
 *     and the store its projection, so its variables are found by place like any other.
 */
async function openNetcdf3Store(spec) {
  const url = spec.url;
  const ttlMs = spec.ttlHours ? spec.ttlHours * 3600_000 : undefined;
  const file = await openNetcdf3(url, { ttlMs });
  const named = new Set(file.variables.map((v) => v.name));
  const grid = wrfGrid(file.attributes);
  const meta = { ".zgroup": { zarr_format: 2 }, ".zattrs": { ...file.attributes, ...(grid ? { proj4: grid.proj4 } : {}) } };
  const made = {};
  const sources = {};
  const coordinateFor = (dim, values, attrs) => {
    made[dim] = values;
    meta[`${dim}/.zarray`] = { zarr_format: 2, shape: [values.length], chunks: [values.length], dtype: "<f8", compressor: null, filters: null, fill_value: null, order: "C" };
    meta[`${dim}/.zattrs`] = { ...attrs, _ARRAY_DIMENSIONS: [dim] };
  };

  let still;
  const rec = file.dimensions.find((d) => d.record);
  if (rec && rec.size > 0 && !named.has(rec.name)) {
    const stamps = file.variables.find((v) => v.name === "Times" && v.type === "char" && v.record && v.shape.length === 2);
    const text = stamps ? new TextDecoder().decode((await readVariable(file, "Times")).data) : "";
    const width = stamps?.shape[1] ?? 0;
    const times = Array.from({ length: stamps ? rec.size : 0 }, (_, r) => Date.parse(`${text.slice(r * width, (r + 1) * width).replace(/\0/g, "").trim().replace("_", "T")}Z`));
    if (times.length && times.every(Number.isFinite)) {
      coordinateFor(rec.name, Float64Array.from(times), { standard_name: "time", units: "milliseconds since 1970-01-01T00:00:00Z", calendar: "proleptic_gregorian" });
    } else if (rec.size === 1) still = rec.name;
    else throw new Error(`${url} has ${rec.size} records on '${rec.name}' and nothing that dates them (no '${rec.name}' variable, and no dates in Times)`);
  }

  for (const v of file.variables) {
    if (v.type === "char") continue;
    const squeezed = still !== undefined && v.dimensions[0] === still;
    const dims = v.dimensions.slice(squeezed ? 1 : 0);
    const shape = v.shape.slice(squeezed ? 1 : 0);
    if (!shape.length || shape.includes(0)) continue;
    const rank = shape.length;
    const rowBytes = shape[rank - 1] * Number(NC3_DTYPE[v.type].slice(2));
    const chunks = shape.map((n, d) => (d === rank - 1 ? n : 1));
    if (rank > 1) chunks[rank - 2] = Math.max(1, Math.min(shape[rank - 2], Math.floor(NC3_CHUNK_BYTES / rowBytes)));
    meta[`${v.name}/.zarray`] = { zarr_format: 2, shape, chunks, dtype: NC3_DTYPE[v.type], compressor: null, filters: null, fill_value: null, order: "C" };
    // A geogrid's fields say what they are in `description`; the ops look for long_name.
    meta[`${v.name}/.zattrs`] = { ...(v.attributes.description && !v.attributes.long_name ? { long_name: v.attributes.description } : {}), ...v.attributes, _ARRAY_DIMENSIONS: dims };
    sources[v.name] = { squeezed };
  }

  if (grid) {
    for (const d of file.dimensions) {
      const role = WRF_DIMS[d.name];
      if (role && !named.has(d.name)) coordinateFor(d.name, grid[role](d.size), { standard_name: `projection_${role}_coordinate`, units: "m" });
    }
  }

  return {
    id: `netcdf3|${url}`,
    kind: "netcdf3",
    url,
    meta,
    store: {
      async get(key) {
        const k = clean(key);
        if (k in meta) return enc.encode(JSON.stringify(meta[k]));
        if (isMetaKey(k)) return undefined;
        const split = splitChunkKey(meta, k);
        if (!split) return undefined;
        const [name, idx] = split;
        if (made[name]) return new Uint8Array(made[name].buffer);
        const za = meta[`${name}/.zarray`];
        const rows = za.shape.map((n, d) => [idx[d] * za.chunks[d], Math.min(n, (idx[d] + 1) * za.chunks[d])]);
        const { data } = await readVariable(file, name, [...(sources[name].squeezed ? [0] : []), ...rows]);
        // The last chunk down the rows is short in the file and whole in a Zarr store.
        const full = za.chunks.reduce((a, b) => a * b, 1);
        const chunk = data.length === full ? data : new data.constructor(full);
        if (chunk !== data) chunk.set(data);
        return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      },
    },
  };
}

// ── sources & datasets ───────────────────────────────────────────────────────────

/**
 * A chunk that was never written reads as the array's fill_value. Stores written by
 * xarray often leave fill_value null and put the real one in _FillValue, which would
 * make an absent chunk (open ocean in AORC) read as zeros; use _FillValue (or NaN for
 * floats) instead, so absent chunks decode as missing.
 */
function normalizeFill(meta) {
  for (const [k, za] of Object.entries(meta)) {
    if (!k.endsWith("/.zarray") || !za || za.fill_value !== null) continue;
    const a = meta[k.replace(/.zarray$/, ".zattrs")] ?? {};
    const f = [a._FillValue, a.missing_value].find((x) => typeof x === "number" && Number.isFinite(x));
    if (f !== undefined) za.fill_value = f;
    else if (/^[<>|]f/.test(za.dtype)) za.fill_value = "NaN";
  }
  return meta;
}

const sources = new Lru(64);

/** Open (or reuse) one store. */
export async function openSource(spec) {
  if (!spec?.url) throw new Error("a store needs a url");
  const format = spec.format ?? "zarr";
  const key = JSON.stringify({ ...spec, format });
  let hit = sources.get(key);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.p;
  const open = format === "zarr" ? openZarr : format === "kerchunk" ? openKerchunk : format === "hdf5-series" ? openHdf5Series : format === "hdf5" ? openHdf5File : format === "netcdf3" ? openNetcdf3Store : null;
  if (!open) throw new Error(`unknown store format '${format}' (zarr|kerchunk|hdf5-series|hdf5|netcdf3)`);
  const p = open(spec).then((src) => (normalizeFill(src.meta), src));
  sources.set(key, { p, at: Date.now() });
  try {
    return await p;
  } catch (e) {
    sources.map.delete(key);
    throw e;
  }
}

/** A dataset = one or more stores holding consecutive stretches of the same variables
 *  (AORC's one store per year), concatenated along time. */
export async function openDataset(params) {
  const specs = Array.isArray(params.stores) && params.stores.length
    ? params.stores
    : [{
        url: params.url, format: params.format, ...(params.series ?? {}), ttlHours: params.ttlHours,
        // One HDF5 file opens the fields the op reads.
        ...(params.format === "hdf5" ? { variables: [params.variables ?? params.variable ?? []].flat() } : {}),
      }];
  if (specs.length > 100) throw new Error("at most 100 stores per call");
  return Promise.all(specs.map((s) => openSource(s)));
}

const arrays = new Lru(256);

/** Throw a readable error unless the store holds array `name`. */
export function assertVariable(src, name) {
  if (!src.meta[`${name}/.zarray`]) {
    const names = dataVariables(src).map((v) => v.name);
    throw new Error(`variable '${name}' is not in this store; it has: ${names.join(", ") || "(none)"}`);
  }
}

/** The zarrita array `name` of a source. */
export async function openArray(src, name) {
  assertVariable(src, name);
  const key = `${src.id}|${name}`;
  let p = arrays.get(key);
  if (!p) {
    p = zarr.open.v2(zarr.root(src.store).resolve(name), { kind: "array" });
    arrays.set(key, p);
  }
  return p;
}

export const attrsOf = (src, name) => src.meta[`${name}/.zattrs`] ?? {};
export const zarrayOf = (src, name) => src.meta[`${name}/.zarray`];
export const dimsOf = (src, name) => attrsOf(src, name)._ARRAY_DIMENSIONS ?? zarrayOf(src, name)?.shape.map((_, i) => `dim_${i}`) ?? [];

/** Arrays that are data (not coordinates of a single dimension named like them). */
export function dataVariables(src) {
  const out = [];
  for (const k of Object.keys(src.meta)) {
    if (!k.endsWith("/.zarray")) continue;
    const name = k.slice(0, -"/.zarray".length);
    const dims = dimsOf(src, name);
    const za = src.meta[k];
    if (dims.length <= 1 && (dims[0] === name || za.shape.length <= 1)) continue;
    if (za.shape.length === 0) continue;
    out.push({ name, dims, shape: za.shape });
  }
  return out;
}

// ── value decoding ───────────────────────────────────────────────────────────────

/** Raw chunk values → Float64Array with fill/missing → NaN, then CF scale/offset. */
export function decodeValues(data, src, name) {
  const a = attrsOf(src, name);
  const za = zarrayOf(src, name);
  const fills = new Set();
  for (const f of [za?.fill_value, a._FillValue, ...(Array.isArray(a.missing_value) ? a.missing_value : [a.missing_value])]) {
    const n = typeof f === "string" ? Number(f) : f;
    if (typeof n === "number" && Number.isFinite(n)) fills.add(n);
  }
  const scale = typeof a.scale_factor === "number" ? a.scale_factor : 1;
  const offset = typeof a.add_offset === "number" ? a.add_offset : 0;
  // A float32 array holds its fill value rounded to float32.
  if (data instanceof Float32Array) for (const f of [...fills]) fills.add(Math.fround(f));
  const out = new Float64Array(data.length);
  const big = typeof data[0] === "bigint";
  for (let i = 0; i < data.length; i++) {
    const v = big ? Number(data[i]) : data[i];
    out[i] = Number.isNaN(v) || fills.has(v) ? NaN : v * scale + offset;
  }
  return out;
}

/** Round away float noise from scale factors (0.1 * 3 = 0.30000000000000004). */
export const tidy = (v) => (Number.isFinite(v) ? Number(v.toPrecision(7)) : null);

// ── coordinates ──────────────────────────────────────────────────────────────────

const coordCache = new Lru(48);

/** A whole 1-D coordinate array as Float64 (cached in-process). */
export async function coordinate(src, name) {
  const key = `${src.id}|${name}`;
  let p = coordCache.get(key);
  if (!p) {
    p = (async () => {
      if (name === "time" && src.timesMs) return Float64Array.from(src.timesMs);
      const arr = await openArray(src, name);
      const { data } = await zarr.get(arr);
      const out = new Float64Array(data.length);
      const big = typeof data[0] === "bigint";
      for (let i = 0; i < data.length; i++) out[i] = big ? Number(data[i]) : data[i];
      return out;
    })();
    coordCache.set(key, p);
    p.catch(() => coordCache.map.delete(key));
  }
  return p;
}

/** One element of a 1-D coordinate, reading only the chunk that holds it. */
const coordChunks = new Lru(512);
export async function coordinateAt(src, name, i) {
  const za = zarrayOf(src, name);
  const cs = za.chunks[0];
  if (za.shape[0] <= cs) return (await coordinate(src, name))[i];
  const c = Math.floor(i / cs);
  const key = `${src.id}|${name}|${c}`;
  let p = coordChunks.get(key);
  if (!p) {
    p = (async () => {
      const arr = await openArray(src, name);
      const { data } = await zarr.get(arr, [zarr.slice(c * cs, Math.min(za.shape[0], (c + 1) * cs))]);
      return Float64Array.from(data, (v) => Number(v));
    })();
    coordChunks.set(key, p);
    p.catch(() => coordChunks.map.delete(key));
  }
  return (await p)[i - c * cs];
}

// ── time ─────────────────────────────────────────────────────────────────────────

const UNIT_MS = { second: 1e3, seconds: 1e3, s: 1e3, minute: 6e4, minutes: 6e4, min: 6e4, hour: 3.6e6, hours: 3.6e6, h: 3.6e6, day: 8.64e7, days: 8.64e7, d: 8.64e7, milliseconds: 1, millisecond: 1, ms: 1 };

/** CF "hours since 1979-02-01T01:00:00" → { scale, epoch } so t_ms = epoch + v * scale. */
export function parseTimeUnits(units) {
  const m = /^\s*(\w+)\s+since\s+(.+?)\s*$/i.exec(String(units ?? ""));
  if (!m || !UNIT_MS[m[1].toLowerCase()]) throw new Error(`time units '${units}' are not CF '<unit> since <date>'`);
  let ref = m[2].trim().replace(/ UTC$/i, "Z").replace(/^(\d{4}-\d{1,2}-\d{1,2})[ T](\d)/, "$1T$2");
  const [date, time = ""] = ref.split("T");
  const [y, mo, d] = date.split("-");
  ref = `${y.padStart(4, "0")}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}${time ? `T${time}` : "T00:00:00"}`;
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(ref)) ref += "Z";
  const epoch = Date.parse(ref);
  if (!Number.isFinite(epoch)) throw new Error(`time units '${units}' have an unreadable reference date`);
  return { scale: UNIT_MS[m[1].toLowerCase()], epoch };
}

/** The time axis of a source: n, at(i) → epoch ms (reads only the chunk holding i). */
export function timeAxis(src, dim = "time") {
  const za = zarrayOf(src, dim);
  if (!za) throw new Error(`the store has no '${dim}' coordinate`);
  const n = za.shape[0];
  if (src.timesMs) return { n, at: async (i) => src.timesMs[i] };
  const { scale, epoch } = parseTimeUnits(attrsOf(src, dim).units);
  return { n, at: async (i) => epoch + (await coordinateAt(src, dim, i)) * scale };
}

/** First index with t >= ms ("ge"), last with t <= ms ("le"), or nearest. -1 / n when none. */
export async function timeIndex(axis, ms, mode) {
  const { n, at } = axis;
  if (n === 0) return mode === "ge" ? 0 : -1;
  const t0 = await at(0);
  const tn = await at(n - 1);
  if (mode === "ge" && ms <= t0) return 0;
  if (mode === "ge" && ms > tn) return n;
  if (mode === "le" && ms < t0) return -1;
  if (mode === "le" && ms >= tn) return n - 1;
  // Regular axes (nearly all): guess from the first step, verify with neighbours.
  let lo = 0;
  let hi = n - 1;
  if (n > 1) {
    const step = (await at(1)) - t0;
    if (step > 0) {
      const g = Math.max(0, Math.min(n - 1, Math.round((ms - t0) / step)));
      const tg = await at(g);
      if (tg === ms) return g;
      if (tg < ms) {
        lo = g;
        if (g + 1 < n && (await at(g + 1)) > ms) hi = g + 1;
      } else {
        hi = g;
        if (g > 0 && (await at(g - 1)) < ms) lo = g - 1;
      }
    }
  }
  // Binary search for the last index with t <= ms in [lo, hi].
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((await at(mid)) <= ms) lo = mid;
    else hi = mid;
  }
  const tlo = await at(lo);
  const thi = await at(hi);
  let le = thi <= ms ? hi : tlo <= ms ? lo : lo - 1;
  if (mode === "le") return le;
  if (mode === "ge") return le >= 0 && (await at(le)) === ms ? le : le + 1;
  // nearest
  if (le < 0) return 0;
  if (le >= n - 1) return n - 1;
  return ms - (await at(le)) <= (await at(le + 1)) - ms ? le : le + 1;
}

export const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");

// ── axes ─────────────────────────────────────────────────────────────────────────

/**
 * What each dimension of `name` is: time, lat, lon (geographic 1-D coordinates), y, x
 * (projected), feature (a 1-D station/reach index with latitude/longitude arrays of its
 * own), or other (must be selected by index).
 */
export function axesOf(src, name) {
  const dims = dimsOf(src, name);
  const shape = zarrayOf(src, name).shape;
  const chunks = zarrayOf(src, name).chunks;
  const out = dims.map((d, i) => ({ name: d, index: i, size: shape[i], chunk: chunks[i], role: "other" }));
  for (const ax of out) {
    const a = src.meta[`${ax.name}/.zattrs`];
    const units = String(a?.units ?? "").toLowerCase();
    const std = String(a?.standard_name ?? "").toLowerCase();
    const nm = ax.name.toLowerCase();
    if (/since/.test(units) || nm === "time" || std === "time") ax.role = "time";
    else if (/degrees?_?n/.test(units) || std === "latitude" || nm === "lat" || nm === "latitude") ax.role = "lat";
    else if (/degrees?_?e/.test(units) || std === "longitude" || nm === "lon" || nm === "longitude") ax.role = "lon";
    else if (std === "projection_y_coordinate" || (nm === "y" && a)) ax.role = "y";
    else if (std === "projection_x_coordinate" || (nm === "x" && a)) ax.role = "x";
  }
  // A dimension shared by 1-D latitude/longitude arrays is a feature (reach/station) axis.
  for (const ax of out) {
    if (ax.role !== "other") continue;
    const oneD = Object.keys(src.meta)
      .filter((k) => k.endsWith("/.zattrs"))
      .map((k) => [k.slice(0, -"/.zattrs".length), src.meta[k]])
      .filter(([n, a]) => src.meta[`${n}/.zarray`] && JSON.stringify(a._ARRAY_DIMENSIONS) === JSON.stringify([ax.name]));
    const lat = oneD.find(([, a]) => /degrees?_?n/i.test(String(a.units ?? "")))?.[0];
    const lon = oneD.find(([, a]) => /degrees?_?e/i.test(String(a.units ?? "")))?.[0];
    const id = src.meta[`${ax.name}/.zarray`] ? ax.name : undefined;
    if (lat || lon || id) Object.assign(ax, { role: "feature", latVar: lat, lonVar: lon, idVar: id });
  }
  const by = (r) => out.find((a) => a.role === r);
  return { dims: out, time: by("time"), lat: by("lat"), lon: by("lon"), y: by("y"), x: by("x"), feature: by("feature"), other: out.filter((a) => a.role === "other") };
}

// ── projections ──────────────────────────────────────────────────────────────────

/** proj4 definition for a projected variable: CF grid_mapping attrs, else the store's
 *  global proj4 attr, else the grid mapping's WKT. */
export function projectionOf(src, name) {
  const gm = attrsOf(src, name).grid_mapping;
  const g = gm ? src.meta[`${gm}/.zattrs`] : null;
  if (g?.grid_mapping_name === "lambert_conformal_conic") {
    const sp = Array.isArray(g.standard_parallel) ? g.standard_parallel : [g.standard_parallel, g.standard_parallel];
    const R = g.earth_radius ?? g.semi_major_axis;
    const ellps = R && !g.inverse_flattening ? `+a=${R} +b=${R}` : `+a=${g.semi_major_axis ?? 6378137} +rf=${g.inverse_flattening ?? 298.257223563}`;
    return `+proj=lcc +lat_1=${sp[0]} +lat_2=${sp[1] ?? sp[0]} +lat_0=${g.latitude_of_projection_origin} +lon_0=${g.longitude_of_central_meridian} +x_0=${g.false_easting ?? 0} +y_0=${g.false_northing ?? 0} ${ellps} +units=m +no_defs`;
  }
  const global = src.meta[".zattrs"]?.proj4;
  if (global) return String(global).replace(/\+nadgrids=\S+/g, "").replace(/\+wktext/g, "").replace(/\s+/g, " ").trim();
  const wkt = g?.spatial_ref ?? g?.crs_wkt ?? g?.esri_pe_string;
  if (wkt) return wkt.replace(/;.*$/, "");
  throw new Error(`variable '${name}' has projected x/y coordinates but no readable grid mapping`);
}

export { httpHead };
