// Native HRRR retrieval (NOAA High-Resolution Rapid Refresh, 3 km CONUS), from the AWS
// archive noaa-hrrr-bdp-pds (2014-07-30 on; NOMADS keeps only ~2 days, so HydroLang's
// NOMADS 'hrrr-analysis' could never reach history).
//
// Files: hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrf{sfc|prs|nat|subh}f{FF}.grib2 (~100-600 MB),
// each with a wgrib2 .idx. A request never downloads a file: it reads the .idx, then
// fetches ONE GRIB2 message (one variable at one level, ~0.05-4 MB, the whole CONUS field)
// with an HTTP Range, through the gridded cache (archive files are immutable, so a message
// is fetched once). The transform container decodes it: a value at a point
// (raster.extractPoint) or a GeoTIFF window over a bbox (raster.extractGrid).
//
//  - point-data: one cycle (startDate) at forecastHour → 1 value (4 for wrfsubh, whose
//    files hold four 15-minute slices).
//  - timeseries-data: hourly cycles startDate..endDate at the same forecastHour (default
//    0 = the analysis series), one message per cycle; capped at MAX_MESSAGES.
//  - grid-data: one message → GeoTIFF window at ~0.03° (HRRR's ~3 km).
//  - dataset-info / available-variables: the vendor's own inventory (.idx) as table rows.
//
// Variables: HydroLang's names are wgrib2 short names (TMP, APCP, UGRD, ...) whose level
// it implied (TMP = 2 m above ground, HGT = 500 mb, ...); DEFAULT_LEVEL keeps that
// meaning. Any other level is asked for in wgrib2's own spelling: "TMP:850 mb".
// Units are the NCEP GRIB2 table units (https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/).

import type { RetrievedSeries } from "../usgs.ts";
import { fetchCached, type CachedFile } from "../../gridded/cache.ts";
import { parseNoaaIdx, type GribMessage } from "../../gridded/grib-index.ts";
import { gridWindow, pointSeries, resolveVariable, windowSize } from "../../gridded/decode.ts";

export const HRRR_BUCKET = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com";
const ARCHIVE_START = Date.UTC(2014, 6, 30);
const PRODUCTS = ["sfc", "prs", "nat", "subh"] as const;
type Product = (typeof PRODUCTS)[number];
/** Most GRIB messages one call may fetch (one per timestep; wrfsubh has 4 per file). */
export const MAX_MESSAGES = 48;
/** HRRR's grid spacing (~3 km) in degrees, for window sizes. */
const DEG_PER_CELL = 0.03;
const HOUR = 3_600_000;
/** Cycles this recent may still be uploading: re-read their .idx after this long. */
const RECENT_MS = 6 * HOUR;
const RECENT_TTL_MS = 10 * 60_000;
const CONCURRENCY = 4;

/** HydroLang's variable table (hrrr.js) → the wgrib2 level each name meant. */
export const DEFAULT_LEVEL: Record<string, string> = {
  TMP: "2 m above ground",
  DPT: "2 m above ground",
  RH: "2 m above ground",
  SPFH: "2 m above ground",
  POT: "2 m above ground",
  APCP: "surface",
  PRATE: "surface",
  UGRD: "10 m above ground",
  VGRD: "10 m above ground",
  WIND: "10 m above ground",
  GUST: "surface",
  VIS: "surface",
  TCDC: "entire atmosphere",
  HGT: "500 mb",
  REFC: "entire atmosphere",
  PRES: "surface",
  MSLMA: "mean sea level",
  CAPE: "surface",
  CIN: "surface",
  DSWRF: "surface",
  DLWRF: "surface",
  SNOD: "surface",
  WEASD: "surface",
  ASNOW: "surface",
  SSRUN: "surface",
  BGRUN: "surface",
};

/** NCEP GRIB2 table units and names for the common HRRR fields. kg m-2 of water is
 *  reported as mm (1 kg m-2 = 1 mm), kg m-2 s-1 as mm/s. */
export const HRRR_VARS: Record<string, { units: string; name: string; standard?: string }> = {
  TMP: { units: "K", name: "temperature", standard: "air_temperature" },
  DPT: { units: "K", name: "dew point temperature" },
  POT: { units: "K", name: "potential temperature" },
  RH: { units: "%", name: "relative humidity", standard: "relative_humidity" },
  SPFH: { units: "kg/kg", name: "specific humidity" },
  APCP: { units: "mm", name: "total precipitation (kg m-2)", standard: "precipitation" },
  PRATE: { units: "mm/s", name: "precipitation rate (kg m-2 s-1)", standard: "precipitation_rate" },
  UGRD: { units: "m/s", name: "u-component of wind" },
  VGRD: { units: "m/s", name: "v-component of wind" },
  WIND: { units: "m/s", name: "wind speed (hourly max)", standard: "wind_speed" },
  GUST: { units: "m/s", name: "wind gust speed", standard: "wind_speed" },
  MAXUW: { units: "m/s", name: "max u-component of wind" },
  MAXVW: { units: "m/s", name: "max v-component of wind" },
  VIS: { units: "m", name: "visibility" },
  TCDC: { units: "%", name: "total cloud cover" },
  LCDC: { units: "%", name: "low cloud cover" },
  MCDC: { units: "%", name: "medium cloud cover" },
  HCDC: { units: "%", name: "high cloud cover" },
  HGT: { units: "gpm", name: "geopotential height" },
  REFC: { units: "dBZ", name: "composite reflectivity" },
  REFD: { units: "dBZ", name: "reflectivity" },
  MAXREF: { units: "dBZ", name: "hourly max reflectivity" },
  RETOP: { units: "m", name: "echo top" },
  VIL: { units: "kg m-2", name: "vertically integrated liquid" },
  PRES: { units: "Pa", name: "pressure" },
  MSLMA: { units: "Pa", name: "MSLP (MAPS system reduction)" },
  PWAT: { units: "mm", name: "precipitable water (kg m-2)" },
  CAPE: { units: "J/kg", name: "convective available potential energy" },
  CIN: { units: "J/kg", name: "convective inhibition" },
  LFTX: { units: "K", name: "surface lifted index" },
  "4LFTX": { units: "K", name: "best (4-layer) lifted index" },
  HLCY: { units: "m2/s2", name: "storm-relative helicity" },
  MXUPHL: { units: "m2/s2", name: "max updraft helicity" },
  DSWRF: { units: "W m-2", name: "downward short-wave radiation flux", standard: "solar_radiation" },
  USWRF: { units: "W m-2", name: "upward short-wave radiation flux" },
  DLWRF: { units: "W m-2", name: "downward long-wave radiation flux" },
  ULWRF: { units: "W m-2", name: "upward long-wave radiation flux" },
  LHTFL: { units: "W m-2", name: "latent heat net flux" },
  SHTFL: { units: "W m-2", name: "sensible heat net flux" },
  GFLUX: { units: "W m-2", name: "ground heat flux" },
  SNOD: { units: "m", name: "snow depth" },
  WEASD: { units: "mm", name: "water equivalent of accumulated snow depth (kg m-2)" },
  ASNOW: { units: "m", name: "total snowfall" },
  SNOWC: { units: "%", name: "snow cover" },
  FRZR: { units: "mm", name: "freezing rain (kg m-2)" },
  FROZR: { units: "mm", name: "frozen rain (kg m-2)" },
  SSRUN: { units: "mm", name: "storm surface runoff (kg m-2)", standard: "runoff" },
  BGRUN: { units: "mm", name: "baseflow-groundwater runoff (kg m-2)" },
  CNWAT: { units: "mm", name: "plant canopy surface water (kg m-2)" },
  CPOFP: { units: "%", name: "percent frozen precipitation" },
  CRAIN: { units: "1", name: "categorical rain (0/1)" },
  CSNOW: { units: "1", name: "categorical snow (0/1)" },
  CFRZR: { units: "1", name: "categorical freezing rain (0/1)" },
  CICEP: { units: "1", name: "categorical ice pellets (0/1)" },
  VVEL: { units: "Pa/s", name: "vertical velocity (pressure)" },
  DZDT: { units: "m/s", name: "vertical velocity (geometric)" },
  HPBL: { units: "m", name: "planetary boundary layer height" },
  FRICV: { units: "m/s", name: "frictional velocity" },
  SFCR: { units: "m", name: "surface roughness" },
  VEG: { units: "%", name: "vegetation" },
  LAND: { units: "1", name: "land cover (1 = land, 0 = sea)" },
  ICEC: { units: "1", name: "ice cover (proportion)" },
  MSTAV: { units: "%", name: "moisture availability" },
  SOILW: { units: "m3/m3", name: "volumetric soil moisture content" },
  TSOIL: { units: "K", name: "soil temperature" },
  LTNG: { units: "1", name: "lightning (non-dimensional)" },
  CLWMR: { units: "kg/kg", name: "cloud mixing ratio" },
  ABSV: { units: "1/s", name: "absolute vorticity" },
};

// ------------------------------------------------------------------ small helpers

const pad2 = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

export function fileUrl(cycleMs: number, product: Product, fh: number): string {
  const d = new Date(cycleMs);
  return `${HRRR_BUCKET}/hrrr.${ymd(d)}/conus/hrrr.t${pad2(d.getUTCHours())}z.wrf${product}f${pad2(fh)}.grib2`;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** An ISO time → the HRRR cycle hour it falls in (UTC, floored to the hour). */
export function parseCycle(name: string, v: unknown): number {
  const s = String(v ?? "").trim();
  if (!s) throw new Error(`hrrr needs params.${name} (ISO time, e.g. 2024-06-01T12:00:00Z).`);
  // A bare date or a zone-less time is UTC (HRRR cycles are named in UTC).
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`);
  if (!Number.isFinite(t)) throw new Error(`hrrr params.${name} '${s}' is not an ISO time (e.g. 2024-06-01T12:00:00Z).`);
  const cycle = Math.floor(t / HOUR) * HOUR;
  if (cycle < ARCHIVE_START) {
    throw new Error(`hrrr ${name} ${s} is before the HRRR archive starts (2014-07-30); the AWS archive has nothing earlier.`);
  }
  if (cycle > Date.now()) throw new Error(`hrrr ${name} ${s} is in the future; the latest cycle is at most the current UTC hour.`);
  return cycle;
}

function parseForecastHour(v: unknown, dataset: string): number {
  if (v === undefined || v === null || v === "") return 0;
  const fh = Number(v);
  if (!Number.isInteger(fh) || fh < 0 || fh > 48) throw new Error(`hrrr forecastHour must be a whole number 0-48; got '${v}'.`);
  if (dataset === "hrrr-analysis" && fh !== 0) {
    throw new Error("hrrr dataset hrrr-analysis is the analysis (forecastHour 0); use dataset hrrr-operational for forecast hours.");
  }
  return fh;
}

function checkForecastHour(cycleMs: number, fh: number): void {
  const hh = new Date(cycleMs).getUTCHours();
  if (fh > 18 && hh % 6 !== 0) {
    throw new Error(`hrrr forecastHour ${fh}: only the 00/06/12/18Z cycles run past 18 h (the ${pad2(hh)}Z cycle stops at 18).`);
  }
}

function parseProduct(v: unknown): Product {
  const p = String(v ?? "sfc").trim().toLowerCase();
  if (!(PRODUCTS as readonly string[]).includes(p)) throw new Error(`hrrr product must be one of ${PRODUCTS.join(", ")}; got '${v}'.`);
  return p as Product;
}

/** `TMP` (HydroLang's implied level) or `TMP:850 mb` (wgrib2 variable:level). */
export function parseVariable(v: unknown): { variable: string; level?: string } {
  const s = String(v ?? "").trim();
  if (!s) throw new Error("hrrr needs params.variable, a wgrib2 name such as TMP, APCP, UGRD, REFC (optionally with a level: 'TMP:850 mb').");
  const i = s.indexOf(":");
  const variable = (i < 0 ? s : s.slice(0, i)).trim().toUpperCase();
  const level = i < 0 ? undefined : s.slice(i + 1).trim() || undefined;
  return { variable, level };
}

function parseLatLon(params: Record<string, unknown>): { lat: number; lon: number } {
  const lat = Number(params.latitude);
  let lon = Number(params.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error("hrrr needs numeric params.latitude and params.longitude.");
  if (lon > 180) lon -= 360;
  if (lat < 21 || lat > 53 || lon < -135 || lon > -60) {
    throw new Error(`hrrr covers the contiguous US (about 21-53°N, 135-60°W); ${lat}, ${lon} is outside it.`);
  }
  return { lat, lon };
}

export function parseBbox(v: unknown): [number, number, number, number] {
  let a: unknown = v;
  if (typeof v === "string") {
    try {
      a = JSON.parse(v.trim().startsWith("[") ? v : `[${v}]`);
    } catch {
      a = null;
    }
  }
  const b = Array.isArray(a) ? a.map(Number) : [];
  if (b.length !== 4 || b.some((x) => !Number.isFinite(x))) throw new Error("hrrr needs params.bbox as [west, south, east, north] in degrees.");
  const [w, s, e, n] = b;
  if (!(w < e && s < n)) throw new Error(`hrrr bbox must be [west, south, east, north] with west < east and south < north; got [${b.join(", ")}].`);
  if (n < 21 || s > 53 || e < -135 || w > -60) throw new Error(`hrrr covers the contiguous US (about 21-53°N, 135-60°W); bbox [${b.join(", ")}] misses it.`);
  return [w, s, e, n];
}

// ------------------------------------------------------------------ message selection

/** Hours after the cycle a message's values are valid at (instant, or end of its window). */
export function validOffsetMs(forecast: string): number | null {
  const f = forecast.trim().toLowerCase();
  if (f === "anl") return 0;
  const unit = (u: string) => (u === "min" ? 60_000 : u === "day" ? 24 * HOUR : HOUR);
  let m = /^(\d+) (min|hour|day) fcst$/.exec(f);
  if (m) return Number(m[1]) * unit(m[2]);
  m = /^(\d+)-(\d+) (min|hour|day) \w+ fcst$/.exec(f);
  if (m) return Number(m[2]) * unit(m[3]);
  return null;
}

const isInstant = (f: string) => /^(anl|\d+ (min|hour|day) fcst)$/i.test(f.trim());
/** Length of an accumulation/average/max window, for picking the shortest (the hourly one). */
function windowLength(f: string): number {
  const m = /^(\d+)-(\d+) (min|hour|day)/i.exec(f.trim());
  return m ? Number(m[2]) - Number(m[1]) : Infinity;
}

/**
 * The message(s) for one variable in one file's inventory. The level defaults to the one
 * HydroLang meant. Instantaneous fields win; for accumulations (APCP) the shortest window
 * ending at the file's time (the hourly one, not the run total). wrfsubh files hold four
 * 15-minute slices, so they give one message per slice.
 */
export function selectMessages(msgs: GribMessage[], want: { variable: string; level?: string }, product: Product): GribMessage[] {
  const sameVar = msgs.filter((m) => m.fields.variable.toUpperCase() === want.variable);
  if (!sameVar.length) {
    const names = [...new Set(msgs.map((m) => m.fields.variable))].filter((n) => !n.startsWith("var ")).sort();
    throw new Error(`hrrr wrf${product} has no variable '${want.variable}'. It has: ${names.join(", ")}.`);
  }
  const levels = [...new Set(sameVar.map((m) => m.fields.level))];
  let level = want.level ?? DEFAULT_LEVEL[want.variable];
  if (!level || !levels.some((l) => l.toLowerCase() === level!.toLowerCase())) {
    if (!want.level && levels.length === 1) level = levels[0];
    else {
      const asked = want.level ?? level;
      throw new Error(
        `hrrr wrf${product} has ${want.variable} ${asked ? `but not at '${asked}'` : "at several levels"}; ask for one as ` +
          `'${want.variable}:<level>', with <level> one of: ${levels.slice(0, 40).join(" | ")}${levels.length > 40 ? " | ..." : ""}.`
      );
    }
  }
  const atLevel = sameVar.filter((m) => m.fields.level.toLowerCase() === level!.toLowerCase());
  const instant = atLevel.filter((m) => isInstant(m.fields.forecast));
  const pool = instant.length ? instant : atLevel;
  if (product === "subh") {
    // One per time slice: instantaneous slices, or each slice's own accumulation window.
    const byTime = new Map<number, GribMessage>();
    for (const m of pool) {
      const t = validOffsetMs(m.fields.forecast) ?? -1;
      const have = byTime.get(t);
      if (!have || windowLength(m.fields.forecast) < windowLength(have.fields.forecast)) byTime.set(t, m);
    }
    return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, m]) => m);
  }
  return [pool.reduce((best, m) => (windowLength(m.fields.forecast) < windowLength(best.fields.forecast) ? m : best))];
}

// ------------------------------------------------------------------ fetching

async function readIdx(url: string, cycleMs: number): Promise<GribMessage[]> {
  const recent = Date.now() - cycleMs < RECENT_MS;
  let f: CachedFile;
  try {
    f = await fetchCached(`${url}.idx`, { ext: ".idx", ...(recent ? { ttlMs: RECENT_TTL_MS } : {}) });
  } catch (e) {
    if (/HTTP 404|not found/.test((e as Error).message)) {
      throw new Error(
        `hrrr: no file ${url} in the archive (HTTP 404). The cycle may not be uploaded yet (≈1-2 h after the cycle), ` +
          `be one of the archive's gaps, or the forecast hour may exceed that cycle's run (before HRRRv4, Dec 2020, runs were shorter).`
      );
    }
    throw e;
  }
  const msgs = parseNoaaIdx(f.bytes.toString("utf8"));
  if (!msgs.length) throw new Error(`hrrr: the inventory ${url}.idx is empty.`);
  return msgs;
}

interface Step {
  cycleMs: number;
  url: string;
  msg: GribMessage;
}

async function fetchMessage(step: Step): Promise<CachedFile> {
  return fetchCached(step.url, { range: [step.msg.offset, step.msg.end], ext: ".grib2" });
}

const describeVar = (msg: GribMessage) => {
  const info = HRRR_VARS[msg.fields.variable.toUpperCase()];
  return `${msg.fields.variable} ${info ? `(${info.name}) ` : ""}at ${msg.fields.level}, ${msg.fields.forecast}`;
};

/** Units, plus the standard quantity name — only at the level it means (TMP at 2 m is air
 *  temperature; TMP at the surface is skin temperature). */
function varMeta(msg: GribMessage): Pick<RetrievedSeries, "units" | "standard_name"> {
  const v = msg.fields.variable.toUpperCase();
  const info = HRRR_VARS[v];
  if (!info) return {};
  const atDefault = DEFAULT_LEVEL[v]?.toLowerCase() === msg.fields.level.toLowerCase();
  return { units: info.units, ...(info.standard && atDefault ? { standard_name: info.standard } : {}) };
}

// ------------------------------------------------------------------ datatypes

async function pointOrSeries(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  const dataset = String(params.dataset ?? "hrrr-operational");
  const product = parseProduct(params.product);
  const want = parseVariable(params.variable);
  const { lat, lon } = parseLatLon(params);
  const fh = parseForecastHour(params.forecastHour, dataset);
  const start = parseCycle("startDate", params.startDate);
  const end = datatype === "timeseries-data" ? parseCycle("endDate", params.endDate) : start;
  if (end < start) throw new Error("hrrr endDate is before startDate.");
  const cycles: number[] = [];
  for (let t = start; t <= end; t += HOUR) cycles.push(t);
  const perFile = product === "subh" ? (fh === 0 ? 1 : 4) : 1;
  if (cycles.length * perFile > MAX_MESSAGES) {
    const hours = Math.floor(MAX_MESSAGES / perFile);
    throw new Error(
      `hrrr: ${cycles.length} hourly cycles${perFile > 1 ? ` x ${perFile} sub-hourly slices` : ""} is more than ${MAX_MESSAGES} GRIB messages per call. ` +
        `Ask for at most ${hours} hours (e.g. endDate ${iso(start + (hours - 1) * HOUR)}) and split longer periods into several calls.`
    );
  }
  for (const c of cycles) checkForecastHour(c, fh);

  // Inventories first (small); a missing cycle in a series becomes a gap, not a failure.
  const missing: string[] = [];
  const steps = (
    await mapLimit(cycles, CONCURRENCY, async (c) => {
      const url = fileUrl(c, product, fh);
      try {
        return selectMessages(await readIdx(url, c), want, product).map((msg) => ({ cycleMs: c, url, msg }));
      } catch (e) {
        if (cycles.length > 1 && /HTTP 404/.test((e as Error).message)) {
          missing.push(iso(c));
          return [];
        }
        throw e;
      }
    })
  ).flat();
  if (!steps.length) throw new Error(`hrrr: none of the ${cycles.length} cycles from ${iso(start)} is in the archive (HTTP 404).`);

  // Every message is the same field, so the decoder's name for it is looked up once.
  let varName: Promise<string> | undefined;
  const values = await mapLimit(steps, CONCURRENCY, async (s) => {
    const f = await fetchMessage(s);
    const variable = await (varName ??= resolveVariable(f.ref));
    let series: { time: string; value: number | null }[];
    try {
      series = await pointSeries(f.ref, { variable, lat, lon });
    } catch (e) {
      throw new Error(`hrrr: could not read ${describeVar(s.msg)} at ${lat}, ${lon}: ${(e as Error).message}`);
    }
    const fallback = validOffsetMs(s.msg.fields.forecast);
    return series.map((p) => [p.time || iso(s.cycleMs + (fallback ?? fh * HOUR)), p.value] as const);
  });

  const points = values.flat().sort((a, b) => a[0].localeCompare(b[0]));
  for (const t of missing) points.push([iso(Date.parse(t) + fh * HOUR), null] as const);
  points.sort((a, b) => a[0].localeCompare(b[0]));
  const first = steps[0].msg;
  const stepIso = product === "subh" && fh > 0 ? "PT15M" : "PT1H";
  const notes = [
    `HRRR ${dataset === "hrrr-analysis" || fh === 0 ? "analysis (f00)" : `forecast hour ${fh}`} from wrf${product}, ${describeVar(first)}; times are valid times (UTC).`,
    ...(missing.length ? [`${missing.length} cycle(s) missing from the archive, stored as gaps: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", ..." : ""}.`] : []),
    ...(params.format ? [`format '${params.format}' applies on export; the values are stored as a timeseries artifact.`] : []),
  ];
  return {
    points,
    ...varMeta(first),
    variableName: `${first.fields.variable} ${first.fields.level}`,
    siteName: `HRRR grid cell at ${lat}, ${lon}`,
    geometry: { type: "Point", coordinates: [lon, lat] },
    temporal: { start: points[0][0], end: points.at(-1)![0], step: stepIso },
    note: notes.join(" "),
  };
}

async function window(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const dataset = String(params.dataset ?? "hrrr-operational");
  const product = parseProduct(params.product);
  const want = parseVariable(params.variable);
  const bbox = parseBbox(params.bbox);
  const fh = parseForecastHour(params.forecastHour, dataset);
  const cycle = parseCycle("startDate", params.startDate);
  checkForecastHour(cycle, fh);
  const url = fileUrl(cycle, product, fh);
  // wrfsubh: the last slice, valid at the file's hour like every other product.
  const msg = selectMessages(await readIdx(url, cycle), want, product).at(-1)!;
  const f = await fetchMessage({ cycleMs: cycle, url, msg });
  const variable = await resolveVariable(f.ref);
  const bytes = await gridWindow(f.ref, { variable, bbox, ...windowSize(bbox, DEG_PER_CELL) });
  const [w, s, e, n] = bbox;
  const meta = varMeta(msg);
  return {
    points: [],
    raw: { __binary__: true, contentType: "image/tiff", bytes },
    ...meta,
    variableName: `${msg.fields.variable} ${msg.fields.level}`,
    geometry: { type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    note: `HRRR ${describeVar(msg)} (${meta.units ?? "units per NCEP GRIB2 tables"}), cycle ${iso(cycle)}, as a GeoTIFF window (EPSG:4326, ~0.03°).`,
  };
}

/** The most recent cycle certainly complete on AWS: yesterday 00Z. */
function referenceCycle(): number {
  const d = new Date(Date.now() - 24 * HOUR);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function inventoryRows(msgs: GribMessage[], product: Product): Record<string, unknown>[] {
  return msgs.map((m, i) => {
    const v = m.fields.variable.toUpperCase();
    const info = HRRR_VARS[v];
    return {
      product,
      message: i + 1,
      variable: m.fields.variable,
      level: m.fields.level,
      forecast: m.fields.forecast,
      units: info?.units ?? null,
      description: info?.name ?? null,
      // How to ask for exactly this field in variable=...
      request: DEFAULT_LEVEL[v]?.toLowerCase() === m.fields.level.toLowerCase() ? v : `${m.fields.variable}:${m.fields.level}`,
      bytes: m.end !== undefined ? m.end - m.offset + 1 : null,
    };
  });
}

async function datasetInfo(params: Record<string, unknown>): Promise<RetrievedSeries> {
  const dataset = String(params.dataset ?? "hrrr-operational");
  const info = String(params.info ?? "variables");
  const cycle = referenceCycle();
  const fh = 0;
  const idx = await readIdx(fileUrl(cycle, "sfc", fh), cycle);
  let rows: Record<string, unknown>[];
  switch (info) {
    case "variables":
      rows = inventoryRows(idx, "sfc");
      break;
    case "products": {
      rows = await mapLimit([...PRODUCTS], 2, async (p) => {
        const url = fileUrl(cycle, p, fh);
        const n = p === "sfc" ? idx.length : (await readIdx(url, cycle)).length;
        const what: Record<Product, string> = {
          sfc: "2-D surface and near-surface fields plus a few pressure levels (hourly)",
          prs: "3-D fields on 40 pressure levels plus the surface fields",
          nat: "3-D fields on 50 native hybrid levels plus the surface fields",
          subh: "2-D surface fields every 15 minutes (four slices per file)",
        };
        return { product: p, file: `hrrr.tHHz.wrf${p}fFF.grib2`, example: url, messages_in_f00: n, contents: what[p] };
      });
      break;
    }
    case "spatial":
      rows = [
        { property: "domain", value: "CONUS (contiguous United States), about 21-53°N, 135-60°W" },
        { property: "projection", value: "Lambert conformal conic (standard parallel 38.5°N, central meridian 97.5°W)" },
        { property: "grid", value: "1799 x 1059 points at 3 km" },
        { property: "point/series selection", value: "nearest grid cell to latitude/longitude" },
        { property: "window output", value: "GeoTIFF, EPSG:4326, ~0.03° cells over the requested bbox" },
      ];
      break;
    case "temporal":
      rows = [
        { property: "archive_start", value: "2014-07-30 (AWS noaa-hrrr-bdp-pds)" },
        { property: "cycles", value: "hourly (00-23Z)" },
        { property: "forecast_hours", value: "0-18 every cycle; 0-48 at 00/06/12/18Z (HRRRv4, Dec 2020 on; shorter before)" },
        { property: "subhourly", value: "wrfsubh: 15-minute slices" },
        { property: "latency", value: "about 1-2 hours after the cycle" },
        { property: "reference_inventory", value: `${fileUrl(cycle, "sfc", fh)}.idx (${idx.length} messages)` },
      ];
      break;
    case "metadata":
      rows = [
        { property: "source", value: "NOAA NCEP High-Resolution Rapid Refresh (HRRR)" },
        { property: "dataset", value: dataset === "hrrr-analysis" ? "analysis (forecast hour 0 of each cycle)" : "operational forecasts (forecast hours 0-48)" },
        { property: "archive", value: `${HRRR_BUCKET} (NOAA Open Data Dissemination, no key)` },
        { property: "format", value: "GRIB2, one message per variable/level/time, wgrib2 .idx inventory per file" },
        { property: "docs", value: "https://rapidrefresh.noaa.gov/hrrr/ ; https://registry.opendata.aws/noaa-hrrr-pds/" },
        { property: "units", value: "NCEP GRIB2 tables (https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/)" },
      ];
      break;
    default:
      throw new Error(`hrrr dataset-info info must be variables, spatial, temporal, products or metadata; got '${info}'.`);
  }
  return { points: [], raw: rows, note: `HRRR ${dataset} ${info}.` };
}

async function availableVariables(): Promise<RetrievedSeries> {
  const cycle = referenceCycle();
  const url = fileUrl(cycle, "sfc", 0);
  return { points: [], raw: inventoryRows(await readIdx(url, cycle), "sfc"), note: `Inventory of ${url}.` };
}

export async function retrieveHrrr(datatype: string, params: Record<string, unknown>): Promise<RetrievedSeries> {
  switch (datatype) {
    case "point-data":
    case "timeseries-data":
      return pointOrSeries(datatype, params);
    case "grid-data":
      return window(params);
    case "dataset-info":
      return datasetInfo(params);
    case "available-variables":
      return availableVariables();
    default:
      throw new Error(`hrrr has no datatype '${datatype}'.`);
  }
}
