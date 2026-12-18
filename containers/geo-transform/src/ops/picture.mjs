// Pictures of a grid: raster.render's PNG, and the small previews a gridded result
// carries (a histogram, row and column profiles, a thumbnail). The colours are worked out here
// and the PNG is written by GDAL.
//
// SciWrid-Toolkit drew these until 2026-10-09 (its gridToPNG). The four ramps are the ones it
// has (viridis and plasma as matplotlib's, RdBu as ColorBrewer's, at nine stops each) and a
// value's colour is worked out as it works it out, so a picture drawn here is the picture it
// drew: the same in every pixel of 30 pictures compared before the toolkit was removed. One
// thing differs, on purpose: a raster of one value is drawn in the ramp's middle colour, where
// SciWrid, given that value as both ends of the range, drew nothing.

import { readFile, rm } from "node:fs/promises";
import { decodeDem, gridStats, gdal, tmp } from "./rasterio.mjs";

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// ── colours ──────────────────────────────────────────────────────────────────────

/** The colour ramps: nine colours each, evenly spaced from the low end of the range to the high. */
export const RAMPS = {
  viridis: [[68, 1, 84], [72, 40, 120], [62, 73, 137], [49, 104, 142], [38, 130, 142], [31, 158, 137], [53, 183, 121], [110, 206, 88], [253, 231, 37]],
  plasma: [[13, 8, 135], [75, 3, 161], [125, 3, 168], [168, 34, 150], [203, 70, 121], [229, 107, 93], [248, 148, 65], [253, 195, 40], [240, 249, 33]],
  grayscale: [[0, 0, 0], [255, 255, 255]],
  RdBu: [[103, 0, 31], [178, 24, 43], [214, 96, 77], [244, 165, 130], [247, 247, 247], [146, 197, 222], [67, 147, 195], [33, 102, 172], [5, 48, 97]],
};

/**
 * A grid as a PNG, a pixel per cell: each value's colour is its place between vmin and vmax on
 * the ramp, blended in a straight line between the two colours it falls between, a value past
 * either end taking the end's colour. A cell with no value (NaN) is transparent. Without vmin or
 * vmax, the grid's lowest or highest value.
 */
export async function drawPng(data, width, height, { ramp: name = "viridis", vmin, vmax } = {}) {
  const stops = RAMPS[name] ?? RAMPS.viridis, last = stops.length - 1;
  if (vmin === undefined || vmin === null || vmax === undefined || vmax === null) {
    let lo = Infinity, hi = -Infinity;
    for (const v of data) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    vmin ??= lo;
    vmax ??= hi;
  }
  const span = vmax - vmin;
  const n = width * height;
  const planes = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)];
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    // A grid of one value has no range to place it in: the middle of the ramp.
    const t = span > 0 ? Math.min(1, Math.max(0, (v - vmin) / span)) : 0.5;
    // The stop at or below it, and how far on to the next.
    const k = Math.min(last - 1, Math.floor(t * last)), f = (t * last - k);
    const from = stops[k], to = stops[k + 1];
    planes[0][i] = Math.round(from[0] + f * (to[0] - from[0]));
    planes[1][i] = Math.round(from[1] + f * (to[1] - from[1]));
    planes[2][i] = Math.round(from[2] + f * (to[2] - from[2]));
    planes[3][i] = 255;
  }
  return writePng(planes, width, height);
}

/** A grid of class codes as a PNG: each class its colour, a cell of no class transparent. */
export async function drawClassesPng(data, width, height, classes) {
  const colour = new Map(classes.map((c) => [c.value, c.color]));
  const n = width * height;
  const planes = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)];
  for (let i = 0; i < n; i++) {
    const c = colour.get(data[i]);
    if (!c) continue;
    planes[0][i] = c[0]; planes[1][i] = c[1]; planes[2][i] = c[2]; planes[3][i] = 255;
  }
  return writePng(planes, width, height);
}

/** Four planes (red, green, blue, alpha) as PNG bytes, written by GDAL. */
async function writePng(planes, width, height) {
  const out = tmp(".png");
  const mem = gdal.open("picture", "w", "MEM", width, height, 4, gdal.GDT_Byte);
  try {
    planes.forEach((plane, b) => mem.bands.get(b + 1).pixels.write(0, 0, width, height, plane));
    (await gdal.drivers.get("PNG").createCopyAsync(out, mem)).close();
    return await readFile(out);
  } finally {
    mem.close();
    await rm(out, { force: true });
    await rm(`${out}.aux.xml`, { force: true });
  }
}

// ── previews ────────────────────────────────────────────────────────
// All computed over the Float32Array already in memory. Kept small (12 bins, 16 profile
// samples, a 12x12 thumbnail) so the preview fits the store's HYDRO_PREVIEW_MAX_BYTES (1024):
// a preview that doesn't fit collapses to a bare {truncated,bytes} marker
// (packages/workspace-store/src/threshold.ts boundPreview()).

export function histogram(data, bins) {
  let min = Infinity, max = -Infinity;
  for (const v of data) if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
  if (!Number.isFinite(min)) return null; // all-NaN grid
  const edges = Array.from({ length: bins + 1 }, (_, i) => min + ((max - min) * i) / bins);
  const counts = new Array(bins).fill(0);
  const span = max - min || 1;
  for (const v of data) {
    if (!Number.isFinite(v)) continue;
    const idx = Math.min(bins - 1, Math.floor(((v - min) / span) * bins));
    counts[idx]++;
  }
  return { bins: counts, edges: edges.map((e) => Number(e.toFixed(4))) };
}

/** Bucket-averaged row/col means, each capped to `max` samples (downsampled if the
 *  grid has more rows/cols than that, so a 1000-row grid still fits the preview). */
export function axisProfiles(data, width, height, max) {
  const reduce = (count, get) => {
    const buckets = Math.min(max, count);
    const out = new Array(buckets).fill(0);
    const n = new Array(buckets).fill(0);
    for (let i = 0; i < count; i++) {
      const b = Math.min(buckets - 1, Math.floor((i * buckets) / count));
      const v = get(i);
      if (Number.isFinite(v)) { out[b] += v; n[b]++; }
    }
    return out.map((s, i) => (n[i] ? Number((s / n[i]).toFixed(4)) : null));
  };
  const rowProfile = reduce(height, (r) => {
    let s = 0, n = 0;
    for (let c = 0; c < width; c++) { const v = data[r * width + c]; if (Number.isFinite(v)) { s += v; n++; } }
    return n ? s / n : NaN;
  });
  const colProfile = reduce(width, (c) => {
    let s = 0, n = 0;
    for (let r = 0; r < height; r++) { const v = data[r * width + c]; if (Number.isFinite(v)) { s += v; n++; } }
    return n ? s / n : NaN;
  });
  return { rowProfile, colProfile };
}

/** Downsample to a small square grid (box-average), then draw it. */
export async function thumbnail(data, width, height, size) {
  const out = new Float32Array(size * size);
  const counts = new Int32Array(size * size);
  for (let r = 0; r < height; r++) {
    const tr = Math.min(size - 1, Math.floor((r * size) / height));
    for (let c = 0; c < width; c++) {
      const tc = Math.min(size - 1, Math.floor((c * size) / width));
      const v = data[r * width + c];
      if (Number.isFinite(v)) { out[tr * size + tc] += v; counts[tr * size + tc]++; }
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = counts[i] ? out[i] / counts[i] : NaN;
  const png = await drawPng(out, size, size);
  return `data:image/png;base64,${png.toString("base64")}`;
}

/** The longest side of the picture shown in the reply; the stored one keeps a pixel per cell. */
export const SHOWN_MAX = 1024;

/** The grid box-averaged down so its longest side is at most `max` cells (no-data left out of
 *  each box; a box of no-data stays no-data). A grid that fits is returned as it is. */
export function shrink(data, width, height, max) {
  const f = Math.max(width, height) / max;
  if (f <= 1) return { data, width, height };
  const w = Math.max(1, Math.round(width / f)), h = Math.max(1, Math.round(height / f));
  const sum = new Float64Array(w * h), n = new Int32Array(w * h);
  for (let r = 0; r < height; r++) {
    const tr = Math.min(h - 1, Math.floor((r * h) / height));
    for (let c = 0; c < width; c++) {
      const v = data[r * width + c];
      if (!Number.isFinite(v)) continue;
      const i = tr * w + Math.min(w - 1, Math.floor((c * w) / width));
      sum[i] += v; n[i]++;
    }
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = n[i] ? sum[i] / n[i] : NaN;
  return { data: out, width: w, height: h };
}

/**
 * raster.render — a raster's band 1 as a coloured PNG. Any GeoTIFF raster: it decodes with GDAL
 * (decodeDem) and is drawn by drawPng above. The PNG is stored at a pixel per cell, and `shown`
 * (base64) is the picture for the reply: the same, or for a raster larger than SHOWN_MAX cells
 * on a side, box-averaged down to it, in the same colours.
 */
export async function render({ params, inputs }) {
  // No-data cells as NaN: drawn as no-data, and kept out of the colour range (a -9999 border
  // would otherwise squeeze every real value into one colour).
  const { dem, width, height } = await decodeDem(inputs.data, { missing: true });
  const stats = gridStats(dem);
  // The colours run between the full raster's values, so a shrunk picture's averaging doesn't
  // move them.
  if (params?.ramp !== undefined && !RAMPS[params.ramp]) throw new Error(`render ramp must be one of ${Object.keys(RAMPS).join(", ")}; got ${JSON.stringify(params.ramp)}`);
  const colours = { ramp: params?.ramp, vmin: params?.vmin ?? stats.min ?? undefined, vmax: params?.vmax ?? stats.max ?? undefined };
  const png = await drawPng(dem, width, height, colours);
  const small = shrink(dem, width, height, SHOWN_MAX);
  const shownPng = small.data === dem ? png : await drawPng(small.data, small.width, small.height, colours);
  return {
    bytes: png,
    encoding: "binary",
    shown: shownPng.toString("base64"),
    descriptor: { kind: "artifact", dtype: "image/png", shape: [height, width] },
    summary: {
      width, height, ramp: params?.ramp ?? "viridis", vmin: params?.vmin, vmax: params?.vmax, stats,
      ...(small.data === dem ? {} : { shown: [small.width, small.height] }),
    },
  };
}

export { envInt };
