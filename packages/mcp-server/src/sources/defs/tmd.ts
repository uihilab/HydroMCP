// Thai Meteorological Department open-data APIs (data.tmd.go.th/api), key-gated: every
// call carries uid + ukey query params (docs' public demo pair uid=demo&ukey=demokey).
// Docs: https://data.tmd.go.th/api/index1.php
// HydroLang's V1 forecast/today URLs hang; the v2 ones are used. HydroLang's radar-support
// has no vendor endpoint (404), so it is not defined (hidden from the catalog).

import type { DatatypeDef, SourceDef } from "../types.ts";

const API = "https://data.tmd.go.th/api";
const INDEX = "https://data.tmd.go.th/api/index1.php";
const FORMAT = { name: "format", allowed: ["xml", "json"], example: "json", note: "Default xml." };

/** Bad credentials come back as 200 text/html "Authentication Fail"; a missing uid as
 *  200 "Exception:null". */
const tmdError = (b: unknown): string | null => {
  if (typeof b !== "string") return null;
  const head = b.trim().slice(0, 200);
  if (!head) return "empty response (usually a missing or rejected uid/ukey)";
  if (/Authentication Fail/i.test(head)) return "Authentication Fail (uid/ukey rejected)";
  if (/^Exception\b/i.test(head)) return `${head} (usually a missing uid/ukey)`;
  return null;
};

/** The records: the first array under the payload's container (Provinces.Province,
 *  Stations.Station, DailyEarthquakes, …); an empty container ({}) is no data. JSON only. */
const tmdRecords = (b: unknown): unknown[] | null => {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  for (const [k, v] of Object.entries(b)) {
    if (/^(@attributes|header)$/i.test(k)) continue;
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const inner = Object.values(v);
      if (inner.length === 0) return [];
      const arr = inner.find(Array.isArray);
      if (arr) return arr as unknown[];
      return inner;
    }
  }
  return null;
};

const tmdDt = (d: Omit<DatatypeDef, "response" | "doc_url"> & { doc_url?: string }): DatatypeDef => ({
  doc_url: INDEX,
  ...d,
  response: { error: tmdError, records: tmdRecords },
});

export const tmd: SourceDef = {
  source: "tmd",
  agency: "Thai Meteorological Department (TMD)",
  description:
    "Thai Meteorological Department (TMD) — Thailand's daily and 7-day weather forecasts by province (temperature, " +
    "rainfall, wind), today's station observations, and daily earthquake events in the region (API key: uid + ukey).",
  variables: ["weather", "weather forecast", "forecast", "temperature", "precipitation", "rainfall", "wind", "humidity", "earthquake", "seismic"],
  regions: ["Thailand"],
  // ENGINE-GAP: TMD needs TWO query-param credentials on every call, uid=…&ukey=…. The
  // engine sends one credential under one name, so only ukey is defined and uid is never
  // sent (vendor answers "Authentication Fail"). Needed: a multi-part key (e.g.
  // HYDRO_KEY_TMD="uid:ukey" split into two query params).
  auth: { in: "query", name: "ukey", hosts: ["data.tmd.go.th"] },
  datatypes: [
    tmdDt({
      datatype: "forecast-daily",
      period: { start: "now", end: "+P1D" },
      description: "Today's weather forecast for Thailand's regions and provinces (weather description, min/max temperature, rain chance, wind).",
      url: `${API}/WeatherForecastDaily/v2/`,
      params: [FORMAT],
      doc_url: "https://data.tmd.go.th/api/doc/reference/WeatherForecastDaily_ver2.pdf",
      temporal_res: "daily",
    }),
    tmdDt({
      datatype: "forecast-7day",
      period: { start: "now", end: "+P7D" },
      description: "7-day forecast for each Thai province: min/max temperature, rainfall and rain-area percentage, wind, humidity, weather description.",
      url: `${API}/WeatherForecast7Days/v2/`,
      params: [FORMAT, { name: "Province", example: "Bangkok", note: "Province name (Thai or English); documented, but ignored by the demo account (all 77 returned)." }],
      doc_url: "https://data.tmd.go.th/api/doc/reference/WeatherForecast7Days_ver2.pdf",
      temporal_res: "daily",
    }),
    tmdDt({
      datatype: "weather-today",
      period: { start: "-P1D", end: "now" },
      description: "Today's 07:00 observations and 24-hour statistics (temperature, min/max, rainfall, humidity, pressure, wind) at each Thai weather station.",
      url: `${API}/WeatherToday/v2/`,
      params: [FORMAT],
      doc_url: "https://data.tmd.go.th/api/doc/reference/WeatherToday_ver2.pdf",
      temporal_res: "daily",
      granularity: "station",
    }),
    tmdDt({
      datatype: "seismology-daily",
      period: { start: "-P1D", end: "now" },
      description: "Earthquakes of the last day in Thailand and the region (origin, time, magnitude, depth, location), from TMD's seismic network.",
      url: `${API}/DailySeismicEvent/v1/`,
      params: [FORMAT],
    }),
  ],
};
