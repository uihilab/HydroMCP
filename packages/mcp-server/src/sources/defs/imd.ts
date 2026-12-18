// India Meteorological Department: IMD's own API Management Platform (api.imd.gov.in),
// which replaces the data.gov.in route HydroLang assumed. Key-gated. Docs:
// https://api.imd.gov.in/public/api_reference.html
// HydroLang's forecast-tourism (a data.gov.in placeholder resource id) has no vendor
// endpoint, so it is not defined (hidden from the catalog).

import type { SourceDef } from "../types.ts";

const API = "https://api.imd.gov.in/api/v1";
const DOCS = "https://api.imd.gov.in/public/api_reference.html";

/** IMD answers errors as {"error": "..."}. */
const imdError = (b: unknown): string | null =>
  b && typeof b === "object" && !Array.isArray(b) && typeof (b as { error?: unknown }).error === "string" ? (b as { error: string }).error : null;

export const imd: SourceDef = {
  source: "imd",
  agency: "India Meteorological Department (IMD)",
  description:
    "India Meteorological Department (IMD) — city weather forecasts, district rainfall (daily to cumulative, with normals " +
    "and departures) and tropical cyclone tracks for India and the North Indian Ocean, via IMD's API platform (key).",
  variables: ["weather", "forecast", "weather forecast", "temperature", "precipitation", "rainfall", "cyclone", "tropical cyclone"],
  regions: ["India", "North Indian Ocean", "Bay of Bengal", "Arabian Sea"],
  // ENGINE-GAP: IMD needs TWO credentials on every call: header `X-API-Key: <key>` AND
  // `Authorization: Bearer <JWT>` (live: without the JWT → "Authorization header missing
  // or invalid"; bad JWT → "Invalid or expired JWT token"). The engine sends one
  // credential, so only X-API-Key is defined. Needed: a multi-part key (API key + JWT)
  // sent as two headers.
  auth: { in: "header", name: "X-API-Key", hosts: ["api.imd.gov.in"] },
  datatypes: [
    {
      datatype: "forecast-city",
      period: { start: "now", end: "+P6D" },
      description: "7-day city weather forecast (weather, min/max temperature, humidity, sunrise/sunset) for one IMD city station, or all cities when no id is given.",
      url: `${API}/cityforecast`,
      params: [{ name: "id", pattern: "^\\d+$", example: "42182", note: "IMD city/station id (42182 New Delhi Safdarjung, 43003 Mumbai Colaba, 42809 Kolkata Alipore); list via /cityforecast_mapping." }],
      response: { error: imdError },
      doc_url: DOCS,
      temporal_res: "daily",
    },
    {
      datatype: "rainfall-district",
      period: { start: "-P1D", end: "now" },
      description: "District rainfall — daily, weekly, monthly and seasonal cumulative actuals with normals and percentage departures — for one Indian district, or all.",
      url: `${API}/districtrainfall`,
      params: [{ name: "id", pattern: "^\\d+$", example: "164", note: "IMD district id." }],
      response: { error: imdError },
      doc_url: DOCS,
      temporal_res: "daily",
    },
    {
      datatype: "cyclone-data",
      period: { start: "-P14D", end: "+P5D" },
      description: "Observed and forecast track (position, intensity, wind) of the currently active tropical cyclone(s) in the North Indian Ocean; empty when none is active.",
      url: `${API}/cyclone_track`,
      params: [],
      response: { error: imdError },
      doc_url: DOCS,
    },
  ],
};
