// NASA POWER temporal API (no key). Docs:
// https://power.larc.nasa.gov/docs/services/api/temporal/daily/
// https://power.larc.nasa.gov/docs/services/api/temporal/climatology/
// The regional endpoint takes hyphenated bbox names (latitude-min …); we keep HydroLang's
// underscore names for the tool and send the vendor's via `as` (this replaces the old
// PARAM_KEY_REMAP in retrievers/hydrolang.ts). There is no global endpoint (the old
// monthly/global datatype 404s), so it is left out and hidden.

import type { ParamDef, SourceDef, VocabEntry } from "../types.ts";

// POWER parameter ids for common variables, checked by the live sweep.
// https://power.larc.nasa.gov/docs/services/api/ (parameter manifest per community)
const PARAMETERS: VocabEntry[] = [
  { variable: "air_temperature", code: "T2M", units: "°C", note: "at 2 m" },
  { variable: "air_temperature", code: "T2M_MAX", units: "°C", note: "daily maximum" },
  { variable: "air_temperature", code: "T2M_MIN", units: "°C", note: "daily minimum" },
  { variable: "dew_point", code: "T2MDEW", units: "°C" },
  { variable: "relative_humidity", code: "RH2M", units: "%" },
  { variable: "specific_humidity", code: "QV2M", units: "g/kg" },
  { variable: "precipitation", code: "PRECTOTCORR", units: "mm/day" },
  { variable: "wind_speed", code: "WS2M", units: "m/s", note: "at 2 m" },
  { variable: "wind_speed", code: "WS10M", units: "m/s", note: "at 10 m" },
  { variable: "wind_direction", code: "WD10M", units: "°" },
  { variable: "solar_radiation", code: "ALLSKY_SFC_SW_DWN", units: "kWh/m²/day" },
  { variable: "longwave_radiation", code: "ALLSKY_SFC_LW_DWN", units: "W/m²" },
  { variable: "cloud_cover", code: "CLOUD_AMT", units: "%" },
  { variable: "surface_pressure", code: "PS", units: "kPa" },
  { variable: "soil_moisture", code: "GWETTOP", units: "1", note: "surface soil wetness, 0-1" },
];

const POWER = "https://power.larc.nasa.gov/api/temporal";
const DAILY_DOCS = "https://power.larc.nasa.gov/docs/services/api/temporal/daily/";
const CLIM_DOCS = "https://power.larc.nasa.gov/docs/services/api/temporal/climatology/";

const YMD = "^\\d{8}$";
const YEAR = "^\\d{4}$";

/** POWER JSON: a Feature (point) or FeatureCollection (regional) with properties.parameter. */
const powerRecords = (b: unknown): unknown[] | undefined => {
  if (!b || typeof b !== "object") return undefined;
  const o = b as { features?: unknown[]; properties?: { parameter?: Record<string, Record<string, unknown>> } };
  if (Array.isArray(o.features)) return o.features;
  const p = o.properties?.parameter;
  return p ? Object.values(p).flatMap((series) => Object.keys(series ?? {})) : undefined;
};
const community: ParamDef = {
  name: "community",
  required: true,
  allowed: ["ag", "re", "sb"],
  example: "ag",
  note: "ag agroclimatology, re renewable energy, sb sustainable buildings (sets units of solar parameters)",
};
const timeStandard: ParamDef = { name: "time-standard", allowed: ["UTC", "LST"], note: "default LST (local solar time)" };
const header: ParamDef = { name: "header", type: "boolean", note: "include the header block (default true)" };
const lat: ParamDef = { name: "latitude", required: true, type: "number", example: "41.6611", units: "degrees" };
const lon: ParamDef = { name: "longitude", required: true, type: "number", example: "-91.5302", units: "degrees" };

export const nasapower: SourceDef = {
  source: "nasapower",
  agency: "NASA",
  description:
    "NASA POWER — global daily and climatological meteorology and solar-energy data (temperature, precipitation, " +
    "solar radiation, humidity, wind) from satellite and reanalysis, for a point or a lat/lon box.",
  variables: ["temperature", "air temperature", "maximum temperature", "minimum temperature", "dew point temperature", "precipitation", "solar_radiation", "humidity", "wind"],
  regions: ["global"],
  datatypes: [
    {
      datatype: "point-data",
      period: { start: "1981-01-01", end: "-P3D" },
      description: "Daily time series of up to 20 POWER parameters (e.g. T2M, PRECTOTCORR, ALLSKY_SFC_SW_DWN) at one lat/lon.",
      url: `${POWER}/daily/point`,
      params: [
        { name: "parameters", required: true, example: "T2M,PRECTOTCORR", note: "comma-separated POWER parameter ids, max 20: T2M, PRECTOTCORR, RH2M, ALLSKY_SFC_SW_DWN, WS2M, …", vocabulary: PARAMETERS },
        community,
        lat,
        lon,
        { name: "start", required: true, pattern: YMD, example: "20240601", note: "YYYYMMDD" },
        { name: "end", required: true, pattern: YMD, example: "20240605", note: "YYYYMMDD" },
        { name: "format", allowed: ["JSON", "CSV", "ASCII", "NETCDF", "ICASA"], example: "JSON", note: "JSON is normalized to a timeseries; other formats are returned raw" },
        timeStandard,
        { name: "units", allowed: ["metric", "imperial"] },
        { name: "site-elevation", type: "number", units: "m", example: "212", note: "site elevation for the pressure-corrected wind/surface parameters" },
        { name: "wind-surface", note: "surface type alias, e.g. vegtype_1, seaice, openwater; only together with wind-elevation (POWER 422s either alone)" },
        { name: "wind-elevation", type: "number", units: "m", note: "10-300 m; only together with wind-surface" },
        header,
      ],
      response: { records: powerRecords },
      doc_url: DAILY_DOCS,
      temporal_res: "P1D",
      spatial_query: "point",
      granularity: "point",
    },
    {
      datatype: "regional-data",
      period: { start: "1981-01-01", end: "-P3D", maxSpan: "P366D" },
      description:
        "Daily values of one POWER parameter for every grid cell in a lat/lon box (each side 2-10 degrees), as GeoJSON points with the dates nested in each feature.",
      url: `${POWER}/daily/regional`,
      params: [
        { name: "parameters", required: true, example: "T2M", note: "one POWER parameter id per request (T2M, PRECTOTCORR, RH2M, …)", vocabulary: PARAMETERS },
        community,
        { name: "latitude_min", as: "latitude-min", required: true, type: "number", example: "40.5", note: "box must span 2-10 degrees of latitude" },
        { name: "latitude_max", as: "latitude-max", required: true, type: "number", example: "42.5" },
        { name: "longitude_min", as: "longitude-min", required: true, type: "number", example: "-93", note: "box must span 2-10 degrees of longitude" },
        { name: "longitude_max", as: "longitude-max", required: true, type: "number", example: "-91" },
        { name: "start", required: true, pattern: YMD, example: "20240601", note: "YYYYMMDD" },
        { name: "end", required: true, pattern: YMD, example: "20240602", note: "YYYYMMDD" },
        { name: "format", allowed: ["JSON", "CSV", "ASCII", "NETCDF"], example: "JSON" },
        timeStandard,
        header,
      ],
      response: { records: powerRecords },
      doc_url: DAILY_DOCS,
      temporal_res: "P1D",
      spatial_query: "bbox",
      granularity: "grid",
    },
    {
      datatype: "climatology",
      period: { start: "1981-01-01", end: "-P1Y" },
      description:
        "Long-term monthly and annual means of POWER parameters at one lat/lon (standard period, or a custom start-end year range).",
      url: `${POWER}/climatology/point`,
      params: [
        { name: "parameters", required: true, example: "T2M", note: "comma-separated POWER parameter ids (PRECTOTCORR, ALLSKY_SFC_SW_DWN, …)", vocabulary: PARAMETERS },
        community,
        lat,
        lon,
        { name: "format", allowed: ["JSON", "CSV", "ASCII", "NETCDF"], example: "JSON" },
        { name: "start", pattern: YEAR, example: "2001", note: "first year (YYYY) of a custom climatology period; with end" },
        { name: "end", pattern: YEAR, example: "2020", note: "last year (YYYY)" },
        { name: "site-elevation", type: "number", units: "m", example: "212" },
        header,
      ],
      response: { records: powerRecords },
      doc_url: CLIM_DOCS,
      temporal_res: "P1M",
      spatial_query: "point",
      granularity: "point",
    },
  ],
};
