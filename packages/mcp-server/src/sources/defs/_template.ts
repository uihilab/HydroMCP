// A template for a data source: Environment and Climate Change Canada's hydrometric data, from
// its keyless OGC API. Copy it to a file of your own in this folder, named for the source
// (eccc.ts), and change everything in it. Every .ts file here is loaded when the server starts and
// must export one SourceDef; a file whose name starts with "_", like this one, is left out.
// Nothing else needs changing, but for .env.example when the source needs a key: the source is found by find_datasource, described by
// describe_datasource and fetched by retrieve_data, and its `sweep` is checked by npm test and by
// the live sweep (SWEEP_SOURCES=eccc npm run sweep). The fields are described in ../types.ts.
//
// Base the URLs and params on the provider's documentation, and link it in doc_url. For an OGC
// API service, its /openapi document and each collection's /queryables list what it accepts.

import type { ParamDef, SourceDef } from "../types.ts";

const API = "https://api.weather.gc.ca/collections";
const DOCS = "https://eccc-msc.github.io/open-data/msc-geomet/ogc_api_en";

const features = (b: unknown) => (Array.isArray(b) ? b : b && typeof b === "object" ? (b as { features?: unknown[] }).features : null);

/** One station's daily means become [{ DATE, DISCHARGE }] (LEVEL when it has no discharge), which
 *  retrieve_data stores as a timeseries, the form analysis functions take
 *  (src/retrievers/normalize.ts). Several stations stay GeoJSON, stored as a vector layer. */
function dailySeries(text: string): unknown {
  const body = JSON.parse(text) as { features?: { properties?: Record<string, unknown> }[] };
  const rows = (body.features ?? []).map((f) => f.properties ?? {});
  if (rows.length === 0 || new Set(rows.map((r) => r.STATION_NUMBER)).size > 1) return body;
  const key = rows.some((r) => typeof r.DISCHARGE === "number") ? "DISCHARGE" : rows.some((r) => typeof r.LEVEL === "number") ? "LEVEL" : null;
  if (!key || rows.some((r) => typeof r.DATE !== "string")) return body;
  return rows.map((r) => ({ DATE: r.DATE as string, [key]: (r[key] as number | null) ?? null })).sort((a, b) => a.DATE.localeCompare(b.DATE));
}

// Params every items request of an OGC API takes.
const common: ParamDef[] = [
  { name: "f", allowed: ["json"], example: "json", note: "Response format (default json, GeoJSON)." },
  { name: "bbox", example: "-79.5,42.8,-78.8,43.3", note: "minLon,minLat,maxLon,maxLat" },
  { name: "limit", type: "number", example: "100", note: "Most features returned (default 500)." },
  { name: "offset", type: "number", example: "500", note: "Features to skip, for paging." },
  { name: "PROV_TERR_STATE_LOC", example: "ON", note: "Province or territory code (ON, QC, BC, AB, …)." },
];

export const eccc: SourceDef = {
  source: "eccc",
  agency: "Environment and Climate Change Canada (ECCC), Water Survey of Canada",
  description:
    "ECCC hydrometric data (Water Survey of Canada, HYDAT) through MSC GeoMet's OGC API: daily mean river discharge and water level " +
    "at about 8,000 gauging stations across Canada, and the station list.",
  // Searched by find_datasource: the source's main variables first, which rank it higher.
  variables: ["discharge", "streamflow", "water_level", "river flow", "stage", "hydrometric"],
  // A province counts as Canada only if it is in PARENTS in src/catalog/match.ts.
  regions: ["Canada", "North America"],
  datatypes: [
    {
      datatype: "hydrometric-daily-mean",
      // Requests for dates outside it are refused before they are sent.
      period: { start: "1850-01-01", end: "-P1Y" },
      description:
        "Daily mean discharge (m³/s) and water level (m) at Water Survey of Canada stations, from HYDAT. One station (STATION_NUMBER) gives a " +
        "timeseries of DISCHARGE (LEVEL when the station has no discharge); several stations (bbox, province) give GeoJSON features.",
      url: `${API}/hydrometric-daily-mean/items`,
      params: [
        { name: "STATION_NUMBER", example: "02HA003", note: "Water Survey of Canada station number (02HA003 Niagara River at Queenston)." },
        { name: "datetime", example: "2024-12-01/2024-12-31", note: "A date or an interval start/end." },
        ...common,
        { name: "sortby", example: "DATE", note: "Property to sort on; prefix - for descending (-DATE)." },
        { name: "properties", example: "DATE,DISCHARGE,LEVEL", note: "Comma-separated properties to return." },
      ],
      response: { parse: dailySeries, records: features },
      doc_url: DOCS,
      temporal_res: "daily",
      coverage: "Canada, about 8,000 stations, 1850 to the latest HYDAT release (1-2 years behind today)",
      quirks: "HYDAT is the archived, quality-controlled record; the last one to two years are not in it yet.",
      spatial_query: "bbox",
      granularity: "station",
      consumes: ["eccc.station_number"],
    },
    {
      datatype: "hydrometric-stations",
      description:
        "Water Survey of Canada hydrometric stations as GeoJSON points: number, name, province, status (Active/Discontinued), drainage area, real-time flag.",
      url: `${API}/hydrometric-stations/items`,
      params: [
        { name: "STATION_NUMBER", example: "02HA003" },
        { name: "STATION_NAME", example: "NIAGARA", note: "Part of the station name." },
        { name: "STATUS_EN", allowed: ["Active", "Discontinued"] },
        ...common,
      ],
      response: { records: features },
      doc_url: DOCS,
      spatial_query: "bbox",
      granularity: "station",
      produces: ["eccc.station_number"],
    },
  ],
  // The source's live checks. find: searches that must rank it among the first five. By datatype:
  // baseline, a request that must return data (also the example describe_datasource shows), and
  // reject, requests that must be refused. The sweep also tries each param's example and allowed
  // value added to the baseline, so they must make sense together with it.
  sweep: {
    find: [
      { variable: "discharge", region: "Canada" },
      { variable: "water level", region: "Canada" },
    ],
    datatypes: {
      "hydrometric-daily-mean": {
        baseline: { STATION_NUMBER: "02HA003", datetime: "2024-12-01/2024-12-31" },
        reject: [
          { id: "bad-date", desc: "month 13", params: { datetime: "2024-13-45" } },
          { id: "unknown-station", desc: "a station that doesn't exist", params: { STATION_NUMBER: "99ZZ999" } },
        ],
      },
      "hydrometric-stations": {
        baseline: { PROV_TERR_STATE_LOC: "PE" },
        reject: [{ id: "bad-bbox", desc: "bbox with miny > maxy", params: { bbox: "-79,43.3,-78.8,42.8" } }],
      },
    },
  },
};
