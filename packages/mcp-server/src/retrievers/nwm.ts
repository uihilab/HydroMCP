// Native National Water Model adapter, over CIROH's NWM API (https://nwm-api.ciroh.org).
//
// HydroLang's nwm.js declares five datatypes with startDate/endDate and
// COMID-from-coordinates, but every one has `endpoint: null` and the file contains no
// URL builder — a specification with no client, which is why the catalog marked the
// whole source not executable.
//
// The alternative was reading NOAA's public Zarr store directly. That needs HTTP range
// requests against a remote chunked array: `chrtout.zarr` is 367,439 hourly steps by
// 2.78 million reaches, so a reach-and-period slice means fetching the chunks that
// cover that window rather than the store. The container's SciWrid ops do slice a time
// range (raster.trim takes t1/t2/dateRange) but only over bytes already in the blob
// store, and the store is far too large to land there first. The CIROH API exists to
// do that slicing server-side, so this adapter calls it.
//
// Coverage note: /analysis-assim is the model's best estimate of observed conditions
// over a rolling archive, not the 1979-2020 retrospective. A comparison against a gauge
// across the full retrospective still wants the Zarr path.
//
// The endpoint definition (sources/defs/nwm.ts) declares these four datatypes and their
// params. HydroLang's gridded datatypes (point-data, grid-data, timeseries-data,
// dataset-info, bulk-extraction) read the NWM retrospective Zarr stores instead
// (retrievers/gridded/nwm-zarr.ts).

import type { RetrievedSeries } from "./usgs.ts";
import type { RetrievalAuth } from "./registry.ts";

const BASE = process.env.HYDRO_NWM_API_URL ?? "https://nwm-api.ciroh.org";
const FETCH_TIMEOUT_MS = 120_000;
/** The only hosts the API key is sent to. */
const KEY_HOSTS = ["nwm-api.ciroh.org"];

export function supportedDatatypes(): string[] {
  return ["analysis-assim", "forecast", "return-period", "geometry"];
}

/** Paths keyed by the datatype the catalog exposes. */
const PATHS: Record<string, string> = {
  "analysis-assim": "/analysis-assim",
  forecast: "/forecast",
  "return-period": "/return-period",
  geometry: "/geometry",
};

/** Params each endpoint accepts, from the published OpenAPI spec. Anything else is dropped. */
const ALLOWED: Record<string, string[]> = {
  "analysis-assim": ["start_time", "end_time", "comids", "hydroshare_id", "output_format", "run_offset"],
  forecast: ["forecast_type", "reference_time", "comids", "hydroshare_id", "ensemble", "output_format"],
  "return-period": ["comids", "hydroshare_id", "return_periods", "output_format", "order_by_comid"],
  geometry: ["comids", "hydroshare_id", "lat", "lon", "output_format"],
};

async function callApi(
  datatype: string,
  params: Record<string, unknown>,
  auth?: RetrievalAuth
): Promise<unknown> {
  const path = PATHS[datatype];
  if (!path) throw new Error(`NWM adapter supports ${supportedDatatypes().join("|")}, not '${datatype}'.`);

  const qs = new URLSearchParams();
  for (const name of ALLOWED[datatype]) {
    const v = params[name];
    if (v === undefined || v === null || v === "") continue;
    qs.set(name, Array.isArray(v) ? v.join(",") : String(v));
  }
  if (!qs.has("output_format")) qs.set("output_format", "json");
  const csv = qs.get("output_format") === "csv";

  // geometry: "lat ... Must provide lon as well if provided" (OpenAPI description).
  if (datatype === "geometry" && (qs.has("lat") !== qs.has("lon"))) {
    throw new Error("nwm geometry needs lat and lon together (or comids / hydroshare_id instead).");
  }

  // Every endpoint answers 401 without a key (live 2026-09-25), so the definition marks the
  // source key-gated and the tool refuses before we get here when HYDRO_KEY_NWM is unset.
  // The key goes only to CIROH's own host, over https (HYDRO_NWM_API_URL may point elsewhere).
  const headers: Record<string, string> = { accept: csv ? "text/csv, application/json" : "application/json" };
  const url = new URL(`${BASE}${path}`);
  if (auth?.key && url.protocol === "https:" && KEY_HOSTS.includes(url.hostname)) headers[auth.keyName || "x-api-key"] = auth.key;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}?${qs}`, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `NWM API returned ${res.status}. It needs an API key: set HYDRO_KEY_NWM server-side ` +
        `(see https://hub.ciroh.org/docs/products/data-management/bigquery-api/).`
    );
  }
  if (!res.ok) throw new Error(`NWM ${datatype} -> HTTP ${res.status} for ${path}?${qs}`);
  // output_format=csv answers CSV text, which res.json() would throw on: keep it as text.
  const text = await res.text();
  if (csv) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Pull [ISO, value] pairs out of whatever row shape the API returns for streamflow. */
function toPoints(payload: unknown): (readonly [string, number | null])[] {
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : ((payload as Record<string, unknown>)?.data as unknown[]) ?? [];
  const out: (readonly [string, number | null])[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const t = o.time ?? o.timestamp ?? o.datetime ?? o.valid_time ?? o.date;
    const v = o.streamflow ?? o.value ?? o.flow ?? o.q;
    if (t === undefined || v === undefined) continue;
    const n = Number(v);
    out.push([String(t), Number.isFinite(n) ? n : null]);
  }
  return out;
}

export async function retrieveNwm(
  datatype: string,
  params: Record<string, unknown>,
  auth?: RetrievalAuth
): Promise<RetrievedSeries> {
  const raw = await callApi(datatype, params, auth);

  // An empty row list (or an empty CSV) is "no data", not a result to store.
  const rows = Array.isArray(raw) ? raw : (raw as { data?: unknown })?.data;
  if ((Array.isArray(rows) && rows.length === 0) || (typeof raw === "string" && raw.trim().split(/\r?\n/).length < 2)) {
    throw new Error(`nwm ${datatype} returned no data for this request (0 rows).`);
  }

  // geometry and return-period are lookups, not series: hand them back as a table.
  if (datatype === "geometry" || datatype === "return-period") {
    return { points: [], raw };
  }

  const points = toPoints(raw);
  if (points.length === 0) {
    return { points: [], raw, note: `${datatype} returned no recognizable streamflow rows; the raw payload is stored.` };
  }

  const present = points.filter((p) => p[1] !== null).length;
  return {
    points,
    // NWM reports streamflow in m3/s.
    units: "m3/s",
    standard_name: "discharge",
    cf_standard_name: "water_volume_transport_in_river_channel",
    temporal: { start: String(points[0][0]), end: String(points[points.length - 1][0]), step: "PT1H" },
    variableName: "streamflow",
    nodata: { sentinel: null, count: points.length - present },
    raw,
  };
}
