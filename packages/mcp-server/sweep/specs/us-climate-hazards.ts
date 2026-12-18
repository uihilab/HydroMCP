import type { DomainSpec, EndpointSpec, ParamSpec } from "../lib/spec.ts";

// US climate + hazards: NOAA CDO, PRISM, NASA POWER, EPA HMS, FEMA OpenFEMA, and the
// Iowa (IFC / UIowa hydroinformatics lab) services. Written from the vendor docs and live
// curl probes on 2026-09-25; Iowa City (41.6611,-91.5302) is the default location.

// ---------------------------------------------------------------- NOAA CDO v2
const CDO_DOCS = ["https://www.ncei.noaa.gov/cdo-web/webservices/v2"];
const CDO = "https://www.ncei.noaa.gov/cdo-web/api/v2";
// Iowa City COOP/GHCND station (IOWA CITY, IA US): GHCND 1893-present, PRECIP_* to 2014.
const IC_GHCND = "GHCND:USC00134101";
const IC_COOP = "COOP:134101";
const SORTFIELD: ParamSpec = { name: "sortfield", enum: ["id", "name", "mindate", "maxdate", "datacoverage"] };
const SORTORDER: ParamSpec = { name: "sortorder", enum: ["asc", "desc"] };

/** One CDO /data dataset (HydroLang fixes datasetid in the endpoint URL). */
function cdoData(
  datatype: string,
  datasetid: string,
  base: { start: string; end: string; station: string },
  datatypeSamples: string[],
  maxRange: string,
  note: string
): EndpointSpec {
  return {
    datatype,
    endpoint: `${CDO}/data?datasetid=${datasetid}`,
    docs: CDO_DOCS,
    note,
    params: [
      { name: "stationid" },
      { name: "locationid" },
      { name: "startdate", required: true, note: "YYYY-MM-DD (or YYYY-MM-DDThh:mm:ss)" },
      { name: "enddate", required: true, note: `range limit: ${maxRange}` },
      { name: "datatypeid", samples: datatypeSamples },
      { name: "units", enum: ["standard", "metric"] },
      { name: "limit", example: 10, note: "default 25, max 1000" },
      { name: "offset", example: 2 },
      { name: "includemetadata", example: true, note: "vendor default true; HydroLang presets false" },
      SORTORDER,
    ],
    baseline: { stationid: base.station, startdate: base.start, enddate: base.end, limit: 25 },
    oneOf: [{ name: "where", alternatives: [{ stationid: base.station }, { locationid: "FIPS:19" }] }],
    extra: [
      { id: "reversed-dates", desc: "enddate before startdate (CDO answers 200 {} — must not pass as data)", params: { startdate: base.end, enddate: base.start }, expect: "reject" },
      { id: "bad-station", desc: "nonexistent station (CDO answers 200 {})", params: { stationid: "GHCND:USC00000000" }, expect: "reject" },
    ],
  };
}

// ---------------------------------------------------------------- NASA POWER
const POWER = "https://power.larc.nasa.gov/api/temporal";
const POWER_COMMUNITY: ParamSpec = { name: "community", required: true, enum: ["ag", "re", "sb"], note: "docs write AG/RE/SB; case-insensitive" };
const POWER_TIME_STD: ParamSpec = { name: "time-standard", enum: ["UTC", "LST"], note: "default LST" };
const POWER_IC = { latitude: 41.6611, longitude: -91.5302 };

// ---------------------------------------------------------------- EPA HMS
// HMS takes a nested JSON body: {dateTimeSpan:{startDate,endDate,dateTimeFormat},
// geometry:{point:{latitude,longitude}} | {stationID} | {comID} | {hucID}, …}.
// Spec correction (phase 2): the two nested objects were first specced as JSON-text params
// (`dateTimeSpan`, `geometry`) because the tool's params only carry scalars/arrays. The
// endpoint-definition engine nests dotted wire names into the JSON body, so the members
// are now flat scalar params whose vendorName is their dotted body path — a clearer
// interface than hand-written JSON text, and the same request body on the wire.
const HMS_SPAN = { startDate: "2023-06-01 00", endDate: "2023-06-05 00", dateTimeFormat: "yyyy-MM-dd HH" };
const HMS_POINT = { latitude: 41.6611, longitude: -91.5302 };
const HMS_STATION = { stationID: IC_GHCND };
const HMS_COMMON: ParamSpec[] = [
  { name: "startDate", vendorName: "dateTimeSpan.startDate", required: true, note: "in dateTimeFormat (default yyyy-MM-dd)" },
  { name: "endDate", vendorName: "dateTimeSpan.endDate", required: true },
  { name: "dateTimeFormat", vendorName: "dateTimeSpan.dateTimeFormat", note: ".NET date format of startDate/endDate, e.g. yyyy-MM-dd HH" },
  { name: "latitude", vendorName: "geometry.point.latitude" },
  { name: "longitude", vendorName: "geometry.point.longitude" },
  { name: "stationID", vendorName: "geometry.stationID", note: "NCEI GHCND/COOP station (source=ncei)" },
  { name: "comID", vendorName: "geometry.comID", note: "NHDPlusV2 catchment COMID" },
  { name: "hucID", vendorName: "geometry.hucID", note: "HUC8/HUC12 id" },
  { name: "dataValueFormat", samples: ["E3", "F2"], note: ".NET numeric format string; default E3" },
  { name: "temporalResolution", enum: ["default", "hourly", "3hourly", "daily", "monthly"], note: "availability depends on source (daymet: daily/monthly)" },
  { name: "timeLocalized", example: true },
  { name: "units", enum: ["metric", "imperial"] },
  { name: "outputFormat", enum: ["json"] },
];
const HMS_DOCS = ["https://qed.epa.gov/hms/api_doc/", "https://qed.epa.gov/hms/api_doc/swagger/"];

// ---------------------------------------------------------------- FEMA OpenFEMA
// OpenFEMA takes only OData-style $-params. A plain field=value param is silently
// ignored when it is the only param (the first 1000 unfiltered rows come back, starting
// with AK) and a 400 "Unexpected querystring parameter" next to any $-param (live-checked).
const FEMA_DOCS = ["https://www.fema.gov/about/openfema/api"];
function femaParams(selectEx: string, orderEx: string): ParamSpec[] {
  return [
    { name: "$filter", note: "OData filter: eq ne gt ge lt le and or not in, contains/startswith; dates quoted ISO" },
    { name: "$select", example: selectEx },
    { name: "$orderby", example: orderEx },
    { name: "$top", note: "default 1000, max 10000" },
    { name: "$skip", example: 2 },
    { name: "$count", example: true },
    { name: "$format", enum: ["json", "jsona", "jsonl", "csv", "parquet"], note: "geojson is documented but refused (400) for these non-spatial datasets" },
    { name: "$metadata", example: false },
  ];
}

// ---------------------------------------------------------------- IFIS
const IFIS = "https://ifis.iowafloodcenter.org/ifis/ws";
const IFIS_DOCS = ["https://ifis.iowafloodcenter.org/ifis/ws/"];
function ifisStream(datatype: string, script: string, desc: string): EndpointSpec {
  return {
    datatype,
    endpoint: `${IFIS}/${script}`,
    docs: IFIS_DOCS,
    note:
      `${desc}. HydroLang uses http://, which times out (2026-09-25); https works. ` +
      "Unknown site → HTTP 200 text 'ERROR: Site name can't be recognized!'.",
    params: [
      { name: "site", note: "IFIS site id (e.g. RLSTNCR01, Ralston Creek at Iowa City); omit to list all sites" },
      { name: "period", example: 24, note: "hours, 1-720 (HydroLang's '7d' is not a documented value)" },
      { name: "format", enum: ["xml", "tab"], note: "default tab" },
    ],
    baseline: { site: "RLSTNCR01", period: 24, format: "xml" },
    extra: [
      { id: "list-all", desc: "blank call lists every IFC sensor with its latest value", params: { format: "xml" }, replace: true },
      { id: "bad-site", desc: "nonexistent site (vendor answers 200 with an ERROR text line)", params: { site: "NOSUCH99" }, expect: "reject" },
    ],
  };
}

// ---------------------------------------------------------------- UIowa lab (FIDAS/MIDAS)
/** Community label → the lowercase_underscore path segment the file lives under. */
const slugs = (names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((n) => [n, n.toLowerCase().replace(/ /g, "_")]));
const FIDAS_ALL = ["Bettendorf", "Cedar Falls", "Cedar Rapids", "Davenport", "Iowa City", "Waterloo", "Waverly"];
const FIDAS_DOCS = ["https://hydroinformatics.tulane.edu/lab/fidas/data/functions"];
function fidas(datatype: string, file: string, communities: string[], base: string): EndpointSpec {
  return {
    datatype,
    endpoint: `https://hydroinformatics.tulane.edu/lab/fidas/data/{community}/${file}`,
    docs: FIDAS_DOCS,
    note:
      "Static file per community; body is JS (`name = {GeoJSON}`), not bare GeoJSON. " +
      `Files exist only for: ${communities.join(", ")} (others 404).`,
    params: [
      {
        name: "sourceType",
        required: true,
        enum: communities,
        sentAs: slugs(communities),
        note: "community name, mapped to a lowercase_underscore path segment",
      },
    ],
    baseline: { sourceType: base },
    extra: [{ id: "bad-community", desc: "community with no file", params: { sourceType: "Des Moines" }, expect: "reject" }],
    timeoutMs: 120_000,
  };
}
const MIDAS_COMMUNITIES = ["Cedar Rapids", "Cedar Falls", "Waterloo"];
const MIDAS_DOCS = ["https://hydroinformatics.tulane.edu/lab/midas/communities"];

// ---------------------------------------------------------------- PRISM
const PRISM_WS = "https://services.nacse.org/prism/data/get";
const PRISM_DOCS = ["https://prism.oregonstate.edu/documents/PRISM_downloads_web_service.pdf", "https://prism.oregonstate.edu/downloads/"];
const PRISM_VARIABLE: ParamSpec = {
  name: "variable",
  vendorName: "element",
  required: true,
  enum: ["ppt", "tmin", "tmax", "tmean", "tdmean", "vpdmin", "vpdmax"],
};
const PRISM_REGION: ParamSpec = {
  name: "region",
  enum: ["us"],
  note: "docs list us, ak, hi, pr but only us (CONUS) is implemented",
};
const PRISM_RES: ParamSpec = {
  name: "resolution",
  vendorName: "res",
  enum: ["4km", "800m"],
  note: "400m documented as not yet implemented; HydroLang's 25m/30s/15s are file-name codes, not path values",
};
const PRISM_NOTE =
  "No vendor point/bbox API: one whole-CONUS grid (.zip, COG by default) per request, ~1-3 MB at 4km. " +
  "HydroLang builds prism.oregonstate.edu/fetchData.php?file=… which now returns an HTML page. " +
  // Spec correction (phase 2b): the window is the calendar day in Pacific time, not a rolling
  // 24 h — the refusal reads "You have tried to download the file prism_ppt_us_25m_20240601.zip
  // more than twice in one day (Pacific local time)" (live 2026-09-25), any format counting.
  "A file (any format) downloaded twice in one day (Pacific local time) is blocked for the rest of that day.";

export const usClimateHazards: DomainSpec = {
  domain: "us-climate-hazards",
  sources: [
    // ============================================================ NOAA CDO
    {
      source: "noaa",
      requiresKey: true,
      find: [{ variable: "precipitation", region: "US" }, { variable: "daily temperature" }],
      hosts: [
        { host: "www.ncdc.noaa.gov", concurrency: 2, minIntervalMs: 250, basis: "CDO v2 docs: 5 requests/second and 10,000/day per token" },
        { host: "www.ncei.noaa.gov", concurrency: 2, minIntervalMs: 250, basis: "CDO v2 docs: 5 requests/second and 10,000/day per token" },
      ],
      endpoints: [
        {
          datatype: "datasets",
          endpoint: `${CDO}/datasets`,
          docs: CDO_DOCS,
          note: "Token goes in the `token` header. www.ncdc.noaa.gov still answers; ncei.noaa.gov is the documented host.",
          params: [
            { name: "datatypeid", example: "PRCP" },
            { name: "locationid", example: "FIPS:19" },
            { name: "stationid", example: IC_GHCND },
            { name: "startdate", example: "2024-01-01" },
            { name: "enddate", example: "2024-12-31" },
            SORTFIELD,
            SORTORDER,
            { name: "limit", example: 5, note: "default 25, max 1000" },
            { name: "offset", example: 2 },
          ],
          baseline: {},
        },
        {
          datatype: "availablestations",
          endpoint: `${CDO}/stations`,
          docs: CDO_DOCS,
          params: [
            { name: "locationid" },
            { name: "extent", note: "south,west,north,east (Google Maps LatLngBounds order)" },
            { name: "datasetid", samples: ["GHCND", "GSOM", "PRECIP_HLY"] },
            { name: "datacategoryid", example: "PRCP" },
            { name: "datatypeid", example: "PRCP" },
            { name: "startdate", example: "2024-06-01" },
            { name: "enddate", example: "2024-06-07" },
            SORTFIELD,
            SORTORDER,
            { name: "limit", note: "default 25, max 1000" },
            { name: "offset", example: 2 },
          ],
          baseline: { locationid: "FIPS:19", limit: 5 },
          oneOf: [{ name: "where", alternatives: [{ locationid: "FIPS:19" }, { extent: "41.5,-91.7,41.8,-91.4" }] }],
          extra: [{ id: "bad-location", desc: "nonexistent location id (CDO answers 200 {})", params: { locationid: "FIPS:99" }, expect: "reject" }],
        },
        cdoData("prec-15min", "PRECIP_15", { station: IC_COOP, start: "2010-06-01", end: "2010-06-10" }, ["QPCP", "QGAG"], "1 year",
          "PRECIP_15 ends 2014-01-01; stations are COOP: ids; 99999 = missing/flagged value."),
        cdoData("prec-hourly", "PRECIP_HLY", { station: IC_COOP, start: "2010-06-01", end: "2010-06-10" }, ["HPCP"], "1 year",
          "PRECIP_HLY ends 2014-01-01; stations are COOP: ids; 99999 = missing/flagged value."),
        {
          ...cdoData("daily-summaries", "GHCND", { station: IC_GHCND, start: "2024-06-01", end: "2024-06-03" }, ["PRCP", "TMAX", "TMIN", "SNOW"], "1 year",
            "GHCND daily; values in tenths (mm, °C) unless units is set."),
        },
        {
          ...cdoData("global-summary", "GSOM", { station: IC_GHCND, start: "2024-01-01", end: "2024-03-31" }, ["PRCP", "TAVG", "TMAX"], "10 years",
            "GSOM monthly."),
        },
        {
          datatype: "weather-radar-imagery",
          endpoint: "https://www.ncei.noaa.gov/nexradinv/",
          docs: ["https://www.ncei.noaa.gov/nexradinv/", "https://www.ncei.noaa.gov/products/radar/next-generation-weather-radar"],
          status: "retired",
          note:
            "No data API: nexradinv is an HTML inventory UI (ncdc 301→ncei); HydroLang's rest-api.jsp and query form return 400 " +
            "(checked 2026-09-25). Machine-readable NEXRAD: NOAA Open Data on AWS (noaa-nexrad-level2 bucket) or NCEI HAS orders.",
          params: [{ name: "id" }, { name: "datetime" }, { name: "product" }, { name: "year" }, { name: "month" }, { name: "day" }],
          baseline: { id: "KDMX", datetime: "2020-01-01T12:00:00Z", product: "N0R" },
        },
      ],
    },

    // ============================================================ PRISM (not catalogued)
    {
      source: "prism",
      find: [{ variable: "precipitation", region: "US" }, { variable: "PRISM temperature grid" }],
      hosts: [
        {
          host: "services.nacse.org",
          concurrency: 1,
          minIntervalMs: 2000,
          basis: "PRISM web-service PDF: a file downloaded twice in 24 h is blocked; sample script sleeps 2 s between requests",
        },
      ],
      endpoints: [
        {
          datatype: "grid-data",
          endpoint: `${PRISM_WS}/{region}/{resolution}/{variable}/{date}`,
          docs: PRISM_DOCS,
          note: PRISM_NOTE + " HydroLang's bbox subsetting is client-side.",
          params: [
            PRISM_VARIABLE,
            { ...PRISM_REGION, required: true },
            { ...PRISM_RES, required: true },
            { name: "date", required: true, samples: ["202405", "2023"], note: "YYYYMMDD daily (1981-), YYYYMM monthly (189501-), YYYY annual (1895-)" },
            // Spec correction (phase 2): `asc` dropped — the service answers "Invalid data format
            // requested (asc) -- please use one of the following: nc,bil" (live 2026-09-25).
            // PRISM counts downloads per underlying zip, whatever the format, and allows two a day:
            // each format case takes its own day so the baseline's 20240601 isn't fetched three times.
            { name: "format", enum: ["nc", "bil"], with: { nc: { date: "20240603" }, bil: { date: "20240604" } }, note: "default COG GeoTIFF" },
            { name: "bbox", example: [-92, 41, -91, 42], echo: false, note: "HydroLang clips the downloaded grid; not sent upstream" },
          ],
          baseline: { variable: "ppt", region: "us", resolution: "4km", date: "20240601" },
          extra: [
            { id: "daily-before-1981", desc: "daily grids start 1981-01-01", params: { date: "19800101" }, expect: "reject" },
            { id: "region-ak", desc: "Alaska is documented but not implemented", params: { region: "ak" }, expect: "reject" },
          ],
          timeoutMs: 120_000,
        },
        {
          datatype: "point-data",
          endpoint: `${PRISM_WS}/{region}/{resolution}/{variable}/{date}`,
          docs: PRISM_DOCS,
          note: PRISM_NOTE + " Point value is sampled from the grid by HydroLang.",
          params: [
            PRISM_VARIABLE,
            { name: "latitude", required: true, echo: false, note: "sampled client-side" },
            { name: "longitude", required: true, echo: false, note: "sampled client-side" },
            { name: "date", required: true, note: "YYYYMMDD | YYYYMM | YYYY" },
            PRISM_RES,
            { ...PRISM_REGION, example: "us" },
          ],
          baseline: { variable: "tmax", latitude: 41.6611, longitude: -91.5302, date: "20240602", resolution: "4km" },
          timeoutMs: 120_000,
        },
        {
          datatype: "timeseries-data",
          endpoint: `${PRISM_WS}/{region}/{resolution}/{variable}/{date}`,
          docs: PRISM_DOCS,
          note: PRISM_NOTE + " One grid download per time step — keep ranges to a few steps.",
          params: [
            PRISM_VARIABLE,
            { name: "latitude", required: true, echo: false, note: "sampled client-side" },
            { name: "longitude", required: true, echo: false, note: "sampled client-side" },
            { name: "startDate", required: true, note: "first <date> of the range" },
            { name: "endDate", required: true },
            PRISM_RES,
            { ...PRISM_REGION, example: "us" },
          ],
          baseline: { variable: "tmin", latitude: 41.6611, longitude: -91.5302, startDate: "20240603", endDate: "20240605", resolution: "4km" },
          timeoutMs: 180_000,
        },
        {
          datatype: "dataset-info",
          endpoint: "(local: HydroLang prism.js dataset config; no upstream request)",
          docs: ["https://prism.oregonstate.edu/documents/PRISM_datasets.pdf"],
          params: [{ name: "infoType", required: true, enum: ["variables", "spatial", "temporal", "dataTypes", "metadata"] }],
          baseline: { infoType: "variables" },
        },
        {
          datatype: "release-date",
          endpoint: `${PRISM_WS}/releaseDate/{region}/{resolution}/{variable}/{date}`,
          docs: PRISM_DOCS,
          note: "Not in HydroLang. Release date + grid count per grid (or per range with an end date); tab text, JSON with json=true.",
          params: [
            PRISM_VARIABLE,
            { ...PRISM_REGION, required: true },
            { ...PRISM_RES, required: true },
            { name: "date", required: true },
            { name: "endDate", example: "20240605", note: "second path segment: range of grids" },
            { name: "json", example: true, note: "true → JSON array instead of tab text" },
          ],
          baseline: { variable: "ppt", region: "us", resolution: "4km", date: "20240601" },
        },
      ],
    },

    // ============================================================ NASA POWER
    {
      source: "nasapower",
      find: [{ variable: "solar radiation", region: "global" }, { variable: "temperature" }],
      endpoints: [
        {
          datatype: "point-data",
          endpoint: `${POWER}/daily/point`,
          docs: ["https://power.larc.nasa.gov/docs/services/api/temporal/daily/"],
          note: "Max 20 parameters per point request. format is documented as required but defaults to JSON when omitted.",
          params: [
            { name: "parameters", required: true, samples: ["T2M", "PRECTOTCORR", "RH2M", "ALLSKY_SFC_SW_DWN", "WS2M"] },
            POWER_COMMUNITY,
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            { name: "start", required: true, note: "YYYYMMDD" },
            { name: "end", required: true, note: "YYYYMMDD" },
            { name: "format", enum: ["JSON", "CSV", "ASCII", "NETCDF", "ICASA"] },
            POWER_TIME_STD,
            { name: "units", enum: ["metric", "imperial"] },
            { name: "site-elevation", example: 212, note: "metres; point only" },
            // Spec correction (phase 2): the example made an `optional:wind-surface` case sending
            // wind-surface alone, which POWER 422s ("Please provide a correct wind surface
            // elevation with the wind surface alias", live 2026-09-25): the two go together,
            // and the `wind-elevation` extra case covers the pair.
            { name: "wind-surface", note: "surface alias; point only; only together with wind-elevation" },
            { name: "wind-elevation", note: "10-300 m; point only; 422 unless wind-surface is also given (see extra)" },
            { name: "header", example: true },
          ],
          baseline: { parameters: "T2M,PRECTOTCORR", community: "ag", ...POWER_IC, start: "20240601", end: "20240605", format: "JSON" },
          extra: [
            { id: "wind-elevation", desc: "wind-elevation with its required wind-surface", params: { parameters: "WS2M", "wind-elevation": 50, "wind-surface": "vegtype_1" } },
            { id: "reversed-dates", desc: "end before start (POWER 422)", params: { start: "20240605", end: "20240601" }, expect: "reject" },
            { id: "iso-date", desc: "ISO date instead of YYYYMMDD", params: { start: "2024-06-01" }, expect: "reject" },
          ],
        },
        {
          datatype: "regional-data",
          endpoint: `${POWER}/daily/regional`,
          docs: ["https://power.larc.nasa.gov/docs/services/api/temporal/daily/"],
          note: "One parameter per request; each of lat/lon must span 2-10 degrees (live 422 otherwise).",
          params: [
            { name: "parameters", required: true, samples: ["PRECTOTCORR", "RH2M"] },
            POWER_COMMUNITY,
            { name: "latitude_min", vendorName: "latitude-min", required: true },
            { name: "latitude_max", vendorName: "latitude-max", required: true },
            { name: "longitude_min", vendorName: "longitude-min", required: true },
            { name: "longitude_max", vendorName: "longitude-max", required: true },
            { name: "start", required: true },
            { name: "end", required: true },
            { name: "format", enum: ["JSON", "CSV", "ASCII", "NETCDF"] },
            POWER_TIME_STD,
            { name: "header", example: true },
          ],
          baseline: {
            parameters: "T2M", community: "ag",
            latitude_min: 40.5, latitude_max: 42.5, longitude_min: -93, longitude_max: -91,
            start: "20240601", end: "20240602", format: "JSON",
          },
          extra: [
            { id: "bbox-under-2deg", desc: "1-degree box (POWER 422: use point)", params: { latitude_min: 41, latitude_max: 42, longitude_min: -92, longitude_max: -91 }, expect: "reject" },
            { id: "two-parameters", desc: "regional allows one parameter (POWER 422)", params: { parameters: "T2M,PRECTOTCORR" }, expect: "reject" },
          ],
        },
        {
          datatype: "global-data",
          endpoint: `${POWER}/monthly/global`,
          docs: ["https://power.larc.nasa.gov/docs/services/api/temporal/monthly/"],
          status: "retired",
          note: "No global spatial endpoint exists (404, 2026-09-25); monthly API offers point and regional only (/api/temporal/monthly/point|regional).",
          params: [{ name: "parameters" }, { name: "community" }, { name: "start" }, { name: "end" }, { name: "format" }],
          baseline: { parameters: "T2M", community: "ag", start: "2020", end: "2020", format: "JSON" },
        },
        {
          datatype: "climatology",
          endpoint: `${POWER}/climatology/point`,
          docs: ["https://power.larc.nasa.gov/docs/services/api/temporal/climatology/"],
          note: "Default period is POWER's standard climatology; start/end years give a custom period.",
          params: [
            { name: "parameters", required: true, samples: ["PRECTOTCORR", "ALLSKY_SFC_SW_DWN"] },
            POWER_COMMUNITY,
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            { name: "format", enum: ["JSON", "CSV", "ASCII", "NETCDF"] },
            { name: "start", example: 2001, note: "year; with end, custom climatology period" },
            { name: "end", example: 2020, note: "year" },
            { name: "site-elevation", example: 212 },
            { name: "header", example: true },
          ],
          baseline: { parameters: "T2M", community: "ag", ...POWER_IC, format: "JSON" },
          extra: [{ id: "custom-period", desc: "custom 2001-2010 climatology", params: { start: 2001, end: 2010 } }],
        },
      ],
    },

    // ============================================================ EPA HMS
    {
      source: "epa",
      find: [{ variable: "evapotranspiration", region: "US" }, { variable: "precipitation", region: "US", within: 8 }],
      endpoints: [
        {
          datatype: "precipitation",
          endpoint: "https://qed.epa.gov/hms/rest/api/meteorology/precipitation",
          docs: [...HMS_DOCS, "https://qed.epa.gov/hms/meteorology/precipitation/"],
          note:
            "POST JSON, synchronous. /api/v3/… is the async twin (returns {job_id}; poll /hms/rest/api/v2/hms/data?job_id=). " +
            "Errors come back HTTP 200 with metadata.ERROR and empty data. 2026-09-25: daymet and ncei(station) return data; " +
            "nldas, gldas, trmm return the generic ERROR; prism times out (504).",
          params: [
            { name: "source", required: true, enum: ["nldas", "gldas", "ncei", "daymet", "prism", "trmm"], with: { ncei: { ...HMS_STATION, latitude: null, longitude: null } }, note: "ncei needs geometry.stationID" },
            ...HMS_COMMON,
          ],
          baseline: { source: "daymet", ...HMS_SPAN, ...HMS_POINT, temporalResolution: "daily" },
          oneOf: [
            {
              name: "where",
              alternatives: [
                { source: "daymet", ...HMS_POINT },
                { source: "ncei", ...HMS_STATION },
                { source: "daymet", comID: 5641174 },
              ],
            },
          ],
          timeoutMs: 120_000,
        },
        {
          datatype: "evapotranspiration",
          endpoint: "https://qed.epa.gov/hms/rest/api/hydrology/evapotranspiration",
          docs: [...HMS_DOCS, "https://qed.epa.gov/hms/hydrology/evapotranspiration/"],
          note:
            "POST JSON, synchronous (swagger). HydroLang posts to /api/v3/hydrology/evapotranspiration, which only returns {job_id}. " +
            "algorithm is required (HydroLang omits it); source is the weather-data source.",
          params: [
            { name: "source", required: true, enum: ["nldas", "gldas", "daymet", "ncei", "prism"] },
            { name: "algorithm", required: true, samples: ["priestlytaylor", "hargreaves", "penmandaily"], note: "hamon, priestlytaylor, hargreaves, penmandaily, nldas, gldas, …; must suit the source" },
            ...HMS_COMMON,
          ],
          baseline: { source: "daymet", algorithm: "hamon", ...HMS_SPAN, ...HMS_POINT, temporalResolution: "daily" },
          extra: [{ id: "algorithm-source-mismatch", desc: "algorithm=daymet with source=daymet (HMS: incompatible)", params: { algorithm: "daymet" }, expect: "reject" }],
          timeoutMs: 120_000,
        },
      ],
    },

    // ============================================================ FEMA OpenFEMA
    {
      source: "fema",
      find: [{ variable: "disaster declarations" }, { variable: "flood", region: "US", within: 8 }],
      endpoints: [
        {
          datatype: "disaster-declarations",
          endpoint: "https://www.fema.gov/api/open/v2/DisasterDeclarationsSummaries",
          docs: [...FEMA_DOCS, "https://www.fema.gov/openfema-data-page/disaster-declarations-summaries-v2"],
          params: femaParams("disasterNumber,state,incidentType,declarationDate", "declarationDate desc"),
          baseline: { $filter: "state eq 'IA' and incidentType eq 'Flood'", $top: 5 },
          extra: [
            { id: "plain-field-param", desc: "plain state=IA (HydroLang's documented param): OpenFEMA ignores it and returns 1000 unfiltered rows", params: { state: "IA" }, replace: true, expect: "reject" },
            { id: "bad-filter-field", desc: "$filter on an unknown field (400 OF_OQP_002)", params: { $filter: "nosuchfield eq 1" }, expect: "reject" },
          ],
        },
        {
          datatype: "pa-funded-projects",
          endpoint: "https://www.fema.gov/api/open/v2/PublicAssistanceFundedProjectsDetails",
          docs: [...FEMA_DOCS, "https://www.fema.gov/openfema-data-page/public-assistance-funded-projects-details-v2"],
          note: "State field is stateAbbreviation (HydroLang's `state` does not exist in this dataset).",
          params: femaParams("disasterNumber,county,damageCategoryCode,projectAmount", "projectAmount desc"),
          baseline: { $filter: "stateAbbreviation eq 'IA' and disasterNumber eq 4732", $top: 5 },
          extra: [
            { id: "plain-field-param", desc: "plain state=IA: OpenFEMA ignores it and returns 1000 unfiltered rows", params: { state: "IA" }, replace: true, expect: "reject" },
            { id: "state-field", desc: "$filter on `state` (not a field here, 400)", params: { $filter: "state eq 'IA'" }, expect: "reject" },
          ],
        },
      ],
    },

    // ============================================================ IFIS (discovery-only)
    {
      source: "ifis",
      // Spec correction (phase 2): was { variable: "soil moisture", region: "Iowa" }, but the
      // soil-moisture endpoint is retired (below), so IFIS must not be advertised for it.
      find: [{ variable: "Iowa stream sensor" }, { variable: "water level", region: "Iowa" }],
      endpoints: [
        ifisStream("stream-data", "sites.php", "Stream sensors reporting depth"),
        ifisStream("sensor-elevation", "elev_sites.php", "Stream sensors reporting water-surface elevation"),
        {
          datatype: "soil-moisture",
          endpoint: `${IFIS}/rgsm/sites.php`,
          docs: IFIS_DOCS,
          status: "retired",
          note:
            "The rain-gauge/soil-moisture service is commented out of the IFIS WS page and returns an empty body (2026-09-25). " +
            "HydroLang pointed this datatype at elev_sites.php, which has no soil-moisture data.",
          params: [{ name: "site" }, { name: "period" }, { name: "format" }],
          baseline: { site: "SM01", period: "7d" },
        },
      ],
    },

    // ============================================================ Clear Creek (discovery-only)
    {
      source: "clearcreek",
      find: [{ variable: "Clear Creek" }],
      endpoints: [
        {
          datatype: "req-data",
          endpoint: "https://bmi-data-service.herokuapp.com/links/",
          docs: ["https://ifis.iowafloodcenter.org/ifis/sc/modelplus/"],
          status: "retired",
          note: "Heroku app is gone: 404 'No such app' (2026-09-25). No announced replacement.",
          params: [{ name: "link" }, { name: "startDate" }, { name: "endDate" }],
          baseline: { startDate: "2020-01-01", endDate: "2020-01-31" },
        },
      ],
    },

    // ============================================================ FIDAS flood damage (discovery-only)
    {
      source: "flooddamage_dt",
      find: [{ variable: "flood damage", region: "Iowa" }],
      endpoints: [
        fidas("x100_year", "flood_extent_100yr.geojson", FIDAS_ALL, "Waverly"),
        fidas("x500_year", "flood_extent_500yr.geojson", FIDAS_ALL, "Waverly"),
        fidas("vehicles", "vehicle_Day_Night.geojson", FIDAS_ALL, "Bettendorf"),
        fidas("utilities", "utility.geojson", ["Cedar Falls"], "Cedar Falls"),
        fidas("buildings", "buildings.geojson", FIDAS_ALL, "Bettendorf"),
        fidas("bridges", "bridge_locations.geojson", ["Cedar Falls", "Cedar Rapids", "Davenport", "Waverly"], "Cedar Rapids"),
      ],
    },

    // ============================================================ MIDAS mitigation (discovery-only)
    {
      source: "mitigation_dt",
      find: [{ variable: "flood mitigation cost" }],
      endpoints: [
        {
          datatype: "community_flood_damage",
          endpoint: "https://hydroinformatics.tulane.edu/lab/midas/communities/{community}.json",
          docs: MIDAS_DOCS,
          note: "Static JSON per community (~8-11 kB). Docs index URL is 403.",
          params: [{ name: "sourceType", required: true, enum: MIDAS_COMMUNITIES, sentAs: slugs(MIDAS_COMMUNITIES), note: "mapped to a lowercase_underscore file name" }],
          baseline: { sourceType: "Cedar Falls" },
          extra: [{ id: "bad-community", desc: "community with no file", params: { sourceType: "Iowa City" }, expect: "reject" }],
        },
        {
          datatype: "community_flood_inundation",
          endpoint: "https://hydroinformatics.tulane.edu/lab/midas/communities/{community}.geojson",
          docs: MIDAS_DOCS,
          note: "Static GeoJSON per community: Cedar Falls 1.1 MB, Cedar Rapids 9 MB, Waterloo 15 MB.",
          params: [{ name: "sourceType", required: true, enum: MIDAS_COMMUNITIES, sentAs: slugs(MIDAS_COMMUNITIES), note: "mapped to a lowercase_underscore file name" }],
          baseline: { sourceType: "Cedar Falls" },
          timeoutMs: 180_000,
        },
        {
          datatype: "property_mitigation_cost",
          endpoint: "https://hydroinformatics.tulane.edu/lab/midas/jsons/mitigations.json",
          docs: MIDAS_DOCS,
          note: "Single static JSON of mitigation options and unit costs; no params.",
          params: [],
          baseline: {},
        },
      ],
    },
  ],
};
