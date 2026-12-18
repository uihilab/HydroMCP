// Small remote stores for the remote-op tests, written to a temp dir and served by a
// local HTTP server that honours Range (as S3 does), so the ops run their real network
// path — zarrita over HTTP, kerchunk byte ranges, GDAL /vsicurl — without the internet.
//
//   grid.zarr   consolidated Zarr v2: tmp[time=10, lat=5, lon=6] int16 zstd, chunks
//               [4,2,4], scale 0.1, _FillValue -32767; one chunk deliberately absent.
//               raw value = t*100 + y*10 + x, so tmp = raw * 0.1. pr[same] = t + x (mm).
//   reach.zarr  consolidated Zarr v2 feature store: streamflow[time=12, feature_id=7]
//               int32 zstd, chunks [5,3], scale 0.01; feature_id/latitude/longitude.
//               raw value = f*1000 + t.
//   refs.json   kerchunk JSON refs: Tair[3, 4, 4] f4, chunks [1,2,4], each chunk
//               shuffled + zlib'd inside one binary file; lat/lon inline (base64).
//               value = 200 + t*10 + y + x/10.
//   wrf.nc      a NetCDF4 file with no coordinates, placed by WRF global attributes:
//               TMN[4, 5], value = 100 + 10 * row + column, rows south to north.
//   monthly/    two NetCDF4 files (2020-01, 2020-02; 2020-03 missing), Tair[1,4,5],
//               value = month*100 + y*10 + x, lat ascending.

import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { gdal } from "../src/ops/rasterio.mjs";

const zstd = (buf) => zlib.zstdCompressSync(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
const json = (o) => JSON.stringify(o);

async function put(dir, key, bytes) {
  const path = join(dir, ...key.split("/"));
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes);
}

const arrayMeta = (shape, chunks, dtype, compressor = { id: "zstd", level: 1 }, filters = null) => ({
  zarr_format: 2, shape, chunks, dtype, compressor, filters, fill_value: null, order: "C", dimension_separator: ".",
});

/** Write a consolidated v2 store: `arrays` = { name: { meta, attrs, chunks: {key: bytes} } }. */
async function writeZarr(dir, arrays, rootAttrs = {}) {
  const metadata = { ".zgroup": { zarr_format: 2 }, ".zattrs": rootAttrs };
  for (const [name, a] of Object.entries(arrays)) {
    metadata[`${name}/.zarray`] = a.meta;
    metadata[`${name}/.zattrs`] = a.attrs;
    for (const [k, bytes] of Object.entries(a.chunks)) await put(dir, `${name}/${k}`, bytes);
  }
  // Python-style NaN, as xarray writes it: the reader must cope.
  await put(dir, ".zmetadata", json({ metadata, zarr_format_consolidated: 1 }).replace('"__NaN__"', "NaN"));
}

/** Split an n-d C-order array into chunks, calling encode(chunkTypedArray) per chunk. */
function chunked(shape, chunks, Typed, value, encode, skip = () => false) {
  const grid = shape.map((s, i) => Math.ceil(s / chunks[i]));
  const out = {};
  const walk = (d, idx) => {
    if (d === grid.length) {
      if (skip(idx)) return;
      const n = chunks.reduce((a, b) => a * b, 1);
      const buf = new Typed(n);
      const strides = chunks.map((_, i) => chunks.slice(i + 1).reduce((a, b) => a * b, 1));
      for (let k = 0; k < n; k++) {
        const pos = chunks.map((c, i) => idx[i] * c + (Math.floor(k / strides[i]) % c));
        buf[k] = pos.every((p, i) => p < shape[i]) ? value(pos) : 0;
      }
      out[idx.join(".")] = encode(buf);
      return;
    }
    for (let c = 0; c < grid[d]; c++) walk(d + 1, [...idx, c]);
  };
  walk(0, []);
  return out;
}

const shuffle = (bytes, size) => {
  const n = bytes.length / size;
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < n; i++) for (let b = 0; b < size; b++) out[b * n + i] = bytes[i * size + b];
  return out;
};

export const GRID = { t0: Date.UTC(2020, 0, 1), lat: [40, 40.1, 40.2, 40.3, 40.4], lon: [-75, -74.9, -74.8, -74.7, -74.6, -74.5], nt: 10 };
export const REACH = { ids: [101, 205, 307, 409, 511, 613, 715], lat: [30, 30.5, 31, 31.5, 32, 32.5, 33], lon: [-90, -90, -90, -90, -90, -90, -90], nt: 12 };
export const REFS = { lat: [10, 11, 12, 13], lon: [20, 21, 22, 23], nt: 3 };
/** A WRF grid of 5 x 4 cells of 1 km on a Lambert conformal projection centred at 40 N, 97 W:
 *  value = 100 + 10 * row from the south + column from the west. */
export const WRF = {
  w: 5, h: 4, value: (y, x) => 100 + 10 * y + x,
  attrs: { MAP_PROJ: 1, DX: 1000, DY: 1000, TRUELAT1: 30, TRUELAT2: 60, STAND_LON: -97, CEN_LAT: 40, CEN_LON: -97, MOAD_CEN_LAT: 40 },
};
export const MONTHLY = { lat: [35, 35.5, 36, 36.5], lon: [-100, -99.5, -99, -98.5, -98] };

export async function buildFixtures() {
  const dir = await mkdtemp(join(tmpdir(), "remote-stores-"));
  const i64 = (vals) => zstd(BigInt64Array.from(vals.map(BigInt)));
  const f64 = (vals) => zstd(Float64Array.from(vals));

  // grid.zarr
  await writeZarr(join(dir, "grid.zarr"), {
    time: { meta: arrayMeta([GRID.nt], [4], "<i8"), attrs: { _ARRAY_DIMENSIONS: ["time"], units: "hours since 2020-01-01", calendar: "proleptic_gregorian" },
      chunks: { 0: i64([0, 1, 2, 3]), 1: i64([4, 5, 6, 7]), 2: i64([8, 9, 0, 0]) } },
    lat: { meta: arrayMeta([5], [2], "<f8"), attrs: { _ARRAY_DIMENSIONS: ["lat"], units: "degrees_north" },
      chunks: { 0: f64(GRID.lat.slice(0, 2)), 1: f64(GRID.lat.slice(2, 4)), 2: f64([GRID.lat[4], 0]) } },
    lon: { meta: arrayMeta([6], [4], "<f8"), attrs: { _ARRAY_DIMENSIONS: ["lon"], units: "degrees_east" },
      chunks: { 0: f64(GRID.lon.slice(0, 4)), 1: f64([...GRID.lon.slice(4), 0, 0]) } },
    tmp: { meta: arrayMeta([GRID.nt, 5, 6], [4, 2, 4], "<i2"),
      attrs: { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], units: "K", long_name: "Temperature", scale_factor: 0.1, _FillValue: -32767 },
      // chunk (2,2,1) — the last time block at the top-right corner — is never written.
      chunks: chunked([GRID.nt, 5, 6], [4, 2, 4], Int16Array, ([t, y, x]) => t * 100 + y * 10 + x, zstd, (i) => i.join(".") === "2.2.1") },
    pr: { meta: arrayMeta([GRID.nt, 5, 6], [4, 2, 4], "<i2"),
      attrs: { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], units: "mm" },
      chunks: chunked([GRID.nt, 5, 6], [4, 2, 4], Int16Array, ([t, , x]) => t + x, zstd) },
  }, { title: "fixture grid", history: "x".repeat(400) });

  // reach.zarr
  await writeZarr(join(dir, "reach.zarr"), {
    time: { meta: arrayMeta([REACH.nt], [5], "<i8"), attrs: { _ARRAY_DIMENSIONS: ["time"], units: "hours since 2020-06-01T00:00:00" },
      chunks: { 0: i64([0, 1, 2, 3, 4]), 1: i64([5, 6, 7, 8, 9]), 2: i64([10, 11, 0, 0, 0]) } },
    feature_id: { meta: arrayMeta([7], [7], "<i8"), attrs: { _ARRAY_DIMENSIONS: ["feature_id"] }, chunks: { 0: i64(REACH.ids) } },
    latitude: { meta: { ...arrayMeta([7], [7], "<f4"), fill_value: "__NaN__" }, attrs: { _ARRAY_DIMENSIONS: ["feature_id"], units: "degrees_north" }, chunks: { 0: zstd(Float32Array.from(REACH.lat)) } },
    longitude: { meta: arrayMeta([7], [7], "<f4"), attrs: { _ARRAY_DIMENSIONS: ["feature_id"], units: "degrees_east" }, chunks: { 0: zstd(Float32Array.from(REACH.lon)) } },
    streamflow: { meta: { ...arrayMeta([REACH.nt, 7], [5, 3], "<i4"), fill_value: -999900 },
      attrs: { _ARRAY_DIMENSIONS: ["time", "feature_id"], units: "m3 s-1", scale_factor: 0.01, add_offset: 0, missing_value: -999900 },
      chunks: chunked([REACH.nt, 7], [5, 3], Int32Array, ([t, f]) => f * 1000 + t, zstd) },
  });

  // refs.json + refs.bin (kerchunk JSON, HDF5-style shuffle + zlib chunks)
  const parts = [];
  let offset = 0;
  const refs = {
    ".zgroup": json({ zarr_format: 2 }),
    ".zattrs": json({ title: "fixture refs" }),
    "Tair/.zarray": json(arrayMeta([REFS.nt, 4, 4], [1, 2, 4], "<f4", null, [{ id: "shuffle", elementsize: 4 }, { id: "zlib", level: 4 }])),
    "Tair/.zattrs": json({ _ARRAY_DIMENSIONS: ["time", "lat", "lon"], units: "K", _FillValue: -9999 }),
    "lat/.zarray": json(arrayMeta([4], [4], "<f4", null)),
    "lat/.zattrs": json({ _ARRAY_DIMENSIONS: ["lat"], units: "degrees_north" }),
    "lat/0": `base64:${Buffer.from(Float32Array.from(REFS.lat).buffer).toString("base64")}`,
    "lon/.zarray": json(arrayMeta([4], [4], "<f4", null)),
    "lon/.zattrs": json({ _ARRAY_DIMENSIONS: ["lon"], units: "degrees_east" }),
    "lon/0": `base64:${Buffer.from(Float32Array.from(REFS.lon).buffer).toString("base64")}`,
    "time/.zarray": json(arrayMeta([REFS.nt], [REFS.nt], "<f8", null)),
    "time/.zattrs": json({ _ARRAY_DIMENSIONS: ["time"], units: "days since 2001-01-01" }),
    "time/0": `base64:${Buffer.from(Float64Array.from([0, 1, 2]).buffer).toString("base64")}`,
  };
  const tair = chunked([REFS.nt, 4, 4], [1, 2, 4], Float32Array, ([t, y, x]) => 200 + t * 10 + y + x / 10,
    (buf) => zlib.deflateSync(shuffle(new Uint8Array(buf.buffer), 4)));
  for (const [k, bytes] of Object.entries(tair)) {
    refs[`Tair/${k}`] = ["{{u}}", offset, bytes.length];
    parts.push(bytes);
    offset += bytes.length;
  }
  await put(dir, "refs.bin", Buffer.concat(parts));
  await put(dir, "refs.json", json({ version: 1, templates: { u: "refs.bin" }, refs }));

  // monthly NetCDF4 files, written by GDAL's netCDF driver (HDF5 underneath).
  await mkdir(join(dir, "monthly"), { recursive: true });
  for (const month of [1, 2]) {
    const w = MONTHLY.lon.length;
    const h = MONTHLY.lat.length;
    const mem = gdal.open("mem", "w", "MEM", w, h, 1, gdal.GDT_Float32);
    // North-up rows: row 0 is the northernmost latitude.
    mem.geoTransform = [MONTHLY.lon[0] - 0.25, 0.5, 0, MONTHLY.lat.at(-1) + 0.25, 0, -0.5];
    mem.srs = gdal.SpatialReference.fromEPSG(4326);
    const data = new Float32Array(w * h);
    for (let r = 0; r < h; r++) for (let x = 0; x < w; x++) data[r * w + x] = month * 100 + (h - 1 - r) * 10 + x;
    const b = mem.bands.get(1);
    b.pixels.write(0, 0, w, h, data);
    b.setMetadata({ NETCDF_VARNAME: "Tair", NETCDF_DIM_time: "0", units: "K", long_name: "Air temperature" });
    mem.setMetadata({ NETCDF_DIM_EXTRA: "{time}", NETCDF_DIM_time_DEF: "{1,6}", NETCDF_DIM_time_VALUES: "{0}", "time#units": `days since 2020-0${month}-01` });
    gdal.drivers.get("netCDF").createCopy(join(dir, "monthly", `T_2020${String(month).padStart(2, "0")}.nc`), mem, ["FORMAT=NC4"]).close();
    mem.close();
  }

  // wrf.nc: a NetCDF4 file placed only by WRF's global attributes, as the NWM's setup file is.
  {
    const { w, h } = WRF;
    const mem = gdal.open("mem", "w", "MEM", w, h, 1, gdal.GDT_Float32);
    const data = new Float32Array(w * h);
    // The netCDF driver writes the last row of the dataset first in the file: data row r is
    // file row h - 1 - r, and the file's rows run south to north.
    for (let r = 0; r < h; r++) for (let x = 0; x < w; x++) data[r * w + x] = WRF.value(h - 1 - r, x);
    const b = mem.bands.get(1);
    b.pixels.write(0, 0, w, h, data);
    b.setMetadata({ NETCDF_VARNAME: "TMN", units: "K", description: "soil temperature lower boundary" });
    mem.setMetadata(Object.fromEntries(Object.entries(WRF.attrs).map(([k, v]) => [`NC_GLOBAL#${k}`, String(v)])));
    gdal.drivers.get("netCDF").createCopy(join(dir, "wrf.nc"), mem, ["FORMAT=NC4"]).close();
    mem.close();
  }
  return dir;
}

/** Serve `dir` over HTTP with Range support; resolves { url, close, hits }. */
export async function serve(dir) {
  const hits = [];
  const server = createServer(async (req, res) => {
    const path = join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    hits.push(`${req.method} ${req.url}`);
    let st;
    try {
      st = await stat(path);
      if (!st.isFile()) throw new Error("dir");
    } catch {
      res.writeHead(404).end();
      return;
    }
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": st.size, "accept-ranges": "bytes", "last-modified": st.mtime.toUTCString() }).end();
      return;
    }
    const all = await readFile(path);
    if (range) {
      const a = Number(range[1]);
      const b = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      res.writeHead(206, { "content-length": b - a + 1, "content-range": `bytes ${a}-${b}/${st.size}`, "accept-ranges": "bytes" }).end(all.subarray(a, b + 1));
      return;
    }
    res.writeHead(200, { "content-length": st.size, "accept-ranges": "bytes" }).end(all);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, hits, close: () => new Promise((r) => server.close(r)), dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
