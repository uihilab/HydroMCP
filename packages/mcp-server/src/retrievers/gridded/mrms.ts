// Native MRMS adapter (sources/defs/mrms.ts declares the params).
//
// Archive: the AWS open-data bucket noaa-mrms-pds (from 2020-10-14 — MRMS v12), one
// gzipped whole-CONUS GRIB2 per product per time step:
//   CONUS/{product}_{level}/{YYYYMMDD}/MRMS_{product}_{level}_{YYYYMMDD}-{HHMMSS}.grib2.gz
// ~0.7-1.6 MB each; gzip defeats byte ranges, so one step = one file. Radar products are
// stamped at irregular seconds (-000041), so file names are never built from a time: the
// day's prefix is listed (S3 ListObjectsV2) and the file nearest the wanted time picked.
// 2D radar products sit at level _00.50 (MergedReflectivityQCComposite_00.50, VIL_00.50),
// QPE/PrecipRate at _00.00, and 3D products at many levels — the level comes from the
// bucket's own product listing, not a fixed "_00.00".
//
// Decoding: MRMS GRIB2 is PNG-packed (template 5.41) in NSSL's local discipline 209, which
// the container's SciWrid ops can't decode, so values and windows come from GDAL's warp
// (gdal-sample.ts); GDAL's GRIB tables also supply MRMS units ([mm], [dBZ], …).
//
// A series takes one file per step: for an accumulation product (…_QPE_01H, _15M, _24H…)
// the step is the accumulation window (non-overlapping totals, summable), for anything else
// every file in the range (PrecipRate: 2 min). At most MAX_STEPS files per call.

import type { RetrievedSeries } from "../usgs.ts";
import { fetchCached } from "../../gridded/cache.ts";
import { assertInside, samplePoint, tiffMetadata, windowTiff, type GridSpec } from "./gdal-sample.ts";
import { mrmsDatasetInfo, standardNameForMrms } from "./mrms-facts.ts";

const BUCKET = "https://noaa-mrms-pds.s3.amazonaws.com";
const ARCHIVE_START = Date.UTC(2020, 9, 14);
/** Most files (time steps) one call may fetch. */
export const MAX_STEPS = 48;
/** Most day listings one call may make. */
const MAX_DAYS = 8;
const MIN = 60_000;
const HOUR = 3_600_000;

/** The MRMS CONUS grid: 7000 × 3500 cells of 0.01°, cell edges 130°W-60°W, 20°N-55°N. */
export const MRMS_GRID: GridSpec = { west: -130, north: 55, cell: 0.01, extent: [-130, 20, -60, 55], crs: "EPSG:4326" };

// ---------------------------------------------------------------- S3 listing

interface Listing {
  keys: { key: string; size: number }[];
  prefixes: string[];
}

async function listS3(prefix: string, maxKeys?: number): Promise<Listing> {
  const out: Listing = { keys: [], prefixes: [] };
  let token: string | undefined;
  for (let page = 0; page < 5; page++) {
    const qs = new URLSearchParams({ "list-type": "2", delimiter: "/", prefix });
    if (maxKeys) qs.set("max-keys", String(maxKeys));
    if (token) qs.set("continuation-token", token);
    const res = await fetch(`${BUCKET}/?${qs}`, { signal: AbortSignal.timeout(60_000) });
    const xml = await res.text();
    if (!res.ok) throw new Error(`MRMS bucket listing ${prefix} -> HTTP ${res.status}: ${xml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)}`);
    for (const m of xml.matchAll(/<Contents>.*?<Key>([^<]+)<\/Key>.*?<Size>(\d+)<\/Size>.*?<\/Contents>/gs)) out.keys.push({ key: m[1], size: Number(m[2]) });
    for (const m of xml.matchAll(/<CommonPrefixes><Prefix>([^<]+)<\/Prefix><\/CommonPrefixes>/g)) out.prefixes.push(m[1]);
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) && !maxKeys ? /<NextContinuationToken>([^<]+)</.exec(xml)?.[1] : undefined;
    if (!token) break;
  }
  return out;
}

// Listings of past days never change; today's grows every couple of minutes.
const listingCache = new Map<string, { at: number; value: Listing }>();
async function cachedList(prefix: string, ttlMs: number, maxKeys?: number): Promise<Listing> {
  const k = `${prefix}|${maxKeys ?? ""}`;
  const hit = listingCache.get(k);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await listS3(prefix, maxKeys);
  if (listingCache.size > 200) listingCache.delete(listingCache.keys().next().value!);
  listingCache.set(k, { at: Date.now(), value });
  return value;
}

/** Product directories in the bucket (CONUS/{product}_{level}/). */
export async function productDirs(): Promise<string[]> {
  return (await cachedList("CONUS/", 6 * HOUR)).prefixes.map((p) => p.slice("CONUS/".length).replace(/\/$/, "")).filter(Boolean);
}

/** Split a directory name into product + level (`VIL_00.50` → VIL, 00.50). */
export function splitDir(dir: string): { product: string; level: string } {
  const m = /^(.*)_(\d\d\.\d\d|scale_\d+)$/.exec(dir);
  return m ? { product: m[1], level: m[2] } : { product: dir, level: "" };
}

/** The bucket directory for a product name (with or without its level suffix). */
async function resolveDir(product: string): Promise<string> {
  const dirs = await productDirs();
  if (dirs.includes(product)) return product;
  const matches = dirs.filter((d) => splitDir(d).product === product);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `MRMS product '${product}' has ${matches.length} levels (${matches.slice(0, 4).join(", ")}, …); pass the product with its level, e.g. '${matches[0]}'.`
    );
  }
  const near = dirs.filter((d) => d.toLowerCase().includes(product.toLowerCase().split("_")[0])).slice(0, 6);
  throw new Error(
    `MRMS has no product '${product}' in the archive (noaa-mrms-pds CONUS/).${near.length ? ` Similar: ${near.join(", ")}.` : ""} ` +
      "List them with datatype available-products."
  );
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const dayStamp = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};

interface StepFile {
  time: number;
  key: string;
  size: number;
}

async function filesOnDay(dir: string, day: string): Promise<StepFile[]> {
  // Listed on every call (one small S3 request per day): the files are cached, the listing isn't.
  const listing = await listS3(`CONUS/${dir}/${day}/`);
  return listing.keys
    .map(({ key, size }) => {
      const m = /_(\d{8})-(\d{2})(\d{2})(\d{2})\.grib2\.gz$/.exec(key);
      if (!m) return null;
      const d = m[1];
      return { key, size, time: Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +m[2], +m[3], +m[4]) };
    })
    .filter((f): f is StepFile => f !== null);
}

// ---------------------------------------------------------------- time selection

/** Parse an ISO date/time (zone-less = UTC; a bare date = 00Z). */
export function parseTime(name: string, v: unknown): number {
  let s = String(v ?? "").trim();
  if (/^\d{8}$/.test(s)) s = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += "T00:00:00Z";
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(" ", "T") + "Z";
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`${name} must be an ISO date/time such as 2024-06-01T00:00:00Z; got '${v ?? ""}'.`);
  return t;
}

/** Accumulation window of a QPE-style product name (…_QPE_01H, _15M, _24H_Pass2), ms. */
export function accumulationMs(product: string): number | null {
  const m = /QPE_(\d+)([MH])(?:_|$)/.exec(product);
  return m ? Number(m[1]) * (m[2] === "M" ? MIN : HOUR) : null;
}

const iso = (t: number) => new Date(t).toISOString().replace(".000Z", "Z");
const isoDuration = (ms: number) => (ms % HOUR === 0 ? (ms % (24 * HOUR) === 0 ? `P${ms / (24 * HOUR)}D` : `PT${ms / HOUR}H`) : `PT${Math.round(ms / MIN)}M`);

interface Selection {
  dir: string;
  product: string;
  /** Wanted step times, each with the file chosen for it (null = none in the archive). */
  steps: { target: number; file: StepFile | null }[];
  step: string;
}

async function selectFiles(productParam: string, startV: unknown, endV: unknown): Promise<Selection> {
  const product = String(productParam ?? "").trim();
  if (!product) throw new Error("mrms needs params.product (e.g. RadarOnly_QPE_01H; list them with available-products).");
  const start = parseTime("startDate", startV);
  const end = endV === undefined || endV === null || endV === "" ? start : parseTime("endDate", endV);
  if (end < start) throw new Error("endDate is before startDate.");
  if (start < ARCHIVE_START) throw new Error("The MRMS archive (AWS noaa-mrms-pds) starts 2020-10-14 (MRMS v12); ask for a later startDate.");
  if (start > Date.now()) throw new Error(`startDate ${iso(start)} is in the future.`);
  const dir = await resolveDir(product);
  const accum = accumulationMs(splitDir(dir).product);
  const single = end === start;

  // Targets: the time asked for (single), each accumulation-window boundary in the range,
  // or (instantaneous products) every file in the range.
  let targets: number[] | null = null;
  let tol: number;
  if (single) {
    targets = [start];
    tol = accum ? Math.min(accum / 2, 30 * MIN) : 10 * MIN;
  } else if (accum) {
    const align = Math.min(accum, 24 * HOUR);
    const first = Math.ceil(start / align) * align;
    targets = [];
    for (let t = first; t <= end; t += accum) {
      targets.push(t);
      if (targets.length > MAX_STEPS) break;
    }
    if (targets.length > MAX_STEPS) {
      throw new Error(
        `${dir} over ${iso(start)}..${iso(end)} is more than ${MAX_STEPS} steps of ${isoDuration(accum)} (one ~1 MB whole-CONUS file each); ` +
          `ask for at most ${MAX_STEPS} steps (${isoDuration(accum * MAX_STEPS)}) per call, or use a longer-window product (e.g. …_24H).`
      );
    }
    tol = Math.min(accum / 2, 5 * MIN);
  } else {
    tol = 0;
  }

  const lo = (targets ? Math.min(...targets) : start) - tol;
  const hi = (targets ? Math.max(...targets) : end) + tol;
  const days = new Set<string>();
  if (targets) for (const t of targets) for (const x of [t - tol, t, t + tol]) days.add(dayStamp(x));
  else for (let t = Date.UTC(new Date(lo).getUTCFullYear(), new Date(lo).getUTCMonth(), new Date(lo).getUTCDate()); t <= hi; t += 24 * HOUR) days.add(dayStamp(t));
  if (days.size > MAX_DAYS) {
    throw new Error(`${dir} is published every few minutes; a series over ${days.size} days is far more than ${MAX_STEPS} files. Ask for a few hours.`);
  }
  const files = (await Promise.all([...days].map((d) => filesOnDay(dir, d)))).flat().sort((a, b) => a.time - b.time);

  let steps: Selection["steps"];
  if (targets) {
    steps = targets.map((target) => {
      let best: StepFile | null = null;
      for (const f of files) if (Math.abs(f.time - target) <= tol && (!best || Math.abs(f.time - target) < Math.abs(best.time - target))) best = f;
      return { target, file: best };
    });
  } else {
    const inRange = files.filter((f) => f.time >= start && f.time <= end);
    if (inRange.length > MAX_STEPS) {
      const cadence = Math.max(MIN, Math.round((inRange.at(-1)!.time - inRange[0].time) / (inRange.length - 1) / MIN) * MIN);
      throw new Error(
        `${dir} has ${inRange.length} files in ${iso(start)}..${iso(end)} (one every ~${Math.round(cadence / MIN)} min, ~1 MB each), over the ${MAX_STEPS}-file cap; ` +
          `ask for at most ~${Math.floor((cadence * (MAX_STEPS - 1)) / MIN)} minutes per call.`
      );
    }
    steps = inRange.map((f) => ({ target: f.time, file: f }));
  }
  if (!steps.some((s) => s.file)) {
    throw new Error(
      `no ${dir} file in the archive ${single ? `within ${Math.round(tol / MIN)} min of ${iso(start)}` : `for ${iso(start)}..${iso(end)}`}` +
        `${files.length ? ` (that day's files run ${iso(files[0].time)}..${iso(files.at(-1)!.time)})` : " (none that day)"}.`
    );
  }
  let step: string;
  if (accum) step = isoDuration(accum);
  else if (steps.length > 1) step = isoDuration(Math.round((steps.at(-1)!.target - steps[0].target) / (steps.length - 1) / MIN) * MIN);
  else step = "PT2M";
  return { dir, product: splitDir(dir).product, steps, step };
}

/** Download (through the cache) the chosen files, a few at a time. */
async function fetchFiles(files: StepFile[]): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  let i = 0;
  const worker = async () => {
    while (i < files.length) {
      const f = files[i++];
      const c = await fetchCached(`${BUCKET}/${f.key}`, { gunzip: true, ext: ".grib2", timeoutMs: 120_000 });
      refs.set(f.key, c.ref);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
  return refs;
}

// ---------------------------------------------------------------- values

/** MRMS sentinels: -999 missing, -99/-3 no radar coverage; negative is impossible for
 *  amounts, rates, heights and indices, so those read as null too. */
function clean(product: string, v: number | null): number | null {
  if (v === null || v <= -99) return null;
  if (v < 0 && !/Reflectivity|Zdr|AzShear|Temp|RhoHV|SeamlessHSR$/i.test(product)) return null;
  return v;
}

const unitOf = (meta: Record<string, string>): string | undefined => {
  const u = meta.GRIB_UNIT?.replace(/^\[|\]$/g, "").trim();
  return u && u !== "-" ? u : undefined;
};

function num(name: string, v: unknown): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number; got '${v ?? ""}'.`);
  return n;
}

function parseBbox(v: unknown): number[] {
  const parts = Array.isArray(v) ? v : String(v ?? "").replace(/[[\]\s]/g, "").split(",");
  const b = parts.map(Number);
  if (b.length !== 4 || !b.every(Number.isFinite)) throw new Error(`bbox must be [W, S, E, N] in degrees; got '${Array.isArray(v) ? v.join(",") : v ?? ""}'.`);
  return b;
}

async function pointData(params: Record<string, unknown>, single: boolean): Promise<RetrievedSeries> {
  const lat = num("latitude", params.latitude);
  const lon = num("longitude", params.longitude);
  assertInside(MRMS_GRID, lat, lon);
  const sel = await selectFiles(String(params.product ?? ""), params.startDate, single ? params.endDate ?? params.startDate : params.endDate);
  const files = sel.steps.map((s) => s.file).filter((f): f is StepFile => f !== null);
  const refs = await fetchFiles(files);

  let units: string | undefined;
  let comment: string | undefined;
  const points: [string, number | null][] = [];
  for (const s of sel.steps) {
    if (!s.file) {
      points.push([iso(s.target), null]);
      continue;
    }
    const px = await samplePoint(refs.get(s.file.key)!, MRMS_GRID, lat, lon);
    units ??= unitOf(px.metadata);
    comment ??= px.metadata.GRIB_COMMENT?.replace(/\s*\[[^\]]*\]\s*$/, "");
    points.push([iso(s.file.time), clean(sel.product, px.value)]);
  }
  const missing = sel.steps.filter((s) => !s.file).length;
  const facts = standardNameForMrms(sel.product);
  const variable = String(params.variable ?? "").trim();
  return {
    points,
    units: units ?? facts.units,
    variableName: `${sel.dir}${comment ? ` — ${comment}` : ""}${variable && variable !== sel.product ? ` (requested as ${variable})` : ""}`,
    siteName: `MRMS cell at ${lat}, ${lon}`,
    standard_name: facts.standard_name,
    geometry: { type: "Point", coordinates: [lon, lat] },
    temporal: { start: points[0][0], end: points.at(-1)![0], step: sel.step },
    nodata: { sentinel: null, count: points.filter((p) => p[1] === null).length },
    note:
      `MRMS ${sel.dir} from the AWS archive (noaa-mrms-pds), ${files.length} file(s), nearest 0.01° cell; ` +
      `MRMS sentinels (-999 missing or no echo, -99/-3 no radar coverage) read as null.${missing ? ` ${missing} step(s) have no file in the archive.` : ""}` +
      `${params.format ? ` format=${params.format} has no vendor equivalent: the series is stored as a timeseries artifact.` : ""}`,
  };
}

async function gridData(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const bbox = parseBbox(params.bbox);
  const sel = await selectFiles(String(params.product ?? ""), params.startDate, params.endDate ?? params.startDate);
  const withFile = sel.steps.filter((s) => s.file);
  if (sel.steps.length > 1) {
    throw new Error(
      `grid-data returns one time step, but ${iso(sel.steps[0].target)}..${iso(sel.steps.at(-1)!.target)} spans ${sel.steps.length} ${sel.dir} steps; ` +
        "set endDate = startDate for one grid (or use timeseries-data for a series at a point)."
    );
  }
  const f = withFile[0].file!;
  const refs = await fetchFiles([f]);
  const win = await windowTiff(refs.get(f.key)!, MRMS_GRID, bbox);
  const [w, s, e, n] = win.bbox;
  const meta = tiffMetadata(win.bytes).metadata;
  const comment = meta.GRIB_COMMENT?.replace(/\s*\[[^\]]*\]\s*$/, "");
  const facts = standardNameForMrms(sel.product);
  const variable = String(params.variable ?? "").trim();
  return {
    points: [],
    raw: { __binary__: true, contentType: "image/tiff", bytes: win.bytes },
    geometry: { type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    units: unitOf(meta) ?? facts.units,
    standard_name: facts.standard_name,
    variableName: `${sel.dir}${comment ? ` — ${comment}` : ""}${variable && variable !== sel.product ? ` (requested as ${variable})` : ""}`,
    note:
      `MRMS ${sel.dir} at ${iso(f.time)} (AWS noaa-mrms-pds), ${win.width}×${win.height} native 0.01° cells over [${win.bbox.join(", ")}]; ` +
      `raw MRMS sentinels kept in the grid (-999 missing or no echo, -99/-3 no radar coverage).` +
      `${params.format ? ` format=${params.format} has no vendor equivalent: the window is a GeoTIFF.` : ""}`,
  };
}

async function availableProducts(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const dataset = String(params.dataset ?? "");
  const dirs = (await productDirs()).filter((d) => (dataset === "mrms-qpe") === /QPE/.test(d));
  let rows: Record<string, unknown>[] = dirs.map((d) => ({ ...splitDir(d), directory: d, dataset }));
  if (params.date !== undefined && params.date !== "") {
    const t = parseTime("date", params.date);
    if (t < ARCHIVE_START) throw new Error("The MRMS archive (AWS noaa-mrms-pds) starts 2020-10-14.");
    const day = dayStamp(t);
    // One tiny listing per product (max-keys=1): does it have files on that day, and from when.
    const out: Record<string, unknown>[] = [];
    let i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        const first = (await cachedList(`CONUS/${r.directory}/${day}/`, 6 * HOUR, 1)).keys[0];
        const m = first && /_(\d{8})-(\d{6})\.grib2\.gz$/.exec(first.key);
        out.push({ ...r, date: day, available: !!first, firstFile: first?.key ?? null, firstTime: m ? `${m[1]}T${m[2]}Z` : null });
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    rows = out.sort((a, b) => String(a.directory).localeCompare(String(b.directory)));
  }
  if (!rows.length) throw new Error(`no ${dataset} products in the MRMS archive listing.`);
  return { points: [], raw: rows };
}

export async function retrieveMrms(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  switch (datatype) {
    case "point-data":
      return pointData(params, true);
    case "timeseries-data":
      return pointData(params, false);
    case "grid-data":
      return gridData(params);
    case "available-products":
      return availableProducts(params);
    case "dataset-info":
      return mrmsDatasetInfo(params);
    default:
      throw new Error(`mrms has no datatype '${datatype}'.`);
  }
}
