// Water Quality Portal (USGS + EPA + NWQMC): GET /data/<Profile>/search. HydroLang got
// this wrong in several ways: it POSTed a JSON body of scalars (WQP wants arrays; GET
// works), spelled params stateCode/countryCode/projectId (WQP matches names
// case-insensitively only in the first letter, so those are silently ignored and the
// query runs unfiltered), and pointed biological/simplestation at 404 paths. Docs:
// https://www.waterqualitydata.us/webservices_documentation/
// https://www.waterqualitydata.us/data/v3/api-docs

import type { DatatypeDef, ParamDef, SourceDef, VocabEntry } from "../types.ts";

// WQX characteristic names (exact, case-sensitive) for common variables, searched by
// find/describe_datasource once the live sweep has proven each on results.
// Checked statewide (Iowa) over the baseline's month: one HUC in January rarely has nutrients.
const STATEWIDE = { huc: "", statecode: "US:19" };
// https://www.waterqualitydata.us/Codes/Characteristicname
const CHARACTERISTICS: VocabEntry[] = [
  { variable: "nitrate", code: "Nitrate", units: "mg/L", sweep: STATEWIDE },
  { variable: "phosphorus", code: "Phosphorus", units: "mg/L", sweep: STATEWIDE },
  { variable: "turbidity", code: "Turbidity", units: "NTU", sweep: STATEWIDE },
  { variable: "dissolved_oxygen", code: "Dissolved oxygen (DO)", units: "mg/L", sweep: STATEWIDE },
  { variable: "ph", code: "pH", sweep: STATEWIDE },
  { variable: "specific_conductance", code: "Specific conductance", units: "µS/cm", sweep: STATEWIDE },
  { variable: "water_temperature", code: "Temperature, water", units: "°C", sweep: STATEWIDE },
  { variable: "suspended_sediment", code: "Suspended Sediment Concentration (SSC)", units: "mg/L", sweep: STATEWIDE },
];

const WQP = "https://www.waterqualitydata.us/data";
const DOCS = "https://www.waterqualitydata.us/webservices_documentation/";

const SITE_TYPES = ["Aggregate groundwater use", "Aggregate surface-water-use", "Aggregate water-use establishment", "Atmosphere", "Estuary", "Facility", "Glacier", "Lake, Reservoir, Impoundment", "Land", "Not Assigned", "Ocean", "Spring", "Stream", "Subsurface", "Well", "Wetland"];
const SAMPLE_MEDIA = ["Air", "Biological", "Biological Tissue", "Habitat", "No media", "Other", "Sediment", "Soil", "Tissue", "Water"];
// Output formats differ by profile (live-checked 2026-09-25; anything else is a 406, and
// there is no json except on simplestation).
const STATION_FORMATS = ["csv", "tsv", "xlsx", "xml", "geojson", "kml", "kmz"];
const TABLE_FORMATS = ["csv", "tsv", "xlsx", "xml"];
const SIMPLE_FORMATS = ["geojson", "json", "xml"];

/** Rows in a WQP answer: GeoJSON features, CSV/TSV lines after the header, or WQX/KML
 *  elements. An empty answer is a header line (or an empty WQX document) with a 200. */
function wqpRecords(b: unknown): unknown[] | null {
  const features = (b as { features?: unknown[] })?.features;
  if (Array.isArray(features)) return features;
  if (typeof b !== "string") return null;
  const s = b.replace(/^﻿/, "").trimStart();
  if (s.startsWith("PK")) return null; // xlsx / kmz bytes
  if (s.startsWith("<")) return /<(Organization|Placemark)[\s>]/.test(s) ? [1] : [];
  const nl = s.indexOf("\n");
  return nl >= 0 && s.slice(nl + 1).trim() ? [1] : [];
}

const MMDDYYYY = "^\\d{2}-\\d{2}-\\d{4}$";

/** The filters every /search profile shares. Names are the vendor's exact spelling. */
function filters(formats: string[], vocabulary?: VocabEntry[]): ParamDef[] {
  return [
    { name: "huc", example: "07080209", note: "2-8 digit HUCs, ';'-separated; a trailing * matches sub-units" },
    { name: "bBox", example: "-91.7,41.6,-91.4,41.8", note: "W,S,E,N WGS84 decimal degrees" },
    { name: "lat", type: "number", example: "41.66", note: "with long and within" },
    { name: "long", type: "number", example: "-91.53", note: "with lat and within" },
    { name: "within", type: "number", units: "mi", example: "5", note: "radius around lat/long" },
    { name: "countycode", example: "US:19:103", note: "US:SS:CCC (country:state FIPS:county FIPS), ';'-separated" },
    { name: "statecode", example: "US:19", note: "US:SS (state FIPS), ';'-separated" },
    { name: "countrycode", example: "US" },
    { name: "siteid", example: "USGS-05454500", note: "AGENCY-site, ';'-separated" },
    { name: "organization", example: "USGS-IA" },
    { name: "siteType", allowed: SITE_TYPES, example: "Stream" },
    { name: "sampleMedia", allowed: SAMPLE_MEDIA, example: "Water" },
    { name: "characteristicType", example: "Nutrient", note: "characteristic group, e.g. Nutrient, Inorganics, Major, Physical" },
    { name: "characteristicName", example: "Nitrate", ...(vocabulary ? { vocabulary } : {}) },
    { name: "pCode", example: "00631", note: "USGS 5-digit parameter code (NWIS data only)" },
    { name: "startDateLo", type: "date", pattern: MMDDYYYY, example: "01-01-2024", note: "MM-DD-YYYY (ISO dates are a 400)" },
    { name: "startDateHi", type: "date", pattern: MMDDYYYY, example: "12-31-2024", note: "MM-DD-YYYY" },
    { name: "providers", allowed: ["NWIS", "STORET"] },
    { name: "project", example: "AMBIENT", note: "project identifier (an unknown id is a 400)" },
    { name: "mimeType", allowed: formats, example: formats[0], note: `one of ${formats.join("|")}; other formats are a 406` },
    { name: "sorted", allowed: ["yes", "no"], default: "no", note: "no is faster on large requests" },
    { name: "zip", allowed: ["yes", "no"], default: "no", example: "no", note: "yes returns a zip archive" },
  ];
}

const profile = (datatype: string, path: string, description: string, extra: ParamDef[] = [], more: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  url: `${WQP}/${path}/search`,
  // The characteristic vocabulary on results, the datatype that returns the values.
  params: [
    ...filters(datatype === "station" ? STATION_FORMATS : datatype === "simple-station" ? SIMPLE_FORMATS : TABLE_FORMATS, datatype === "results" ? CHARACTERISTICS : undefined),
    ...extra,
  ],
  response: { records: wqpRecords },
  doc_url: DOCS,
  spatial_query: "bbox",
  timeoutMs: 180_000,
  quirks:
    "Filter names are exact (statecode, countrycode, project; stateCode is silently ignored). Dates are MM-DD-YYYY. " +
    "No filter at all queries the whole national database: always give a location (huc, bBox, countycode, statecode, lat/long/within or siteid).",
  ...more,
});

export const wqp: SourceDef = {
  source: "wqp",
  shape: "station",
  agency: "USGS / US EPA / National Water Quality Monitoring Council",
  description:
    "Water Quality Portal (WQP) — discrete water-quality samples from USGS NWIS and EPA WQX (STORET): nutrients (nitrate, phosphorus), metals, pesticides, sediment, field parameters and biological/ecological samples, with monitoring sites, projects and detection limits, for the US.",
  variables: ["water_quality", "nitrate", "nutrients", "phosphorus", "dissolved oxygen", "pesticides", "metals", "suspended sediment", "biological sampling"],
  regions: ["US"],
  datatypes: [
    profile("station", "Station", "Monitoring locations (sites) that have water-quality data, with coordinates, type, HUC and drainage area.", [], {
      granularity: "station",
      produces: ["wqp.siteid"],
    }),
    profile("results", "Result", "Water-quality sample results (characteristic, value, units, date, site), physical/chemical by default.", [
      { name: "dataProfile", allowed: ["resultPhysChem", "narrowResult", "biological"], note: "column set: resultPhysChem (default-like), narrowResult, biological" },
    ], { consumes: ["wqp.siteid"], period: { end: "now" } }),
    profile("project-data", "Project", "Monitoring projects (identifier, name, purpose, organization) that collected water-quality data in the area."),
    profile("result-detection", "ResultDetectionQuantitationLimit", "Detection and quantitation limits reported for each water-quality result.", [], { period: { end: "now" } }),
    profile("activity", "Activity", "Sampling activities (field visits/samples: date, media, type, method) behind the water-quality results.", [
      { name: "activityId", example: "USGS-IA-nwisia.01.02400088" },
      { name: "assemblage", example: "Fish/Nekton", note: "biological assemblage, e.g. Fish/Nekton, Benthic Macroinvertebrates" },
    ], { period: { end: "now" } }),
    {
      ...profile("biological", "Result", "Biological sample results (taxon, counts, measures) for fish, macroinvertebrate, periphyton and plankton assemblages.", [
        { name: "dataProfile", allowed: ["biological"], default: "biological", note: "always biological for this datatype" },
        { name: "assemblage", example: "Fish/Nekton", note: "e.g. Fish/Nekton, Benthic Macroinvertebrates, Periphyton, Phytoplankton/Zooplankton" },
        { name: "subjectTaxonomicName", example: "Micropterus dolomieu" },
      ]),
      period: { end: "now" },
    },
    profile("simple-station", "simplestation", "Lightweight monitoring-site list (identifier, name, type, coordinates), best as geojson for mapping.", [], {
      granularity: "station",
      produces: ["wqp.siteid"],
    }),
  ],
};
