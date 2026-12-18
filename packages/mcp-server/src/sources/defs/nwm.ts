// NOAA National Water Model through CIROH's NWM API (https://nwm-api.ciroh.org, a
// BigQuery-backed service). Run by the native adapter (retrievers/nwm.ts), which turns
// streamflow rows into a timeseries, keeps output_format=csv as text, and sends the key
// only to CIROH's host. Every endpoint answers 401 "Please use API Key" without a key
// (live 2026-09-25), so the source is key-gated: HYDRO_KEY_NWM, header x-api-key.
// Docs: https://nwm-api.ciroh.org/docs, https://nwm-api.ciroh.org/openapi.json
//
// HydroLang's gridded datatypes (point-data, grid-data, timeseries-data, dataset-info,
// bulk-extraction) are the public retrospective archives on AWS, not the CIROH API: no key,
// read in place by retrievers/gridded/nwm-zarr.ts through the transform container (only the
// Zarr/HDF5 chunks a request needs). They set their own `native` and are public datatypes.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { retrieveNwm } from "../../retrievers/nwm.ts";
import { NWM_DATASETS, NWM_GEOGRID_URL, NWM_GRIDDED_DATATYPES, NWM_STATIC_FIELDS, retrieveNwmGridded } from "../../retrievers/gridded/nwm-zarr.ts";

const CIROH = "https://nwm-api.ciroh.org";
const DOCS = "https://nwm-api.ciroh.org/docs";

const comids: ParamDef = { name: "comids", example: "4512772", note: "NHDPlus v2 COMID(s), comma-separated." };
const hydroshareId: ParamDef = {
  name: "hydroshare_id",
  example: "643dc03878704a30849536e302bdb2c0",
  note: "A HydroShare resource listing COMIDs; used when comids is not given.",
};
const outputFormat: ParamDef = { name: "output_format", allowed: ["json", "csv"], example: "json", note: "Default json; csv is stored as text." };
const reach = [{ name: "reach", params: ["comids", "hydroshare_id"], exclusive: false }];

export const nwm: SourceDef = {
  source: "nwm",
  shape: "grid",
  agency: "NOAA / CIROH",
  description:
    "NOAA National Water Model — simulated and forecast streamflow for 2.7 million US river reaches (NHDPlus COMIDs), " +
    "via CIROH's NWM API: analysis-assim (past), short/medium/long-range forecasts, flood return periods, and reach geometry; plus the " +
    "retrospective simulations (v3.0 1979-2023, v2.1, v2.0, v1.2) read in place from NOAA's public AWS archives: reach streamflow/velocity " +
    "and 1 km land-surface fields (soil moisture, snow water equivalent, ET) and forcing; and the model's static land fields on that grid " +
    "(land use, soil category, elevation, monthly green fraction and leaf area index).",
  variables: [
    "streamflow", "streamflow forecast", "simulated streamflow", "discharge", "flood forecast", "return period", "river forecast",
    "retrospective streamflow", "soil moisture", "snow water equivalent", "evapotranspiration",
    "land use", "land cover", "soil category", "leaf area index", "green vegetation fraction",
  ],
  regions: ["US", "CONUS"],
  quirks:
    "The CIROH datatypes (analysis-assim, forecast, return-period, geometry) need a CIROH API key (HYDRO_KEY_NWM, sent as x-api-key); " +
    "the retrospective ones (point-data, grid-data, timeseries-data, dataset-info, bulk-extraction) and static-fields are keyless. Reaches are NHDPlus v2 COMIDs; call geometry with " +
    "lat/lon to find one. analysis-assim without start_time/end_time spans 2018-09-17 to now: set both.",
  auth: { in: "header", name: "x-api-key", hosts: ["nwm-api.ciroh.org"], publicDatatypes: NWM_GRIDDED_DATATYPES },
  native: retrieveNwm,
  datatypes: [
    {
      datatype: "analysis-assim",
      period: { start: "2018-09-17", end: "now" },
      description: "Hourly simulated streamflow (m³/s) for one or more reaches over a past period, from the NWM analysis-and-assimilation run.",
      url: `${CIROH}/analysis-assim`,
      params: [
        comids,
        hydroshareId,
        { name: "start_time", example: "2024-06-01T00:00:00", note: "ISO 8601; vendor default 2018-09-17T00:00:00." },
        { name: "end_time", example: "2024-06-01T06:00:00", note: "ISO 8601; vendor default now." },
        outputFormat,
        { name: "run_offset", allowed: ["1", "2", "3"], example: "1", note: "Analysis time offset (hours; default 1)." },
      ],
      oneOf: reach,
      doc_url: DOCS,
      temporal_res: "PT1H",
      spatial_query: "network",
      granularity: "network",
      consumes: ["nhdplus.comid"],
    },
    {
      datatype: "forecast",
      period: { start: "2018-09-17", end: "+P30D" },
      description: "Forecast streamflow (m³/s) for one or more reaches from a short-, medium- or long-range NWM cycle (latest by default).",
      url: `${CIROH}/forecast`,
      params: [
        { name: "forecast_type", required: true, allowed: ["short_range", "medium_range", "long_range"], example: "short_range" },
        { name: "reference_time", example: "2024-06-01 00:00:00 UTC", note: "Model cycle; defaults to the latest." },
        comids,
        hydroshareId,
        { name: "ensemble", example: "0", note: "Member(s), comma-separated: 0 short_range, 0-5 medium_range, 0-3 long_range; omitted = mean." },
        outputFormat,
      ],
      oneOf: reach,
      doc_url: DOCS,
      temporal_res: "PT1H",
      spatial_query: "network",
      granularity: "network",
      consumes: ["nhdplus.comid"],
    },
    {
      datatype: "return-period",
      description: "NWM-derived flood flows (m³/s) for the 2-, 5-, 10-, 25-, 50- and 100-year return periods at one or more reaches.",
      url: `${CIROH}/return-period`,
      params: [
        comids,
        hydroshareId,
        { name: "return_periods", example: "10,50,100", note: "Subset of 2,5,10,25,50,100, comma-separated; omitted = all six." },
        outputFormat,
        { name: "order_by_comid", type: "boolean", example: "true", note: "Sort by COMID (default: input order)." },
      ],
      oneOf: reach,
      doc_url: DOCS,
      spatial_query: "network",
      granularity: "network",
      consumes: ["nhdplus.comid"],
    },
    {
      datatype: "geometry",
      shape: "geometry",
      description: "Reach geometry and attributes: the reach nearest a lat/lon (giving its COMID), or the reaches for given COMIDs.",
      url: `${CIROH}/geometry`,
      params: [
        comids,
        hydroshareId,
        { name: "lat", type: "number", pattern: "^-?\\d+(\\.\\d+)?$", example: "40.5", note: "With lon." },
        { name: "lon", type: "number", pattern: "^-?\\d+(\\.\\d+)?$", example: "-111.5", note: "With lat." },
        outputFormat,
      ],
      oneOf: [{ name: "selector", params: ["lat+lon", "comids", "hydroshare_id"], exclusive: false }],
      doc_url: DOCS,
      spatial_query: "point",
      granularity: "network",
      consumes: ["point"],
      produces: ["nhdplus.comid"],
    },
    ...retrospective(),
  ],
};

// ── retrospective archives (AWS), HydroLang's gridded datatypes ─────────────────────

function retrospective(): DatatypeDef[] {
  const DOC = "https://registry.opendata.aws/nwm-archive/";
  const ZARR = "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr/{store}.zarr";
  const COVERAGE = "v3.0 1979-02-01T01Z..2023-02-01T00Z; v2.1 1979-02-01..2020-12-31; v2.0 1993-2018; v1.2 1993-2017 (hourly reach output, 3-hourly land surface)";
  const dataset: ParamDef = {
    name: "dataset",
    required: true,
    allowed: Object.keys(NWM_DATASETS),
    example: "nwm-retrospective-3-0-pds",
    note:
      "3-0-pds v3.0 Zarr (reach, land-surface, forcing); 2-1-zarr-pds v2.1 Zarr; 2-1-pds v2.1 hourly NetCDF (all reach variables, slower); " +
      "2-0-pds v2.0 reach Zarr (s3://noaa-nwm-retro-v2-zarr-pds); 1-2-pds v1.2 hourly NetCDF (s3://nwm-archive)",
  };
  const variablesNote =
    "Reach (chrtout): streamflow (m3/s), velocity (m/s), q_lateral, qSfcLatRunoff, qBucket, qBtmVertRunoff. Zarr datasets also hold 1 km " +
    "ldasout fields (SNEQV snow water equivalent, SOIL_M soil moisture, ACCET ET, ...), rtout, lakeout/gwout (store/var, e.g. lakeout/outflow) and forcing (T2D, RAINRATE, ...).";
  const startDate: ParamDef = { name: "startDate", required: true, type: "date", example: "2020-06-01T00:00:00Z", note: "ISO date/time (UTC), inclusive" };
  const endDate: ParamDef = { name: "endDate", required: true, type: "date", example: "2020-06-01T23:00:00Z", note: "ISO date/time (UTC), inclusive" };
  const bbox: ParamDef = { name: "bbox", required: true, type: "array", example: "[-77.3, 38.8, -77.0, 39.0]", note: "[west, south, east, north] in degrees" };
  const format: ParamDef = { name: "format", allowed: ["json", "csv", "netcdf"], example: "json", note: "json (default) stores a timeseries/table/GeoTIFF; csv tables as CSV; netcdf for one gridded variable" };
  const common = { doc_url: DOC, coverage: COVERAGE, native: retrieveNwmGridded };
  return [
    {
      ...common,
      datatype: "point-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2023-02-01" },
      description: "Retrospective NWM series for one reach (by COMID, or the reach nearest a lat/lon) — or a gridded field's cell at a lat/lon — over a date range.",
      url: ZARR,
      params: [
        dataset,
        { name: "variables", required: true, example: "streamflow", note: `One or more, comma-separated. ${variablesNote}` },
        { name: "comid", example: "4512772", pattern: "^\\d+$", note: "NHDPlus v2 COMID (= NWM feature_id), digits; nldi getFeature gives a gauge's" },
        { name: "latitude", type: "number", example: "38.9482", note: "with longitude: the nearest reach (or grid cell)" },
        { name: "longitude", type: "number", example: "-77.1297" },
        startDate,
        endDate,
        format,
      ],
      oneOf: [{ name: "reach", params: ["comid", "latitude+longitude"] }],
      temporal_res: "PT1H",
      quirks: "One reach-month is one ~9 MB chunk. A long read has no cap on the chunks or files it reads: one that outlasts the call's wait goes on as a job, followed with check_job.",
      spatial_query: "point",
      granularity: "network",
      consumes: ["nhdplus.comid", "point"],
    },
    {
      ...common,
      datatype: "grid-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2023-02-01" },
      description: "Retrospective NWM over a bbox: a table of every reach whose NWM point lies inside (reach variables), or a 1 km window on the model's Lambert grid (land-surface/forcing variables, GeoTIFF).",
      url: ZARR,
      params: [dataset, { name: "variables", required: true, example: "streamflow", note: variablesNote }, bbox, startDate, endDate, format],
      temporal_res: "PT1H",
      quirks: "At most 4 square degrees and 2000 reaches (or 48 grid bands) per call.",
      spatial_query: "bbox",
      granularity: "network",
      consumes: ["bbox"],
    },
    {
      ...common,
      datatype: "timeseries-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2023-02-01" },
      description: "Retrospective NWM series of one variable at several locations (the nearest reach to each), as a table.",
      url: ZARR,
      params: [
        dataset,
        { name: "variable", required: true, example: "streamflow", note: variablesNote },
        { name: "locations", required: true, example: "38.9482,-77.1297", note: "'lat,lon;lat,lon' (or an array of [lat, lon] pairs)" },
        startDate,
        endDate,
        format,
      ],
      temporal_res: "PT1H",
      spatial_query: "point",
      granularity: "network",
      consumes: ["point"],
    },
    {
      ...common,
      datatype: "dataset-info",
      description: "Retrospective NWM dataset facts from the stores' metadata: variables per store, reach count, temporal coverage, attributes.",
      url: "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr/chrtout.zarr/.zmetadata",
      params: [dataset, { name: "info", allowed: ["variables", "spatial", "temporal", "metadata"], example: "variables", note: "omitted = all four" }],
    },
    {
      ...common,
      datatype: "bulk-extraction",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2023-02-01", maxSpan: "P31D" },
      description: "Retrospective NWM over a small bbox and up to a month, aggregated to a time step (reach table, or multi-band grid) and optionally thinned.",
      url: ZARR,
      params: [
        dataset,
        { name: "variables", required: true, example: "streamflow", note: variablesNote },
        bbox,
        startDate,
        endDate,
        { name: "timeStep", allowed: ["1H", "3H", "6H", "12H", "1D"], example: "1D", note: "aggregation step (mean; sums for precipitation grids); default the native step" },
        { name: "spatialStep", type: "number", example: "2", note: "keep every n-th reach (or grid cell)" },
        format,
      ],
      quirks: "Capped at 31 days, 4 square degrees and 5000 reaches per call.",
      spatial_query: "bbox",
      granularity: "network",
      consumes: ["bbox"],
    },
    {
      native: retrieveNwmGridded,
      datatype: "static-fields",
      shape: "grid",
      description:
        "What the NWM land model is told about each 1 km cell: land-use and soil category, elevation, deep soil temperature, and monthly green fraction, leaf area index and albedo, from its geogrid; " +
        "and from its setup (wrfinput_CONUS.nc) the deep soil temperature it runs with (TMN) and the year's largest green fraction (SHDMAX). " +
        "The cell at a lat/lon (a table row), or a bbox window as a GeoTIFF on the model's Lambert grid, a band per variable.",
      url: NWM_GEOGRID_URL,
      doc_url: "https://wrf-hydro.readthedocs.io/en/latest/model-inputs-preproc.html",
      coverage: "CONUS and the land around it on the model's 1 km grid (4608 x 3840 cells); static fields, the operational model's (v3.1)",
      params: [
        {
          name: "variables",
          required: true,
          allowed: Object.keys(NWM_STATIC_FIELDS),
          example: "LU_INDEX,SCT_DOM,HGT_M",
          note: `One or more, comma-separated, at most 8: ${Object.entries(NWM_STATIC_FIELDS).map(([k, f]) => `${k} ${f.name}${f.units ? ` (${f.units})` : ""}${f.monthly ? ", monthly" : ""}`).join("; ")}`,
        },
        { name: "latitude", type: "number", example: "41.66", note: "with longitude: the cell whose center is nearest" },
        { name: "longitude", type: "number", example: "-91.54" },
        { name: "bbox", type: "array", example: "[-91.8, 41.5, -91.4, 41.8]", note: "[west, south, east, north] in degrees: every cell inside" },
        { name: "month", type: "number", example: "7", note: "1 (January) to 12: needed for the monthly variables, which are one field a month" },
        { name: "format", allowed: ["json", "csv", "netcdf"], example: "json", note: "json (default) stores a table row (a point) or a GeoTIFF (a bbox); csv the row as CSV; netcdf a bbox of one variable" },
      ],
      oneOf: [{ name: "place", params: ["latitude+longitude", "bbox"] }],
      quirks:
        "NOAA's geogrid file for the model (geo_em_CONUS.nc, 9.6 GB), read in place: a call fetches whole rows of the grid, about 1 MB per variable for a point and a few MB for a basin. " +
        "At most 9 square degrees per call. Categories are the model's own tables: land use USGS's 24, which NOAA filled from NLCD; soil the 16 of STATSGO. No dates: the fields do not change with time.",
      spatial_query: "point",
      granularity: "gridded",
      consumes: ["point", "bbox"],
    },
  ];
}
