// drought: HydroLang's bundle of USGS NWIS WaterServices (iv, dv) and the US Drought
// Monitor. WaterServices shuts down 2027-02-22, so iv/dv run on the same adapter as
// usgs:instant-values/daily-values: NWIS params, served from the USGS Water Data OGC API
// (retrievers/usgs.ts), with the USGS key (HYDRO_KEY_USGS) when set. HydroLang's rdb and
// WaterML formats have no counterpart there and are left out; gwlevels (groundwater) is
// retired and left out.
// HydroLang pointed drought-monitor at droughtmonitor.unl.edu/data/json/, a directory
// listing; the real service is the USDM Data Services API. Docs:
// https://api.waterdata.usgs.gov/docs/ogcapi/
// https://droughtmonitor.unl.edu/DmData/DataDownload/WebServiceInfo.aspx

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";

// No selector vocabulary here: these are copies of usgs:instant-values/daily-values, and a
// search for a water variable should land on usgs, not on the drought bundle.
import { retrieveUsgs, diagnoseUsgs } from "../../retrievers/usgs.ts";

const OGC = "https://api.waterdata.usgs.gov/ogcapi/v1/collections";
const USDM = "https://usdmdataservices.unl.edu/api";
const KEY_NOTE = "Keyless: 50 requests/hour; HYDRO_KEY_USGS (the usgs source's key) raises it to 1,000.";

const majorFilters: ParamDef[] = [
  { name: "site", as: "sites", example: "05454500", note: "1-100 site numbers, comma-separated (one major filter per request)" },
  { name: "stateCd", example: "ia", note: "one USPS state code (one major filter per request)" },
  { name: "huc", example: "07080209", note: "HUCs (2-12 digits), comma-separated; prefix match (one major filter per request)" },
  { name: "bBox", example: "-91.7,41.6,-91.4,41.8", note: "W,S,E,N decimal degrees; lat span x lon span <= 25 sq deg (one major filter per request)" },
  { name: "countyCd", example: "19103", note: "five-digit state+county FIPS codes, comma-separated (one major filter per request)" },
];

// NWIS's siteStatus has no counterpart in the OGC API, so it's left out.
const minorFilters: ParamDef[] = [
  { name: "siteType", example: "ST", note: "open list: ST, LK, GW, SP, ST-CA, ..." },
  { name: "agencyCd", example: "USGS" },
  { name: "altMin", type: "number", units: "ft", example: "500" },
  { name: "altMax", type: "number", units: "ft", example: "1000" },
  { name: "drainAreaMin", type: "number", units: "sq mi", example: "1000" },
  { name: "drainAreaMax", type: "number", units: "sq mi", example: "5000" },
];

function nwisValues(dv: boolean): DatatypeDef {
  return {
    datatype: dv ? "daily-values" : "instant-values",
    description: dv
      ? "Daily USGS statistics (mean discharge, stage, etc.) at NWIS sites, by site, state, HUC, bounding box or county."
      : "Instantaneous (15-minute) USGS readings (discharge, stage, etc.) at NWIS sites, by site, state, HUC, bounding box or county.",
    url: `${OGC}/${dv ? "daily" : "continuous"}/items`,
    params: [
      ...majorFilters,
      { name: "parameterCd", example: "00060", note: "optional (default: all parameters); 1-100 five-digit codes, e.g. 00060 discharge, 00065 gage height, 00010 water temperature" },
      { name: "startDT", type: "date", example: "2024-06-01", note: "ISO-8601 date or datetime (a date is midnight UTC); not with period" },
      { name: "endDT", type: "date", example: dv ? "2024-06-07" : "2024-06-01", note: "requires startDT; a date-only endDT includes that whole day (UTC)" },
      { name: "period", note: dv ? "ISO-8601 duration in whole days/weeks, e.g. P7D; not with startDT/endDT" : "ISO-8601 duration, e.g. P1D, PT2H; not with startDT/endDT" },
      ...(dv ? [{ name: "statCd", example: "00003", note: "default all statistics; up to 20 codes: 00003 mean, 00001 max, 00002 min, 00008 median" }] : []),
      ...minorFilters,
    ],
    oneOf: [{ name: "major filter", params: majorFilters.map((p) => p.name) }],
    native: (datatype, params, auth) => retrieveUsgs(datatype, params, auth),
    diagnose: diagnoseUsgs,
    doc_url: "https://api.waterdata.usgs.gov/docs/ogcapi/",
    temporal_res: dv ? "daily" : "15min",
    coverage: "US",
    // Same collections as usgs daily/continuous: records start per site; continuous caps a request at 1100 days.
    period: dv ? { end: "now" } : { end: "now", maxSpan: "P1100D" },
    quirks: `Exactly one major filter (site|stateCd|huc|bBox|countyCd); period and startDT/endDT are mutually exclusive. Without a time, the latest value. ${KEY_NOTE}`,
    spatial_query: "bbox",
    granularity: "station",
    consumes: ["usgs.site_id"],
  };
}

export const drought: SourceDef = {
  source: "drought",
  agency: "USGS / National Drought Mitigation Center (UNL)",
  description:
    "US drought bundle — the weekly US Drought Monitor (D0-D4 drought severity by area/population and the DSCI, for the nation, states, counties and HUCs) plus USGS NWIS instantaneous and daily streamflow.",
  variables: ["drought", "drought monitor", "drought severity", "dsci"],
  regions: ["US"],
  quirks: "instant-values/daily-values take NWIS params but come from the USGS Water Data OGC API (NWIS WaterServices shuts down 2027-02-22). groundwater (gwlevels) is retired: use usgs:field-measurements.",
  // The USGS Water Data key, optional (keyless at 50 requests/hour), for iv/dv only.
  auth: {
    in: "header",
    name: "X-Api-Key",
    hosts: ["api.waterdata.usgs.gov"],
    optional: true,
    publicDatatypes: ["drought-monitor"],
    keyEnv: { "instant-values": "HYDRO_KEY_USGS", "daily-values": "HYDRO_KEY_USGS" },
  },
  datatypes: [
    nwisValues(false),
    nwisValues(true),
    {
      datatype: "drought-monitor",
      period: { start: "2000-01-04", end: "now" },
      description:
        "US Drought Monitor weekly statistics: percent/area/population in each drought category (None, D0-D4) or the Drought Severity and Coverage Index, for the US, a state, county, HUC or other area.",
      url: `${USDM}/{area}/{statistic}`,
      headers: { Accept: "application/json" },
      params: [
        {
          name: "area",
          pattern: "^[A-Za-z]+Statistics$",
          example: "StateStatistics",
          note: "USStatistics | StateStatistics | CountyStatistics | HUCStatistics | ClimateHubStatistics | ... (each takes its own aoi form)",
        },
        {
          name: "statistic",
          required: true,
          allowed: [
            "GetDroughtSeverityStatisticsByArea",
            "GetDroughtSeverityStatisticsByAreaPercent",
            "GetDroughtSeverityStatisticsByPopulation",
            "GetDroughtSeverityStatisticsByPopulationPercent",
            "GetDSCI",
          ],
          example: "GetDroughtSeverityStatisticsByAreaPercent",
        },
        {
          name: "aoi",
          required: true,
          example: "19",
          // Letters (IA) come back as an empty list, not an error: refuse them here.
          pattern: "^(\\d{2,12}|[Cc][Oo][Nn][Uu][Ss]|[Tt][Oo][Tt][Aa][Ll])$",
          note: "USStatistics: conus|total; StateStatistics: state FIPS (19), not IA (IA silently returns nothing); CountyStatistics: 5-digit FIPS; HUCStatistics: the HUC code",
        },
        { name: "startdate", required: true, type: "date", example: "2024-01-01", note: "M/D/YYYY or YYYY-MM-DD" },
        { name: "enddate", required: true, type: "date", example: "2024-01-31" },
        { name: "statisticsType", required: true, allowed: ["1", "2"], example: "1", note: "1 traditional (cumulative: D1 includes D2-D4), 2 categorical" },
        { name: "hucLevel", example: "8", note: "HUCStatistics only: 2|4|6|8" },
      ],
      response: {
        // The weekly rows are kept whole under `statistics`. Left as a bare array, the generic
        // record-array normalizer (normalize.ts fromRecordArray) takes `validStart` (it matches
        // /val/) as the value column and stores a series of nulls, dropping the D0-D4 columns.
        parse: (text) => {
          try {
            const rows = JSON.parse(text);
            return Array.isArray(rows) ? { statistics: rows } : rows;
          } catch {
            return text;
          }
        },
        records: (b) => (b as { statistics?: unknown[] })?.statistics,
      },
      doc_url: "https://droughtmonitor.unl.edu/DmData/DataDownload/WebServiceInfo.aspx",
      temporal_res: "weekly",
      coverage: "US, 2000 onward",
      quirks: "A state aoi must be the FIPS code; aoi=IA answers an empty list.",
      granularity: "region",
    },
  ],
};
