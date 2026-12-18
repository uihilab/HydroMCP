// FMI (Finnish Meteorological Institute) open data: WFS 2.0 stored queries at
// opendata.fmi.fi, no key. Responses are GML (XML), returned as they are. Docs:
// https://en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services
// https://en.ilmatieteenlaitos.fi/open-data-manual-wfs-examples-and-guidelines
// Limits: 20000 download requests/day, 600 per 5 minutes.

import type { DatatypeDef, SourceDef } from "../types.ts";

const WFS = "https://opendata.fmi.fi/wfs";
const GET_FEATURE = { service: "WFS", version: "2.0.0", request: "GetFeature" };
const DESCRIBE = (id: string) => `${WFS}?service=WFS&version=2.0.0&request=DescribeStoredQueries&storedquery_id=${id}`;

/** A query that matches nothing answers 200 with numberReturned="0" and no members. */
const members = (b: unknown): unknown[] | null => (typeof b === "string" ? [...b.matchAll(/<wfs:member\b/g)] : null);

const timeWindow = [
  { name: "starttime", type: "date", note: "ISO 8601 UTC, e.g. 2026-09-23T12:00:00Z; hourly observations allow at most 168 h per request, daily ones 8928 h (372 days)" },
  { name: "endtime", type: "date", note: "ISO 8601 UTC" },
];

const AIRQ = "fmi::forecast::enfuser::airquality::helsinki-metropolitan::grid";
const RADIATION = "fmi::observations::radiation::multipointcoverage";

const stored = (id: string, dt: Omit<DatatypeDef, "url" | "fixed">): DatatypeDef => ({
  ...dt,
  url: WFS,
  fixed: { ...GET_FEATURE, storedquery_id: id },
  response: { records: members },
  doc_url: DESCRIBE(id),
});

export const fmi: SourceDef = {
  source: "fmi",
  agency: "Finnish Meteorological Institute (FMI)",
  description:
    "FMI Open Data (WFS) — Finland's weather observations (temperature, precipitation, wind, humidity, pressure) and point forecasts, " +
    "solar radiation observations, and air-quality forecasts for the Helsinki region.",
  variables: [
    "temperature", "air temperature", "precipitation", "wind", "humidity", "pressure", "weather observations", "weather forecast",
    "solar radiation", "radiation", "air quality",
  ],
  regions: ["Finland", "Nordic"],
  quirks: "WFS 2.0 stored queries; GML/XML out, returned raw. Observations: at most 168 h per request (daily ones 372 days).",
  datatypes: [
    {
      datatype: "wfs-simple",
      shape: "station",
      period: { start: "1845-01-01", end: "+P10D" },
      description:
        "Weather observations or point forecasts from any FMI stored query (e.g. fmi::observations::weather::simple) for a place, station or bounding box, as simple GML features.",
      url: WFS,
      fixed: GET_FEATURE,
      params: [
        {
          name: "storedquery_id",
          required: true,
          example: "fmi::observations::weather::simple",
          note: "e.g. fmi::observations::weather::daily::simple, fmi::forecast::edited::weather::scandinavia::point::simple, fmi::forecast::harmonie::surface::point::simple",
        },
        { name: "place", example: "Helsinki", note: "place name" },
        { name: "fmisid", note: "FMI station id, e.g. 100971 (Helsinki Kaisaniemi)" },
        { name: "wmo", note: "WMO station id, e.g. 2978" },
        { name: "bbox", note: "lon,lat,lon,lat, e.g. 24.8,60.1,25.1,60.3" },
        { name: "parameters", example: "temperature", note: "comma-separated parameter names (unknown names are rejected)" },
        ...timeWindow,
        { name: "timestep", type: "number", units: "minutes", note: "e.g. 60" },
        { name: "maxlocations", type: "number", note: "max stations per place/bbox, e.g. 1" },
      ],
      // Without a location the stored queries answer an empty collection.
      oneOf: [{ name: "location", params: ["place", "fmisid", "wmo", "bbox"], exclusive: false }],
      response: { records: members },
      doc_url: "https://en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services",
      spatial_query: "point",
    },
    stored(AIRQ, {
      datatype: "airquality-forecast",
      regions: ["Finland"],
      shape: "grid",
      period: { start: "-P1D", end: "+P1D" },
      description:
        "Air-quality forecast grid for the Helsinki metropolitan area (ENFUSER): air quality index, NO2, O3, PM10, PM2.5 and more, as GML with links to the NetCDF grids.",
      params: [
        { name: "bbox", example: "24.5,60.1,25.5,60.3", note: "lon,lat,lon,lat" },
        { name: "parameters", note: "comma-separated, e.g. AQIndex, NO2Concentration, PM25Concentration" },
        ...timeWindow,
      ],
      spatial_query: "bbox",
      coverage: "Helsinki metropolitan area",
    }),
    stored(RADIATION, {
      datatype: "radiation-obs",
      regions: ["Finland"],
      period: { start: "1997-01-01", end: "now", maxSpan: "PT168H" },
      description: "Solar radiation observations (global, diffuse, direct, UV, long-wave; 1-minute values) at FMI radiation stations.",
      params: [
        { name: "fmisid", example: "101932", note: "station id: 101932 Sodankylä Tähtelä, 101004 Helsinki Kumpula; omit for all stations" },
        { name: "parameters", note: "comma-separated, e.g. GLOB_1MIN, DIFF_1MIN" },
        ...timeWindow,
        { name: "timestep", type: "number", units: "minutes", note: "e.g. 10" },
      ],
      granularity: "station",
    }),
  ],
};
