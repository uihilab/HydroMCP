// US National Weather Service API (api.weather.gov, no key; a User-Agent is required and
// the global default in lib/fetch-ua.ts supplies it). Docs:
// https://www.weather.gov/documentation/services-web-api
// https://api.weather.gov/openapi.json (params, enums and limits below are from it)
//
// Array params are OpenAPI `form, explode: false`, i.e. comma-joined (the engine default).
// Errors come back as HTTP 4xx/5xx application/problem+json, never inside a 200.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const NWS = "https://api.weather.gov";
const DOCS = "https://www.weather.gov/documentation/services-web-api";

const features = (b: unknown) => (b as { features?: unknown[] })?.features;

/** 1-500, the documented range of every `limit` below except /zones (min 1 only). */
const LIMIT_500 = "^([1-9]\\d?|[1-4]\\d\\d|500)$";
const POINT = "^-?\\d+(\\.\\d+)?,-?\\d+(\\.\\d+)?$";
const AREA_NOTE = "State/territory or marine area code (e.g. TX, VA, GM); comma-separated list allowed.";
const TIME_NOTE = "ISO 8601 date-time, e.g. 2026-09-24T00:00:00Z.";

// Forecast-grid cell: WFO office id plus the cell's x,y (get them from `points`).
const grid: ParamDef[] = [
  {
    name: "office",
    as: "wfo",
    required: true,
    pattern: "^[A-Z]{3}$",
    example: "LWX",
    note: "3-letter forecast office (WFO) id from `points` (properties.gridId), e.g. LWX, BOU, SEW. Marine-only offices 404.",
  },
  { name: "gridX", as: "x", required: true, type: "number", example: "97", note: "properties.gridX from `points`" },
  { name: "gridY", as: "y", required: true, type: "number", example: "71", note: "properties.gridY from `points`" },
];

const station: ParamDef = { name: "stationId", required: true, example: "KDCA", note: "ICAO station id, e.g. KDCA (list with `stations`)" };

export const nws: SourceDef = {
  source: "nws",
  agency: "NOAA National Weather Service",
  description:
    "US National Weather Service (api.weather.gov) — 7-day weather forecasts and raw forecast grids (precipitation amount, snowfall, temperature), " +
    "weather alerts (warnings, watches, advisories), recent station observations, forecast zones and text products for the United States.",
  variables: [
    "weather forecast",
    "weather alerts",
    "forecast",
    "alerts",
    "warnings",
    "weather",
    "quantitative precipitation forecast",
    "snowfall",
    "observations",
  ],
  regions: ["US", "United States", "USA"],
  quirks: "Returns GeoJSON (application/geo+json) stored raw; station observations are kept ~7 days, alerts cover the past 7 days.",
  datatypes: [
    {
      datatype: "gridpoints",
      period: { start: "now", end: "+P7D" },
      description: "The 7-day forecast (12-hour day/night periods: temperature, wind, precipitation chance, text forecast) for one NWS forecast grid cell.",
      url: `${NWS}/gridpoints/{office}/{gridX},{gridY}/forecast`,
      params: [...grid, { name: "units", allowed: ["us", "si"], note: "us (default) or si" }],
      response: { records: (b) => (b as { properties?: { periods?: unknown[] } })?.properties?.periods },
      doc_url: DOCS,
      temporal_res: "12h",
      spatial_query: "point",
      granularity: "grid",
      consumes: ["nws.gridpoint"],
    },
    {
      datatype: "gridpointData",
      period: { start: "-PT12H", end: "+P8D" },
      description:
        "Raw forecast grid layers for one grid cell as time series (quantitativePrecipitation, snowfallAmount, temperature, probabilityOfPrecipitation, wind, …).",
      url: `${NWS}/gridpoints/{office}/{gridX},{gridY}`,
      params: grid,
      doc_url: DOCS,
      temporal_res: "1h",
      spatial_query: "point",
      granularity: "grid",
      consumes: ["nws.gridpoint"],
    },
    {
      datatype: "points",
      description: "Metadata for a lat/lon: its forecast office and grid cell (office, gridX, gridY), forecast zone, county and nearest-station links.",
      url: `${NWS}/points/{latitude},{longitude}`,
      params: [
        { name: "latitude", required: true, type: "number", example: "38.8894" },
        { name: "longitude", required: true, type: "number", example: "-77.0352" },
      ],
      doc_url: DOCS,
      spatial_query: "point",
      produces: ["nws.gridpoint"],
    },
    {
      datatype: "stations",
      description: "Observation stations (ASOS/AWOS and others) with their ids and locations, by id or state.",
      url: `${NWS}/stations`,
      params: [
        { name: "id", example: "KDCA,KIAD", note: "comma-separated station ids" },
        { name: "state", example: "VA", note: AREA_NOTE },
        { name: "limit", type: "number", pattern: LIMIT_500, example: "10", note: "1-500" },
        { name: "cursor", note: "opaque pagination cursor from a previous page (pagination.next)" },
      ],
      response: { records: features },
      doc_url: DOCS,
      granularity: "station",
      produces: ["nws.station"],
    },
    {
      datatype: "glossary",
      description: "The NWS glossary of weather terms and their definitions.",
      url: `${NWS}/glossary`,
      params: [],
      response: { records: (b) => (b as { glossary?: unknown[] })?.glossary },
      doc_url: DOCS,
    },
    {
      datatype: "stationObservations",
      period: { start: "-P7D", end: "now" },
      description:
        "Observations (temperature, dew point, wind, pressure, precipitation, visibility) from one station over a time window, newest first; about the last 7 days are kept.",
      url: `${NWS}/stations/{stationId}/observations`,
      params: [
        station,
        { name: "start", type: "date", note: TIME_NOTE },
        { name: "end", type: "date", note: TIME_NOTE },
        { name: "limit", type: "number", pattern: LIMIT_500, example: "5", note: "1-500" },
        { name: "cursor", note: "opaque pagination cursor from a previous page" },
      ],
      response: { records: features },
      doc_url: DOCS,
      temporal_res: "1h",
      granularity: "station",
      consumes: ["nws.station"],
    },
    {
      datatype: "singleStationObs",
      period: { start: "-P7D", end: "now" },
      description: "One station observation at an exact timestamp (it must equal an observation time, e.g. KDCA's hourly METAR at :52).",
      url: `${NWS}/stations/{stationId}/observations/{time}`,
      params: [station, { name: "time", required: true, type: "date", example: "2026-09-24T12:52:00Z", note: TIME_NOTE }],
      doc_url: DOCS,
      granularity: "station",
      consumes: ["nws.station"],
    },
    {
      datatype: "latestObservation",
      period: { start: "now", end: "now" },
      description: "The most recent observation (temperature, wind, pressure, precipitation, …) from one station.",
      url: `${NWS}/stations/{stationId}/observations/latest`,
      params: [station, { name: "require_qc", type: "boolean", example: "true", note: "only return a quality-controlled observation" }],
      doc_url: DOCS,
      granularity: "station",
      consumes: ["nws.station"],
    },
    {
      datatype: "radarsStations",
      description: "Weather radar stations (WSR-88D NEXRAD, TDWR) with locations and current status.",
      url: `${NWS}/radar/stations`,
      params: [
        { name: "stationType", example: "WSR-88D", note: "radar type(s), comma-separated: WSR-88D, TDWR" },
        { name: "reportingHost", example: "rds", note: "only stations reporting to this host; the API currently answers 503 for any value, so filter by stationType instead" },
        { name: "host", example: "rds", note: "which host to read status from; the API currently answers 503 for any value" },
      ],
      response: { records: features },
      doc_url: DOCS,
      granularity: "station",
    },
    {
      datatype: "alerts",
      period: { start: "-P7D", end: "now" },
      description:
        "Weather alerts (warnings, watches, advisories: floods, storms, heat…) from the past 7 days, or those active now, filtered by area, point, zone, event or severity.",
      url: `${NWS}/alerts`,
      params: [
        { name: "active", type: "boolean", example: "true", note: "switch to the list of currently active alerts (then limit is ignored; large)" },
        { name: "start", type: "date", note: TIME_NOTE },
        { name: "end", type: "date", note: TIME_NOTE },
        { name: "status", allowed: ["actual", "exercise", "system", "test", "draft"] },
        { name: "message_type", allowed: ["alert", "update", "cancel"] },
        { name: "event", example: "Flood Warning", note: "event name(s), e.g. Flood Warning, Flood Watch, Special Weather Statement" },
        { name: "code", example: "FLW", note: "event code(s), e.g. FLW, FFW, SPS" },
        { name: "area", example: "TX", note: `${AREA_NOTE} Use only one of area, point, region, region_type, zone.` },
        { name: "point", pattern: POINT, example: "38.8894,-77.0352", note: "lat,lon" },
        { name: "region", allowed: ["AL", "AT", "GL", "GM", "PA", "PI"], note: "marine region" },
        { name: "region_type", allowed: ["land", "marine"] },
        { name: "zone", example: "TXZ211", note: "forecast or county zone id(s)" },
        { name: "urgency", allowed: ["Immediate", "Expected", "Future", "Past", "Unknown"] },
        { name: "severity", allowed: ["Extreme", "Severe", "Moderate", "Minor", "Unknown"] },
        { name: "certainty", allowed: ["Observed", "Likely", "Possible", "Unlikely", "Unknown"] },
        { name: "limit", type: "number", pattern: LIMIT_500, example: "5", note: "1-500" },
        { name: "cursor", note: "opaque pagination cursor from a previous page" },
      ],
      response: { records: features },
      doc_url: DOCS,
      spatial_query: "point",
    },
    {
      datatype: "products",
      period: { start: "-P7D", end: "now" },
      description: "NWS text products (forecast discussions, hazardous weather outlooks, river statements, …) by office, type, WMO id and time.",
      url: `${NWS}/products`,
      params: [
        { name: "location", example: "LWX", note: "location id(s)" },
        { name: "start", type: "date", note: TIME_NOTE },
        { name: "end", type: "date", note: TIME_NOTE },
        { name: "office", pattern: "^[A-Z]{4}(,[A-Z]{4})*$", example: "KLWX", note: "4-letter ICAO issuing office id(s), e.g. KLWX (not LWX)" },
        { name: "wmoid", example: "FXUS61", note: "WMO collective id(s)" },
        { name: "type", example: "AFD", note: "product type code(s), e.g. AFD, HWO, RVS" },
        { name: "limit", type: "number", pattern: LIMIT_500, example: "5", note: "1-500" },
      ],
      response: { records: (b) => (b as { "@graph"?: unknown[] })?.["@graph"] },
      doc_url: DOCS,
    },
    {
      datatype: "zones",
      shape: "geometry",
      description: "NWS forecast, fire-weather, marine and county zones (ids, names, optional boundaries), by id, area, region, type or point.",
      url: `${NWS}/zones`,
      params: [
        { name: "id", example: "VAZ054", note: "zone id(s)" },
        { name: "area", example: "VA", note: AREA_NOTE },
        { name: "region", allowed: ["AR", "CR", "ER", "PR", "SR", "WR", "AL", "AT", "GL", "GM", "PA", "PI"], note: "NWS region or marine region" },
        { name: "type", allowed: ["land", "marine", "forecast", "public", "coastal", "offshore", "fire", "county"] },
        { name: "point", pattern: POINT, example: "38.8894,-77.0352", note: "lat,lon" },
        { name: "include_geometry", type: "boolean", example: "false" },
        { name: "limit", type: "number", pattern: "^[1-9]\\d*$", example: "10" },
        { name: "effective", type: "date", note: TIME_NOTE },
      ],
      response: { records: features },
      doc_url: DOCS,
      spatial_query: "point",
    },
  ] satisfies DatatypeDef[],
};
