// The data card: what a stored result is, as a card in the conversation. Every word a
// card shows is made here, from fixed tables of key names and formats: the page only
// lays out what it is given. The card reads it by calling describe_handle with `part`, which is
// not described, so the model's view of the tools is unchanged.

import type { ArtifactKind, HandleDescriptor, InvocationRecord } from "@hydromcp/workspace-store";
import { parseHandle } from "@hydromcp/workspace-store";
import type { ServerContext } from "../context.ts";
import { figure, type MapLayer } from "../map/picture.ts";
import { QUANTITIES } from "../lib/standard-names.ts";
import { shownUnits } from "../tools/map.ts";

export const DATA_VIEW = "ui://hydromcp/data.html";
/** Stored results as MCP resources, read by a host for a card's Download. */
export const ARTIFACT_URI = "hydro://artifact/{id}/{name}";
/** A stored result's file as a resource: its id, and the file's name, which a host may save it by. */
export const artifactUri = (handle: string, name: string): string => `hydro://artifact/${parseHandle(handle).artifactId}/${encodeURIComponent(name)}`;

type Pair = [string, string];

export interface DataCard {
  handle: string;
  kind: ArtifactKind;
  /** Its kind in a word: Series, Raster, Vector, Table, Model, File. */
  kindName: string;
  /** What the data is: its quantity or variable, or its kind. */
  title: string;
  /** Where it came from: the source and place, or the op or function that made it. */
  from?: string;
  /** The one figure the folded row shows. */
  figure?: string;
  keys: Pair[];
  /** Below the rule: Source or Made by, From, Handle. */
  about: Pair[];
  /** What the card offers: a preview to read, a map, a chart. */
  preview: boolean;
  map: boolean;
  chart: boolean;
}

export type Preview =
  | { type: "series"; points: [number, number | null][]; min: number; max: number }
  | { type: "raster"; png: string; width: number; height: number; legend: { colours: number[][]; vmin: string; vmax: string } | { classes: { label: string; color: number[] }[] }; keys: Pair[] }
  | { type: "vector"; width: number; height: number; paths: { d: string; area: boolean }[]; points: [number, number][]; keys: Pair[] }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "none" };

// ── words and numbers ─────────────────────────────────────────────────────────

const KIND_NAME: Record<ArtifactKind, string> = { timeseries: "Series", raster: "Raster", vector: "Vector", table: "Table", model: "Model", artifact: "File" };

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** A quantity's name: its label in the vocabulary, or its key with spaces. */
function quantityName(standard: string | undefined): string | undefined {
  if (!standard || standard === "unknown") return undefined;
  if (standard.startsWith("unknown:")) return standard.slice(8).replace(/_/g, " ") || undefined;
  const def = (QUANTITIES as Record<string, { label?: string }>)[standard];
  return capital(def?.label ?? standard.replace(/_/g, " "));
}

export const number = (v: unknown): string | undefined => (typeof v === "number" && Number.isFinite(v) ? figure(v) : undefined);
const count = (v: unknown): string | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.round(v).toLocaleString("en-US") : undefined);

export function bytes(n: unknown): string | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${Number(v.toPrecision(v < 10 ? 2 : 3))} ${units[i]}`;
}

/** A date, and its time when the time is not midnight. */
export function when(s: unknown): string | undefined {
  if (typeof s !== "string" || !s) return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(s);
  if (!m) return s;
  return m[2] && m[2] !== "00:00" ? `${m[1]} ${m[2]}` : m[1];
}

/** A period: its dates, and its times only when it starts and ends on the same day. */
export function period(start: unknown, end: unknown): string | undefined {
  const a = when(start), b = when(end);
  if (!a) return undefined;
  if (!b || b === a) return a;
  const day = (s: string) => s.slice(0, 10);
  return day(a) === day(b) ? `${a} – ${b.slice(11)}` : `${day(a)} – ${day(b)}`;
}

const DURATION_UNITS: Record<string, [string, string]> = { Y: ["year", "years"], M: ["month", "months"], W: ["week", "weeks"], D: ["day", "days"], H: ["hour", "hours"], MIN: ["min", "min"], S: ["s", "s"] };

/** An ISO 8601 duration as words: PT1H "1 hour", P1D "1 day", PT15M "15 min". */
export function step(s: unknown): string | undefined {
  if (typeof s !== "string" || !s) return undefined;
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s);
  if (!m || m.slice(1).every((x) => x === undefined)) return s;
  const parts = (["Y", "M", "W", "D", "H", "MIN", "S"] as const)
    .map((u, i) => [u, m[i + 1]] as const)
    .filter(([, v]) => v !== undefined)
    .map(([u, v]) => `${v} ${DURATION_UNITS[u][Number(v) === 1 ? 0 : 1]}`);
  return parts.join(" ");
}

const degree = (v: number): string => String(Number(v.toFixed(Math.abs(v) < 100 ? 4 : 3)));

/** A box in lon/lat as its corners: west, south to east, north. */
export function area(b: unknown): string | undefined {
  if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => typeof v === "number" && Number.isFinite(v))) return undefined;
  const [w, s, e, n] = b as number[];
  return `${degree(s)}, ${degree(w)} to ${degree(n)}, ${degree(e)}`;
}

/** A point's place: lat, lon. */
function place(g: HandleDescriptor["geometry"]): string | undefined {
  if (g?.type !== "Point" || !Array.isArray(g.coordinates)) return undefined;
  const [lon, lat] = g.coordinates as number[];
  return typeof lat === "number" && typeof lon === "number" ? `${degree(lat)}, ${degree(lon)}` : undefined;
}

const percent = (f: unknown): string | undefined => (typeof f === "number" && Number.isFinite(f) ? `${Number((100 * f).toPrecision(3))}%` : undefined);

const FORMATS: [RegExp, string][] = [
  [/tiff/i, "GeoTIFF"], [/grib/i, "GRIB"], [/netcdf|x-nc|\bnc\b|hdf/i, "NetCDF"], [/zarr/i, "Zarr"], [/geo\+json/i, "GeoJSON"],
  [/zip/i, "Zip"], [/png/i, "PNG"], [/vega/i, "Vega-Lite"], [/csv/i, "CSV"], [/json/i, "JSON"],
];
const formatOf = (d: HandleDescriptor): string | undefined => {
  const label = (d.preview as { format?: unknown } | undefined)?.format;
  if (typeof label === "string") return label;
  return d.dtype && !/^float|^int/.test(d.dtype) ? FORMATS.find(([re]) => re.test(d.dtype!))?.[1] ?? d.dtype : undefined;
};

const list = (v: unknown, most = 4): string | undefined => {
  if (!Array.isArray(v) || !v.length) return undefined;
  const shown = v.slice(0, most).map(String).join(", ");
  return v.length > most ? `${shown} +${v.length - most}` : shown;
};

/** Pairs whose values are known, in the order given. */
const known = (pairs: [string, string | undefined][]): Pair[] => pairs.filter((p): p is Pair => p[1] !== undefined && p[1] !== "");

// ── where it came from ────────────────────────────────────────────────────────

/** A retrieval's place, from its params: a site or station, a point, or a box. */
const SITE = /^(site|sites|siteid|site_no|station|stations|stationid|station_code|stationreference|location|locationid|gauge|monitoring_location_id|wigos_station_identifier|id)$/i;
function placeOf(params: Record<string, unknown>): string | undefined {
  const site = Object.entries(params).find(([k, v]) => SITE.test(k) && (typeof v === "string" || typeof v === "number" || (Array.isArray(v) && v.length)));
  if (site) return Array.isArray(site[1]) ? list(site[1], 2) : String(site[1]);
  const lat = params.latitude ?? params.lat, lon = params.longitude ?? params.lon;
  if ((typeof lat === "number" || typeof lat === "string") && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))) return `${degree(Number(lat))}, ${degree(Number(lon))}`;
  return undefined;
}

interface Origin {
  from?: string;
  about: [string, string | undefined][];
  /** The handles it was made from. */
  inputs?: string[];
}

/** What the session's record of the call that stored it says: the source, or the op or function. */
function originOf(d: HandleDescriptor, call: InvocationRecord | undefined): Origin {
  const p = (call?.params ?? {}) as Record<string, unknown>;
  if (call?.tool === "retrieve_data" && typeof p.source === "string") {
    const source = p.source.length <= 6 ? p.source.toUpperCase() : p.source;
    const where = placeOf((p.params ?? {}) as Record<string, unknown>);
    return { from: [source, where].filter(Boolean).join(" · "), about: [["Source", `${source} ${p.datatype ?? ""}`.trim()]], inputs: call.input_handles };
  }
  const made =
    call?.tool === "run_geo_op" ? (typeof p.op === "string" ? p.op : undefined)
    : call?.tool === "invoke_analysis_function" ? (typeof p.id === "string" ? p.id : undefined)
    : call?.tool && call.tool !== "file_bridge.import" ? call.tool
    : call?.tool === "file_bridge.import" ? "Upload"
    : d.method;
  return { from: made, about: [["Made by", made]], inputs: call?.input_handles };
}

/** The call that stored a result: its provenance id in its session's record. */
async function callOf(ctx: ServerContext, d: HandleDescriptor): Promise<InvocationRecord | undefined> {
  if (!d.provenance_id) return undefined;
  const session = await ctx.store.sessionOf(d.handle).catch(() => undefined);
  if (!session) return undefined;
  return (await ctx.store.lineage(session)).find((r) => String(r.invocation_id) === String(d.provenance_id));
}

// ── the card ──────────────────────────────────────────────────────────────────

const summary = (d: HandleDescriptor): Record<string, number> => d.summary ?? {};
const preview = (d: HandleDescriptor): Record<string, unknown> => (d.preview && typeof d.preview === "object" && !Array.isArray(d.preview) ? (d.preview as Record<string, unknown>) : {});

/** A raster's width × height, from its shape (rows, columns). */
const cells = (shape: number[] | undefined): string | undefined => (shape && shape.length >= 2 ? `${count(shape[shape.length - 1])} × ${count(shape[shape.length - 2])}` : undefined);

/** A stored table's rows: an array's length, or its record count. */
const rowsOf = (d: HandleDescriptor): number | undefined => d.shape?.[0] ?? summary(d).rows ?? summary(d).count;

/** What the store counts of any payload, which say nothing of a model. */
const STORE_COUNTS = new Set(["keys", "bytes", "count", "missing"]);

/** The keys of each kind, in order. */
function keysOf(d: HandleDescriptor): Pair[] {
  const s = summary(d), p = preview(d), units = shownUnits(d.units);
  switch (d.kind) {
    case "timeseries":
      return known([
        ["Units", units],
        ["Period", period(d.temporal?.start, d.temporal?.end)],
        ["Step", step(d.temporal?.step)],
        ["Points", count(s.count ?? d.shape?.[0])],
        ["Coverage", percent(d.coverage?.fraction)],
        ["Min", number(s.min)],
        ["Mean", number(s.mean)],
        ["Max", number(s.max)],
        ["Location", place(d.geometry)],
        ["Datum", d.vertical_datum],
      ]);
    case "raster":
      return known([
        ["Variable", typeof p.variable === "string" ? p.variable : undefined],
        ["Units", units],
        ["Size", cells(d.shape)],
        ["CRS", d.crs],
        ["Format", formatOf(d)],
        ["File", bytes(s.bytes)],
      ]);
    case "vector":
      return known([
        ["Features", count(s.features)],
        ["Geometry", list(p.geometryTypes)],
        ["Fields", list(p.properties)],
        ["CRS", d.crs],
        ["Area", area(p.bbox)],
        ["File", bytes(s.bytes)],
      ]);
    case "table": {
      const first = Array.isArray(d.preview) ? d.preview.find((r) => r && typeof r === "object" && !Array.isArray(r)) : undefined;
      return known([
        ["Rows", count(rowsOf(d))],
        ["Columns", first ? count(Object.keys(first as object).length) : undefined],
        ["Units", units],
      ]);
    }
    case "model":
      return known([
        ...Object.entries(s).filter(([k]) => !STORE_COUNTS.has(k)).slice(0, 7).map(([k, v]): [string, string | undefined] => [k, number(v)]),
        ["Units", units],
      ]);
    default:
      return known([
        ["Format", formatOf(d)],
        ["File", bytes(s.bytes)],
      ]);
  }
}

/** The folded row's figure, for each kind. */
function figureOf(d: HandleDescriptor): string | undefined {
  const s = summary(d);
  switch (d.kind) {
    case "timeseries":
      return period(d.temporal?.start, d.temporal?.end) ?? (count(s.count) && `${count(s.count)} points`);
    case "raster":
      return cells(d.shape) ?? bytes(s.bytes);
    case "vector":
      return s.features !== undefined ? `${count(s.features)} ${s.features === 1 ? "feature" : "features"}` : undefined;
    case "table": {
      const n = rowsOf(d);
      return n !== undefined ? `${count(n)} ${n === 1 ? "row" : "rows"}` : undefined;
    }
    default:
      return bytes(s.bytes);
  }
}

const spatial = (d: HandleDescriptor): boolean => d.kind === "raster" || d.kind === "vector" || (d.kind === "artifact" && /geo\+json/.test(d.dtype ?? ""));

/** The card of a stored result. */
export async function dataCard(ctx: ServerContext, handle: string): Promise<DataCard> {
  const d = await ctx.store.getDescriptor(handle);
  const origin = originOf(d, await callOf(ctx, d).catch(() => undefined));
  const p = preview(d);
  const title =
    quantityName(d.standard_name) ??
    (typeof p.variable === "string" ? p.variable : undefined) ??
    (typeof p.filename === "string" ? p.filename : undefined) ??
    origin.from ??
    KIND_NAME[d.kind];
  const inputs = d.derived_from?.length ? d.derived_from : origin.inputs;
  const from = inputs?.length ? list(inputs, 3) : undefined;
  return {
    handle: d.handle,
    kind: d.kind,
    kindName: KIND_NAME[d.kind],
    title,
    ...(origin.from && origin.from !== title ? { from: origin.from } : {}),
    ...(figureOf(d) ? { figure: figureOf(d) } : {}),
    keys: keysOf(d).slice(0, 8),
    about: known([...origin.about, ["From", from], ["Handle", d.handle]]),
    preview: d.kind === "timeseries" || d.kind === "table" || spatial(d),
    map: spatial(d),
    chart: d.kind === "timeseries" || d.kind === "table",
  };
}

// ── the preview ───────────────────────────────────────────────────────────────

/** The most points a sparkline is drawn with: pairs of the lowest and highest in each bucket. */
const SPARK_POINTS = 240;

/** A series' points as [time in ms, value], from the shapes the store keeps. */
function seriesPoints(payload: unknown): [number, number | null][] {
  const rows = Array.isArray(payload) ? payload : Array.isArray((payload as { data?: unknown })?.data) ? (payload as { data: unknown[] }).data : [];
  const out: [number, number | null][] = [];
  rows.forEach((r, i) => {
    const [t, v] = Array.isArray(r) ? [r[0], r[r.length - 1]] : r && typeof r === "object" ? [(r as Record<string, unknown>).t ?? (r as Record<string, unknown>).time, (r as Record<string, unknown>).v ?? (r as Record<string, unknown>).value] : [i, r];
    const time = typeof t === "number" ? t : Date.parse(String(t));
    out.push([Number.isFinite(time) ? time : i, typeof v === "number" && Number.isFinite(v) ? v : null]);
  });
  return out;
}

/** A series thinned for a sparkline: each bucket's lowest and highest, in time order, and its gaps. */
export function sparkline(payload: unknown, most = SPARK_POINTS): { points: [number, number | null][]; min: number; max: number } | null {
  const all = seriesPoints(payload);
  const values = all.map((p) => p[1]).filter((v): v is number => v !== null);
  if (!values.length) return null;
  const min = Math.min(...values), max = Math.max(...values);
  if (all.length <= most) return { points: all, min, max };
  const size = Math.ceil(all.length / (most / 2));
  const points: [number, number | null][] = [];
  for (let i = 0; i < all.length; i += size) {
    const bucket = all.slice(i, i + size);
    const real = bucket.filter((p) => p[1] !== null);
    if (!real.length) {
      points.push([bucket[0][0], null]);
      continue;
    }
    const lo = real.reduce((a, b) => ((b[1] as number) < (a[1] as number) ? b : a));
    const hi = real.reduce((a, b) => ((b[1] as number) > (a[1] as number) ? b : a));
    points.push(...(lo[0] <= hi[0] ? [lo, hi] : [hi, lo]).filter((p, j, a) => j === 0 || p !== a[0]));
  }
  return { points, min, max };
}

const CELL_MAX = 40;
const cell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : typeof v === "number" ? (number(v) ?? String(v)) : String(v);
  return s.length > CELL_MAX ? `${s.slice(0, CELL_MAX - 1)}…` : s;
};

/** A table's first rows and columns. */
export function tablePreview(payload: unknown, rows = 5, columns = 6): Preview {
  const records = Array.isArray(payload) ? payload : [];
  const objects = records.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r));
  if (objects.length) {
    const names = [...new Set(objects.slice(0, 50).flatMap((r) => Object.keys(r)))].slice(0, columns);
    return { type: "table", columns: names, rows: objects.slice(0, rows).map((r) => names.map((n) => cell(r[n]))) };
  }
  if (records.length && records.every(Array.isArray)) {
    const width = Math.min(columns, Math.max(...records.slice(0, rows).map((r) => (r as unknown[]).length)));
    return { type: "table", columns: [], rows: records.slice(0, rows).map((r) => (r as unknown[]).slice(0, width).map(cell)) };
  }
  return { type: "none" };
}

/** Projects lon/lat into a box of `side` px on its longer edge, in Web Mercator, as the map does. */
function projector(bounds: [number, number, number, number], side: number) {
  const R = 6378137, MAX = 85.0511287798;
  const x = (lon: number) => (R * lon * Math.PI) / 180;
  const y = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (Math.max(-MAX, Math.min(MAX, lat)) * Math.PI) / 360));
  const [w, s, e, n] = bounds;
  const spanX = Math.max(x(e) - x(w), 1e-9), spanY = Math.max(y(n) - y(s), 1e-9);
  const k = side / Math.max(spanX, spanY);
  const width = Math.max(1, Math.round(spanX * k)), height = Math.max(1, Math.round(spanY * k));
  return { width, height, at: (lon: number, lat: number): [number, number] => [Math.round((x(lon) - x(w)) * k * 10) / 10, Math.round((y(n) - y(lat)) * k * 10) / 10] };
}

type Geometry = { type: string; coordinates?: unknown; geometries?: Geometry[] };

/** A vector's outlines as SVG paths, at the size of the card's preview. */
export function outline(layer: Extract<MapLayer, { kind: "vector" }>, side = 240): Extract<Preview, { type: "vector" }> {
  const { width, height, at } = projector(layer.bounds, side);
  const paths: { d: string; area: boolean }[] = [];
  const points: [number, number][] = [];
  const ring = (coords: number[][]): string => {
    let d = "";
    let last = "";
    for (const [lon, lat] of coords) {
      const [px, py] = at(lon, lat);
      const here = `${px},${py}`;
      if (here === last) continue;
      d += `${d ? "L" : "M"}${here}`;
      last = here;
    }
    return d;
  };
  const draw = (g: Geometry | null | undefined): void => {
    if (!g) return;
    const c = g.coordinates as never;
    switch (g.type) {
      case "Point": points.push(at((c as number[])[0], (c as number[])[1])); break;
      case "MultiPoint": for (const p of c as number[][]) points.push(at(p[0], p[1])); break;
      case "LineString": paths.push({ d: ring(c), area: false }); break;
      case "MultiLineString": for (const l of c as number[][][]) paths.push({ d: ring(l), area: false }); break;
      case "Polygon": paths.push({ d: (c as number[][][]).map((r) => `${ring(r)}Z`).join(""), area: true }); break;
      case "MultiPolygon": for (const poly of c as number[][][][]) paths.push({ d: poly.map((r) => `${ring(r)}Z`).join(""), area: true }); break;
      case "GeometryCollection": for (const sub of g.geometries ?? []) draw(sub); break;
    }
  };
  for (const f of layer.geojson.features) draw(f.geometry as Geometry);
  return { type: "vector", width, height, paths, points: points.slice(0, 2000), keys: known([["Area", area(layer.bounds)]]) };
}

/** A raster's picture and legend, as the map draws it, and what reading it found. */
export function rasterPreview(layer: Extract<MapLayer, { kind: "raster" }>): Extract<Preview, { type: "raster" }> {
  const legend = layer.classes
    ? { classes: layer.classes.map((c) => ({ label: c.label, color: c.color })) }
    : { colours: layer.colours ?? [], vmin: number(layer.vmin) ?? "", vmax: number(layer.vmax) ?? "" };
  const extra = layer as unknown as { time?: string; variable?: string };
  return {
    type: "raster",
    png: layer.png,
    width: layer.width,
    height: layer.height,
    legend,
    keys: known([
      ["Time", when(extra.time)],
      ["Min", layer.classes ? undefined : number(layer.stats?.min)],
      ["Max", layer.classes ? undefined : number(layer.stats?.max)],
      ["Classes", layer.classes ? count(layer.classes.length) : undefined],
      ["Area", area(layer.bounds)],
    ]),
  };
}

/** The keys of a raster or vector once read, in order: those of its descriptor and those the
 *  reading found, eight at most. */
const READ_ORDER: Record<string, string[]> = {
  raster: ["Variable", "Units", "Time", "Min", "Max", "Classes", "Size", "CRS", "Area", "Format", "File"],
  vector: ["Features", "Geometry", "Fields", "CRS", "Area", "File"],
};
function merged(kind: string, stored: Pair[], read: Pair[]): Pair[] {
  const all = new Map([...stored, ...read]);
  return (READ_ORDER[kind] ?? []).filter((k) => all.has(k)).map((k): Pair => [k, all.get(k)!]).slice(0, 8);
}

/** The preview of a stored result; `layer` reads a raster or vector as the map does. */
export async function dataPreview(ctx: ServerContext, handle: string, layer: (handle: string) => Promise<MapLayer>): Promise<Preview> {
  const d = await ctx.store.getDescriptor(handle);
  if (d.kind === "timeseries") {
    const line = sparkline(await ctx.get(handle));
    return line ? { type: "series", ...line } : { type: "none" };
  }
  if (d.kind === "table") return tablePreview(await ctx.get(handle));
  if (spatial(d)) {
    const l = await layer(handle);
    const shown = l.kind === "raster" ? rasterPreview(l) : outline(l);
    return { ...shown, keys: merged(l.kind, keysOf(d), shown.keys) };
  }
  return { type: "none" };
}

// ── the file ──────────────────────────────────────────────────────────────────

const EXTENSIONS: [RegExp, string, string][] = [
  [/tiff/i, "tif", "image/tiff"], [/grib/i, "grib2", "application/x-grib2"], [/netcdf|x-nc|hdf/i, "nc", "application/x-netcdf"],
  [/zarr/i, "zarr.zip", "application/zip"], [/geo\+json/i, "geojson", "application/geo+json"], [/zip/i, "zip", "application/zip"],
  [/png/i, "png", "image/png"], [/vega/i, "vl.json", "application/json"], [/csv/i, "csv", "text/csv"],
];

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Records as CSV, every key a column; null if they aren't records. */
export function recordsCsv(payload: unknown): string | null {
  if (!Array.isArray(payload) || !payload.length || !payload.every((r) => r && typeof r === "object" && !Array.isArray(r))) return null;
  const names = [...new Set(payload.flatMap((r) => Object.keys(r as object)))];
  return [names.map(csvCell).join(","), ...payload.map((r) => names.map((n) => csvCell((r as Record<string, unknown>)[n])).join(","))].join("\n") + "\n";
}

/** A series as CSV: time and value. */
export function seriesCsv(payload: unknown): string {
  const rows = Array.isArray(payload) ? payload : Array.isArray((payload as { data?: unknown })?.data) ? (payload as { data: unknown[] }).data : [];
  return ["time,value", ...rows.map((r) => (Array.isArray(r) ? `${csvCell(r[0])},${csvCell(r[r.length - 1])}` : r && typeof r === "object" ? recordsCsv([r])!.split("\n")[1] : csvCell(r)))].join("\n") + "\n";
}

export interface DataFile {
  name: string;
  mimeType: string;
  text?: string;
  bytes?: Buffer;
}

/** A stored result as the file a user downloads: a series or a table as CSV, a raster or a
 *  vector as the file it is stored as, anything else as stored. */
export async function dataFile(ctx: ServerContext, handle: string): Promise<DataFile> {
  const out = await ctx.files.exportFile(handle);
  const d = out.descriptor;
  const id = parseHandle(handle).artifactId;
  if (out.encoding === "json") {
    const payload = await ctx.get(handle);
    if (d.kind === "timeseries") return { name: `${id}.csv`, mimeType: "text/csv", text: seriesCsv(payload) };
    const csv = d.kind === "table" ? recordsCsv(payload) : null;
    if (csv) return { name: `${id}.csv`, mimeType: "text/csv", text: csv };
    const geo = d.kind === "vector" || /geo\+json/.test(d.dtype ?? "");
    return { name: `${id}.${geo ? "geojson" : "json"}`, mimeType: geo ? "application/geo+json" : "application/json", text: out.bytes.toString("utf8") };
  }
  const recorded = (d.preview as { filename?: unknown } | undefined)?.filename;
  const [, ext, mime] = EXTENSIONS.find(([re]) => re.test(d.dtype ?? "")) ?? [null, out.suggestedFilename.split(".").pop() ?? "bin", "application/octet-stream"];
  return { name: typeof recorded === "string" ? recorded : `${id}.${ext}`, mimeType: mime, bytes: out.bytes };
}
