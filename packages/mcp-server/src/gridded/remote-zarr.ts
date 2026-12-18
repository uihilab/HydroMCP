// Host side of the container's remote cloud-native reads (containers/geo-transform
// src/ops/remote.mjs: Zarr reading lives in the container). A retriever names a
// store — a Zarr v2 store, kerchunk references into HDF5 files, a templated series of
// HDF5/NetCDF4 files, or one file in NetCDF's 64-bit offset format — and a selection; the container fetches only the chunks the
// selection touches and hands back the decoded result:
//
//   remoteInfo      variables / coverage / extent (.zmetadata + coordinate ends)
//   remotePoints    value series at points (nearest cell, or a reach by id / nearest)
//   remoteWindow    a bbox window → GeoTIFF (or NetCDF) bytes
//   remoteZonal     the mean over a polygon or a box, step by step
//   remoteFeatures  a reach/station table (ids, bbox or nearest to points)
//
// plus the parsing and shaping every gridded adapter needs: HydroLang's loosely typed
// params in, the handle contract's shapes out (a series → timeseries, several locations
// → table, a window → raster bytes).

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { callContainer, containerUrl, isUntimed, type OpResponse } from "../geo/remote.ts";
import { sharedBlobRoot } from "../context.ts";
import type { RetrievedSeries } from "../retrievers/usgs.ts";
import { PlanOnly, describeChunkPlan, isPlan } from "../lib/plan.ts";

export type StoreFormat = "zarr" | "kerchunk" | "hdf5-series" | "hdf5" | "netcdf3";

export interface StoreSpec {
  url: string;
  format?: StoreFormat;
  /** hdf5-series: the file template's time axis and what each file holds. */
  series?: {
    start: string;
    end: string;
    step: string;
    variables: string[];
    coords?: { lat?: string; lon?: string; feature?: string; featureCoords?: string[] };
    probe?: string;
  };
  /** Re-fetch cached chunks older than this (vendor may revise). Default: never. */
  ttlHours?: number;
}

/** One store, or several holding consecutive time spans of the same variables. */
export type DatasetSpec = { stores: StoreSpec[] } | StoreSpec;

const flatten = (ds: DatasetSpec): Record<string, unknown> =>
  "stores" in ds ? { stores: ds.stores } : { url: ds.url, format: ds.format ?? "zarr", ...(ds.series ? { series: ds.series } : {}), ...(ds.ttlHours ? { ttlHours: ds.ttlHours } : {}) };

async function op(name: string, params: Record<string, unknown>): Promise<OpResponse> {
  let resp: OpResponse;
  // A dry run (lib/plan.ts): the container counts the chunks and stops before reading them.
  const plan = isPlan() && name !== "raster.remoteZarrInfo";
  try {
    // A read that may run as a job has no chunk cap or decoded-bytes budget: those bound a
    // call's time, and a job has none. The cells one read holds are still bounded.
    const sent = isUntimed() ? { ...params, unbounded: true } : params;
    resp = await callContainer(name, plan ? { ...sent, plan: true } : sent, {});
  } catch (e) {
    const why = (e as Error).name === "AbortError" ? "timed out" : (e as Error).message;
    throw new Error(`gridded data needs the transform container, which is unavailable at ${containerUrl()} (${why}).`);
  }
  if (resp.error) throw new Error(resp.error.message);
  const planned = (resp.summary as { plan?: Parameters<typeof describeChunkPlan>[0] } | undefined)?.plan;
  if (planned) throw new PlanOnly(describeChunkPlan(planned));
  return resp;
}

async function takeOutput(resp: OpResponse): Promise<Buffer> {
  if (!resp.outputRef) throw new Error("the container returned no output");
  const path = join(sharedBlobRoot(), resp.outputRef);
  try {
    return await readFile(path);
  } finally {
    await rm(path, { force: true });
  }
}

// ── ops ──────────────────────────────────────────────────────────────────────────

export interface VariableInfo {
  name: string;
  dims: string[];
  shape: number[];
  chunks: number[];
  dtype: string;
  codec: string | null;
  units: string | null;
  long_name: string | null;
  standard_name?: string | null;
  scale_factor?: number;
  cell_methods?: string;
}

export interface StoreInfo {
  format: StoreFormat;
  stores: number;
  attrs: Record<string, unknown>;
  variables: VariableInfo[];
  time?: { start: string; end: string; count: number; step: string | null };
  grid?: { crs: string; bbox: number[]; [axis: string]: unknown };
  features?: { dim: string; count: number; idVar: string | null; bbox?: number[] };
  files?: { count: number; first: string; last: string; probe?: { bytes: number | null; lastModified: string | null } | null };
  remote?: RemoteStats;
}

export interface RemoteStats {
  requests: number;
  bytes: number;
  cacheHits: number;
  files: number;
}

export async function remoteInfo(ds: DatasetSpec, opts: { variables?: string[]; extent?: boolean | "full"; head?: boolean } = {}): Promise<StoreInfo> {
  return (await op("raster.remoteZarrInfo", { ...flatten(ds), ...opts })).summary as unknown as StoreInfo;
}

/** Size and date of whole files, without opening them. */
export async function remoteHead(urls: string[]): Promise<{ url: string; bytes?: number | null; lastModified?: string | null; missing?: boolean }[]> {
  return ((await op("raster.remoteZarrInfo", { headUrls: urls })).summary as { files: never[] }).files;
}

export interface PointSelection {
  variables: string[];
  points: ({ lat: number; lon: number } | { featureId: number | string } | { index: number })[];
  start?: string;
  end?: string;
  time?: string;
  select?: Record<string, number>;
  maxChunks?: number;
  maxDistanceKm?: number;
  coordsFrom?: StoreSpec & { variable: string };
}

export interface PointResult {
  variables: { name: string; units: string | null; long_name: string | null; cell_methods?: string | null }[];
  times: string[];
  step: string | null;
  points: {
    requested: Record<string, unknown>;
    lat?: number;
    lon?: number;
    featureId?: number;
    index?: number;
    distanceKm?: number;
    cell?: number[];
    select?: Record<string, number>;
    values: Record<string, (number | null)[]>;
  }[];
  chunks: number;
  remote: RemoteStats;
}

export async function remotePoints(ds: DatasetSpec, sel: PointSelection): Promise<PointResult> {
  return (await op("raster.remoteZarrPoint", { ...flatten(ds), ...sel })).summary as unknown as PointResult;
}

export interface WindowSelection {
  variables: string[];
  bbox: number[];
  start?: string;
  end?: string;
  time?: string;
  reduce?: string | Record<string, string>;
  bin?: string;
  stride?: number;
  output?: "geotiff" | "netcdf";
  select?: Record<string, number>;
  maxChunks?: number;
}

export interface WindowSummary {
  variable: string;
  variables: { name: string; units: string | null; long_name: string | null; reduce: string; stats: Record<string, number> }[];
  units: string | null;
  long_name: string | null;
  width: number;
  height: number;
  bands: number;
  crs: string;
  bbox: number[];
  times: (string | null)[];
  steps: number;
  stats: { min?: number; max?: number; mean?: number; valid: number; missing: number };
  chunks: number;
  remote: RemoteStats;
}

export async function remoteWindow(ds: DatasetSpec, sel: WindowSelection): Promise<{ bytes: Buffer; summary: WindowSummary; dtype: string }> {
  const resp = await op("raster.remoteZarrWindow", { ...flatten(ds), ...sel });
  return { bytes: await takeOutput(resp), summary: resp.summary as unknown as WindowSummary, dtype: String(resp.descriptor?.dtype ?? "image/tiff") };
}

export interface ZonalSelection {
  variables: string[];
  /** GeoJSON with a Polygon or MultiPolygon in lon/lat; or `bbox`. */
  polygon?: unknown;
  bbox?: number[];
  start?: string;
  end?: string;
  select?: Record<string, number>;
  maxChunks?: number;
}

export interface ZonalResult {
  variables: { name: string; units: string | null; long_name: string | null; cell_methods?: string | null }[];
  times: string[];
  step: string | null;
  values: Record<string, (number | null)[]>;
  /** The cells the mean is of, the ground they cover (km2) and the box of their centres. */
  cells: number;
  window: { width: number; height: number };
  areaKm2: number;
  bbox: number[];
  weighted: string;
  /** The area held no cell centre, and the cell nearest its middle was taken. */
  nearest?: boolean;
  /** The area reaches off the grid, whose extent this is [west, south, east, north]: the part off it has no cells. */
  beyond?: number[];
  /** The fewest cells with a value at any one step, a variable. */
  fewestCells: Record<string, number>;
  chunks: number;
  remote: RemoteStats;
}

/** The mean of gridded variables over a polygon or a box, at every step. */
export async function remoteZonal(ds: DatasetSpec, sel: ZonalSelection): Promise<ZonalResult> {
  return (await op("raster.remoteZarrZonal", { ...flatten(ds), ...sel })).summary as unknown as ZonalResult;
}

export interface FeatureSelection {
  variables: string[];
  featureIds?: (number | string)[];
  bbox?: number[];
  points?: { lat: number; lon: number }[];
  start?: string;
  end?: string;
  time?: string;
  reduce?: string | Record<string, string>;
  bin?: string;
  stride?: number;
  maxFeatures?: number;
  maxChunks?: number;
  coordsFrom?: StoreSpec & { variable: string };
}

export interface FeatureSummary {
  variables: { name: string; units: string | null; long_name: string | null }[];
  features: number;
  steps: number;
  rows: number;
  valid: number;
  start: string | null;
  end: string | null;
  columns: string[];
  chunks: number;
  notes?: string[];
  remote: RemoteStats;
}

export async function remoteFeatures(ds: DatasetSpec, sel: FeatureSelection): Promise<{ rows: Record<string, unknown>[]; summary: FeatureSummary }> {
  const resp = await op("raster.remoteZarrFeatures", { ...flatten(ds), ...sel });
  const rows = JSON.parse((await takeOutput(resp)).toString("utf8")) as Record<string, unknown>[];
  return { rows, summary: resp.summary as unknown as FeatureSummary };
}

// ── params in ────────────────────────────────────────────────────────────────────

export function num(v: unknown, name: string): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (v === undefined || v === null || v === "" || !Number.isFinite(n)) throw new Error(`${name} must be a number (got ${JSON.stringify(v)})`);
  return n;
}

/** A list param: an array, or comma-separated text. */
export function listOf(v: unknown): string[] {
  if (v === undefined || v === null || v === "") return [];
  return (Array.isArray(v) ? v : String(v).split(",")).map((s) => String(s).trim()).filter(Boolean);
}

/** [west, south, east, north] from an array or "w,s,e,n" text. */
export function bboxOf(v: unknown): [number, number, number, number] {
  const parts = Array.isArray(v) ? v : String(v ?? "").split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 4) throw new Error(`bbox must be [west, south, east, north] (got ${JSON.stringify(v)})`);
  const [w, s, e, n] = parts.map((x, i) => num(x, `bbox[${i}]`));
  if (w > e || s > n) throw new Error(`bbox must be [west, south, east, north] with west <= east and south <= north (got ${JSON.stringify(v)})`);
  if (s < -90 || n > 90 || w < -180 || e > 180) throw new Error(`bbox is not in degrees (got ${JSON.stringify(v)})`);
  return [w, s, e, n];
}

/** Locations as "lat,lon;lat,lon", [[lat, lon], ...] or [{lat, lon}, ...]. */
export function locationsOf(v: unknown): { lat: number; lon: number }[] {
  let pairs: unknown[];
  if (Array.isArray(v)) {
    pairs = v.length === 2 && v.every((x) => typeof x === "number") ? [v] : v;
  } else {
    pairs = String(v ?? "").split(/[;|]/).map((s) => s.trim()).filter(Boolean).map((s) => s.split(/[,\s]+/));
  }
  const out = pairs.map((p, i) => {
    if (p && typeof p === "object" && !Array.isArray(p)) {
      const o = p as Record<string, unknown>;
      return { lat: num(o.lat ?? o.latitude, `locations[${i}].lat`), lon: num(o.lon ?? o.longitude, `locations[${i}].lon`) };
    }
    const a = p as unknown[];
    if (!Array.isArray(a) || a.length !== 2) throw new Error(`locations must be 'lat,lon;lat,lon' (got ${JSON.stringify(v)})`);
    return { lat: num(a[0], `locations[${i}] latitude`), lon: num(a[1], `locations[${i}] longitude`) };
  });
  if (!out.length) throw new Error("locations must name at least one 'lat,lon'");
  for (const [i, p] of out.entries()) {
    if (Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) throw new Error(`locations[${i}] (${p.lat}, ${p.lon}) is not a latitude,longitude pair`);
  }
  return out;
}

/** An ISO date/time → epoch ms (date-only means 00:00 UTC; no zone means UTC). */
export function timeOf(v: unknown, name: string): number {
  const s = String(v ?? "").trim();
  if (!s) throw new Error(`${name} is required`);
  const text = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}T00:00:00Z` : /(Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : `${s}Z`;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`${name} '${s}' is not an ISO date/time`);
  return ms;
}

export const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

/** startDate/endDate → [startMs, endMs] (endDate defaults to startDate). */
export function rangeOf(params: Record<string, unknown>, startKey = "startDate", endKey = "endDate"): [number, number] {
  const a = timeOf(params[startKey], startKey);
  const end = params[endKey];
  // A date with no time ends the range at the end of that day, as a date-only end means.
  const dateOnly = typeof end === "string" && /^(\d{4}-\d{2}-\d{2}|\d{8})$/.test(end.trim());
  const b = end === undefined || end === "" ? a : timeOf(end, endKey) + (dateOnly ? 86_399_000 : 0);
  if (b < a) throw new Error(`${endKey} is before ${startKey}`);
  return [a, b];
}

/** Refuse a range outside [first, last] with the coverage in the message. */
export function assertCoverage(label: string, [a, b]: [number, number], first: number, last: number): void {
  if (b < first || a > last) {
    throw new Error(`${label} covers ${iso(first)} to ${iso(last)}; ${iso(a)} .. ${iso(b)} is outside it`);
  }
}

/** HydroLang's timeStep (1H, 3H, 6H, 12H, 1D) → ISO-8601 bin. */
export function binOf(timeStep: unknown): string | undefined {
  if (timeStep === undefined || timeStep === null || timeStep === "") return undefined;
  const m = /^(\d+)\s*([HD])$/i.exec(String(timeStep).trim());
  if (!m) throw new Error(`timeStep must be like 1H, 3H, 6H, 12H or 1D (got '${timeStep}')`);
  return m[2].toUpperCase() === "D" ? `P${m[1]}D` : `PT${m[1]}H`;
}

// ── results out ──────────────────────────────────────────────────────────────────

export interface VarMeta {
  units?: string;
  standard_name?: string;
  cf_standard_name?: string;
  name?: string;
}

/** One point, one variable → a timeseries result. */
export function seriesOf(res: PointResult, variable: string, meta: VarMeta, opts: { siteName: string; note?: string; step?: string }): RetrievedSeries {
  const p = res.points[0];
  const values = p.values[variable] ?? [];
  const points = res.times.map((t, i) => [t, values[i] ?? null] as const);
  const lat = p.lat ?? Number((p.requested as { lat?: number }).lat);
  const lon = p.lon ?? Number((p.requested as { lon?: number }).lon);
  const missing = values.filter((v) => v === null).length;
  return {
    points,
    units: meta.units ?? res.variables.find((v) => v.name === variable)?.units ?? undefined,
    variableName: meta.name ?? variable,
    standard_name: meta.standard_name,
    cf_standard_name: meta.cf_standard_name,
    siteName: opts.siteName,
    geometry: Number.isFinite(lat) && Number.isFinite(lon) ? { type: "Point", coordinates: [lon, lat] } : undefined,
    temporal: points.length ? { start: points[0][0], end: points[points.length - 1][0], step: opts.step ?? res.step ?? "" } : undefined,
    ...(missing ? { nodata: { sentinel: null, count: missing } } : {}),
    note: opts.note,
  };
}

/** Points × variables → long table rows: one per (location, time). */
export function rowsOf(res: PointResult, variables: string[], extra: (p: PointResult["points"][number], i: number) => Record<string, unknown> = () => ({})): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  res.points.forEach((p, i) => {
    const base = { location: i + 1, ...extra(p, i), latitude: p.lat ?? null, longitude: p.lon ?? null };
    res.times.forEach((t, k) => {
      const row: Record<string, unknown> = { ...base, time: t };
      for (const v of variables) row[v] = p.values[v]?.[k] ?? null;
      rows.push(row);
    });
  });
  return rows;
}

const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  return [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}

/** Rows → a table result, as CSV text when asked, JSON rows otherwise. */
export function tableOf(rows: Record<string, unknown>[], format: unknown, note: string, extra: Partial<RetrievedSeries> = {}): RetrievedSeries {
  if (!rows.length) throw new Error("no data: the selection matched no values");
  const raw = format === "csv" ? { __binary__: true, contentType: "text/csv", bytes: Buffer.from(toCsv(rows), "utf8") } : rows;
  return { points: [], raw, note, ...extra };
}

/** Window bytes → a raster result the store keeps as a handle. */
export function rasterOf(w: { bytes: Buffer; summary: WindowSummary; dtype: string }, meta: VarMeta, note: string): RetrievedSeries {
  const [west, south, east, north] = w.summary.bbox ?? [];
  const geo = [west, south, east, north].every(Number.isFinite)
    ? { type: "Polygon", coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] }
    : undefined;
  return {
    points: [],
    raw: { __binary__: true, contentType: w.dtype, bytes: w.bytes },
    // Several variables in one raster have no single unit: the caller passes units: undefined.
    units: "units" in meta ? meta.units : w.summary.units ?? undefined,
    variableName: meta.name ?? w.summary.variable,
    standard_name: meta.standard_name,
    cf_standard_name: meta.cf_standard_name,
    ...(w.summary.crs === "EPSG:4326" && geo ? { geometry: geo } : {}),
    note,
  };
}

/** "123 KB" style byte counts for notes. */
export const bytesLabel = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(0)} KB` : `${n} B`);

/** What a read cost, for the reply note. */
export function costNote(r: { chunks?: number; remote?: RemoteStats }): string {
  const s = r.remote;
  if (!s) return "";
  const fetched = s.requests ? `${s.requests} request(s), ${bytesLabel(s.bytes)}` : "no new requests";
  return `Read ${r.chunks ?? "?"} chunk(s): ${fetched}${s.cacheHits ? `, ${s.cacheHits} from cache` : ""}${s.files ? `, ${s.files} file(s) opened` : ""}.`;
}
