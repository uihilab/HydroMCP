// MeteoNetwork (Italy), API v3: GET with the station code in the path and a Bearer token
// (from POST /v3/login). HydroLang POSTs a JSON body to /v3/data-daily, which the vendor
// answers 405; its v1/v2 JSON-RPC datatypes (stations-lastdays, station-singledate,
// stations-singledate, stations-singledate-country, NearStations) are retired — the service
// is marked DEPRECATED and answers 200 with an empty body — so they are left out here.
// Per-station methods are throttled (5 req/min per swagger; our token reports 3/min).
// Docs: https://api.meteonetwork.it/documentation.html, https://api.meteonetwork.it/swagger.yaml

import type { ParamDef, ResponseDef, SourceDef } from "../types.ts";

const MNW = "https://api.meteonetwork.it/v3";
const DOCS = "https://api.meteonetwork.it/documentation.html";

const response: ResponseDef = {
  // Errors come as {error: true, status_code, message} (unknown station, 429 throttling).
  error: (b: unknown) => {
    const e = b as { error?: unknown; message?: string; status_code?: unknown };
    return e && typeof e === "object" && !Array.isArray(e) && e.error ? `${e.status_code ?? ""} ${e.message ?? JSON.stringify(e)}`.trim() : null;
  },
  records: (b: unknown) => (Array.isArray(b) ? b : null),
};

const stationCode: ParamDef = {
  name: "station_code",
  required: true,
  example: "lmb015",
  note: "MeteoNetwork station code: region prefix + number, e.g. lmb015 (Lombardy), pie…, vnt…",
};
const dataQuality: ParamDef = {
  name: "data_quality",
  allowed: ["true", "false"],
  note: "default true (QC-filtered); false returns unchecked sensor values",
};

export const meteoit: SourceDef = {
  source: "meteoit",
  agency: "MeteoNetwork (Associazione MeteoNetwork)",
  description:
    "MeteoNetwork — Italian community weather-station network: daily summaries (min/mean/max temperature, precipitation, humidity, wind, pressure) " +
    "and latest real-time observations for stations in Italy and neighboring countries.",
  variables: ["temperature", "precipitation", "humidity", "wind", "pressure", "dew_point"],
  // Italy only; find's region hierarchy already places it in Europe.
  regions: ["Italy"],
  quirks: "Per-station methods are throttled to a few requests per minute per token.",
  auth: { in: "bearer", hosts: ["api.meteonetwork.it"] },
  datatypes: [
    {
      datatype: "station-daily",
      period: { end: "now" },
      description: "One station's daily summary (min/mean/max temperature, precipitation, humidity, wind, pressure) for one date (default today).",
      url: `${MNW}/data-daily/{station_code}`,
      params: [
        stationCode,
        { name: "observation_date", type: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", example: "2026-09-20", note: "YYYY-MM-DD, default today" },
        dataQuality,
      ],
      response,
      doc_url: DOCS,
      temporal_res: "daily",
      granularity: "station",
    },
    {
      datatype: "station-realtime",
      period: { start: "now", end: "now" },
      description: "The latest real-time observation (temperature, humidity, pressure, wind, rain rate and daily rain) from one station.",
      url: `${MNW}/data-realtime/{station_code}`,
      params: [stationCode, dataQuality],
      response,
      doc_url: DOCS,
      temporal_res: "sub-hourly",
      granularity: "station",
    },
  ],
};
