// NOAA National Water Prediction Service (NWPS) API v1, no key. Docs:
// https://api.water.noaa.gov/nwps/v1/docs/ (swagger: /nwps/v1/docs/swagger.json)
//
// HydroLang's nwps.js points `gauges` at api.weather.gov gridpoints (a different API) and
// lists reservoirs/reservoir/basin_analysis/flood_outlook, which the API has never had
// (absent from swagger.json, 404 live) — they are left out here, so the catalog hides them.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const NWPS = "https://api.water.noaa.gov/nwps/v1";
const DOCS = "https://api.water.noaa.gov/nwps/v1/docs/";

const data = (b: unknown) => (b as { data?: unknown[] })?.data;

const gaugeId: ParamDef = {
  name: "identifier",
  required: true,
  example: "BRKM2",
  note: "NWS gauge LID (e.g. BRKM2, ANAW1) or a bare USGS site number (01646500) — not 'USGS-01646500'",
};
const reachId: ParamDef = {
  name: "reachId",
  required: true,
  example: "4512772",
  note: "National Water Model reach (NHDPlus feature) id, e.g. 4512772; a gauge's `reachId` field gives it",
};

/** Every forecast/analysis series in a reach_streamflow reply, flattened. */
const streamflowRecords = (b: unknown): unknown[] => {
  const out: unknown[] = [];
  for (const [k, product] of Object.entries((b as Record<string, unknown>) ?? {})) {
    if (k === "reach" || !product || typeof product !== "object") continue;
    for (const member of Object.values(product as Record<string, unknown>)) out.push(...(data(member) ?? []));
  }
  return out;
};

export const nws_prediction: SourceDef = {
  source: "nws_prediction",
  agency: "NOAA National Weather Service",
  description:
    "NOAA National Water Prediction Service (NWPS) — US river gauges with observed and forecast river stage and flow, flood categories, " +
    "rating curves, and National Water Model streamflow forecasts for any river reach.",
  variables: [
    "river stage forecast",
    "flood forecast",
    "river forecast",
    "river stage",
    "stage",
    "streamflow forecast",
    "flood stage",
    "rating curve",
    "flood",
  ],
  regions: ["US", "United States", "USA"],
  quirks: "api.water.noaa.gov/nwps/v1; JSON stored raw. Stage/flow series carry primary (stage) and secondary (flow) values with their units.",
  datatypes: [
    {
      datatype: "gauges",
      description: "River gauges (LID, name, location, current flood status) inside a bounding box; without a box it lists every gauge (MBs).",
      url: `${NWPS}/gauges`,
      params: [
        { name: "bbox.xmin", type: "number", example: "-77.2", note: "west edge (longitude with EPSG_4326)" },
        { name: "bbox.ymin", type: "number", example: "38.8", note: "south edge" },
        { name: "bbox.xmax", type: "number", example: "-77.0", note: "east edge" },
        { name: "bbox.ymax", type: "number", example: "39.0", note: "north edge" },
        {
          name: "srid",
          allowed: ["SRID_UNSPECIFIED", "EPSG_3857", "EPSG_4326"],
          example: "EPSG_4326",
          note: "bbox coordinate system: give EPSG_4326 for a degree bbox (the default SRID_UNSPECIFIED and EPSG_3857, which expects meters, return no gauges for one)",
        },
        { name: "catfim", type: "boolean", example: "true", note: "only gauges with CatFIM flood inundation maps" },
      ],
      response: { records: (b) => (b as { gauges?: unknown[] })?.gauges },
      doc_url: DOCS,
      spatial_query: "bbox",
      granularity: "station",
      produces: ["nws_prediction.gauge"],
    },
    {
      datatype: "gauge",
      description: "One river gauge's metadata: location, flood stage categories, current observed and forecast status, and its NWM reach id.",
      url: `${NWPS}/gauges/{identifier}`,
      params: [gaugeId],
      doc_url: DOCS,
      granularity: "station",
      consumes: ["nws_prediction.gauge"],
      produces: ["nws_prediction.reach"],
    },
    {
      datatype: "gauge_raitings",
      description: "A gauge's rating curve: stage (ft) to flow (cfs) pairs.",
      url: `${NWPS}/gauges/{identifier}/ratings`,
      params: [
        gaugeId,
        { name: "limit", type: "number", example: "5", note: "number of rating points (default 10000)" },
        { name: "sort", allowed: ["ASC", "DESC"], note: "order by stage" },
        { name: "onlyTenths", type: "boolean", example: "true", note: "only stages at whole tenths of a foot" },
      ],
      response: { records: data },
      doc_url: DOCS,
      granularity: "station",
      consumes: ["nws_prediction.gauge"],
    },
    {
      datatype: "gauge_stageflow",
      period: { start: "-P30D", end: "+P14D" },
      description: "A gauge's observed (about the last 30 days) and official forecast river stage and flow time series.",
      url: `${NWPS}/gauges/{identifier}/stageflow`,
      params: [gaugeId],
      response: {
        records: (b) => {
          const r = b as { observed?: { data?: unknown[] }; forecast?: { data?: unknown[] } };
          return [...(r?.observed?.data ?? []), ...(r?.forecast?.data ?? [])];
        },
      },
      doc_url: DOCS,
      temporal_res: "15min",
      granularity: "station",
      consumes: ["nws_prediction.gauge"],
    },
    {
      datatype: "gauge_product",
      period: { start: "-P30D", end: "+P14D" },
      description: "A gauge's observed or forecast river stage and flow time series (one of the two).",
      url: `${NWPS}/gauges/{identifier}/stageflow/{product}`,
      params: [gaugeId, { name: "product", required: true, allowed: ["observed", "forecast"] }],
      response: { records: data },
      doc_url: DOCS,
      temporal_res: "15min",
      granularity: "station",
      consumes: ["nws_prediction.gauge"],
    },
    {
      datatype: "reach",
      shape: "geometry",
      description: "A National Water Model reach: name, location, available streamflow series, and upstream/downstream reaches.",
      url: `${NWPS}/reaches/{reachId}`,
      params: [reachId],
      doc_url: DOCS,
      granularity: "reach",
      consumes: ["nws_prediction.reach"],
    },
    {
      datatype: "reach_streamflow",
      shape: "grid",
      period: { start: "-P2D", end: "+P30D" },
      description: "National Water Model streamflow (ft³/s) for a reach: the analysis, or the short-, medium- or long-range forecast.",
      url: `${NWPS}/reaches/{reachId}/streamflow`,
      params: [
        reachId,
        {
          name: "series",
          allowed: ["analysis_assimilation", "short_range", "medium_range", "long_range", "medium_range_blend"],
          note: "default analysis_assimilation",
        },
      ],
      response: { records: streamflowRecords },
      doc_url: DOCS,
      temporal_res: "1h",
      granularity: "reach",
      consumes: ["nws_prediction.reach"],
    },
  ] satisfies DatatypeDef[],
};
