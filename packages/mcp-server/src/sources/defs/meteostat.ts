// Meteostat: the JSON API (RapidAPI only: meteostat.p.rapidapi.com, key in x-rapidapi-key
// plus x-rapidapi-host; the free plan is 500 calls/month) and the keyless bulk CSV files
// at data.meteostat.net. The old api.meteostat.net/v2 (x-api-key) is gone, and so is
// station search by name (find-stations, left out so the catalog hides it). Docs:
// https://dev.meteostat.net/api  https://dev.meteostat.net/data/bulk

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const API = "https://meteostat.p.rapidapi.com";
const HOST = "meteostat.p.rapidapi.com";

const UNITS: ParamDef = { name: "units", allowed: ["metric", "imperial", "scientific"], note: "Default metric." };
const MODEL: ParamDef = { name: "model", allowed: ["true", "false"], note: "Fill gaps with model data; default true." };
const freq = (example: string): ParamDef => ({ name: "freq", example, note: "Custom aggregation period (pandas offset alias, e.g. W, 6h; hour units lowercase)." });
const START: ParamDef = { name: "start", required: true, type: "date", example: "2024-01-01", note: "YYYY-MM-DD." };
const END: ParamDef = { name: "end", required: true, type: "date", example: "2024-01-03", note: "YYYY-MM-DD." };
const TZ: ParamDef = { name: "tz", example: "Europe/Berlin", note: "IANA time zone; default UTC." };
const LAT: ParamDef = { name: "lat", required: true, type: "number", example: "50.11" };
const LON: ParamDef = { name: "lon", required: true, type: "number", example: "8.68" };
const ALT: ParamDef = { name: "alt", type: "number", units: "m", example: "112", note: "Point elevation; improves interpolation." };

/** `{meta, data}`; an unknown station or empty window is 200 with data: [] (or null). */
const data = (b: unknown): unknown[] | undefined => {
  if (!b || typeof b !== "object" || !("data" in b)) return undefined;
  const d = (b as { data: unknown }).data;
  return Array.isArray(d) ? d : d ? [d] : [];
};
const rapidError = (b: unknown): string | null => {
  const m = (b as { message?: unknown })?.message;
  return typeof m === "string" && !("data" in (b as object)) ? m : null;
};

const api = (d: Omit<DatatypeDef, "response" | "doc_url"> & { doc: string }): DatatypeDef => {
  const { doc, ...rest } = d;
  return { ...rest, response: { records: data, error: rapidError }, doc_url: `https://dev.meteostat.net/api/${doc}` };
};

export const meteostat: SourceDef = {
  source: "meteostat",
  agency: "Meteostat",
  description:
    "Meteostat — weather station observations worldwide (~20,000 stations): historical and recent hourly/daily temperature, precipitation, wind, pressure, snow and sunshine, plus point-interpolated series and bulk CSV archives.",
  variables: [
    "weather",
    "weather station observations",
    "weather stations",
    "weather observations",
    "temperature",
    "precipitation",
    "wind",
    "air pressure",
    "humidity",
    "snow depth",
    "sunshine",
  ],
  regions: ["global", "Europe", "Germany", "North America"],
  auth: {
    in: "header",
    name: "x-rapidapi-key",
    hosts: [HOST],
    headers: { "x-rapidapi-host": HOST },
    publicDatatypes: ["bulkdata"],
  },
  quirks: "JSON API via RapidAPI (free plan 500 calls/month); bulkdata needs no key.",
  datatypes: [
    api({
      datatype: "dailydata-station",
      period: { end: "now", maxSpan: "P10Y" },
      description: "Daily observations (mean/min/max temperature, precipitation, snow, wind, pressure, sunshine) for one station; up to 10 years per request.",
      url: `${API}/stations/daily`,
      params: [{ name: "station", required: true, example: "10637", note: "Meteostat station id (often the WMO id), e.g. 10637 Frankfurt, 72502 Newark." }, START, END, MODEL, freq("W"), UNITS],
      doc: "stations/daily.html",
      temporal_res: "daily",
      granularity: "station",
      consumes: ["meteostat.station"],
    }),
    api({
      datatype: "hourlydata-stations",
      period: { end: "now", maxSpan: "P30D" },
      description: "Hourly observations (temperature, dew point, humidity, precipitation, wind, pressure, condition) for one station; up to 30 days per request.",
      url: `${API}/stations/hourly`,
      params: [{ name: "station", required: true, example: "10637" }, START, { ...END, example: "2024-01-01" }, TZ, MODEL, freq("6h"), UNITS],
      doc: "stations/hourly",
      temporal_res: "hourly",
      granularity: "station",
      consumes: ["meteostat.station"],
    }),
    api({
      datatype: "dailydata-point",
      period: { end: "now", maxSpan: "P10Y" },
      description: "Daily weather at any lat/lon, interpolated from nearby stations; up to 10 years per request.",
      url: `${API}/point/daily`,
      params: [LAT, LON, ALT, START, END, MODEL, freq("W"), UNITS],
      doc: "point/daily.html",
      temporal_res: "daily",
      spatial_query: "point",
      granularity: "point",
    }),
    api({
      datatype: "hourlydata-point",
      period: { end: "now", maxSpan: "P30D" },
      description: "Hourly weather at any lat/lon, interpolated from nearby stations; up to 30 days per request.",
      url: `${API}/point/hourly`,
      params: [LAT, LON, ALT, START, { ...END, example: "2024-01-01" }, TZ, MODEL, freq("6h"), UNITS],
      doc: "point/hourly",
      temporal_res: "hourly",
      spatial_query: "point",
      granularity: "point",
    }),
    api({
      datatype: "nearby-stations",
      description: "Weather stations nearest a lat/lon (id, name, distance), for use with the station datatypes.",
      url: `${API}/stations/nearby`,
      params: [
        LAT,
        { name: "long", as: "lon", required: true, type: "number", example: "8.68", note: "Longitude (sent as lon)." },
        { name: "limit", type: "number", example: "5", note: "Default 10." },
        { name: "radius", type: "number", units: "m", example: "50000", note: "Search radius in meters; default 100000." },
      ],
      doc: "stations/nearby.html",
      spatial_query: "point",
      granularity: "station",
      produces: ["meteostat.station"],
    }),
    api({
      datatype: "station-meta",
      description: "Metadata (name, country, coordinates, elevation, identifiers, inventory) for one station, looked up by Meteostat id, WMO id or ICAO code.",
      url: `${API}/stations/meta`,
      params: [
        { name: "id", example: "10637", note: "Meteostat station id." },
        { name: "wmo", note: "WMO station id, e.g. 10637." },
        { name: "icao", note: "ICAO airport code, e.g. EDDF." },
      ],
      oneOf: [{ name: "station", params: ["id", "wmo", "icao"] }],
      doc: "stations/meta.html",
      granularity: "station",
      produces: ["meteostat.station"],
    }),
    {
      datatype: "bulkdata",
      period: { end: "+P10D" },
      description:
        "A station's archive as a gzip CSV from Meteostat's keyless bulk data service: one year of hourly or daily rows, or the station's whole monthly record.",
      // Hourly and daily files are per year; the monthly file has no year segment
      // (data.meteostat.net/monthly/{station}.csv.gz).
      url: "https://data.meteostat.net/{granularity}/{year?}/{station}.csv.gz",
      params: [
        { name: "station", required: true, example: "10637", note: "Meteostat station id, e.g. 72502." },
        { name: "granularity", required: true, allowed: ["hourly", "daily", "monthly"], example: "daily" },
        { name: "year", example: "2024", note: "Required for hourly and daily; leave it out for monthly (one file per station)." },
      ],
      check: (p) =>
        p.granularity === "monthly"
          ? p.year !== undefined && p.year !== ""
            ? "the monthly file covers the station's whole record; leave out params.year."
            : null
          : p.year === undefined || p.year === ""
            ? `${p.granularity} files are one per year; add params.year (e.g. 2024).`
            : null,
      doc_url: "https://dev.meteostat.net/data/bulk",
      granularity: "station",
      consumes: ["meteostat.station"],
    },
  ],
};
