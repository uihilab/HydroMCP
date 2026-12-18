// Normalizers: source-specific raw payloads → the canonical [ [ISO, value|null], … ]
// timeseries. Pure functions (unit-testable, no network). The generic retriever tries
// each in turn; if none match, the raw payload is stored as-is so it's still usable.

import type { GeometryMeta } from "@hydromcp/workspace-store";
import {
  standardNameForOpenMeteoVariable,
  standardNameForPowerParameter,
  standardNameForUsgsParameter,
} from "../lib/standard-names.ts";

export interface NormalizedSeries {
  points: (readonly [string, number | null])[];
  units?: string;
  variableName?: string;
  siteName?: string;
  /** Caveat worth surfacing to the caller (e.g. a dropped parameter, a non-dated axis). */
  note?: string;
  /** What the values measure, when the source's variable name maps to the vocabulary. */
  standard_name?: string;
  /** Where they were observed, when the response carries a location. */
  geometry?: GeometryMeta;
}

/** [lon, lat] to a GeoJSON point, or undefined when either is missing. */
function pointGeometry(lon: unknown, lat: unknown): GeometryMeta | undefined {
  const x = Number(lon);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return { type: "Point", coordinates: [x, y] };
}

const isFill = (v: number, fill = -999): boolean => v === fill || v <= -9999 || v === 9999;

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** USGS/NWIS: value.timeSeries[i].values[0].value = [{dateTime, value}]. A response can
 *  hold several series (no parameterCd: every parameter at the site). Take the one that
 *  has values; when several do, which one the caller wants is ambiguous, so leave the
 *  payload raw rather than silently keep the first (drought dv without parameterCd led
 *  with an empty water-temperature series and reported "no data" despite 7 flows). */
function fromNWIS(raw: any): NormalizedSeries | null {
  const all: any[] = raw?.value?.timeSeries;
  if (!Array.isArray(all) || all.length === 0) return null;
  const withValues = all.filter((t) => Array.isArray(t?.values?.[0]?.value) && t.values[0].value.length > 0);
  if (withValues.length > 1) return null;
  const ts = withValues[0] ?? all[0];
  const arr = ts?.values?.[0]?.value;
  if (!Array.isArray(arr)) return null;
  const noData = String(ts.variable?.noDataValue ?? "-999999");
  const geo = ts.sourceInfo?.geoLocation?.geogLocation;
  return {
    points: arr.map((p: any) => [String(p.dateTime), p.value === noData ? null : Number(p.value)] as const),
    units: ts.variable?.unit?.unitCode,
    variableName: ts.variable?.variableName,
    siteName: ts.sourceInfo?.siteName,
    standard_name: standardNameForUsgsParameter(ts.variable?.variableCode?.[0]?.value),
    geometry: pointGeometry(geo?.longitude, geo?.latitude),
  };
}

/** NASA POWER: properties.parameter.<PARAM> = { "YYYYMMDD": value } (daily/monthly), or
 *  { "JAN".."DEC", "ANN": value } (climatology — no date axis at all, just months + an
 *  annual mean). requestParams carries the original `parameters` (comma-separated) so
 *  the variable POWER actually returns first is picked deterministically — its response
 *  key order isn't reliable (confirmed live: climatology alphabetizes, daily/point
 *  preserves request order), so `Object.keys(params)[0]` silently returned whichever
 *  parameter happened to sort/arrive first, not the one actually requested first. */
function fromPOWER(raw: any, requestParams?: Record<string, unknown>): NormalizedSeries | null {
  const params = raw?.properties?.parameter;
  if (!params || typeof params !== "object") return null;
  const available = Object.keys(params);
  if (available.length === 0) return null;

  const requested = String(requestParams?.parameters ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const name = requested.find((p) => available.includes(p)) ?? available[0];
  const series = params[name];
  if (!series || typeof series !== "object") return null;

  const notes: string[] = [];
  if (requested.length > 1) {
    notes.push(
      `${requested.length} parameters were requested (${requested.join(", ")}); only '${name}' is returned as this series — one variable per series, request the others separately.`
    );
  }

  const seriesKeys = Object.keys(series);
  const isClimatology = seriesKeys.length > 0 && seriesKeys.every((k) => MONTHS.includes(k) || k === "ANN");

  let points: (readonly [string, number | null])[];
  if (isClimatology) {
    // Monthly means become points (month-of-year "01".."12", not a real calendar date —
    // climatology has no specific year); the annual mean is a different, coarser quantity
    // and would silently contaminate any monthly stat/chart if folded in as a 13th point.
    points = MONTHS.filter((m) => m in series).map((m, i) => {
      const num = Number(series[m]);
      return [String(i + 1).padStart(2, "0"), isFill(num) ? null : num] as const;
    });
    if ("ANN" in series) {
      notes.push(`Annual mean (${series.ANN}) is excluded from points — these 12 points are month-of-year means, not a specific year.`);
    }
  } else {
    points = Object.entries(series).map(([k, v]) => {
      // key is YYYYMMDD or YYYYMMDDHH
      const iso =
        k.length >= 8 ? `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}${k.length > 8 ? `T${k.slice(8, 10)}:00:00Z` : ""}` : k;
      const num = Number(v);
      return [iso, isFill(num) ? null : num] as const;
    });
  }

  const units = raw?.parameters?.[name]?.units;
  // POWER replies with a GeoJSON Feature whose geometry is [lon, lat, elevation].
  const coords = raw?.geometry?.coordinates;
  return {
    points,
    units,
    variableName: name,
    note: notes.length ? notes.join(" ") : undefined,
    standard_name: standardNameForPowerParameter(name),
    geometry: Array.isArray(coords) ? pointGeometry(coords[0], coords[1]) : undefined,
  };
}

/** Open-Meteo: { hourly|daily: { time: [...], <var>: [...] } }. */
function fromOpenMeteo(raw: any): NormalizedSeries | null {
  const block = raw?.hourly ?? raw?.daily;
  if (!block || !Array.isArray(block.time)) return null;
  const varName = Object.keys(block).find((k) => k !== "time" && Array.isArray(block[k]));
  if (!varName) return null;
  const vals = block[varName] as unknown[];
  const units = raw?.hourly_units?.[varName] ?? raw?.daily_units?.[varName];
  return {
    points: block.time.map((t: string, i: number) => [String(t), vals[i] == null ? null : Number(vals[i])] as const),
    units,
    variableName: varName,
    standard_name: standardNameForOpenMeteoVariable(varName),
    geometry: pointGeometry(raw?.longitude, raw?.latitude),
  };
}

/** Generic parallel arrays: an object with a time-ish array and a numeric array. */
function fromParallelArrays(raw: any): NormalizedSeries | null {
  if (!raw || typeof raw !== "object") return null;
  const timeKey = ["time", "times", "dates", "datetime", "timestamps"].find((k) => Array.isArray(raw[k]));
  if (!timeKey) return null;
  const valKey = Object.keys(raw).find((k) => k !== timeKey && Array.isArray(raw[k]) && typeof raw[k][0] === "number");
  if (!valKey) return null;
  return {
    points: (raw[timeKey] as unknown[]).map((t, i) => [String(t), Number((raw[valKey] as unknown[])[i])] as const),
    variableName: valKey,
  };
}

/** Array of {date|time, value}-ish records. The value column is `value`, else a column
 *  named like a measure (…val, discharge, flow), else the only numeric column. Date-ish
 *  columns never count (USDM's `ValidStart` once matched /val/ and yielded all nulls),
 *  and a table with several numeric columns but no named value column (USDM's D0..D4)
 *  is left raw: it isn't one series. */
function fromRecordArray(raw: any): NormalizedSeries | null {
  if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== "object" || raw[0] === null) return null;
  const keys = Object.keys(raw[0]);
  const tKey = keys.find((k) => /date|time/i.test(k));
  if (!tKey) return null;
  const candidates = keys.filter((k) => k !== tKey && !/date|time|start|end/i.test(k));
  const numeric = candidates.filter((k) => typeof raw[0][k] === "number");
  const vKey =
    candidates.find((k) => /^value$/i.test(k)) ??
    candidates.find((k) => /val(ue)?$|discharge|flow/i.test(k)) ??
    (numeric.length === 1 ? numeric[0] : undefined);
  if (!vKey) return null;
  const points = raw.map((r: any) => [String(r[tKey]), r[vKey] == null ? null : Number(r[vKey])] as const);
  if (!points.some((p) => p[1] !== null && Number.isFinite(p[1]))) return null;
  return { points, variableName: vKey };
}

/** WaterML 1.1 (SOAP/WaterOneFlow) XML string → points. Values look like
 *  `<value ... dateTime="2015-06-01T00:00:00" ...>0</value>`. */
function fromWaterML(raw: any): NormalizedSeries | null {
  if (typeof raw !== "string" || !/<value\b[^>]*\bdateTime=/.test(raw)) return null;
  const noData = raw.match(/<noDataValue>\s*(-?[\d.]+)\s*<\/noDataValue>/)?.[1];
  const units =
    raw.match(/<unitAbbreviation>([^<]*)<\/unitAbbreviation>/)?.[1] ??
    raw.match(/<unitName>([^<]*)<\/unitName>/)?.[1];
  const variableName =
    raw.match(/<variableName>([^<]*)<\/variableName>/)?.[1] ??
    raw.match(/<variableCode[^>]*>([^<]*)<\/variableCode>/)?.[1];
  const points: (readonly [string, number | null])[] = [];
  const re = /<value\b[^>]*\bdateTime="([^"]+)"[^>]*>([^<]*)<\/value>/g;
  for (const m of raw.matchAll(re)) {
    const num = Number(m[2]);
    points.push([m[1], noData !== undefined && String(num) === noData ? null : num]);
  }
  return points.length ? { points, units, variableName } : null;
}

type Extractor = (raw: any, requestParams?: Record<string, unknown>) => NormalizedSeries | null;
const EXTRACTORS: Extractor[] = [fromNWIS, fromPOWER, fromOpenMeteo, fromWaterML, fromParallelArrays, fromRecordArray];

/** Try each extractor; return the first canonical series, or null if unrecognized.
 *  `requestParams` is the caller's original request args — only fromPOWER uses it
 *  (to pick the right variable when multiple were requested), everything else ignores it.
 *
 *  Accepts a RECOGNIZED-but-empty result (points: []), not just a non-empty one — e.g.
 *  POWER clamps a future end date to today and returns its normal shape with an empty
 *  value object; treating that as "unrecognized" used to fall through every remaining
 *  extractor and land on raw storage, where the caller (hydrolang.ts) generically
 *  misclassified it as a vector handle (POWER's payload happens to satisfy isGeojson's
 *  `type === "Feature"` check) — a silent, wrong-kind, zero-data handle with no warning.
 *  The caller now checks for `points.length === 0` on a recognized result and throws a
 *  clear error instead (live-confirmed 2026-08-12 via nasapower:point-data). */
export function normalizeSeries(raw: unknown, requestParams?: Record<string, unknown>): NormalizedSeries | null {
  for (const fn of EXTRACTORS) {
    try {
      const r = fn(raw, requestParams);
      if (r) return r;
    } catch {
      /* extractor mismatch — try next */
    }
  }
  return null;
}
