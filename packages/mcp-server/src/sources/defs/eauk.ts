// UK Environment Agency: the flood-monitoring API (no key) and the Water Quality API that
// replaced the Water Quality Archive (retired 2025-12-11). Docs:
// https://environment.data.gov.uk/flood-monitoring/doc/reference
// https://environment.data.gov.uk/water-quality/api-docs

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

const EA = "https://environment.data.gov.uk/flood-monitoring";
const WQ = "https://environment.data.gov.uk/water-quality";
const EA_DOCS = "https://environment.data.gov.uk/flood-monitoring/doc/reference";
const WQ_DOCS = "https://environment.data.gov.uk/water-quality/api-docs";

const items = (b: unknown) => (b as { items?: unknown[] })?.items;
const members = (b: unknown) => (b as { member?: unknown[] })?.member;

const near: ParamDef[] = [
  { name: "lat", type: "number", example: "52.846" },
  { name: "long", type: "number", example: "-0.1" },
  { name: "dist", type: "number", units: "km", note: "radius around lat/long; only with both" },
];
const paging: ParamDef[] = [
  { name: "_limit", type: "number", example: "5" },
  { name: "_offset", type: "number", example: "5" },
];

// /id/stations filters (doc reference, "Real time measurements").
const stationParams: ParamDef[] = [
  { name: "parameter", example: "flow", note: "short parameter name: level, flow, rainfall, temperature, wind" },
  { name: "parameterName", example: "Flow", note: "full parameter name" },
  { name: "qualifier", example: "Stage", note: "e.g. Stage, Downstream Stage, Groundwater, Tidal Level" },
  { name: "label", example: "Hudds Mill", note: "exact station label" },
  { name: "town", example: "Stamford" },
  { name: "catchmentName", example: "Welland", note: "exact match" },
  { name: "riverName", example: "River Welland", note: "exact match" },
  { name: "stationReference", example: "E2647" },
  { name: "RLOIid", example: "6030", note: "River Levels on the Internet id" },
  { name: "search", example: "Bridge", note: "substring of the station label" },
  ...near,
  { name: "status", allowed: ["Active", "Closed", "Suspended"] },
  { name: "type", allowed: ["SingleLevel", "MultiTraceLevel", "Coastal", "Groundwater", "Meteorological"] },
  { name: "_view", allowed: ["full"], note: "full: every measure's details" },
  ...paging,
];

const stations = (datatype: string, description: string): DatatypeDef => ({
  datatype,
  description,
  url: `${EA}/id/stations`,
  params: stationParams,
  response: { records: items },
  doc_url: EA_DOCS,
  spatial_query: "point",
  granularity: "station",
  produces: ["eauk.station_reference"],
});

export const eauk: SourceDef = {
  source: "eauk",
  agency: "UK Environment Agency",
  description:
    "UK Environment Agency — real-time river/tide/groundwater levels and flows, flood warnings and warning areas, and water-quality sampling for England.",
  variables: ["flood", "water_level", "river", "discharge", "rainfall", "water_quality"],
  regions: ["UK", "England"],
  datatypes: [
    {
      datatype: "flood-warnings",
      period: { start: "now", end: "now" },
      description: "Flood alerts and warnings currently in force in England (an empty result means none are in force).",
      url: `${EA}/id/floods`,
      params: [
        { name: "min-severity", allowed: ["1", "2", "3", "4"], note: "1 severe warning … 4 no longer in force; returns severities ≤ this" },
        { name: "county", example: "Somerset", note: "substring; comma-separated list allowed" },
        ...near,
      ],
      response: { records: items },
      doc_url: EA_DOCS,
    },
    {
      datatype: "flood-areas",
      shape: "geometry",
      description: "Flood alert/warning areas (the regions a warning applies to), near a point.",
      url: `${EA}/id/floodAreas`,
      params: [...near, ...paging],
      response: { records: items },
      doc_url: EA_DOCS,
      spatial_query: "point",
    },
    stations("flood-stations", "Monitoring stations (river level, flow, tide, groundwater, rainfall), filtered by place, river, catchment, parameter or distance."),
    stations("list-floodstations", "Same station list as flood-stations (kept for HydroLang's datatype name)."),
    {
      datatype: "data-floodstations",
      period: { start: "-P28D", end: "now" },
      description: "Readings (level, flow, rainfall) from monitoring stations: the latest, today's, one day's, or a date range (kept about 4 weeks).",
      url: `${EA}/data/readings`,
      params: [
        { name: "stationReference", example: "E2043" },
        { name: "station", note: "station URI, alternative to stationReference" },
        { name: "parameter", example: "level", note: "level, flow, rainfall, …" },
        { name: "qualifier", example: "Stage" },
        { name: "latest", type: "boolean", example: "true", note: "only the most recent reading per measure" },
        { name: "today", type: "boolean", note: "all of today's readings" },
        { name: "date", type: "date", note: "YYYY-MM-DD: one day's readings" },
        { name: "startdate", type: "date", note: "YYYY-MM-DD, with enddate" },
        { name: "enddate", type: "date" },
        { name: "_view", allowed: ["full"] },
        { name: "_sorted", type: "boolean" },
        { name: "_limit", type: "number", note: "default 500, max 10000" },
      ],
      response: { records: items },
      doc_url: EA_DOCS,
      granularity: "station",
      consumes: ["eauk.station_reference"],
    },
    {
      datatype: "wq-sampling-points",
      shape: "station",
      description:
        "Water-quality sampling points near a point (lat/long or OS easting/northing) or by id, region, area or type. " +
        "Use one way of locating per request: region, area/subArea, pointNotation, easting/northing/radius, or latitude/longitude/radius.",
      url: `${WQ}/sampling-point`,
      headers: { Accept: "application/ld+json" },
      params: [
        { name: "latitude", type: "number", example: "51.86" },
        { name: "longitude", type: "number", example: "-2.24" },
        { name: "easting", type: "number" },
        { name: "northing", type: "number" },
        { name: "radius", type: "number", units: "km", example: "2" },
        { name: "pointNotation", example: "MD-00020730" },
        { name: "prefLabel" },
        { name: "samplingPointStatus", note: "O open, C closed" },
        { name: "samplingPointType", note: "type notation, e.g. FJ" },
        { name: "region", note: "region notation, e.g. MD" },
        { name: "area", note: "area notation" },
        { name: "subArea", note: "sub-area notation" },
        { name: "limit", type: "number", note: "max 250" },
        { name: "skip", type: "number" },
      ],
      response: { records: members },
      doc_url: WQ_DOCS,
      spatial_query: "point",
      produces: ["eauk.sampling_point"],
    },
    {
      datatype: "wq-observations",
      shape: "station",
      period: { start: "2000-01-01", end: "now" },
      description: "Water-quality results for one sampling point, by date or date range, optionally by determinand.",
      url: `${WQ}/sampling-point/{pointNotation}/observation`,
      headers: { Accept: "application/ld+json" },
      params: [
        { name: "pointNotation", required: true, example: "MD-00020730" },
        { name: "date", type: "date" },
        { name: "dateFrom", type: "date", example: "2024-01-01" },
        { name: "dateTo", type: "date", example: "2024-12-31" },
        { name: "determinand", note: "determinand notation(s), comma-separated, e.g. 2921" },
        { name: "samplingPurpose", note: "purpose notation, e.g. MN" },
        { name: "sampleMaterialType", note: "material notation, e.g. 2AZZ" },
        { name: "complianceOnly", type: "boolean" },
        { name: "limit", type: "number", note: "default 100, max 250" },
        { name: "skip", type: "number" },
      ],
      response: { records: members },
      doc_url: WQ_DOCS,
      consumes: ["eauk.sampling_point"],
    },
  ],
};
