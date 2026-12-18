// USGS water data from the USGS Water Data APIs (OGC API collections + Samples Data), which
// replace NWIS WaterServices (added latency from 2026-11-16, shut down 2027-02-22).
// Docs:
// https://waterservices.usgs.gov/docs/ (legacy)
// https://waterdata.usgs.gov/blog/wdfn-waterservices-degradation/ (shutdown schedule)
// https://api.waterdata.usgs.gov/docs/ogcapi/ and .../docs/ogcapi/keys/
// https://api.waterdata.usgs.gov/samples-data/docs
//
// instant-values, daily-values and site-information keep their NWIS names and params, and
// run on the native adapter (retrievers/usgs.ts), which translates them to the OGC
// collections (continuous, daily, monitoring-locations) and turns the values into a
// described timeseries; so do daily and continuous, with the collections' own params.
// The other OGC and the Samples datatypes run on the engine. All go to
// api.waterdata.usgs.gov, with HYDRO_KEY_USGS when set (keyless: 50 requests/hour/IP).

import type { DatatypeDef, ParamDef, SourceDef, VocabEntry } from "../types.ts";

// USGS parameter codes for common variables, checked by the live sweep. A code
// few gauges carry is checked statewide, where one of them has it.
// https://help.waterdata.usgs.gov/codes-and-parameters/parameters
// The OGC collections take the same codes; their checks go nationwide, capped at 5 records.
const OGC_PARAMETER_CODES: VocabEntry[] = [
  { variable: "discharge", code: "00060", units: "ft³/s" },
  { variable: "gage_height", code: "00065", units: "ft", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "water_temperature", code: "00010", units: "°C", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "specific_conductance", code: "00095", units: "µS/cm at 25 °C", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "dissolved_oxygen", code: "00300", units: "mg/L", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "ph", code: "00400", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "turbidity", code: "63680", units: "FNU", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "nitrate", code: "99133", units: "mg/L as N", note: "nitrate plus nitrite, in situ", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "suspended_sediment", code: "80154", units: "mg/L", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "reservoir_storage", code: "00054", units: "acre-ft", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "reservoir_elevation", code: "62614", units: "ft", note: "above NGVD 1929", sweep: { monitoring_location_id: "", limit: 5 } },
  { variable: "precipitation", code: "00045", units: "in", sweep: { monitoring_location_id: "", limit: 5, statistic_id: "00006" } },
];
// continuous has no statistic_id: its precipitation check goes without one.
const CONTINUOUS_PARAMETER_CODES: VocabEntry[] = OGC_PARAMETER_CODES.map((v) =>
  v.sweep && "statistic_id" in v.sweep ? { ...v, sweep: { monitoring_location_id: "", limit: 5 } } : v
);
const PARAMETER_CODES: VocabEntry[] = [
  { variable: "discharge", code: "00060", units: "ft³/s" },
  { variable: "gage_height", code: "00065", units: "ft", sweep: { site: "", stateCd: "ia" } },
  { variable: "water_temperature", code: "00010", units: "°C", sweep: { site: "", stateCd: "ia" } },
  { variable: "specific_conductance", code: "00095", units: "µS/cm at 25 °C", sweep: { site: "", stateCd: "ia" } },
  { variable: "dissolved_oxygen", code: "00300", units: "mg/L", sweep: { site: "", stateCd: "ia" } },
  { variable: "ph", code: "00400", sweep: { site: "", stateCd: "ia" } },
  { variable: "turbidity", code: "63680", units: "FNU", sweep: { site: "", stateCd: "ia" } },
  { variable: "nitrate", code: "99133", units: "mg/L as N", note: "nitrate plus nitrite, in situ", sweep: { site: "", stateCd: "ia" } },
  { variable: "suspended_sediment", code: "80154", units: "mg/L", sweep: { site: "", stateCd: "ia" } },
  { variable: "reservoir_storage", code: "00054", units: "acre-ft", sweep: { site: "", stateCd: "ia" } },
  { variable: "reservoir_elevation", code: "62614", units: "ft", note: "above NGVD 1929", sweep: { site: "", stateCd: "ia" } },
  { variable: "precipitation", code: "00045", units: "in", sweep: { site: "", stateCd: "ia" } },
];
import { retrieveUsgs, diagnoseUsgs } from "../../retrievers/usgs.ts";

const OGC = "https://api.waterdata.usgs.gov/ogcapi/v1/collections";
const OGC_DOCS = "https://api.waterdata.usgs.gov/docs/ogcapi/";
const BBOX_NOTE = "[W,S,E,N] lat/long EPSG:4326 values; lat span x lon span <= 25 sq deg";

const native: DatatypeDef["native"] = (datatype, params, auth) => retrieveUsgs(datatype, params, auth);

/** NWIS "major filters" (one per iv/dv request; ANDed for site-information). */
const majorFilters = (siteName: string): ParamDef[] => [
  { name: siteName, as: "sites", example: "05454500", note: "1-100 USGS site numbers, comma-separated" },
  { name: "stateCd", example: "ia", note: "one USPS state code" },
  { name: "huc", example: "07080209", note: "HUCs (2-12 digits), comma-separated; matches every site whose HUC starts with one of them" },
  { name: "bBox", note: BBOX_NOTE },
  { name: "countyCd", example: "19103", note: "five-digit state+county FIPS codes, comma-separated" },
];
const majorOneOf = (siteName: string, exclusive: boolean): DatatypeDef["oneOf"] => [
  { name: "major filter", params: [siteName, "stateCd", "huc", "bBox", "countyCd"], ...(exclusive ? {} : { exclusive: false }) },
];

// NWIS's siteStatus (active/inactive) has no counterpart in the OGC API, so it's left out.
const minorFilters: ParamDef[] = [
  { name: "siteType", example: "ST", note: "site type code(s): ST stream, LK lake, GW well, SP spring, ST-CA canal, …" },
  { name: "agencyCd", example: "USGS" },
  { name: "altMin", type: "number", units: "ft" },
  { name: "altMax", type: "number", units: "ft" },
  { name: "drainAreaMin", type: "number", units: "sq mi" },
  { name: "drainAreaMax", type: "number", units: "sq mi" },
];

function nwisValues(datatype: "instant-values" | "daily-values"): DatatypeDef {
  const dv = datatype === "daily-values";
  return {
    datatype,
    description: dv
      ? "Daily statistic values (e.g. mean daily discharge, gage height) at USGS sites, by site, state, HUC, bounding box or county (NWIS-style params, served from the USGS Water Data OGC API's daily collection)."
      : "Real-time and historical instantaneous (typically 15-minute) values at USGS sites, by site, state, HUC, bounding box or county (NWIS-style params, served from the USGS Water Data OGC API's continuous collection).",
    url: `${OGC}/${dv ? "daily" : "continuous"}/items`,
    params: [
      ...majorFilters("site"),
      { name: "parameterCd", example: "00060", note: "optional (default: all parameters); 1-100 five-digit codes, e.g. 00060 discharge, 00065 gage height, 00010 water temperature", vocabulary: PARAMETER_CODES },
      { name: "startDT", type: "date", example: "2024-06-01", note: "ISO-8601 date or datetime (a date is midnight UTC)" + (dv ? "" : "; at most 1100 days per request") },
      { name: "endDT", type: "date", example: dv ? "2024-06-07" : "2024-06-01", note: "needs startDT; a date-only endDT includes that whole day (UTC)" },
      { name: "period", note: (dv ? "ISO-8601 duration in whole days/weeks, e.g. P7D" : "ISO-8601 duration, e.g. P1D, PT2H") + "; not with startDT/endDT" },
      ...(dv ? [{ name: "statCd", note: "optional (default: every statistic); up to 20 codes, e.g. 00003 mean, 00001 max, 00002 min, 00008 median" }] : []),
      ...minorFilters,
    ],
    oneOf: majorOneOf("site", true),
    native,
    doc_url: OGC_DOCS,
    temporal_res: dv ? "P1D" : "PT15M",
    diagnose: diagnoseUsgs,
    // Records start per site (05454500: daily from 1903, 15-minute from 1986); the continuous
    // collection refuses more than 1100 days per request.
    period: dv ? { end: "now" } : { end: "now", maxSpan: "P1100D" },
    spatial_query: "point",
    granularity: "station",
    consumes: ["usgs.site_id"],
    produces: ["timeseries"],
    quirks:
      "One major filter per request (site | stateCd | huc | bBox | countyCd). Without startDT/endDT or period you get the latest value only. " +
      "Several sites, parameters or statistics come back as a table (one row per series). Keyless: 50 requests/hour; HYDRO_KEY_USGS raises it to 1,000.",
  };
}

/** OGC API collection items (GeoJSON; f=json). */
const ogc = (datatype: string, description: string, params: ParamDef[], more: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  url: `${OGC}/${datatype}/items`,
  params,
  fixed: { f: "json" },
  response: { records: (b) => (b as { features?: unknown[] })?.features },
  doc_url: OGC_DOCS,
  ...more,
});

const monitoringLocation: ParamDef = { name: "monitoring_location_id", example: "USGS-05454500", note: "agency-prefixed site id, e.g. USGS-05454500" };
const time: ParamDef = { name: "time", example: "2024-01-01/2024-01-31", note: "ISO-8601 instant or interval (start/end; '..' for open)" };
const limit: ParamDef = { name: "limit", type: "number", example: "10", note: "at most this many features (values or sites)" };
const approval: ParamDef = { name: "approval_status", allowed: ["Approved", "Provisional"] };

/** CSV bodies: a header line alone means nothing matched. */
const csvRows = (b: unknown): unknown[] | undefined =>
  typeof b === "string" ? b.split(/\r?\n/).filter((l) => l.trim()).slice(1) : undefined;

export const usgs: SourceDef = {
  source: "usgs",
  shape: "station",
  agency: "USGS",
  description:
    "USGS Water Data APIs (the successors of NWIS) — real-time and historical streamflow (discharge), " +
    "gage height, water temperature, groundwater levels, field measurements and discrete water-quality samples for US monitoring sites.",
  variables: ["discharge", "streamflow", "gage_height", "water_level", "water_temperature", "groundwater_level", "groundwater", "water_quality"],
  regions: ["US"],
  auth: {
    in: "header",
    name: "X-Api-Key",
    hosts: ["api.waterdata.usgs.gov"],
    // The Water Data APIs answer keyless too, at 50 requests/hour/IP (1,000 with a key).
    optional: true,
  },
  datatypes: [
    nwisValues("instant-values"),
    nwisValues("daily-values"),
    {
      datatype: "site-information",
      description:
        "USGS monitoring sites (id, name, type, location, HUC, drainage area, altitude, …) matching a bounding box, state, HUC, county or site list (NWIS-style params, served from the USGS Water Data OGC API's monitoring-locations collection).",
      url: `${OGC}/monitoring-locations/items`,
      params: [
        { ...majorFilters("sites")[0], as: undefined },
        ...majorFilters("sites").slice(1).map((p) => (p.name === "bBox" ? { ...p, example: "-91.7,41.6,-91.4,41.8" } : p)),
        // NWIS's format/siteOutput/series-catalog options (seriesCatalogOutput,
        // outputDataTypeCd, hasDataTypeCd, parameterCd) and siteStatus have no counterpart on
        // monitoring-locations; every row carries the full site record. A site's data series
        // are in the time-series-metadata collection.
        { name: "siteType", example: "ST", note: "site type code(s): ST, GW, LK, SP, …" },
        { name: "siteName", example: "IOWA RIVER", note: "start-of-name match, any case" },
        { name: "agencyCd", example: "USGS" },
        { name: "drainAreaMin", type: "number", units: "sq mi", example: "1000" },
        { name: "drainAreaMax", type: "number", units: "sq mi" },
      ],
      oneOf: majorOneOf("sites", false),
      native,
      doc_url: OGC_DOCS,
      spatial_query: "bbox",
      granularity: "network",
      consumes: ["bbox"],
      produces: ["usgs.site_id"],
      quirks: "Major filters (sites | stateCd | huc | bBox | countyCd) can be combined (ANDed). Returns a table, one row per site.",
    },
    ogc(
      "daily",
      "Daily statistic values (e.g. mean daily discharge) per monitoring location, parameter and statistic, from the USGS Water Data OGC API (replaces daily-values).",
      [
        monitoringLocation,
        { name: "parameter_code", example: "00060", note: "five-digit USGS parameter code, e.g. 00060 discharge, 00065 gage height", vocabulary: OGC_PARAMETER_CODES },
        { name: "statistic_id", example: "00003", note: "e.g. 00003 mean, 00001 max, 00002 min" },
        { ...time, note: `${time.note}; each daily value is the site's local calendar day, not a UTC day` },
        limit,
        approval,
      ],
      { temporal_res: "P1D", period: { end: "now" }, granularity: "station", consumes: ["usgs.monitoring_location_id"], native, diagnose: diagnoseUsgs }
    ),
    ogc(
      "continuous",
      "Continuous (instantaneous, typically 15-minute) values per monitoring location and parameter, from the USGS Water Data OGC API (replaces instant-values); at most 1100 days per request.",
      [
        monitoringLocation,
        { name: "parameter_code", example: "00060", note: "five-digit USGS parameter code", vocabulary: CONTINUOUS_PARAMETER_CODES },
        { ...time, example: "2024-06-01T00:00:00Z/2024-06-02T00:00:00Z" },
        { ...limit, example: "50" },
      ],
      { temporal_res: "PT15M", period: { end: "now", maxSpan: "P1100D" }, granularity: "station", consumes: ["usgs.monitoring_location_id"], native, diagnose: diagnoseUsgs }
    ),
    ogc(
      "monitoring-locations",
      "USGS monitoring locations (id, name, type, coordinates, HUC, drainage area) by state, HUC or site type, from the USGS Water Data OGC API (replaces site-information).",
      [
        { name: "state_code", example: "19", note: "two-digit state FIPS code (19 = Iowa), not the USPS letters" },
        { name: "hydrologic_unit_code", example: "07080209" },
        { name: "site_type_code", example: "ST", note: "ST stream, GW well, LK lake, SP spring, …" },
        { ...limit, example: "20" },
      ],
      { granularity: "network", produces: ["usgs.monitoring_location_id"] }
    ),
    ogc(
      "field-measurements",
      "Discrete field measurements — groundwater levels (72019 depth to water) and surface-water discharge/stage measurements — from the USGS Water Data OGC API (replaces the retired groundwater datatype).",
      [
        { name: "state_code", example: "19", note: "two-digit state FIPS code" },
        monitoringLocation,
        { name: "parameter_code", example: "72019", note: "e.g. 72019 depth to water below land surface, 00060 discharge, 00065 gage height" },
        { ...time, example: "2024-01-01/2024-12-31" },
        { ...limit, example: "5" },
        approval,
      ],
      { period: { end: "now" }, granularity: "station", consumes: ["usgs.monitoring_location_id"] }
    ),
    {
      datatype: "samples",
      period: { end: "now" },
      description:
        "Discrete water-quality sample results (nutrients, sediment, major ions, …) by HUC, site, state and date, from the USGS Samples Data API (replaces the retired water-quality datatype); CSV unless mimeType says otherwise.",
      url: "https://api.waterdata.usgs.gov/samples-data/results/{profile}",
      params: [
        {
          name: "profile",
          required: true,
          allowed: ["narrow", "basicphyschem", "fullphyschem", "basicbio", "fullbio", "resultdetectionquantitationlimit", "labsampleprep", "count"],
          example: "narrow",
          note: "column set; count returns only the number of matching results",
        },
        { name: "hydrologicUnit", example: "07080209", note: "2-12 digit HUC" },
        { name: "monitoringLocationIdentifier", example: "USGS-05454500" },
        { name: "activityStartDateLower", type: "date", example: "2024-06-01", note: "YYYY-MM-DD" },
        { name: "activityStartDateUpper", type: "date", example: "2024-06-30", note: "YYYY-MM-DD" },
        { name: "stateFips", example: "US:19", note: "US:<state FIPS>" },
        { name: "characteristicGroup", example: "Nutrient" },
        { name: "mimeType", allowed: ["text/csv", "application/json"], note: "application/json only with profile=count" },
      ],
      // Every data profile is CSV only: USGS answers 400 "unsupported profile and mimetype combination".
      check: (p) =>
        p.mimeType === "application/json" && p.profile !== "count"
          ? `profile ${p.profile} is served as CSV only; leave out mimeType (or use profile=count for a JSON count).`
          : null,
      response: { records: csvRows },
      timeoutMs: 120_000,
      doc_url: "https://api.waterdata.usgs.gov/samples-data/docs",
      granularity: "sample",
    },
  ],
};
