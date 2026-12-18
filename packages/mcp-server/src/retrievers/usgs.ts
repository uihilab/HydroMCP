// Native USGS adapter on the USGS Water Data OGC API (api.waterdata.usgs.gov), which
// replaces NWIS WaterServices (added latency from 2026-11-16, shut down 2027-02-22:
// https://waterdata.usgs.gov/blog/wdfn-waterservices-degradation/).
//
// Two kinds of datatype run here:
//  - The NWIS-named ones (instant-values, daily-values, site-information, and drought's
//    copies) keep their NWIS params (site, stateCd, huc, bBox, countyCd, parameterCd,
//    startDT/endDT/period, statCd, the minor filters); they are translated to the OGC
//    collections continuous, daily and monitoring-locations (latest-* when no time is given,
//    which is what NWIS answered then: the latest value).
//  - The OGC-named ones (continuous, daily) take the collection's own params.
// Either way every page is fetched and the values come back as one described timeseries,
// or, for several sites/parameters/statistics, a table with one row per series.
//
// Checked live 2026-09-28: comma lists work for monitoring_location_id, parameter_code and
// statistic_id but not site_type_code (CQL IN does); monitoring_location_name is mixed
// case, so a name filter goes through CASEI; hydrologic_unit_code holds the 12-digit HUC,
// so a HUC filter is a prefix LIKE; a date-only time bound is that instant (midnight UTC).
// Docs: https://api.waterdata.usgs.gov/docs/ogcapi/

import type { CoverageMeta, GeometryMeta, NodataMeta, QualityCounts } from "@hydromcp/workspace-store";
import { cfNameFor, standardNameForUsgsParameter } from "../lib/standard-names.ts";
import { coverageOf } from "../lib/temporal.ts";
import { rateLimitNote } from "../lib/failure.ts";
import { allowanceHold, noteAllowance } from "../lib/guard.ts";
import type { RetrievalAuth } from "./registry.ts";

export interface RetrievedSeries {
  points: (readonly [string, number | null])[];
  units?: string;
  temporal?: { start: string; end: string; step: string };
  siteName?: string;
  variableName?: string;
  /** A caveat worth surfacing in the tool reply (e.g. a dropped multi-parameter request). */
  note?: string;
  /** Total features matching the request, set when the result is one page of more. */
  matched?: number;
  /** Present when the retriever couldn't normalize to a timeseries (generic path). */
  raw?: unknown;
  /** What the values measure (short vocabulary in lib/standard-names.ts). */
  standard_name?: string;
  cf_standard_name?: string;
  /** Where they were observed. */
  geometry?: GeometryMeta;
  /** Vertical reference, when the values are an elevation or a stage. */
  vertical_datum?: string;
  coverage?: CoverageMeta;
  quality?: QualityCounts;
  nodata?: NodataMeta;
  normalized?: boolean;
}

const OGC = "https://api.waterdata.usgs.gov/ogcapi/v1/collections";
/** Features per page (the API allows 50,000; smaller pages keep one response modest). */
const PAGE = 10_000;
/** Refuse to assemble more than this many values in one call. */
const MAX_FEATURES = 250_000;
const TIMEOUT_MS = 60_000;

/** USPS state/territory code → state FIPS code (the OGC API's state_code). */
export const STATE_FIPS: Record<string, string> = {
  al: "01", ak: "02", az: "04", ar: "05", ca: "06", co: "08", ct: "09", de: "10", dc: "11", fl: "12", ga: "13", hi: "15",
  id: "16", il: "17", in: "18", ia: "19", ks: "20", ky: "21", la: "22", me: "23", md: "24", ma: "25", mi: "26", mn: "27",
  ms: "28", mo: "29", mt: "30", ne: "31", nv: "32", nh: "33", nj: "34", nm: "35", ny: "36", nc: "37", nd: "38", oh: "39",
  ok: "40", or: "41", pa: "42", ri: "44", sc: "45", sd: "46", tn: "47", tx: "48", ut: "49", vt: "50", va: "51", wa: "53",
  wv: "54", wi: "55", wy: "56", as: "60", gu: "66", mp: "69", pr: "72", vi: "78",
};

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
/** A param's values: an array, or comma-separated text ("a, b" and "a,b" alike). */
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean);
/** A CQL2 string literal. */
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** One OGC request: the collection, its query params and CQL2 conditions (ANDed). */
export interface OgcRequest {
  collection: string;
  query: Record<string, string>;
  filters: string[];
}

const NWIS_DATATYPES = new Set(["instant-values", "daily-values", "site-information"]);
const MAJOR_FILTERS = ["site", "sites", "stateCd", "huc", "bBox", "countyCd"];

/** Monitoring-location ids from NWIS site numbers: USGS-05454500 (or AGENCY-number). */
function locationIds(v: unknown, agency: string): string {
  return list(v)
    // Site numbers are at least 8 digits: 7 means a dropped leading zero (5454500 → 05454500).
    .map((s) => (/^\d{7}$/.test(s) ? `0${s}` : s))
    .map((s) => (/^[A-Za-z]+-/.test(s) ? s : `${agency}-${s}`))
    .join(",");
}

/** The time param for an NWIS request: period, start/end, or nothing (→ the latest value). */
export function nwisTime(params: Record<string, unknown>, instant: boolean): string | undefined {
  const { period, startDT, endDT } = params;
  if (given(period) && (given(startDT) || given(endDT))) throw new Error("period and startDT/endDT are mutually exclusive; give one or the other.");
  if (given(period)) return String(period).trim();
  if (given(endDT) && !given(startDT)) throw new Error("endDT needs startDT.");
  if (!given(startDT)) return undefined;
  const start = String(startDT).trim();
  let end = given(endDT) ? String(endDT).trim() : "..";
  // NWIS reads a date-only end as the end of that day; the OGC API as its first instant.
  if (instant && DATE_ONLY.test(end)) end = `${end}T23:59:59Z`;
  if (end !== ".." && end < start) throw new Error(`endDT (${end}) is before startDT (${start}).`);
  return `${start}/${end}`;
}

/** Translate an NWIS-named datatype's params into one OGC request. */
export function nwisRequest(datatype: string, params: Record<string, unknown>): OgcRequest {
  const siteKey = datatype === "site-information" ? "sites" : "site";
  const filters = MAJOR_FILTERS.filter((k) => given(params[k]));
  if (!filters.length) throw new Error(`${datatype} needs a major filter: one of params.${siteKey} | stateCd | huc | bBox | countyCd.`);
  if (datatype !== "site-information" && filters.length > 1) throw new Error(`${datatype} takes only one major filter; got ${filters.join(", ")}.`);

  const query: Record<string, string> = {};
  const cql: string[] = [];
  const agency = given(params.agencyCd) ? String(params.agencyCd).trim().toUpperCase() : "USGS";

  const sites = params[siteKey];
  if (given(sites)) query[datatype === "site-information" ? "id" : "monitoring_location_id"] = locationIds(sites, agency);
  if (given(params.stateCd)) {
    const codes = list(params.stateCd).map((s) => {
      const fips = /^\d{2}$/.test(s) ? s : STATE_FIPS[s.toLowerCase()];
      if (!fips) throw new Error(`stateCd '${s}' is not a US state or territory postal code (e.g. ia).`);
      return fips;
    });
    cql.push(`state_code IN (${codes.map(lit).join(", ")})`);
  }
  if (given(params.huc)) {
    const hucs = list(params.huc);
    for (const h of hucs) if (!/^\d{2,12}$/.test(h)) throw new Error(`huc '${h}' must be 2-12 digits.`);
    cql.push(`(${hucs.map((h) => `hydrologic_unit_code LIKE ${lit(`${h}%`)}`).join(" OR ")})`);
  }
  if (given(params.bBox)) query.bbox = list(params.bBox).join(",");
  if (given(params.countyCd)) {
    const counties = list(params.countyCd);
    for (const c of counties) if (!/^\d{5}$/.test(c)) throw new Error(`countyCd '${c}' must be a five-digit state+county FIPS code (e.g. 19103).`);
    cql.push(`(${counties.map((c) => `(state_code = ${lit(c.slice(0, 2))} AND county_code = ${lit(c.slice(2))})`).join(" OR ")})`);
  }

  // Minor filters: attributes of the monitoring location, on every collection.
  if (given(params.siteType)) cql.push(`site_type_code IN (${list(params.siteType).map(lit).join(", ")})`);
  if (given(params.agencyCd)) cql.push(`agency_code = ${lit(agency)}`);
  const range = (name: string, col: string, op: string) => {
    if (!given(params[name])) return;
    const n = Number(params[name]);
    if (!Number.isFinite(n)) throw new Error(`${name} must be a number.`);
    cql.push(`${col} ${op} ${n}`);
  };
  range("altMin", "altitude", ">=");
  range("altMax", "altitude", "<=");
  range("drainAreaMin", "drainage_area", ">=");
  range("drainAreaMax", "drainage_area", "<=");

  if (datatype === "site-information") {
    if (given(params.siteName)) cql.push(`CASEI(monitoring_location_name) LIKE CASEI(${lit(`${String(params.siteName).trim()}%`)})`);
    return { collection: "monitoring-locations", query, filters: cql };
  }

  const instant = datatype === "instant-values";
  if (given(params.parameterCd)) query.parameter_code = list(params.parameterCd).join(",");
  if (given(params.statCd)) query.statistic_id = list(params.statCd).join(",");
  const time = nwisTime(params, instant);
  if (time) query.time = time;
  const collection = `${time ? "" : "latest-"}${instant ? "continuous" : "daily"}`;
  return { collection, query, filters: cql };
}

/** An OGC-named datatype's request: its params go out under their own names. */
export function ogcRequest(datatype: string, params: Record<string, unknown>): OgcRequest {
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (given(v) && k !== "limit") query[k] = list(v).join(",");
  return { collection: datatype, query, filters: [] };
}

interface Feature {
  id?: string;
  geometry?: { type: string; coordinates: number[] } | null;
  properties: Record<string, unknown>;
}

/** The first page's URL. */
export function firstUrl(req: OgcRequest, pageSize: number): string {
  const qs = new URLSearchParams({ f: "json", limit: String(pageSize), ...req.query });
  if (req.filters.length) {
    qs.set("filter", req.filters.join(" AND "));
    qs.set("filter-lang", "cql2-text");
  }
  // No sortby: the API then serves only the first page ("Only the first page of data can be
  // returned when specifying 'sortby'", HTTP 400 on the next). toSeries sorts instead.
  return `${OGC}/${req.collection}/items?${qs}`;
}

async function getJson(url: string, auth?: RetrievalAuth): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    // The key is optional (50 requests/hour/IP without, 1,000 with) and only ever goes
    // to api.waterdata.usgs.gov over https (the page links stay on that host).
    const u = new URL(url);
    const headers: Record<string, string> = {};
    if (auth?.key && u.protocol === "https:" && u.hostname === "api.waterdata.usgs.gov") headers["X-Api-Key"] = auth.key;
    // The API states its allowance on each reply; a request it would refuse is not sent.
    const hold = allowanceHold("usgs", headers["X-Api-Key"] ? 1000 : 50);
    if (hold) throw new Error(`USGS Water Data API rate limit reached: ${hold}.`);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e) => {
      if (attempt < 3) return null;
      throw new Error(`USGS Water Data API unreachable: ${(e as Error).message}`);
    });
    if (!res) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    noteAllowance("usgs", res.status, res.headers);
    if (res.ok) return res.json();
    const body = (await res.text()).replace(/\s+/g, " ").trim();
    let why = body.slice(0, 300);
    try {
      const j = JSON.parse(body) as { description?: string; detail?: string; title?: string; error?: { message?: string } };
      why = j.description ?? j.detail ?? j.error?.message ?? j.title ?? why;
    } catch {
      /* not JSON */
    }
    if (res.status === 429) {
      // Which allowance was spent depends on whether this request carried the key.
      const allowance = headers["X-Api-Key"]
        ? `This server sent its API key (HYDRO_KEY_USGS), which the USGS allows 1,000 requests/hour; that allowance is spent.`
        : `This server sent no API key, so the USGS allows 50 requests/hour per IP; set HYDRO_KEY_USGS ` +
          `(free key: https://api.waterdata.usgs.gov/signup/) for 1,000/hour.`;
      throw new Error(`USGS Water Data API rate limit reached (HTTP 429: ${why}).${rateLimitNote(res.headers)} ${allowance}`);
    }
    if (res.status >= 500 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    throw new Error(`USGS Water Data API HTTP ${res.status}: ${why}`);
  }
}

/** Every feature the request matches (following the `next` links), up to `max`. */
export async function fetchAll(req: OgcRequest, auth: RetrievalAuth | undefined, max = MAX_FEATURES): Promise<Feature[]> {
  const out: Feature[] = [];
  let url: string | undefined = firstUrl(req, Math.min(PAGE, max));
  while (url) {
    const page = await getJson(url, auth);
    const feats: Feature[] = page?.features ?? [];
    out.push(...feats);
    if (out.length >= max) {
      if (max === MAX_FEATURES) {
        throw new Error(`the request matches more than ${MAX_FEATURES.toLocaleString("en-US")} values; narrow the sites, parameters or time range.`);
      }
      return out.slice(0, max);
    }
    url = (page?.links as { rel?: string; href?: string }[] | undefined)?.find((l) => l.rel === "next")?.href;
  }
  return out;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** One series' key: a time series id, else location + parameter + statistic. */
const seriesKey = (p: Record<string, unknown>): string =>
  String(p.time_series_id ?? `${p.monitoring_location_id}|${p.parameter_code}|${p.statistic_id}`);

/** The location's name, for the series description (best effort: one small request). */
async function locationName(id: string, auth?: RetrievalAuth): Promise<string | undefined> {
  try {
    const page = await getJson(`${OGC}/monitoring-locations/items?f=json&limit=1&id=${encodeURIComponent(id)}`, auth);
    return (page?.features?.[0]?.properties?.monitoring_location_name as string | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

const STEP: Record<string, string> = { continuous: "PT15M", daily: "P1D" };

/** Values → one described series, or a table with one row per series. */
async function toSeries(collection: string, feats: Feature[], describe: string, auth?: RetrievalAuth): Promise<RetrievedSeries> {
  if (!feats.length) throw new Error(`No data returned for this request (the USGS Water Data API matched no values): ${describe}.`);
  const groups = new Map<string, Feature[]>();
  for (const f of feats) {
    const k = seriesKey(f.properties);
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  const base = collection.replace(/^latest-/, "");
  const points = (fs: Feature[]) =>
    fs
      .map((f) => [String(f.properties.time), num(f.properties.value)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  if (groups.size > 1) {
    const rows = [...groups.values()].map((fs) => {
      const p = fs[0].properties;
      const c = fs[0].geometry?.coordinates;
      return {
        monitoring_location_id: p.monitoring_location_id,
        parameter_code: p.parameter_code,
        statistic_id: p.statistic_id,
        units: p.unit_of_measure,
        lon: c?.[0],
        lat: c?.[1],
        n: fs.length,
        points: points(fs),
      };
    });
    return { points: [], raw: rows, note: `${rows.length} series (one row each: location, parameter, statistic).` };
  }

  const fs = [...groups.values()][0];
  const p = fs[0].properties;
  const pts = points(fs);
  const quality: QualityCounts = {};
  for (const f of fs) {
    const a = f.properties.approval_status;
    if (typeof a === "string" && a) quality[a] = (quality[a] ?? 0) + 1;
    const q = f.properties.qualifier;
    for (const x of Array.isArray(q) ? q : q ? [q] : []) quality[String(x)] = (quality[String(x)] ?? 0) + 1;
  }
  const temporal = { start: pts[0][0], end: pts[pts.length - 1][0], step: STEP[base] ?? "" };
  const parameterCd = String(p.parameter_code ?? "");
  const standard_name = standardNameForUsgsParameter(parameterCd);
  const present = pts.filter((x) => x[1] !== null).length;
  const c = fs[0].geometry?.coordinates;
  const id = String(p.monitoring_location_id ?? "");
  return {
    points: pts,
    units: typeof p.unit_of_measure === "string" ? p.unit_of_measure : undefined,
    temporal,
    siteName: (id && (await locationName(id, auth))) || id || undefined,
    variableName: `USGS parameter ${parameterCd}${p.statistic_id ? `, statistic ${p.statistic_id}` : ""}`,
    standard_name,
    cf_standard_name: cfNameFor(standard_name),
    geometry: c && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? { type: "Point", coordinates: [c[0], c[1]] } : undefined,
    // Gage height is measured against the station's own local datum, not a national one.
    vertical_datum: standard_name === "gage_height" ? "local gage datum" : undefined,
    coverage: coverageOf(temporal, present),
    quality,
    nodata: { sentinel: null, count: pts.length - present },
    ...(collection.startsWith("latest-") ? { note: "No time was given, so this is the latest value (as NWIS answered)." } : {}),
  };
}

const describeRequest = (params: Record<string, unknown>): string =>
  Object.entries(params)
    .filter(([, v]) => given(v))
    .map(([k, v]) => `${k}=${list(v).join(",")}`)
    .join(" ");

export async function retrieveUsgs(datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<RetrievedSeries> {
  if (NWIS_DATATYPES.has(datatype)) {
    const req = nwisRequest(datatype, params);
    if (datatype === "site-information") {
      const feats = await fetchAll(req, auth);
      if (!feats.length) throw new Error(`No monitoring locations match this request: ${describeRequest(params)}.`);
      const rows = feats.map((f) => ({ ...f.properties, id: f.id ?? f.properties.id, lon: f.geometry?.coordinates?.[0], lat: f.geometry?.coordinates?.[1] }));
      return { points: [], raw: rows };
    }
    return toSeries(req.collection, await fetchAll(req, auth), describeRequest(params), auth);
  }
  if (datatype === "daily" || datatype === "continuous") {
    const req = ogcRequest(datatype, params);
    const limit = given(params.limit) ? Math.max(1, Math.floor(Number(params.limit))) : undefined;
    return toSeries(datatype, await fetchAll(req, auth, limit), describeRequest(params), auth);
  }
  throw new Error(
    `USGS adapter supports instant-values, daily-values, site-information, daily and continuous, not '${datatype}'. ` +
      `(groundwater/water-quality/water-use were retired by USGS; their replacements are field-measurements and samples.)`
  );
}

interface SeriesMeta {
  parameter_code: string;
  parameter_name: string;
  statistic_id: string | null;
  begin: string | null;
  end: string | null;
  computation_period_identifier: string;
}

/**
 * After a failed or empty daily/continuous request for one gauge: what the gauge records
 * (the time-series-metadata collection), so the caller sees a parameter it doesn't carry or
 * dates outside its record instead of guessing. Null when there's nothing to add.
 */
export async function diagnoseUsgs(datatype: string, params: Record<string, unknown>, auth?: RetrievalAuth): Promise<string | null> {
  const daily = datatype === "daily-values" || datatype === "daily";
  if (!daily && datatype !== "instant-values" && datatype !== "continuous") return null;
  const ids = locationIds(params.monitoring_location_id ?? params.site ?? params.sites, "USGS").split(",").filter(Boolean);
  if (ids.length !== 1) return null;
  const id = ids[0];
  const qs = new URLSearchParams({
    f: "json",
    monitoring_location_id: id,
    limit: "200",
    properties: "parameter_code,parameter_name,statistic_id,begin,end,computation_period_identifier",
  });
  const body = await getJson(`${OGC}/time-series-metadata/items?${qs}`, auth);
  const all = ((body?.features ?? []) as { properties: SeriesMeta }[]).map((f) => f.properties);
  if (!all.length) return `${id} has no time series in the USGS Water Data API; check the site number (monitoring-locations finds sites by state, HUC or name).`;
  const kind = daily ? "daily" : "continuous (15-minute)";
  const own = all.filter((s) => s.computation_period_identifier === (daily ? "Daily" : "Points") && s.begin);
  if (!own.length) {
    const other = all.some((s) => s.computation_period_identifier === (daily ? "Points" : "Daily") && s.begin);
    return `${id} has no ${kind} series${other ? `; it has ${daily ? "continuous" : "daily"} ones (try ${daily ? "continuous" : "daily"})` : ""}.`;
  }
  const day = (t: string | null) => (t ?? "").slice(0, 10) || "?";
  const listed = own
    .slice(0, 8)
    .map((s) => `${s.parameter_code} ${s.parameter_name}${daily && s.statistic_id ? ` (statistic ${s.statistic_id})` : ""} ${day(s.begin)} to ${day(s.end)}`);
  const more = own.length > listed.length ? ` (+${own.length - listed.length} more)` : "";
  const asked = list(params.parameter_code ?? params.parameterCd);
  const missing = asked.filter((c) => !own.some((s) => s.parameter_code === c));
  const lead = missing.length ? `${id} has no ${kind} series for parameter ${missing.join(", ")}. ` : "";
  return `${lead}${id}'s ${kind} records: ${listed.join("; ")}${more}.`;
}
