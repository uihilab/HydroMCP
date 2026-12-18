// MET Norway (Meteorologisk institutt) weather API, no key. Docs:
// https://api.met.no/weatherapi/documentation  https://api.met.no/doc/TermsOfService
// The terms require an identifying User-Agent (the server installs one globally), at
// most 20 requests/second in total, and coordinates truncated to 4 decimals.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const API = "https://api.met.no/weatherapi";

/** The terms ask for at most 4 decimals (more defeats their cache and may be refused). */
const coord = (v: unknown): string => String(v).replace(/(\.\d{4})\d+$/, "$1");

const point: ParamDef[] = [
  { name: "lat", required: true, type: "number", example: "59.91", encode: coord, note: "degrees north; sent with at most 4 decimals" },
  { name: "lon", required: true, type: "number", example: "10.75", encode: coord, note: "degrees east; sent with at most 4 decimals" },
];
const altitude: ParamDef = { name: "altitude", type: "number", units: "m", note: "ground height in whole meters (improves temperature), e.g. 10" };

type GeoJsonForecast = { properties?: { meta?: { error?: string }; timeseries?: unknown[] } };
const response: DatatypeDef["response"] = {
  records: (b) => (b as GeoJsonForecast)?.properties?.timeseries,
  // Points without coverage (e.g. inland for oceanforecast) answer 200 with meta.error.
  error: (b) => (b as GeoJsonForecast)?.properties?.meta?.error,
};

const forecast = (datatype: string, path: string, description: string, params: ParamDef[], extra: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  url: `${API}/${path}`,
  params,
  response,
  doc_url: `${API}/${path.split("/").slice(0, 2).join("/")}/documentation`,
  spatial_query: "point",
  ...extra,
});

export const metno: SourceDef = {
  source: "metno",
  shape: "grid",
  agency: "MET Norway (Norwegian Meteorological Institute)",
  description:
    "MET Norway weather API — point weather forecasts worldwide (temperature, precipitation, wind, ~9 days), " +
    "ocean/wave forecasts for Northern European seas, and 2-hour precipitation nowcasts for the Nordic countries.",
  variables: [
    "temperature forecast", "weather forecast", "forecast", "temperature", "precipitation", "wind", "weather",
    "wave height", "waves", "sea temperature", "ocean currents", "nowcast",
  ],
  regions: ["Norway", "Nordic", "Scandinavia", "Europe", "global"],
  quirks: "Identifying User-Agent required; max 20 req/s total; coordinates truncated to 4 decimals. GeoJSON out.",
  datatypes: [
    forecast(
      "locationforecast-compact",
      "locationforecast/2.0/compact",
      "Weather forecast for a point (air temperature, precipitation, wind, clouds, humidity, pressure) for the next ~9 days, main variables only.",
      [...point, altitude],
      { period: { start: "now", end: "+P9D" }, regions: ["global"] }
    ),
    forecast(
      "locationforecast-complete",
      "locationforecast/2.0/complete",
      "Weather forecast for a point for the next ~9 days with every variable, including precipitation probability and temperature percentiles.",
      [...point, altitude],
      { period: { start: "now", end: "+P9D" }, regions: ["global"] }
    ),
    forecast(
      "oceanforecast",
      "oceanforecast/2.0/complete",
      "Ocean forecast for a sea point in Northern/Western European waters: wave height and direction, sea temperature and currents (inland points have no data).",
      [
        { ...point[0], example: "60.1" },
        { ...point[1], example: "5" },
      ],
      { coverage: "Northern/Western European seas", regions: ["Norway", "Nordic"], period: { start: "now", end: "+P8D" } }
    ),
    forecast(
      "nowcast",
      "nowcast/2.0/complete",
      "Precipitation and weather nowcast for the next 2 hours in 5-minute steps, for points in Norway, Sweden, Finland and Denmark.",
      [...point, altitude],
      { coverage: "Nordic countries", regions: ["Nordic"], period: { start: "now", end: "+PT2H" } }
    ),
  ],
};
