// Native USGS Network Linked Data Index (NLDI) adapter, against NLDI API v3
// (https://api.water.usgs.gov/nldi, spec at /nldi/docs/openapi.json).
//
// HydroLang's nldi.js was written against the older API and no longer matches it —
// live-checked 2026-09-24 against the published OpenAPI spec:
//   - lookups / characteristics: removed in v3 (404 at every path).
//   - getNavigationFeatures: puts `distance` in the path (/…/flowlines/10 → 404);
//     v3 takes it as a query parameter.
//   - getNavigationTypes: /navigation-types is now /navigation.
//   - features: lists a whole feature source with no limit, so `comid` (2.7M
//     flowlines) 502s; v3 pages it with limit/offset.
//   - A missing path value is substituted as the literal text "undefined".
//   - It has no GetFeatureByIdentifier for sources other than comid (getFeature here),
//     and none of v3's f / excludeGeometry / trimStart / trimTolerance / splitCatchment.
// The endpoint definition (sources/defs/nldi.ts) declares the params; this adapter
// forwards exactly those, per endpoint, as the OpenAPI lists them.
// The double slash in HydroLang's URLs (base ends in "/", paths start with "/") that
// an earlier note blamed is harmless: NLDI serves //linked-data/… fine.
//
// Every endpoint returns GeoJSON except linkedData and getNavigationTypes (JSON
// lists); both come back as `raw`, which retrieve_data stores as a vector or
// table artifact.

import type { RetrievedSeries } from "./usgs.ts";
import { rateLimitNote } from "../lib/failure.ts";

const BASE = process.env.HYDRO_NLDI_API_URL ?? "https://api.water.usgs.gov/nldi";
const FETCH_TIMEOUT_MS = 120_000;
const DEFAULT_LIST_LIMIT = 100;

const NAV_MODES = ["UM", "UT", "DM", "DD"];
const POINT_WKT = /^POINT\s*\(\s*-?\d+(\.\d+)?\s+-?\d+(\.\d+)?\s*\)$/i;

export function supportedDatatypes(): string[] {
  return [
    "linkedData", "features", "getFeature", "getComid", "getFeatureByCoordinates", "getHydrologicLocation",
    "getBasin", "getNavigationTypes", "getNavigationFeatures", "getFlowlines",
  ];
}

type Params = Record<string, unknown>;

function str(params: Params, name: string, datatype: string): string {
  const v = params[name];
  if (v === undefined || v === null || String(v).trim() === "") {
    throw new Error(`nldi ${datatype} requires params.${name}.`);
  }
  return encodeURIComponent(String(v).trim());
}

function navMode(params: Params, datatype: string): string {
  const mode = String(params.navigationMode ?? "").toUpperCase();
  if (!NAV_MODES.includes(mode)) {
    throw new Error(`nldi ${datatype} requires params.navigationMode, one of ${NAV_MODES.join(", ")} (upstream main/tributaries, downstream main/diversions).`);
  }
  return mode;
}

function coords(params: Params, datatype: string): string {
  const c = String(params.coords ?? "").trim();
  if (!POINT_WKT.test(c)) {
    throw new Error(`nldi ${datatype} requires params.coords as "POINT(longitude latitude)", e.g. "POINT(-91.541 41.657)".`);
  }
  return c;
}

/** Path + query for one request. Only the options each endpoint accepts are forwarded. */
function buildRequest(datatype: string, p: Params): { path: string; query: URLSearchParams } {
  const q = new URLSearchParams();
  const setIf = (name: string) => {
    const v = p[name];
    if (v !== undefined && v !== null && v !== "") q.set(name, String(v));
  };
  const feature = () => `${str(p, "featureSource", datatype)}/${str(p, "featureId", datatype)}`;

  switch (datatype) {
    case "linkedData":
      return { path: "/linked-data", query: q };
    case "features":
      q.set("limit", String(p.limit ?? DEFAULT_LIST_LIMIT));
      setIf("offset");
      setIf("f");
      return { path: `/linked-data/${str(p, "featureSource", datatype)}`, query: q };
    case "getFeature":
      setIf("f");
      return { path: `/linked-data/${feature()}`, query: q };
    case "getComid":
      setIf("f");
      return { path: `/linked-data/comid/${str(p, "comid", datatype)}`, query: q };
    case "getFeatureByCoordinates":
      q.set("coords", coords(p, datatype));
      return { path: "/linked-data/comid/position", query: q };
    case "getHydrologicLocation":
      q.set("coords", coords(p, datatype));
      return { path: "/linked-data/hydrolocation", query: q };
    case "getBasin":
      setIf("simplified");
      setIf("splitCatchment");
      return { path: `/linked-data/${feature()}/basin`, query: q };
    case "getNavigationTypes":
      return { path: `/linked-data/${feature()}/navigation`, query: q };
    case "getNavigationFeatures":
      setIf("distance");
      setIf("trimStart");
      setIf("trimTolerance");
      setIf("excludeGeometry");
      setIf("f");
      return {
        path: `/linked-data/${feature()}/navigation/${navMode(p, datatype)}/${str(p, "dataSource", datatype)}`,
        query: q,
      };
    case "getFlowlines":
      setIf("distance");
      setIf("trimStart");
      setIf("trimTolerance");
      setIf("excludeGeometry");
      return { path: `/linked-data/comid/${str(p, "comid", datatype)}/navigation/${navMode(p, datatype)}/flowlines`, query: q };
    default:
      throw new Error(`NLDI adapter supports ${supportedDatatypes().join("|")}, not '${datatype}'.`);
  }
}

/** NLDI errors are RFC 7807 problem+json; surface its `detail`, not the whole body. */
async function errorText(res: Response): Promise<string> {
  const body = await res.text();
  try {
    const j = JSON.parse(body) as { detail?: string; title?: string };
    return j.detail ?? j.title ?? body.slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

async function getJson(path: string, what: string): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { accept: "application/json, application/geo+json, application/ld+json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`NLDI ${what} -> HTTP ${res.status}: ${await errorText(res)}${res.status === 429 ? rateLimitNote(res.headers) : ""}`);
  // f=html asks for a page; anything that isn't JSON comes back as text.
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// NLDI answers several bad requests with HTTP 200 instead of an error (live-checked
// 2026-09-24), which the retrieve tool would store as a successful, empty result:
//   - an unknown navigation dataSource (a typo such as "nwissites", or "Flowlines"
//     capitalised) returns an empty collection, which reads as "nothing upstream";
//   - navigating from a COMID that does not exist returns an empty collection;
//   - /navigation lists the four modes for any id at all, real or not.
// And an out-of-range COMID (99999999999) makes NLDI report "Database is temporarily
// unavailable" (503) rather than not-found. Each is checked here instead.

const MAX_COMID = 2147483647; // NHDPlus COMIDs are 32-bit integers

function checkComid(v: unknown, name: string, datatype: string): void {
  const s = String(v ?? "").trim();
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > MAX_COMID) {
    throw new Error(`nldi ${datatype}: params.${name} must be an NHDPlus COMID, a whole number from 1 to ${MAX_COMID}; got ${JSON.stringify(v)}.`);
  }
}

let sources: Promise<string[]> | null = null;
/** NLDI's feature source names, fetched once per process. */
function sourceNames(): Promise<string[]> {
  sources ??= (getJson("/linked-data", "linkedData") as Promise<{ source: string }[]>)
    .then((list) => list.map((s) => s.source))
    .catch((e) => {
      sources = null; // don't cache a failure
      throw e;
    });
  return sources;
}

/** The canonical name of a navigation dataSource, or an error listing the valid ones. */
async function resolveDataSource(v: unknown, datatype: string): Promise<string> {
  const want = String(v ?? "").trim().toLowerCase();
  if (want === "flowlines") return "flowlines";
  const names = await sourceNames();
  const hit = names.find((n) => n.toLowerCase() === want);
  if (!hit) throw new Error(`nldi ${datatype}: unknown dataSource ${JSON.stringify(v)}. Use flowlines or one of: ${names.join(", ")}.`);
  return hit;
}

/** 404 with NLDI's own message when the feature does not exist. */
async function requireFeature(source: string, id: string, datatype: string): Promise<void> {
  await getJson(`/linked-data/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, datatype);
}

/** Datatypes addressed by featureSource + featureId (where a comid featureId is range-checked). */
const BY_FEATURE = new Set(["getFeature", "getBasin", "getNavigationTypes", "getNavigationFeatures"]);

const truthy = (v: unknown): boolean => v === true || String(v).trim().toLowerCase() === "true";

export async function retrieveNldi(datatype: string, params: Params): Promise<RetrievedSeries> {
  const p: Params = { ...params };
  if (datatype === "getComid" || datatype === "getFlowlines") checkComid(p.comid, "comid", datatype);
  if (BY_FEATURE.has(datatype) && String(p.featureSource ?? "").trim().toLowerCase() === "comid") {
    checkComid(p.featureId, "featureId", datatype);
  }
  // Live 2026-09-25: /linked-data/comid/{id}/navigation/{mode}/flowlines?trimStart=true is a
  // 400 "Cannot use trimStart with comid source." A reach has no start measure to trim at.
  if (datatype === "getFlowlines" && truthy(p.trimStart)) {
    throw new Error(
      "nldi getFlowlines: NLDI refuses trimStart when navigating from a COMID (a reach has no start point to trim at). " +
        "To trim at a gauge, use getNavigationFeatures with featureSource=nwissite and dataSource=flowlines."
    );
  }
  if (datatype === "getNavigationFeatures") p.dataSource = await resolveDataSource(p.dataSource, datatype);

  const { path, query } = buildRequest(datatype, p);
  const start = datatype === "getFlowlines"
    ? { source: "comid", id: String(p.comid).trim() }
    : { source: String(p.featureSource ?? "").trim(), id: String(p.featureId ?? "").trim() };

  if (datatype === "getNavigationTypes") await requireFeature(start.source, start.id, datatype);
  const raw = (await getJson(`${path}${query.size ? `?${query}` : ""}`, datatype)) as { features?: unknown[] };

  // An empty walk is a real answer only if the start feature exists.
  if ((datatype === "getNavigationFeatures" || datatype === "getFlowlines") && raw.features?.length === 0) {
    await requireFeature(start.source, start.id, datatype);
  }
  if (datatype === "getNavigationFeatures" && raw.features?.length) {
    const note = await orderAlongStream(raw as { features: NavFeature[] }, start, p);
    return { points: [], raw, normalized: false, ...(note ? { note } : {}) };
  }
  return { points: [], raw, normalized: false };
}

interface NavFeature {
  properties?: { identifier?: string; comid?: number | string; measure?: number | string; [k: string]: unknown };
  [k: string]: unknown;
}

/**
 * Put a navigation's features in stream order and drop the ones that aren't on the walk.
 * NLDI returns every feature on each reach it passes, in no order: the start gauge itself,
 * and on the starting reach sites on the other side of it (a "downstream" walk from
 * 05454500 listed 05454450, which is upstream on the same reach). Order is the walk's own
 * flowline order, then the position along each reach (NHD measure: 0 at the downstream
 * end, 100 upstream). Each feature gets `position` (1 = nearest the start).
 */
async function orderAlongStream(raw: { features: NavFeature[] }, start: { source: string; id: string }, p: Params): Promise<string | null> {
  const mode = String(p.navigationMode ?? "").toUpperCase();
  const down = mode === "DM" || mode === "DD";
  let startProps: NavFeature["properties"];
  let order: string[] = [];
  try {
    const [origin, lines] = await Promise.all([
      getJson(`/linked-data/${encodeURIComponent(start.source)}/${encodeURIComponent(start.id)}`, "getNavigationFeatures") as Promise<{ features?: NavFeature[] }>,
      getJson(
        `/linked-data/${encodeURIComponent(start.source)}/${encodeURIComponent(start.id)}/navigation/${mode}/flowlines?distance=${encodeURIComponent(String(p.distance ?? 50))}`,
        "getNavigationFeatures"
      ) as Promise<{ features?: { properties?: { nhdplus_comid?: number | string } }[] }>,
    ]);
    startProps = origin.features?.[0]?.properties;
    order = (lines.features ?? []).map((f) => String(f.properties?.nhdplus_comid ?? ""));
  } catch {
    return null; // Ordering is a courtesy; the walk itself stands.
  }
  const startComid = String(startProps?.comid ?? "");
  const startMeasure = Number(startProps?.measure);
  const index = new Map(order.map((c, i) => [c, i]));
  const before = raw.features.length;
  let wrongSide = 0;
  const kept = raw.features.filter((f) => {
    const pr = f.properties ?? {};
    if (pr.identifier && pr.identifier === start.id) return false;
    if (startComid && String(pr.comid) === startComid && Number.isFinite(startMeasure) && Number.isFinite(Number(pr.measure))) {
      const m = Number(pr.measure);
      // Downstream means a lower measure on the start reach; upstream a higher one.
      if (down ? m > startMeasure : m < startMeasure) {
        wrongSide += 1;
        return false;
      }
    }
    return true;
  });
  const key = (f: NavFeature): [number, number] => {
    const pr = f.properties ?? {};
    const i = index.get(String(pr.comid)) ?? Number.MAX_SAFE_INTEGER;
    const m = Number(pr.measure);
    // Along a reach: downstream walks go from high measure to low, upstream from low to high.
    return [i, Number.isFinite(m) ? (down ? -m : m) : 0];
  };
  kept.sort((a, b) => {
    const [ia, ma] = key(a);
    const [ib, mb] = key(b);
    return ia - ib || ma - mb;
  });
  kept.forEach((f, i) => {
    f.properties = { ...(f.properties ?? {}), position: i + 1 };
  });
  raw.features = kept;
  const wells = kept.filter((f) => /^USGS-\d{15}$/.test(String(f.properties?.identifier ?? ""))).length;
  const tree = mode === "UT" || mode === "DD" ? " (tributaries branch, so the order is approximate beyond the main stem)" : "";
  const removed = before - kept.length;
  return (
    `Sorted along the stream from the start${tree}; 'position' 1 is nearest. ` +
    (removed ? `Removed ${removed}: the start site${wrongSide ? ` and ${wrongSide} on its own reach but ${down ? "upstream" : "downstream"} of it` : ""}. ` : "") +
    (wells ? `${wells} of the ${kept.length} have 15-digit ids (wells, springs or other non-stream sites), not stream gauges.` : "")
  ).trim();
}
