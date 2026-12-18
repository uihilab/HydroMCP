// Native PRISM adapter (sources/defs/prism.ts declares the params).
//
// PRISM's only data API is a whole-CONUS grid download per variable and date:
//   https://services.nacse.org/prism/data/get/{region}/{res}/{element}/{date}[?format=nc|bil]
// a .zip holding a COG GeoTIFF (default), a NetCDF, or a BIL + headers. The service allows
// each grid (any format) to be downloaded only twice per day, Pacific local time (a third
// try answers HTTP 200 with a short "You have tried to download the file ... more than
// twice in one day" text), so every download goes through the gridded cache, and freshness is
// decided from PRISM's own releaseDate service (tiny text; it names when each grid was last
// re-released) instead of re-downloading on a timer.
//   grid-data         → the grid itself (GeoTIFF / NetCDF unzipped; BIL stays zipped with
//                       its headers), or with bbox a GeoTIFF window of the native cells
//   point-data        → one grid, sampled at the cell holding lat/lon
//   timeseries-data   → one grid per day/month/year in the range (capped), each sampled
//   dataset-info      → PRISM's dataset facts, no request
// Decoding is GDAL's, in the transform container (gdal-sample.ts); the zip is opened here
// (node has zlib's raw inflate, which is all a zip entry needs).

import { readFile, stat, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { RetrievedSeries } from "../usgs.ts";
import { cachedFile, fetchCached, type CachedFile } from "../../gridded/cache.ts";
import { gridInfo } from "../../gridded/decode.ts";
import { sharedBlobRoot } from "../../context.ts";
import { assertInside, gridFromDescriptor, samplePoint, windowTiff, type GridSpec } from "./gdal-sample.ts";

const WS = "https://services.nacse.org/prism/data/get";
const DAY = 86_400_000;
/** Most grids one call may download: 4 km grids are ~1-3 MB, 800 m ~10x that. */
export const MAX_STEPS: Record<string, number> = { "4km": 31, "800m": 7 };

const UNITS: Record<string, string> = { ppt: "mm", tmin: "degC", tmax: "degC", tmean: "degC", tdmean: "degC", vpdmin: "hPa", vpdmax: "hPa" };
const NAMES: Record<string, string> = {
  ppt: "precipitation (rain + melted snow)",
  tmin: "minimum air temperature",
  tmax: "maximum air temperature",
  tmean: "mean air temperature ((tmin + tmax) / 2)",
  tdmean: "mean dew point temperature",
  vpdmin: "minimum vapor pressure deficit",
  vpdmax: "maximum vapor pressure deficit",
};
const STANDARD: Record<string, string> = { ppt: "precipitation", tmin: "air_temperature", tmax: "air_temperature", tmean: "air_temperature" };

// ---------------------------------------------------------------- politeness
// The PRISM web-service PDF's sample script sleeps 2 s between requests; keep to it for
// every request to services.nacse.org this process makes. A grid in the cache is no request and
// is read without the wait (download).
let chain: Promise<unknown> = Promise.resolve();
let lastRequest = 0;
function polite<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const wait = lastRequest + 2000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastRequest = Date.now();
    }
  });
  chain = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------- dates

type Grain = "daily" | "monthly" | "annual";
const grainOf = (d: string): Grain => (d.length === 8 ? "daily" : d.length === 6 ? "monthly" : "annual");

function checkDate(name: string, v: unknown): string {
  const d = String(v ?? "").trim().replace(/-/g, "");
  if (!/^\d{4}(\d{2}){0,2}$/.test(d)) throw new Error(`${name} must be YYYYMMDD (daily), YYYYMM (monthly) or YYYY (annual); got '${v ?? ""}'.`);
  const g = grainOf(d);
  if (g === "daily" && d < "19810101") throw new Error(`PRISM daily grids start 1981-01-01; got ${d}.`);
  if (g !== "daily" && d.slice(0, 4) < "1895") throw new Error(`PRISM monthly/annual grids start 1895; got ${d}.`);
  if (g !== "annual") {
    const t = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, g === "daily" ? +d.slice(6, 8) : 1);
    if (!Number.isFinite(t) || new Date(t).getUTCMonth() !== +d.slice(4, 6) - 1) throw new Error(`${name} ${d} is not a valid date.`);
  }
  return d;
}

/** Start of the period a PRISM date names, and the day after it ends (UTC ms). */
function period(d: string): [number, number] {
  const y = +d.slice(0, 4);
  if (d.length === 4) return [Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1)];
  const m = +d.slice(4, 6) - 1;
  if (d.length === 6) return [Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1)];
  const t = Date.UTC(y, m, +d.slice(6, 8));
  return [t, t + DAY];
}

const fmt = (t: number, g: Grain): string => {
  const x = new Date(t);
  const y = String(x.getUTCFullYear());
  const m = String(x.getUTCMonth() + 1).padStart(2, "0");
  return g === "annual" ? y : g === "monthly" ? y + m : y + m + String(x.getUTCDate()).padStart(2, "0");
};

/** Every PRISM date from start to end inclusive, at the grain both are written in. */
function dateRange(start: string, end: string, cap: number, res: string): string[] {
  if (grainOf(start) !== grainOf(end)) throw new Error(`startDate ${start} and endDate ${end} must both be daily (YYYYMMDD), monthly (YYYYMM) or annual (YYYY).`);
  if (end < start) throw new Error("endDate is before startDate.");
  const g = grainOf(start);
  const out: string[] = [];
  for (let t = period(start)[0]; fmt(t, g) <= end; ) {
    out.push(fmt(t, g));
    if (out.length > cap) {
      throw new Error(
        `${start}..${end} is more than ${cap} ${g} grids; each is a separate whole-CONUS download (${res}), and PRISM allows each only twice a day. ` +
          `Ask for at most ${cap} per call${g === "daily" ? ", or use monthly dates (YYYYMM) for longer spans" : ""}.`
      );
    }
    const x = new Date(t);
    t = g === "daily" ? t + DAY : g === "monthly" ? Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 1) : Date.UTC(x.getUTCFullYear() + 1, 0, 1);
  }
  return out;
}

// ---------------------------------------------------------------- release dates

/** PRISM's last release date per grid date (daily/monthly; annual grids have none). */
async function releaseDates(region: string, res: string, variable: string, start: string, end: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (grainOf(start) === "annual") return out;
  const url = `${WS}/releaseDate/${region}/${res}/${variable}/${start}${end !== start ? `/${end}` : ""}`;
  try {
    const text = await polite(async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      return r.ok ? r.text() : "";
    });
    for (const m of text.matchAll(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{4}-\d{2}-\d{2})\s/gm)) {
      const key = grainOf(start) === "daily" ? `${m[1]}${m[2]}${m[3]}` : `${m[1]}${m[2]}`;
      out.set(key, Date.parse(`${m[4]}T00:00:00Z`));
    }
  } catch {
    /* no release info: fall back to the age rule below */
  }
  return out;
}

/** How long a cached copy of this grid stays good. With a release date: until the
 *  vendor re-releases it (a copy written after the release day is current; one from the
 *  release day itself is kept 6 h). Without: 1 day while the grid is recent enough to be
 *  revised (PRISM revises for months), forever for old grids. */
function ttlFor(date: string, released?: number): number | undefined {
  if (released !== undefined) return Math.max(Date.now() - (released + DAY), 6 * 3_600_000);
  return Date.now() - period(date)[1] < 400 * DAY ? DAY : undefined;
}

// ---------------------------------------------------------------- download + unzip

interface Grid {
  zip: CachedFile;
  url: string;
}

export async function download(region: string, res: string, variable: string, date: string, format: string | undefined, released?: number): Promise<Grid> {
  const url = `${WS}/${region}/${res}/${variable}/${date}${format ? `?format=${format}` : ""}`;
  // PRISM's errors come back 200 as text (or as an …_error_msg_N.txt download): a body
  // that isn't a zip is refused before it can be cached as the grid.
  const validate = (bytes: Buffer): string | null => {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) return null;
    const text = bytes.toString("utf8", 0, 400).replace(/\s+/g, " ").trim();
    const blocked = /more than twice/i.test(text);
    return (
      `PRISM returned an error instead of data for ${url}: ${text || "empty response"}` +
      (blocked ? " (This grid isn't in the local cache; PRISM's limit resets at midnight Pacific time.)" : "")
    );
  };
  // A grid in the cache is read at once. One that is not is downloaded in its turn among the
  // other nacse requests, 2 s apart. Until 2026-11-24 a cached grid took its turn and its 2 s as
  // well: a 31-month series with 31 grids in the cache took 62 s, and in the v2 study runs of
  // 2026-11-23, 293 such calls came to about 5 hours of waiting with no request sent.
  const opts = { ext: ".zip", ttlMs: ttlFor(date, released), timeoutMs: 180_000, validate };
  const zip = (await cachedFile(url, opts)) ?? (await polite(() => fetchCached(url, opts)));
  return { zip, url };
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

/** The entries of a zip (central directory; no zip64 — PRISM zips are well under 4 GB). */
function zipEntries(b: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65_535); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("PRISM download is not a readable zip (no central directory)");
  const count = b.readUInt16LE(eocd + 10);
  let o = b.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(o) !== 0x02014b50) throw new Error("PRISM zip central directory is corrupt");
    const nameLen = b.readUInt16LE(o + 28), extraLen = b.readUInt16LE(o + 30), commentLen = b.readUInt16LE(o + 32);
    out.push({ name: b.toString("utf8", o + 46, o + 46 + nameLen), method: b.readUInt16LE(o + 10), compressedSize: b.readUInt32LE(o + 20), localOffset: b.readUInt32LE(o + 42) });
    o += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function zipRead(b: Buffer, e: ZipEntry): Buffer {
  const o = e.localOffset;
  if (b.readUInt32LE(o) !== 0x04034b50) throw new Error(`PRISM zip entry ${e.name} is corrupt`);
  const start = o + 30 + b.readUInt16LE(o + 26) + b.readUInt16LE(o + 28);
  const data = b.subarray(start, start + e.compressedSize);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) return inflateRawSync(data);
  throw new Error(`PRISM zip entry ${e.name} uses unsupported compression ${e.method}`);
}

/** The grid file inside the zip (.tif or .nc), written next to the cached zip on the
 *  blob volume so the container can read it. Returns its ref. */
async function extract(g: Grid, ext: ".tif" | ".nc"): Promise<{ ref: string; bytes?: Buffer; name: string }> {
  const entry = zipEntries(g.zip.bytes).find((e) => e.name.toLowerCase().endsWith(ext));
  if (!entry) throw new Error(`PRISM zip from ${g.url} has no ${ext} file`);
  const ref = g.zip.ref.replace(/\.zip$/, ext);
  const path = join(sharedBlobRoot(), ref);
  try {
    const [z, x] = await Promise.all([stat(g.zip.path), stat(path)]);
    if (x.mtimeMs >= z.mtimeMs) return { ref, name: entry.name };
  } catch {
    /* not extracted yet */
  }
  const bytes = zipRead(g.zip.bytes, entry);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
  return { ref, bytes, name: entry.name };
}

// PRISM grids share one layout per resolution; read it from the first file seen.
const grids = new Map<string, GridSpec>();
async function gridOf(res: string, ref: string): Promise<GridSpec> {
  let g = grids.get(res);
  if (!g) {
    g = gridFromDescriptor(await gridInfo(ref), "EPSG:4269");
    grids.set(res, g);
  }
  return g;
}

// ---------------------------------------------------------------- datatypes

const str = (v: unknown, dflt?: string) => (v === undefined || v === null || v === "" ? dflt : String(v).trim());

function num(name: string, v: unknown): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number; got '${v ?? ""}'.`);
  return n;
}

function common(params: Record<string, unknown>) {
  const variable = str(params.variable) ?? "";
  if (!UNITS[variable]) throw new Error(`prism variable must be one of ${Object.keys(UNITS).join(", ")}; got '${variable}'.`);
  const region = str(params.region, "us")!;
  const res = str(params.resolution, "4km")!;
  if (region !== "us") throw new Error(`prism region must be us (CONUS); got '${region}'.`);
  if (!MAX_STEPS[res]) throw new Error(`prism resolution must be 4km or 800m; got '${res}'.`);
  return { variable, region, res };
}

const isoOf = (d: string) => (d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d.length === 6 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-01` : `${d}-01-01`);
const STEP: Record<Grain, string> = { daily: "P1D", monthly: "P1M", annual: "P1Y" };

async function series(params: Record<string, unknown>, dates: string[]): Promise<RetrievedSeries> {
  const { variable, region, res } = common(params);
  const lat = num("latitude", params.latitude);
  const lon = num("longitude", params.longitude);
  // PRISM's CONUS extent (cell edges), the same at 4km and 800m.
  assertInside({ west: -125.0208333, north: 49.9375, cell: 0, extent: [-125.0208333, 24.0625, -66.4791667, 49.9375], crs: "EPSG:4269" }, lat, lon);
  const released = await releaseDates(region, res, variable, dates[0], dates.at(-1)!);
  const points: [string, number | null][] = [];
  let downloads = 0;
  let version: string | undefined;
  for (const d of dates) {
    const g = await download(region, res, variable, d, undefined, released.get(d));
    if (!g.zip.hit) downloads++;
    const tif = await extract(g, ".tif");
    const px = await samplePoint(tif.ref, await gridOf(res, tif.ref), lat, lon);
    version ??= px.metadata.PRISM_DATASET_VERSION;
    points.push([isoOf(d), px.value === -9999 ? null : px.value]);
  }
  const grain = grainOf(dates[0]);
  return {
    points,
    units: UNITS[variable],
    variableName: `PRISM ${variable} — ${NAMES[variable]}`,
    siteName: `PRISM ${res} cell at ${lat}, ${lon}`,
    standard_name: STANDARD[variable],
    geometry: { type: "Point", coordinates: [lon, lat] },
    temporal: { start: points[0][0], end: points.at(-1)![0], step: STEP[grain] },
    nodata: { sentinel: null, count: points.filter((p) => p[1] === null).length },
    note:
      `PRISM ${res} ${grain} grids (${dates.length}, ${downloads} downloaded, ${dates.length - downloads} from cache), nearest cell` +
      `${grain === "daily" ? "; a PRISM day ends at 12:00 UTC on the date shown" : ""}${version ? `; dataset version ${version}` : ""}.`,
  };
}

async function gridData(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const { variable, region, res } = common(params);
  const date = checkDate("date", params.date);
  const format = str(params.format);
  if (format && !["nc", "bil"].includes(format)) throw new Error(`prism format must be nc or bil (default GeoTIFF); got '${format}'.`);
  const bboxV = params.bbox;
  const hasBbox = bboxV !== undefined && bboxV !== null && bboxV !== "" && !(Array.isArray(bboxV) && bboxV.length === 0);
  if (hasBbox && format) throw new Error("a bbox window is returned as GeoTIFF; leave format out (format applies to whole-grid downloads).");
  const released = (await releaseDates(region, res, variable, date, date)).get(date);
  const g = await download(region, res, variable, date, format, released);

  if (hasBbox) {
    const parts = Array.isArray(bboxV) ? bboxV : String(bboxV).replace(/[[\]\s]/g, "").split(",");
    const bbox = parts.map(Number);
    if (bbox.length !== 4 || !bbox.every(Number.isFinite)) throw new Error(`bbox must be [W, S, E, N] in degrees; got '${parts.join(",")}'.`);
    const tif = await extract(g, ".tif");
    const win = await windowTiff(tif.ref, await gridOf(res, tif.ref), bbox);
    const [w, s, e, n] = win.bbox;
    return {
      points: [],
      raw: { __binary__: true, contentType: "image/tiff", bytes: win.bytes },
      geometry: { type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
      units: UNITS[variable],
      standard_name: STANDARD[variable],
      variableName: `PRISM ${variable} — ${NAMES[variable]}`,
      note: `PRISM ${res} ${variable} ${date}${dayEnds(date)}: ${win.width}×${win.height} native cells over [${win.bbox.join(", ")}] (EPSG:4269, nodata -9999).`,
    };
  }
  // The whole grid: the GeoTIFF or NetCDF itself; a BIL needs its header files, so it stays zipped.
  const described = {
    units: UNITS[variable],
    standard_name: STANDARD[variable],
    variableName: `PRISM ${variable} — ${NAMES[variable]}`,
  };
  const whole = `PRISM ${res} ${variable} ${date}${dayEnds(date)}, whole-CONUS grid (EPSG:4269, nodata -9999)`;
  if (format === "bil") {
    return { points: [], raw: { __binary__: true, contentType: "application/zip", bytes: g.zip.bytes }, ...described, note: `${whole}: BIL + headers, zipped.` };
  }
  const file = await extract(g, format === "nc" ? ".nc" : ".tif");
  const bytes = file.bytes ?? (await readFile(join(sharedBlobRoot(), file.ref)));
  return {
    points: [],
    raw: { __binary__: true, contentType: format === "nc" ? "application/x-netcdf" : "image/tiff", bytes },
    ...described,
    note: `${whole}: ${file.name}.`,
  };
}

/** For a day's grid, what the day is: PRISM's ends at 12:00 UTC, not at midnight. */
const dayEnds = (date: string): string => (/^\d{8}$/.test(date) ? ` (the 24 h ending ${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)} 12:00 UTC)` : "");

/** PRISM dataset facts (https://prism.oregonstate.edu/documents/PRISM_datasets.pdf and the
 *  web-service PDF); answered locally. */
function datasetInfo(params: Record<string, unknown>): RetrievedSeries {
  const infoType = str(params.infoType) ?? "";
  const facts: Record<string, unknown> = {
    variables: Object.keys(UNITS).map((v) => ({ variable: v, description: NAMES[v], units: UNITS[v] })),
    spatial: {
      region: "us (CONUS); ak/hi/pr are documented but not served",
      extent: { west: -125.0208, south: 24.0625, east: -66.4792, north: 49.9375 },
      resolutions: { "4km": "2.5 arc-minute (0.041667°), 1405 x 621 cells", "800m": "30 arc-second (0.008333°), 7025 x 3105 cells" },
      crs: "EPSG:4269 (NAD83 geographic)",
    },
    temporal: {
      daily: "1981-01-01 to yesterday (YYYYMMDD); a day ends 12:00 UTC",
      monthly: "1895-01 to last month (YYYYMM)",
      annual: "1895 to last year (YYYY)",
      stability: "recent grids are provisional and re-released for ~6 months; all grids are re-released when PRISM reprocesses (see release-date)",
    },
    dataTypes: {
      default: "COG GeoTIFF in a .zip (~1-3 MB at 4km, ~10x at 800m)",
      nc: "NetCDF in a .zip",
      bil: "ESRI BIL + headers in a .zip",
      nodata: -9999,
      limit: "each grid (any format) may be downloaded twice per day (Pacific local time)",
    },
    metadata: {
      provider: "PRISM Climate Group, Oregon State University",
      service: "https://services.nacse.org/prism/data/get/{region}/{res}/{element}/{date}",
      docs: ["https://prism.oregonstate.edu/documents/PRISM_downloads_web_service.pdf", "https://prism.oregonstate.edu/documents/PRISM_datasets.pdf"],
      terms: "https://prism.oregonstate.edu/terms/",
    },
  };
  if (!(infoType in facts)) throw new Error(`infoType must be one of ${Object.keys(facts).join(", ")}; got '${infoType}'.`);
  return { points: [], raw: { infoType, [infoType]: facts[infoType] } };
}

export async function retrievePrism(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  switch (datatype) {
    case "grid-data":
      return gridData(params);
    case "point-data":
      return series(params, [checkDate("date", params.date)]);
    case "timeseries-data": {
      const { res } = common(params);
      return series(params, dateRange(checkDate("startDate", params.startDate), checkDate("endDate", params.endDate), MAX_STEPS[res], res));
    }
    case "dataset-info":
      return datasetInfo(params);
    default:
      throw new Error(`prism datatype '${datatype}' has no native handler.`);
  }
}
