// Point samples and bbox windows of a cached gridded file through the container's GDAL
// warp (raster.decode: raster.reproject without its GeoTIFF-only check, which refuses a
// GRIB2 to callers), for files SciWrid can't decode: MRMS GRIB2 is PNG-packed
// (data template 5.41) in NSSL's local discipline 209, which SciWrid's extractPoint/
// extractGrid fail on ("No data extracted"), and PRISM ships GeoTIFFs, which the SciWrid
// ops don't take at all. GDAL reads both and knows MRMS's local tables (element name,
// units, reference time come back in the GeoTIFF's GDAL metadata).
//   point  → a 1×1 nearest-neighbour warp centred on (lon, lat): one cell's value.
//   window → a warp onto the source's own grid snapped outward to the bbox, so every
//            output cell is exactly one source cell (no resampling).

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { callContainer, containerUrl } from "../../geo/remote.ts";
import { sharedBlobRoot } from "../../context.ts";

/** A regular lat/lon grid: west/north edge of the first cell and the cell size (degrees). */
export interface GridSpec {
  west: number;
  north: number;
  cell: number;
  /** Extent, [W, S, E, N] (cell edges). */
  extent: [number, number, number, number];
  crs: string;
}

/** Most cells a returned window may have (the container caps grids too). */
export const MAX_WINDOW_CELLS = 4_000_000;

async function warp(ref: string, params: Record<string, unknown>): Promise<Buffer> {
  let resp;
  try {
    resp = await callContainer("raster.decode", params, { data: ref });
  } catch (e) {
    const why = (e as Error).name === "AbortError" ? "timed out" : (e as Error).message;
    throw new Error(`gridded data needs the transform container, which is unavailable at ${containerUrl()} (${why}).`);
  }
  if (resp.error) throw new Error(`decoding the file: ${resp.error.message}`);
  if (!resp.outputRef) throw new Error("decoding the file gave no output");
  const out = join(sharedBlobRoot(), resp.outputRef);
  try {
    return await readFile(out);
  } finally {
    await rm(out, { force: true });
  }
}

export interface PixelSample {
  value: number | null;
  /** GDAL metadata items (GRIB_ELEMENT, GRIB_UNIT, GRIB_VALID_TIME, …). */
  metadata: Record<string, string>;
}

/** The value of the grid cell holding (lat, lon). Null for the file's nodata value. */
export async function samplePoint(ref: string, grid: GridSpec, lat: number, lon: number): Promise<PixelSample> {
  assertInside(grid, lat, lon);
  const h = grid.cell / 4;
  const tif = await warp(ref, { "output-crs": grid.crs, bbox: [lon - h, lat - h, lon + h, lat + h], size: [1, 1], resampling: "nearest" });
  const px = readTiffPixel(tif);
  const bad = px.value === null || !Number.isFinite(px.value) || (px.nodata !== undefined && px.value === px.nodata);
  return { value: bad ? null : px.value, metadata: px.metadata };
}

/** Refuse a point outside the grid before anything is fetched or decoded. */
export function assertInside(grid: GridSpec, lat: number, lon: number): void {
  const [w, s, e, n] = grid.extent.map((x) => Number(x.toFixed(4)));
  if (!(lon >= w && lon <= e && lat >= s && lat <= n)) throw new Error(`(${lat}, ${lon}) is outside the grid (${s}..${n}°N, ${w}..${e}°E).`);
}

/** The bbox snapped outward to whole source cells, clamped to the grid. */
export function snapWindow(bbox: number[], grid: GridSpec): { bbox: [number, number, number, number]; width: number; height: number } {
  const [W, S, E, N] = bbox.map(Number);
  if (![W, S, E, N].every(Number.isFinite) || W >= E || S >= N) throw new Error(`bbox must be [W, S, E, N] with W < E and S < N; got ${JSON.stringify(bbox)}.`);
  const [gw, gs, ge, gn] = grid.extent;
  const w = Math.max(W, gw), e = Math.min(E, ge), s = Math.max(S, gs), n = Math.min(N, gn);
  if (w >= e || s >= n) throw new Error(`bbox ${JSON.stringify(bbox)} does not overlap the grid (${gs}..${gn} N, ${gw}..${ge} E).`);
  const eps = 1e-9;
  const c0 = Math.floor((w - grid.west) / grid.cell + eps), c1 = Math.ceil((e - grid.west) / grid.cell - eps);
  const r0 = Math.floor((grid.north - n) / grid.cell + eps), r1 = Math.ceil((grid.north - s) / grid.cell - eps);
  const width = c1 - c0, height = r1 - r0;
  const round = (x: number) => Number(x.toFixed(9));
  return {
    bbox: [round(grid.west + c0 * grid.cell), round(grid.north - r1 * grid.cell), round(grid.west + c1 * grid.cell), round(grid.north - r0 * grid.cell)],
    width,
    height,
  };
}

/** A GeoTIFF of the source cells covering `bbox` (in the grid's own CRS and cell size). */
export async function windowTiff(ref: string, grid: GridSpec, bbox: number[]): Promise<{ bytes: Buffer; bbox: number[]; width: number; height: number }> {
  const win = snapWindow(bbox, grid);
  if (win.width * win.height > MAX_WINDOW_CELLS) {
    throw new Error(
      `bbox covers ${win.width}×${win.height} cells of ${grid.cell}° (over the ${MAX_WINDOW_CELLS.toLocaleString("en-US")}-cell cap); ask for a smaller bbox.`
    );
  }
  const bytes = await warp(ref, { "output-crs": grid.crs, bbox: win.bbox, size: [win.width, win.height], resampling: "nearest" });
  return { bytes, ...win };
}

/** The grid of a GeoTIFF from GDAL's raster.info descriptor (bbox of cell edges + shape [h, w]). */
export function gridFromDescriptor(d: { bbox?: number[] | null; shape?: number[]; crs?: string | null }, fallbackCrs: string): GridSpec {
  if (!d.bbox || !d.shape) throw new Error("grid has no georeferencing");
  const [w, s, e, n] = d.bbox;
  return { west: w, north: n, cell: (e - w) / d.shape[1], extent: [w, s, e, n], crs: d.crs ?? fallbackCrs };
}

// ------------------------------------------------------------------ tiny TIFF reader
// Enough of TIFF to read the one sample of GDAL's 1×1 warp output: an uncompressed,
// single-strip, single-band classic TIFF (GDAL's GTiff default), plus the GDAL_METADATA
// (42112) and GDAL_NODATA (42113) tags.

interface TiffPixel {
  value: number | null;
  nodata?: number;
  metadata: Record<string, string>;
}

export function readTiffPixel(b: Buffer): TiffPixel {
  return readTiff(b, true) as TiffPixel;
}

/** GDAL metadata items and nodata of a GeoTIFF (any compression). */
export function tiffMetadata(b: Buffer): { metadata: Record<string, string>; nodata?: number } {
  const { metadata, nodata } = readTiff(b, false);
  return { metadata, nodata };
}

function readTiff(b: Buffer, withValue: boolean): Omit<TiffPixel, "value"> & { value?: number | null } {
  const le = b.toString("ascii", 0, 2) === "II";
  if (!le && b.toString("ascii", 0, 2) !== "MM") throw new Error("warp output is not a TIFF");
  const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  if (u16(2) !== 42) throw new Error("warp output is not a classic TIFF");
  const ifd = u32(4);
  const tags = new Map<number, { type: number; count: number; at: number }>();
  const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 11: 4, 12: 8, 16: 8 };
  for (let i = 0, n = u16(ifd); i < n; i++) {
    const e = ifd + 2 + i * 12;
    const type = u16(e + 2), count = u32(e + 4);
    tags.set(u16(e), { type, count, at: (SIZE[type] ?? 1) * count > 4 ? u32(e + 8) : e + 8 });
  }
  const num = (tag: number, dflt: number) => {
    const t = tags.get(tag);
    if (!t) return dflt;
    return t.type === 3 ? u16(t.at) : u32(t.at);
  };
  const text = (tag: number) => {
    const t = tags.get(tag);
    return t ? b.toString("latin1", t.at, t.at + t.count).replace(/\0+$/, "") : undefined;
  };
  const metadata: Record<string, string> = {};
  for (const m of (text(42112) ?? "").matchAll(/<Item name="([^"]+)"[^>]*>([^<]*)<\/Item>/g)) {
    metadata[m[1]] = m[2].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  }
  const nd = text(42113);
  const nodata = nd !== undefined && nd.trim() !== "" && Number.isFinite(Number(nd)) ? Number(nd) : undefined;
  if (!withValue) return { metadata, nodata };

  if (num(259, 1) !== 1) throw new Error("warp output is compressed; expected a plain TIFF");
  const bits = num(258, 8), fmt = num(339, 1), off = num(273, 0);
  let value: number;
  if (fmt === 3) value = bits === 64 ? (le ? b.readDoubleLE(off) : b.readDoubleBE(off)) : le ? b.readFloatLE(off) : b.readFloatBE(off);
  else if (fmt === 2) value = bits === 8 ? b.readInt8(off) : bits === 16 ? (le ? b.readInt16LE(off) : b.readInt16BE(off)) : le ? b.readInt32LE(off) : b.readInt32BE(off);
  else value = bits === 8 ? b.readUInt8(off) : bits === 16 ? u16(off) : u32(off);
  return { value: Number.isFinite(value) ? value : null, nodata, metadata };
}
