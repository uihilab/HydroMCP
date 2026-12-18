// USGS water data and the services built on it: NWIS WaterServices (usgs, plus drought's
// copy of it), the USGS Water Data OGC APIs that replace NWIS, the US Drought Monitor, the
// Water Quality Portal, and CUAHSI's HIS (WaterOneFlow networks, HIS Central, HydroShare).
// Researched and live-checked 2026-09-25.

import type { DomainSpec, EndpointSpec, ParamSpec, HostLimit, SourceSpec } from "../lib/spec.ts";

type OneOf = NonNullable<EndpointSpec["oneOf"]>[number];

const OGC = "https://api.waterdata.usgs.gov/ogcapi/v1/collections";
const OGC_DOCS = ["https://api.waterdata.usgs.gov/docs/ogcapi/", "https://api.waterdata.usgs.gov/docs/ogcapi/keys/"];
/** The Water Data API's limit: 1,000 requests/hour with a key, 50 keyless. */
const OGC_HOST: HostLimit = {
  host: "api.waterdata.usgs.gov",
  concurrency: 1,
  minIntervalMs: 3600,
  basis: "1,000 requests/hour per API key (50/hour keyless), 429 when exceeded — https://api.waterdata.usgs.gov/docs/ogcapi/keys/",
};

// --- Shared values: Iowa River at Iowa City and its surroundings -----------------------
const SITE = "05454500";
const HUC8 = "07080209";
const COUNTY = "19103"; // Johnson County, IA
const BBOX = "-91.7,41.6,-91.4,41.8";

// --- NWIS-named datatypes (iv / dv / site) ----------------------------------------------
// NWIS WaterServices shuts down 2027-02-22, with deliberate added latency from 2026-11-16
// (+2 s) rising to +60 s: https://waterdata.usgs.gov/blog/wdfn-waterservices-degradation/ .
// Since 2026-09-28 these datatypes keep their NWIS names and params but are served from the
// USGS Water Data OGC API (collections continuous, daily, monitoring-locations), so their
// cases go to api.waterdata.usgs.gov.
const NWIS_SHUTDOWN = "WaterServices shuts down 2027-02-22 (waterdata.usgs.gov/blog/wdfn-waterservices-degradation/)";
/** NWIS "major filters": exactly one per iv/dv request (combinable for site-information).
 *  Translated: site → monitoring_location_id USGS-<site>, stateCd → state_code FIPS,
 *  huc → hydrologic_unit_code prefix, countyCd → state_code + county_code, bBox → bbox. */
const majorFilterParams = (siteName: string): ParamSpec[] => [
  { name: siteName, vendorName: "monitoring_location_id", note: "site numbers, comma-separated (sent as USGS-<number>)" },
  { name: "stateCd", sentAs: { ia: "'19'" }, note: "USPS state code, sent as its FIPS state_code" },
  { name: "huc", note: "HUCs (2-12 digits), prefix match on hydrologic_unit_code" },
  { name: "bBox", vendorName: "bbox", note: "W,S,E,N decimal degrees" },
  { name: "countyCd", sentAs: { [COUNTY]: "county_code = '103'" }, note: "five-digit FIPS codes, sent as state_code + county_code" },
];
const majorFilter = (siteName: string): OneOf => ({
  name: "major filter",
  alternatives: [{ [siteName]: SITE }, { stateCd: "ia" }, { huc: HUC8 }, { bBox: BBOX }, { countyCd: COUNTY }],
});

/** Minor filters shared by iv and dv (drought's copies included). */
// NWIS's siteStatus has no counterpart in the OGC API and is left out.
const nwisMinor: ParamSpec[] = [
  { name: "siteType", samples: ["ST"], note: "open list (ST, LK, GW, SP, ST-CA, ...)" },
  { name: "agencyCd", example: "USGS" },
  { name: "altMin", example: 500, note: "05454500 sits at ~628 ft" },
  { name: "altMax", example: 1000 },
  { name: "drainAreaMin", example: 1000, note: "05454500 drains 3,271 sq mi" },
  { name: "drainAreaMax", example: 5000 },
];

function nwisValues(datatype: "instant-values" | "daily-values", opts: { siteName: string; withParameterCd: boolean }): EndpointSpec {
  const dv = datatype === "daily-values";
  const window = dv ? { startDT: "2024-06-01", endDT: "2024-06-07" } : { startDT: "2024-06-01", endDT: "2024-06-01" };
  const baseline = { [opts.siteName]: SITE, ...(opts.withParameterCd ? { parameterCd: "00060" } : {}), ...window };
  return {
    datatype,
    endpoint: `${OGC}/${dv ? "daily" : "continuous"}/items`,
    docs: OGC_DOCS,
    note: `NWIS params on the OGC API /collections/${dv ? "daily" : "continuous"} (latest-${dv ? "daily" : "continuous"} when no time is given). ${NWIS_SHUTDOWN}.`,
    params: [
      ...majorFilterParams(opts.siteName),
      { name: "parameterCd", samples: ["00065", "00010"], ...(opts.withParameterCd ? {} : { example: "00060" }), note: "optional (default: all parameters); 1-100 five-digit codes, open list" },
      { name: "startDT", note: "ISO-8601 date or datetime (a date is midnight UTC)" },
      { name: "endDT", note: "requires startDT; a date-only endDT includes that whole day (UTC)" },
      { name: "period", note: dv ? "ISO-8601 duration in whole days/weeks, e.g. P7D" : "ISO-8601 duration, e.g. P1D, PT2H" },
      ...(dv ? [{ name: "statCd", samples: ["00003", "00001", "00002", "00008"], note: "optional, default ALL statistics (not the mean); up to 20 codes" }] : []),
      ...nwisMinor,
    ],
    baseline,
    oneOf: [
      majorFilter(opts.siteName),
      // Never both: mixing period with startDT/endDT is a 400.
      { name: "time", alternatives: [window, { period: dv ? "P7D" : "P1D" }] },
    ],
    extra: [
      // A list, so each site is checked on its own in the request (sent as USGS-<number>).
      { id: "multi-site", desc: "two sites in one request", params: { [opts.siteName]: [SITE, "05455100"] } },
      { id: "no-such-site", desc: "nonexistent site number", params: { [opts.siteName]: "00000000" }, expect: "reject" },
      { id: "reversed-dates", desc: "endDT before startDT", params: { startDT: "2024-06-07", endDT: "2024-06-01" }, expect: "reject" },
      { id: "period-and-dates", desc: "period together with startDT/endDT (refused)", params: { period: "P1D" }, expect: "reject" },
      { id: "latest", desc: "no time: the latest value", params: { [opts.siteName]: SITE, parameterCd: "00060" }, replace: true },
    ],
  };
}

// --- USGS Water Data OGC APIs (not in HydroLang) ---------------------------------------
// The replacements for NWIS WaterServices and the retired gwlevels/qwdata services.
// Keyless use is capped at 50 requests/hour/IP, with a key 1,000/hour.
const OGC_NOTE = "Not in HydroLang: USGS Water Data OGC API (v1, 2026-09-04) that replaces NWIS WaterServices; needs an api.waterdata.usgs.gov key for more than 50 requests/hour";

const usgs: SourceSpec = {
  source: "usgs",
  find: [
    { variable: "streamflow", region: "US", within: 3 },
    { variable: "gage height", region: "US" },
    { variable: "groundwater level", region: "US" },
  ],
  hosts: [OGC_HOST],
  endpoints: [
    nwisValues("instant-values", { siteName: "site", withParameterCd: true }),
    nwisValues("daily-values", { siteName: "site", withParameterCd: true }),
    {
      datatype: "site-information",
      endpoint: `${OGC}/monitoring-locations/items`,
      docs: OGC_DOCS,
      note:
        `NWIS site-service params on the OGC API /collections/monitoring-locations. Major filters can be combined (AND). ${NWIS_SHUTDOWN}. ` +
        "NWIS's format, siteOutput, seriesCatalogOutput, outputDataTypeCd, hasDataTypeCd, parameterCd and siteStatus have no counterpart and are left out.",
      params: [
        ...majorFilterParams("sites").map((q) => (q.name === "sites" ? { ...q, vendorName: "id" } : q)),
        { name: "siteType", samples: ["ST", "GW", "LK"] },
        { name: "siteName", example: "IOWA RIVER", note: "start-of-name match, any case" },
        { name: "agencyCd", example: "USGS" },
        { name: "drainAreaMin", example: 1000 },
        { name: "drainAreaMax", example: 5000 },
      ],
      // bBox is the one major filter the tool takes today; the other filters are either-or cases.
      baseline: { bBox: BBOX },
      oneOf: [{ name: "major filter", alternatives: [{ sites: SITE }, { stateCd: "ia" }, { huc: HUC8 }, { bBox: BBOX }, { countyCd: COUNTY }] }],
      extra: [
        // Corrected: 00000000 is a real site-service record ("SAN MARCIAL ADDED", NM; so is 99999999),
        // so it returned a row. 05454501 matches nothing (site service answers 404).
        { id: "no-such-site", desc: "nonexistent site number", params: { sites: "05454501" }, replace: true, expect: "reject" },
      ],
    },
    {
      datatype: "groundwater",
      status: "retired",
      endpoint: "https://waterservices.usgs.gov/nwis/gwlevels/",
      docs: ["https://waterdata.usgs.gov/blog/api-decom-fall-2025/"],
      note: "gwlevels frozen 2025-11-01, redirected to a blog post since 2026-02-01; replacement: OGC API /collections/field-measurements",
      params: [],
      baseline: { site: "414638088384201", startDT: "2020-01-01", endDT: "2020-12-31" },
    },
    {
      datatype: "water-quality",
      status: "retired",
      endpoint: "https://nwis.waterdata.usgs.gov/nwis/qwdata",
      docs: ["https://waterdata.usgs.gov/blog/nwisweb-decommission-campaign1/"],
      note: "qwdata 404s (NWISWeb campaign 1, early 2025); replacement: USGS Samples Data API (see `samples`) or the Water Quality Portal",
      params: [],
      baseline: { search_site_no: SITE, begin_date: "2020-01-01", end_date: "2020-12-31" },
    },
    {
      datatype: "water-use",
      status: "retired",
      endpoint: "https://waterdata.usgs.gov/nwis/water_use",
      docs: ["https://waterdata.usgs.gov/blog/nwisweb-decommission-campaign2/"],
      note: "301s to usgs.gov since March 2026; nearest replacement is the National Water Availability Data Companion (modeled HUC12 use, 2000-2020)",
      params: [],
      baseline: { wu_area: "US", wu_year: "2015", wu_category: "ALL" },
    },
    // OGC API replacements.
    {
      datatype: "daily",
      endpoint: `${OGC}/daily/items`,
      docs: OGC_DOCS,
      note: `${OGC_NOTE}. Replaces daily-values.`,
      params: [
        { name: "monitoring_location_id", note: "agency-prefixed, e.g. USGS-05454500" },
        { name: "parameter_code", samples: ["00065"] },
        { name: "statistic_id", samples: ["00001", "00002"] },
        { name: "time", note: "ISO-8601 interval, e.g. 2024-01-01/2024-01-31" },
        { name: "limit", example: 10 },
        { name: "approval_status", enum: ["Approved", "Provisional"] },
      ],
      baseline: { monitoring_location_id: `USGS-${SITE}`, parameter_code: "00060", statistic_id: "00003", time: "2024-01-01/2024-01-31" },
    },
    {
      datatype: "continuous",
      endpoint: `${OGC}/continuous/items`,
      docs: OGC_DOCS,
      note: `${OGC_NOTE}. Replaces instant-values; at most 3 years per request.`,
      params: [
        { name: "monitoring_location_id" },
        { name: "parameter_code", samples: ["00065"] },
        { name: "time" },
        { name: "limit", example: 50 },
      ],
      baseline: { monitoring_location_id: `USGS-${SITE}`, parameter_code: "00060", time: "2024-06-01T00:00:00Z/2024-06-02T00:00:00Z" },
    },
    {
      datatype: "monitoring-locations",
      endpoint: `${OGC}/monitoring-locations/items`,
      docs: OGC_DOCS,
      note: `${OGC_NOTE}. Replaces site-information. state_code is the FIPS code (19), not IA.`,
      params: [
        { name: "state_code" },
        { name: "hydrologic_unit_code" },
        { name: "site_type_code", samples: ["GW", "LK"] },
        { name: "limit", example: 20 },
      ],
      baseline: { state_code: "19", hydrologic_unit_code: HUC8, site_type_code: "ST" },
    },
    {
      datatype: "field-measurements",
      endpoint: `${OGC}/field-measurements/items`,
      docs: OGC_DOCS,
      note: `${OGC_NOTE}. Replaces groundwater (gwlevels); 72019 = depth to water below land surface.`,
      params: [
        { name: "state_code" },
        { name: "monitoring_location_id" },
        { name: "parameter_code" },
        { name: "time" },
        { name: "limit" },
        { name: "approval_status", enum: ["Approved", "Provisional"] },
      ],
      baseline: { state_code: "19", parameter_code: "72019", time: "2024-01-01/2024-12-31", limit: 5 },
      extra: [{ id: "surface-water", desc: "discharge/stage measurements at 05454500", params: { monitoring_location_id: `USGS-${SITE}`, time: "2024-01-01/2024-12-31" }, replace: true }],
    },
    {
      datatype: "samples",
      endpoint: "https://api.waterdata.usgs.gov/samples-data/results/{profile}",
      docs: ["https://api.waterdata.usgs.gov/samples-data/docs"],
      note: "Not in HydroLang: USGS Samples Data API, the replacement for water-quality. 05454500 has no samples after 2012, so the baseline uses the HUC.",
      params: [
        // Corrected: required. It is the URL path segment; without it the request has no endpoint.
        { name: "profile", required: true, enum: ["narrow", "basicphyschem", "fullphyschem", "basicbio", "fullbio", "resultdetectionquantitationlimit", "labsampleprep", "count"] },
        { name: "hydrologicUnit" },
        { name: "monitoringLocationIdentifier", example: `USGS-${SITE}` },
        { name: "activityStartDateLower", note: "YYYY-MM-DD" },
        { name: "activityStartDateUpper" },
        { name: "stateFips", example: "US:19" },
        { name: "characteristicGroup", example: "Nutrient" },
        // JSON exists only for the count profile (every data profile answers 400).
        { name: "mimeType", enum: ["text/csv", "application/json"], with: { "application/json": { profile: "count" } } },
      ],
      baseline: { profile: "narrow", hydrologicUnit: HUC8, activityStartDateLower: "2024-06-01", activityStartDateUpper: "2024-06-30", mimeType: "text/csv" },
      extra: [
        { id: "json-data-profile", desc: "JSON with a data profile is refused before the request (USGS: 400)", params: { mimeType: "application/json" }, expect: "reject" },
      ],
      timeoutMs: 120_000,
    },
  ],
};

// --- drought: HydroLang's copy of NWIS iv/dv/gwlevels plus the US Drought Monitor ------
const drought: SourceSpec = {
  source: "drought",
  find: [{ variable: "drought", region: "US", within: 3 }],
  hosts: [OGC_HOST],
  endpoints: [
    // HydroLang's rdb and WaterML formats have no counterpart on the OGC API and are left out.
    nwisValues("instant-values", { siteName: "site", withParameterCd: false }),
    nwisValues("daily-values", { siteName: "site", withParameterCd: false }),
    {
      datatype: "groundwater",
      status: "retired",
      endpoint: "https://waterservices.usgs.gov/nwis/gwlevels/",
      docs: ["https://waterdata.usgs.gov/blog/api-decom-fall-2025/"],
      note: "same retired gwlevels service as usgs:groundwater",
      params: [],
      baseline: { format: "json", site: "414638088384201", startDT: "2020-01-01", endDT: "2020-12-31" },
    },
    {
      datatype: "drought-monitor",
      endpoint: "https://usdmdataservices.unl.edu/api/{area}/{statistic}",
      docs: ["https://droughtmonitor.unl.edu/DmData/DataDownload/WebServiceInfo.aspx"],
      note:
        "HydroLang points at droughtmonitor.unl.edu/data/json/, an IIS directory listing of weekly national GeoJSON; the real " +
        "service is the USDM Data Services API. Output is CSV unless Accept: application/json. State aoi must be the FIPS code: " +
        "aoi=IA answers 200 [] (silently empty).",
      params: [
        { name: "area", note: "path: USStatistics | StateStatistics | CountyStatistics | HUCStatistics | ClimateHubStatistics | ... (each takes its own aoi form)" },
        // required: it is the last path segment; /api/StateStatistics/ alone is a 404.
        { name: "statistic", required: true, enum: ["GetDroughtSeverityStatisticsByArea", "GetDroughtSeverityStatisticsByAreaPercent", "GetDroughtSeverityStatisticsByPopulation", "GetDroughtSeverityStatisticsByPopulationPercent", "GetDSCI"] },
        { name: "aoi", required: true },
        { name: "startdate", required: true, note: "M/D/YYYY documented; ISO accepted" },
        { name: "enddate", required: true },
        { name: "statisticsType", required: true, enum: ["1", "2"], note: "1 traditional (cumulative), 2 categorical" },
        { name: "hucLevel", note: "HUCStatistics only: 2|4|6|8" },
      ],
      baseline: { area: "StateStatistics", statistic: "GetDroughtSeverityStatisticsByAreaPercent", aoi: "19", startdate: "2024-01-01", enddate: "2024-01-31", statisticsType: "1" },
      oneOf: [
        {
          name: "area",
          alternatives: [
            { area: "USStatistics", aoi: "conus" },
            { area: "StateStatistics", aoi: "19" },
            { area: "CountyStatistics", aoi: COUNTY },
            { area: "HUCStatistics", aoi: HUC8, hucLevel: "8" },
          ],
        },
      ],
    },
  ],
};

// --- Water Quality Portal ----------------------------------------------------------------
// Param names are case-insensitive ONLY in the first letter: statecode/Statecode work,
// stateCode (HydroLang's spelling) is silently ignored and returns unfiltered data.
// Dates are MM-DD-YYYY; ISO is a 400. There is no json mimeType (406).
const WQP = "https://www.waterqualitydata.us/data";
const WQP_DOCS = ["https://www.waterqualitydata.us/webservices_documentation/", "https://www.waterqualitydata.us/data/v3/api-docs"];
const SITE_TYPES = ["Aggregate groundwater use", "Aggregate surface-water-use", "Aggregate water-use establishment", "Atmosphere", "Estuary", "Facility", "Glacier", "Lake, Reservoir, Impoundment", "Land", "Not Assigned", "Ocean", "Spring", "Stream", "Subsurface", "Well", "Wetland"];
const SAMPLE_MEDIA = ["Air", "Biological", "Biological Tissue", "Habitat", "No media", "Other", "Sediment", "Soil", "Tissue", "Water"];

/** Filters every WQP /search endpoint shares. `full` lists the closed sets as enums (one
 *  case per value); elsewhere they are sampled to keep the case count sane. */
function wqpParams(opts: { full?: boolean; results?: boolean; simple?: boolean } = {}): ParamSpec[] {
  const pick = (all: string[], few: string[]) => (opts.full ? { enum: all } : { samples: few });
  return [
    { name: "huc", note: "2-8 digits, ';'-separated" },
    { name: "bBox", note: "W,S,E,N WGS84" },
    { name: "lat" },
    { name: "long" },
    { name: "within", note: "miles, with lat/long" },
    { name: "countycode", note: "US:SS:CCC" },
    { name: "statecode", example: "US:19", note: "HydroLang/catalog spell it stateCode, which WQP ignores" },
    { name: "countrycode", example: "US" },
    { name: "siteid", example: `USGS-${SITE}` },
    { name: "organization", example: "USGS-IA" },
    { name: "siteType", ...pick(SITE_TYPES, ["Stream", "Well", "Lake, Reservoir, Impoundment"]) },
    { name: "sampleMedia", ...pick(SAMPLE_MEDIA, ["Water", "Sediment"]) },
    { name: "characteristicType", example: "Nutrient" },
    { name: "characteristicName", example: "Nitrate" },
    { name: "pCode", example: "00631" },
    { name: "startDateLo", example: "01-01-2024", note: "MM-DD-YYYY" },
    { name: "startDateHi", example: "12-31-2024", note: "MM-DD-YYYY" },
    { name: "providers", enum: ["NWIS", "STORET"], note: "also STEWARDS, BIODATA (rarely populated)" },
    // Corrected: IA-AWQMN is not a WQP project id, and WQP answers an unknown project with a
    // bare 400 (checked 2026-09-25); AMBIENT is Iowa DNR's ambient stream network in this HUC.
    { name: "project", example: "AMBIENT", note: "HydroLang spells it projectId" },
    // Corrected (live 2026-09-25): geojson/kml/kmz are 406 on Result, Project, Activity and
    // ResultDetectionQuantitationLimit (only Station has them), and simplestation takes only
    // geojson|json|xml (csv, tsv, xlsx, kml are 406 there).
    {
      name: "mimeType",
      ...(opts.results
        ? { enum: ["csv", "tsv", "xlsx", "xml"] }
        : opts.simple
          ? { samples: ["geojson", "xml"] }
          : pick(["csv", "tsv", "xlsx", "xml", "geojson", "kml", "kmz"], ["csv", "tsv"])),
    },
    { name: "sorted", enum: ["yes", "no"] },
    { name: "zip", example: "no" },
  ];
}
const wqpLocation: OneOf = {
  name: "location",
  alternatives: [{ huc: HUC8 }, { countycode: "US:19:103" }, { bBox: BBOX }, { lat: "41.66", long: "-91.53", within: "5" }],
};
const JAN_2024 = { startDateLo: "01-01-2024", startDateHi: "01-31-2024" };

const wqp: SourceSpec = {
  source: "wqp",
  find: [
    { variable: "water quality", region: "US", within: 3 },
    { variable: "nitrate", region: "US" },
  ],
  // Added: at the default 2-in-flight/250 ms pace WQP's web application firewall starts
  // answering 429 ("Request blocked by the Water Quality Portal web application firewall")
  // after ~130 requests, and the block lasts minutes.
  hosts: [{ host: "www.waterqualitydata.us", concurrency: 1, minIntervalMs: 3000, basis: "observed WAF 429 blocks at 2 concurrent/250 ms (2026-09-25); no published limit" }],
  endpoints: [
    {
      datatype: "station",
      endpoint: `${WQP}/Station/search`,
      docs: WQP_DOCS,
      params: wqpParams({ full: true }),
      baseline: { huc: HUC8, siteType: "Stream", mimeType: "csv" },
      oneOf: [wqpLocation],
      extra: [{ id: "json-mimetype", desc: "mimeType=json (WQP has none: 406)", params: { mimeType: "json" }, expect: "reject" }],
    },
    {
      datatype: "results",
      endpoint: `${WQP}/Result/search`,
      docs: WQP_DOCS,
      note: "HydroLang POSTs a JSON body of scalars, which WQP 400s (it wants arrays); GET works",
      params: [...wqpParams({ full: true, results: true }), { name: "dataProfile", enum: ["resultPhysChem", "narrowResult", "biological"] }],
      baseline: { huc: HUC8, sampleMedia: "Water", ...JAN_2024, mimeType: "csv" },
      oneOf: [wqpLocation],
      extra: [
        { id: "iso-dates", desc: "ISO dates (vendor wants MM-DD-YYYY: 400)", params: { startDateLo: "2024-01-01", startDateHi: "2024-01-31" }, expect: "reject" },
        { id: "site-2012", desc: "05454500's last sampled year", params: { siteid: `USGS-${SITE}`, startDateLo: "01-01-2012", startDateHi: "12-31-2012", mimeType: "csv" }, replace: true },
      ],
    },
    {
      datatype: "project-data",
      endpoint: `${WQP}/Project/search`,
      docs: WQP_DOCS,
      note: "HydroLang POSTs (400); GET works",
      params: wqpParams(),
      baseline: { huc: HUC8, mimeType: "csv" },
      oneOf: [wqpLocation],
    },
    {
      datatype: "result-detection",
      endpoint: `${WQP}/ResultDetectionQuantitationLimit/search`,
      docs: WQP_DOCS,
      params: wqpParams(),
      baseline: { huc: HUC8, sampleMedia: "Water", ...JAN_2024, mimeType: "csv" },
      oneOf: [wqpLocation],
      // WQP joins detection limits server-side: the same HUC month took 50 s with siteType
      // and 2 s without (live 2026-10-02), so the default 100 s cap skipped 11 cases.
      timeoutMs: 180_000,
    },
    {
      datatype: "activity",
      endpoint: `${WQP}/Activity/search`,
      docs: WQP_DOCS,
      params: [...wqpParams(), { name: "activityId", example: "USGS-IA-nwisia.01.02400088" }, { name: "assemblage", samples: ["Fish/Nekton", "Benthic Macroinvertebrates"] }],
      baseline: { huc: HUC8, ...JAN_2024, mimeType: "csv" },
      oneOf: [wqpLocation],
    },
    {
      datatype: "biological",
      endpoint: `${WQP}/Result/search?dataProfile=biological`,
      docs: WQP_DOCS,
      note: "HydroLang's /data/BiologicalResult/search is a 404; biological results are Result/search with dataProfile=biological",
      params: [
        ...wqpParams(),
        { name: "dataProfile", enum: ["biological"] },
        { name: "assemblage", samples: ["Fish/Nekton", "Benthic Macroinvertebrates", "Periphyton", "Phytoplankton/Zooplankton"] },
        { name: "subjectTaxonomicName", example: "Micropterus dolomieu", note: "HydroLang spells it taxonomicName" },
      ],
      baseline: { huc: HUC8, dataProfile: "biological", assemblage: "Fish/Nekton", mimeType: "csv" },
    },
    {
      datatype: "simple-station",
      endpoint: `${WQP}/simplestation/search`,
      docs: WQP_DOCS,
      note: "HydroLang's /data/simplestation? (no /search) is a 404",
      params: wqpParams({ simple: true }),
      baseline: { huc: HUC8, mimeType: "geojson" },
      oneOf: [wqpLocation],
    },
  ],
};

// --- CUAHSI WaterOneFlow (SOAP 1.1, one .asmx per network) -----------------------------
// `sourceType` picks the network by HydroLang's label; each label is a path under
// hydroportal.cuahsi.org, which is what must show up in the request URL.
const NETWORKS: Record<string, string> = {
  "USGS Daily Values": "nwisdv",
  "USGS GroundWater": "nwisgw",
  "USGS Unit Values": "nwisuv",
  "Andrew Forest StreamFlow": "Andrewsforestlter",
  "Curated Brazilian Savana": "Brazil_UCB",
  "Aquatic Habitat Lab CALVIN": "CALVIN_HHS",
  "Crowd Hydrology": "MobileCrowdHydrology",
  "Corpus Christi Bay": "CCBEPDAP",
  "California DEC": "CDEC",
  "Cedar River WS Forest": "cedarriver",
  "Clarksburg CSU": "clarksburg_sp",
  "Commmunity Rain Network": "CocoRaHs",
  "Coopercreek Watershed": "Coopercreek",
  "Charles River Watershed": "Charles_River_WA",
  "Cornell Six Mile Isotopes": "CUISO",
  "Farmington River Watershed": "FRWA",
  "Florida Everglades LTER": "FCELTER",
  "FSU Hydrowell": "FSUHydro",
  "NOAA GHCN": "ghcn",
  "Boston Harbor": "MWRA",
  MOPEX: "MOPEX",
  "Swedish Monitoring": "SwedishMonitoringData",
  "Humedales Atacama": "Ramsar_atacama",
  "Global Rivers": "GlobalRiversObservatory",
  "NLDAS Hourly Forcings": "NLDAS_FORA",
  "NLDAS Hourly NOAH Data": "NLDAS_NOAH",
};
const WOF_DOCS = ["https://his.cuahsi.org/wofws.html", "https://hydroportal.cuahsi.org/nwisdv/cuahsi_1_1.asmx?WSDL"];
const sourceType = (opts: { all?: boolean } = {}): ParamSpec => ({
  name: "sourceType",
  sentAs: NETWORKS,
  ...(opts.all ? { enum: Object.keys(NETWORKS) } : {}),
  note: "HydroLang network label; HydroLang's Delaware River WS (DRWI) is left out, its endpoint is a 404",
});
const DV = "USGS Daily Values";
const JAN = { startDate: "2024-01-01", endDate: "2024-01-31" };
const wof = (datatype: string, params: ParamSpec[], baseline: EndpointSpec["baseline"], more: Partial<EndpointSpec> = {}): EndpointSpec => ({
  datatype,
  endpoint: "https://hydroportal.cuahsi.org/{network}/cuahsi_1_1.asmx",
  docs: WOF_DOCS,
  params: [sourceType(), ...params],
  baseline,
  ...more,
});
const valuesNetworks: OneOf = {
  name: "network",
  alternatives: [
    { sourceType: "USGS Unit Values", location: "NWISUV:05454500", variable: "NWISUV:00060", startDate: "2024-06-01", endDate: "2024-06-02" },
    { sourceType: "USGS GroundWater", location: "NWISGW:414315091252002", variable: "NWISGW:72019", startDate: "2020-01-01", endDate: "2024-12-31" },
  ],
};
const valuesBaseline = { sourceType: DV, location: "NWISDV:05454500", variable: "NWISDV:00060/DataType=MEAN", ...JAN };
const valuesParams: ParamSpec[] = [
  { name: "location", required: true, note: "NETWORK:sitecode" },
  { name: "variable", required: true, note: "NETWORK:varcode, e.g. NWISDV:00060/DataType=MEAN" },
  { name: "startDate", required: true },
  { name: "endDate", required: true },
];

const waterOneFlow: SourceSpec = {
  source: "waterOneFlow",
  find: [{ variable: "streamflow", region: "US", within: 8 }],
  endpoints: [
    wof("GetValues", valuesParams, valuesBaseline, { oneOf: [valuesNetworks] }),
    wof("GetValuesObject", valuesParams, valuesBaseline, { oneOf: [valuesNetworks] }),
    wof(
      "GetValuesForASiteObject",
      [{ name: "site", required: true }, { name: "startDate", required: true }, { name: "endDate", required: true }],
      { sourceType: DV, site: "NWISDV:05454500", ...JAN },
      {
        status: "unsupported",
        note:
          "hydroportal answers it 'No Data Available for Time Period' (or with no values) for every site and period tried: nwisdv, nwisuv, " +
          "nwisgw, ghcn, including NWISUV:05454500 on 2024-06-01/02, where GetValues returns 192 values (live 2026-09-28)",
      }
    ),
    wof("GetSiteInfo", [{ name: "site", required: true, note: "NETWORK:sitecode" }], { sourceType: DV, site: "NWISDV:05454500" }),
    wof("GetSiteInfoObject", [{ name: "site", required: true }], { sourceType: DV, site: "NWISDV:05454500" }),
    wof(
      "GetSiteInfoMultpleObject",
      [{ name: "site", required: true, note: "ArrayOfString: one <string> per site" }],
      { sourceType: DV, site: ["NWISDV:05454500", "NWISDV:05455100"] }
    ),
    wof(
      "GetSites",
      [{ name: "site", note: "ArrayOfString; an empty <site/> lists every site on the network" }],
      { sourceType: DV, site: ["NWISDV:05454500"] },
      { extra: [{ id: "all-sites", desc: "every site on a small network", params: { sourceType: "Coopercreek Watershed" }, replace: true }] }
    ),
    wof("GetSitesObject", [{ name: "site" }], { sourceType: DV, site: ["NWISDV:05454500"] }, {
      extra: [{ id: "all-sites", desc: "every site on a small network", params: { sourceType: "Coopercreek Watershed" }, replace: true }],
    }),
    wof(
      "GetSitesByBoxObject",
      [
        { name: "west", required: true },
        { name: "south", required: true },
        { name: "east", required: true },
        { name: "north", required: true },
        { name: "IncludeSeries", required: true, enum: ["true", "false"] },
      ],
      { sourceType: DV, west: -91.7, south: 41.6, east: -91.4, north: 41.8, IncludeSeries: "false" }
    ),
    wof("GetVariableInfo", [{ name: "variable", required: true }], { sourceType: DV, variable: "NWISDV:00060/DataType=MEAN" }),
    wof("GetVariableInfoObject", [{ name: "variable", required: true }], { sourceType: DV, variable: "NWISDV:00060/DataType=MEAN" }),
    // The liveness sweep: every HydroLang network lists its variables (29 KB on Coopercreek, 800 KB on nwisdv).
    { ...wof("GetVariables", [], { sourceType: "Coopercreek Watershed" }), params: [sourceType({ all: true })] },
    wof("GetVariablesObject", [], { sourceType: "Coopercreek Watershed" }),
  ],
};

// --- HIS Central (SOAP catalog of every registered WaterOneFlow service) ---------------
const HISC = "https://hiscentral.cuahsi.org/webservices/hiscentral.asmx";
const HISC_DOCS = [`${HISC}?WSDL`];
const box = { xmin: -91.7, xmax: -91.4, ymin: 41.6, ymax: 41.8 };
const boxParams: ParamSpec[] = ["xmin", "xmax", "ymin", "ymax"].map((name) => ({ name, required: true }));
const seriesParams: ParamSpec[] = [
  ...boxParams,
  { name: "conceptKey", vendorName: "conceptKeyword", example: "Discharge", note: "names from GetSearchableConcepts" },
  { name: "networkID", vendorName: "networkIDs", example: "1", note: "ServiceIDs from GetWaterOneFlowServiceInfo (1 = nwisdv)" },
  { name: "startDate", vendorName: "beginDate", required: true, note: "MM/DD/YYYY" },
  { name: "endDate", required: true },
];
const hisCentral: SourceSpec = {
  source: "hisCentral",
  endpoints: [
    { datatype: "GetWaterOneFlowServiceInfo", endpoint: HISC, docs: HISC_DOCS, params: [], baseline: {} },
    { datatype: "GetSearchableConcepts", endpoint: HISC, docs: HISC_DOCS, params: [], baseline: {} },
    {
      datatype: "GetControlledVocabulary",
      endpoint: HISC,
      docs: HISC_DOCS,
      params: [{ name: "cvField", required: true, samples: ["DataType", "ValueType", "GeneralCategory"] }],
      baseline: { cvField: "SampleMedium" },
    },
    {
      datatype: "GetCountOrData",
      endpoint: HISC,
      docs: HISC_DOCS,
      note: "HydroLang hard-codes getData=true and getFacetOnCV=true, so every call returns full data",
      params: [
        ...boxParams,
        { name: "getData", required: true, enum: ["true", "false"] },
        { name: "getFacetOnCV", required: true, enum: ["true", "false"] },
        { name: "sampleMedium", example: "Surface Water" },
        { name: "dataType", example: "Average" },
        { name: "valueType", example: "Field Observation" },
        { name: "generalCat", vendorName: "generalCategory", example: "Hydrology" },
        { name: "conceptKey", vendorName: "conceptKeyword", example: "Discharge" },
        { name: "networkID", vendorName: "networkIDs", example: "1" },
        // Unsent strings go empty, and an empty endDate reads as the earliest date: the
        // dates only work as a pair (see extra), so neither is an optional case alone.
        { name: "startDate", vendorName: "beginDate" },
        { name: "endDate" },
      ],
      baseline: { ...box, getData: "false", getFacetOnCV: "false" },
      extra: [
        { id: "date-range", desc: "startDate and endDate together", params: { startDate: "01/01/2000", endDate: "12/31/2024" } },
        { id: "start-only", desc: "startDate without endDate is refused before the request", params: { startDate: "01/01/2000" }, expect: "reject" },
      ],
    },
    { datatype: "GetSeriesCatalogForBox2", endpoint: HISC, docs: HISC_DOCS, params: seriesParams, baseline: { ...box, startDate: "01/01/2000", endDate: "12/31/2024" } },
    {
      datatype: "GetSeriesCatalogForBox3",
      endpoint: HISC,
      docs: HISC_DOCS,
      params: [...seriesParams, { name: "sampleMedium", example: "Surface Water" }, { name: "dataType", example: "Average" }, { name: "valueType", example: "Field Observation" }],
      baseline: { ...box, startDate: "01/01/2000", endDate: "12/31/2024" },
    },
  ],
};

// --- HydroShare (REST) -------------------------------------------------------------------
const HS = "https://www.hydroshare.org/hsapi";
const HS_DOCS = ["https://www.hydroshare.org/hsapi/", "https://www.hydroshare.org/hsapi/?format=openapi"];
const hydroShare: SourceSpec = {
  source: "hydroShare",
  find: [{ variable: "hydrologic model resources" }],
  endpoints: [
    {
      datatype: "resource_list",
      endpoint: `${HS}/resource/`,
      docs: HS_DOCS,
      note: "GET (HydroLang says POST). Spatial filters (coverage_type/north/...) answer 'Spatial query is currently disabled in hsapi. Please use discover'.",
      params: [
        { name: "subject", note: "comma-separated keywords" },
        { name: "full_text_search", example: "iowa river" },
        { name: "creator", example: "dtarb" },
        { name: "author", example: "dtarb" },
        { name: "from_date", example: "2024-01-01" },
        { name: "to_date", example: "2026-01-01" },
        { name: "published", example: "true" },
        { name: "type", enum: ["CompositeResource", "CollectionResource", "ToolResource"] },
        { name: "include_obsolete", example: "true" },
        { name: "page", example: 2 },
        { name: "count" },
      ],
      baseline: { subject: "streamflow", count: 5 },
    },
    { datatype: "types", endpoint: `${HS}/resource/types/`, docs: HS_DOCS, params: [], baseline: {} },
    { datatype: "content_types", endpoint: `${HS}/resource/content_types/`, docs: HS_DOCS, params: [], baseline: {} },
    {
      datatype: "search",
      status: "retired",
      endpoint: `${HS}/resource/search`,
      docs: HS_DOCS,
      note: "404 today, not in the hsapi OpenAPI; replaced by /hsapi/discovery-atlas/search (see discovery-search)",
      params: [],
      baseline: { text: "iowa river" },
    },
    {
      datatype: "discovery-search",
      endpoint: `${HS}/discovery-atlas/search`,
      docs: HS_DOCS,
      note: "Not in HydroLang: the search HydroShare's OpenAPI offers today",
      params: [
        { name: "term" },
        { name: "sortBy", enum: ["viewCount", "name", "dateCreated", "lastModified", "creatorName"] },
        { name: "order", enum: ["asc", "desc"] },
        { name: "keyword", example: "streamflow" },
        { name: "creatorName", example: "David Tarboton" },
        { name: "dataCoverageStart", example: 2000 },
        { name: "pageNumber", example: 2 },
        { name: "pageSize" },
      ],
      baseline: { term: "iowa river", pageSize: 3 },
    },
    {
      datatype: "resource_create",
      status: "not-retrieval",
      endpoint: `${HS}/resource/`,
      docs: HS_DOCS,
      note: "POST creates a resource in the caller's HydroShare account",
      params: [],
      baseline: { resource_type: "CompositeResource", metadata: "[]" },
    },
  ],
};

export const usgsWater: DomainSpec = {
  domain: "usgs-water",
  sources: [usgs, drought, wqp, waterOneFlow, hisCentral, hydroShare],
};
