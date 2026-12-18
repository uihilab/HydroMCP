import type { DomainSpec } from "../lib/spec.ts";

// National met services outside Europe/US. Several HydroLang files here point at
// endpoints that never existed ("Hypothetical path") or have moved; where the vendor
// offers the same capability at a documented URL the endpoint is remapped to it (the
// datatype key stays HydroLang's), where the old URL once worked and was decommissioned
// it is `retired`, and where there is no vendor equivalent at all it is `retired` with a
// "no such vendor endpoint" note (the catalog should hide it either way).
// Rolling-window vendors (CMA last 7 days, KMA village forecast ~1 day, Himawari ~36 h,
// SMN daily files) get baselines built relative to "now"; everything else is a fixed
// value live-verified 2026-09-25 (key-gated ones: shape verified against the vendor's
// auth error / demo credentials, data not verifiable without a key).
const HOUR = 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const ago = (h: number) => new Date(Date.now() - h * HOUR);
/** Himawari frame (full disk every 10 min, kept ~36 h): one ~1 h old, YYYYMMDDHHMMSS UTC. */
const himawariTime = (() => {
  const d = new Date(Math.floor(ago(1).getTime() / 600_000) * 600_000);
  return `${ymd(d)}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;
})();
/** CMA CIMISS timeRange (UTC, last 7 days only): a 3-hour window two days back. */
const cmaRange = (() => {
  const d = ymd(ago(48));
  return `[${d}000000,${d}030000]`;
})();
/** KMA village forecast: yesterday (KST) — the service keeps only ~1 day of base times. */
const kstYesterday = ymd(new Date(Date.now() + 9 * HOUR - 24 * HOUR));
/** SMN daily open-data files: the day before yesterday (ART, UTC-3). */
const smnDay = ymd(new Date(Date.now() - 3 * HOUR - 48 * HOUR));

const SILO_FORMATS = [
  "json", "csv", "standard", "fao56", "apsim", "p51", "rainman", "rainonly",
  "ascepm", "monthly", "allmort", "evap_span", "span", "cenw", "all2016", "alldata",
];
const SILO_USER = "hydromcp.sweep@example.com";

export const intlMet: DomainSpec = {
  domain: "intl-met",
  sources: [
    // ---------------------------------------------------------------- SILO (executable, no key)
    {
      source: "silo",
      find: [
        { variable: "precipitation", region: "Australia" },
        { variable: "temperature", region: "Queensland" },
        { variable: "evaporation", region: "Australia" },
      ],
      endpoints: [
        {
          datatype: "daily-climate",
          endpoint: "https://www.longpaddock.qld.gov.au/cgi-bin/silo/PatchedPointDataset.php",
          docs: ["https://www.longpaddock.qld.gov.au/silo/api-documentation/reference/", "https://www.longpaddock.qld.gov.au/silo/point-data/"],
          note:
            "Errors come back as HTTP 200 text/plain ('Sorry, your request is missing essential parameters…', 'Invalid station number…'). " +
            "json/csv/rainman need `comment` (variable codes); the other formats don't. Station search is format=near|name|id on the same URL.",
          params: [
            { name: "station", required: true, samples: ["066062", "086071", "009021"], note: "BoM station number (Sydney Obs Hill, Melbourne RO, Perth Airport)." },
            { name: "start", required: true, note: "YYYYMMDD" },
            { name: "finish", required: true, note: "YYYYMMDD" },
            { name: "format", required: true, enum: SILO_FORMATS },
            {
              name: "comment",
              samples: ["R", "RXNJE", "VDSCLFTAPWMHG"],
              note: "Required for json/csv/rainman: one letter per variable (R rain, X/N tmax/tmin, J radiation, E pan evap, …), max 20 chars.",
            },
            { name: "username", required: true, note: "Caller's email address per docs (HydroLang presets 'guest', which SILO currently still accepts)." },
            { name: "password", example: "apirequest", note: "Not used by PatchedPointDataset (DataDrill only); harmless." },
          ],
          baseline: { station: "040913", start: "20230101", finish: "20230103", format: "json", comment: "RXN", username: SILO_USER },
          extra: [
            {
              id: "no-comment-alldata",
              desc: "a format that needs no `comment` (alldata)",
              params: { station: "040913", start: "20230101", finish: "20230103", format: "alldata", username: SILO_USER },
              replace: true,
            },
            {
              id: "json-no-comment",
              desc: "json without `comment` (vendor answers 200 'missing essential parameters')",
              params: { station: "040913", start: "20230101", finish: "20230103", format: "json", username: SILO_USER },
              replace: true,
              expect: "reject",
            },
            {
              id: "bad-station",
              desc: "nonexistent station (vendor: 200 'Invalid station number')",
              params: { station: "999999", start: "20230101", finish: "20230103", format: "alldata", username: SILO_USER },
              replace: true,
              expect: "reject",
            },
            {
              id: "reversed-dates",
              desc: "start after finish (vendor: 200 'start date cannot be after the end date')",
              params: { station: "040913", start: "20230103", finish: "20230101", format: "alldata", username: SILO_USER },
              replace: true,
              expect: "reject",
            },
          ],
        },
        {
          datatype: "data-drill",
          endpoint: "https://www.longpaddock.qld.gov.au/cgi-bin/silo/DataDrillDataset.php",
          docs: ["https://www.longpaddock.qld.gov.au/silo/api-documentation/reference/", "https://www.longpaddock.qld.gov.au/silo/gridded-data/"],
          note: "Not in HydroLang: SILO's gridded (0.05°) point extraction, the dataset's other half. Same formats/comment rules as PatchedPointDataset.",
          params: [
            { name: "lat", required: true, note: "Decimal degrees on the 0.05° grid." },
            { name: "lon", required: true, note: "Decimal degrees on the 0.05° grid." },
            { name: "start", required: true },
            { name: "finish", required: true },
            // Spec fix (phase 2): the format list is a closed set (the same 16 as daily-climate, per the API
            // reference), so it is an enum, not open-set samples.
            { name: "format", required: true, enum: SILO_FORMATS, note: "Same 16 formats as daily-climate." },
            { name: "comment", samples: ["RXN"] },
            { name: "username", required: true, note: "Email address." },
            { name: "password", required: true, note: "Any alphanumeric string; docs use 'apirequest'." },
          ],
          baseline: { lat: "-27.50", lon: "153.00", start: "20230101", finish: "20230103", format: "csv", comment: "R", username: SILO_USER, password: "apirequest" },
        },
      ],
    },

    // ---------------------------------------------------------------- CMA (key-gated)
    {
      source: "cma",
      requiresKey: true,
      find: [
        { variable: "temperature", region: "China" },
        { variable: "precipitation", region: "China" },
      ],
      hosts: [
        {
          host: "api.data.cma.cn",
          concurrency: 1,
          minIntervalMs: 2000,
          basis: "data.cma.cn/site/apidoc.html: API calls/day 10 (registered), 20 (personal real-name), 50 (institution/education) — keep the run tiny and serial",
        },
      ],
      endpoints: [
        {
          datatype: "station-surface",
          endpoint: "http://api.data.cma.cn:8090/api",
          docs: ["https://data.cma.cn/site/apidoc.html", "https://github.com/perillaroc/nuwe-cmadaas-python"],
          note:
            "HydroLang's data.cma.cn/data/getStationData 404s. The live interface is CIMISS/MUSIC over HTTP: credentials are TWO query params " +
            "(userId, pwd — from a data.cma.cn subscription order), not a header. Answers JSON {returnCode, DS:[…]}; returnCode≠0 is an error " +
            "(-1002 'Invalid User' seen live). Hourly surface data only for the last 7 days; 1–30 stations per call.",
          params: [
            { name: "interfaceId", required: true, samples: ["getSurfEleByTimeRangeAndStaID"], note: "Operation name." },
            { name: "dataCode", required: true, samples: ["SURF_CHN_MUL_HOR"], note: "Dataset code (hourly surface obs)." },
            { name: "dataFormat", enum: ["json"], example: "json" },
            { name: "stationId", vendorName: "staIDs", required: true, samples: ["58362", "59287", "54511,58362"], note: "WMO station ids, comma-separated (Shanghai, Guangzhou)." },
            { name: "element", vendorName: "elements", required: true, samples: ["Station_Id_C,Year,Mon,Day,Hour,PRE_1h", "Station_Id_C,Year,Mon,Day,Hour,RHU"], note: "Comma-separated field codes." },
            { name: "timeRange", required: true, note: "[YYYYMMDDHHMISS,YYYYMMDDHHMISS] UTC, last 7 days." },
          ],
          baseline: {
            interfaceId: "getSurfEleByTimeRangeAndStaID",
            dataCode: "SURF_CHN_MUL_HOR",
            dataFormat: "json",
            stationId: "54511",
            element: "Station_Id_C,Year,Mon,Day,Hour,TEM",
            timeRange: cmaRange,
          },
          extra: [
            { id: "bad-station", desc: "nonexistent station id", params: { stationId: "00000" }, expect: "reject" },
            { id: "old-range", desc: "a window outside the 7-day limit", params: { timeRange: "[20200101000000,20200101030000]" }, expect: "reject" },
          ],
        },
        {
          datatype: "grid-nwp",
          endpoint: "http://data.cma.cn/data/getGridData",
          docs: ["https://data.cma.cn/site/apidoc.html"],
          status: "retired",
          note:
            "No such vendor endpoint (HydroLang placeholder; 404 live 2026-09-25). CMA serves NWP only as file lists through the same " +
            "CIMISS API with NAFP_* data codes, documented in MeteoDataAPI.rar (not accessed).",
          params: [{ name: "model" }, { name: "element" }],
          baseline: { model: "GRAPES", element: "TEM" },
        },
        {
          datatype: "s2s-products",
          endpoint: "http://s2s.cma.cn/api/getProducts",
          docs: ["http://s2s.cma.cn/"],
          status: "retired",
          note: "No such vendor endpoint (HydroLang placeholder; 404 live 2026-09-25). CMA S2S reforecasts are distributed via the WMO S2S archive (ECMWF/CMA portals), not a REST API.",
          params: [{ name: "product" }, { name: "date" }],
          baseline: { product: "precip", date: "20231027" },
        },
        {
          datatype: "satellite-fy",
          endpoint: "http://satellite.cma.gov.cn/portalsite/Data/GetData",
          docs: ["https://satellite.nsmc.org.cn/"],
          status: "retired",
          note: "Host no longer resolves (2026-09-25). FengYun data is ordered through the NSMC portal (satellite.nsmc.org.cn, registration + FTP delivery); no public REST endpoint.",
          params: [{ name: "satellite" }, { name: "instrument" }, { name: "product" }],
          baseline: { satellite: "FY-4A", instrument: "AGRI", product: "L1" },
        },
      ],
    },

    // ---------------------------------------------------------------- IMD (key-gated)
    {
      source: "imd",
      requiresKey: true,
      find: [
        { variable: "weather forecast", region: "India" },
        { variable: "precipitation", region: "India" },
        { variable: "cyclone", region: "India" },
      ],
      endpoints: [
        {
          datatype: "forecast-city",
          endpoint: "https://api.imd.gov.in/api/v1/cityforecast",
          docs: ["https://api.imd.gov.in/public/api_reference.html", "https://api.imd.gov.in/public/"],
          note:
            "IMD's own API Management Platform replaces the data.gov.in route HydroLang assumed (HydroLang's example resource id is a CPCB AQI " +
            "dataset; api.data.gov.in resource calls hung/proxy-errored live). Auth is TWO headers: X-API-Key plus Authorization: Bearer <JWT> " +
            "(live: 'Authorization header missing or invalid' → 'Invalid or expired JWT token'). Without id: all cities.",
          params: [{ name: "id", samples: ["43003", "42809"], note: "IMD city/station id (Mumbai Colaba, Kolkata Alipore); list via /cityforecast_mapping." }],
          baseline: { id: "42182" },
          extra: [{ id: "bad-id", desc: "nonexistent city id", params: { id: "00000" }, expect: "reject" }],
        },
        {
          datatype: "rainfall-district",
          endpoint: "https://api.imd.gov.in/api/v1/districtrainfall",
          docs: ["https://api.imd.gov.in/public/api_reference.html"],
          note: "Daily/weekly/monthly/cumulative district rainfall with normals and departures. Same two-header auth.",
          params: [{ name: "id", samples: ["573"], note: "IMD district id." }],
          baseline: { id: "164" },
        },
        {
          datatype: "cyclone-data",
          endpoint: "https://api.imd.gov.in/api/v1/cyclone_track",
          docs: ["https://api.imd.gov.in/public/api_reference.html"],
          note: "Observed + forecast track of the active system(s); empty when no cyclone is active. Siblings: cyclone_wind, cyclone_cou.",
          params: [],
          baseline: {},
        },
        {
          datatype: "forecast-tourism",
          endpoint: "https://api.data.gov.in/resource/{resource_id}",
          docs: ["https://city.imd.gov.in/citywx/touristwx.php", "https://api.imd.gov.in/public/api_reference.html"],
          status: "retired",
          note: "No such vendor endpoint: HydroLang's resource id is a placeholder, data.gov.in has no IMD tourism dataset, and IMD publishes tourist forecasts only as an HTML page.",
          params: [{ name: "resource_id", required: true }, { name: "filters[station]" }],
          baseline: { resource_id: "tourism-resource-id", "filters[station]": "Shimla" },
        },
      ],
    },

    // ---------------------------------------------------------------- KMA (key-gated)
    {
      source: "kma",
      requiresKey: true,
      find: [
        { variable: "temperature", region: "South Korea" },
        { variable: "weather forecast", region: "Korea" },
        { variable: "typhoon", region: "Korea" },
      ],
      endpoints: [
        {
          datatype: "obs-asos",
          endpoint: "https://apis.data.go.kr/1360000/AsosHourlyInfoService/getWthrDataList",
          docs: ["https://www.data.go.kr/data/15057210/openapi.do"],
          note:
            "Key is the `serviceKey` QUERY param (a header is ignored: live 'SERVICE_KEY_IS_NULL'). Dev accounts: 10,000 calls/day, auto-approved. " +
            "Data from 1904 through D-1.",
          params: [
            { name: "pageNo", example: "1" },
            { name: "numOfRows", example: "24" },
            { name: "dataType", enum: ["XML", "JSON"] },
            { name: "dataCd", required: true, enum: ["ASOS"] },
            { name: "dateCd", required: true, enum: ["HR"] },
            { name: "startDt", required: true, note: "YYYYMMDD" },
            { name: "startHh", required: true, note: "HH" },
            { name: "endDt", required: true, note: "YYYYMMDD, at most yesterday" },
            { name: "endHh", required: true, note: "HH" },
            { name: "stnIds", required: true, samples: ["159", "143", "184"], note: "ASOS station (Busan, Daegu, Jeju); 108 = Seoul." },
          ],
          baseline: { dataType: "JSON", dataCd: "ASOS", dateCd: "HR", startDt: "20240601", startHh: "01", endDt: "20240601", endHh: "03", stnIds: "108" },
          extra: [
            { id: "future-end", desc: "endDt after yesterday", params: { endDt: "20991231" }, expect: "reject" },
            { id: "bad-station", desc: "nonexistent station", params: { stnIds: "999" }, expect: "reject" },
          ],
        },
        {
          datatype: "forecast-village",
          endpoint: "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst",
          docs: ["https://www.data.go.kr/data/15084084/openapi.do"],
          note: "Short-term (village) forecast on KMA's 5 km Lambert grid. Base times 02,05,…,23 KST; only about the last day of base times is served.",
          params: [
            { name: "pageNo", example: "1" },
            { name: "numOfRows", example: "100" },
            { name: "dataType", enum: ["XML", "JSON"] },
            { name: "base_date", required: true, note: "YYYYMMDD (KST)" },
            { name: "base_time", required: true, enum: ["0200", "0500", "0800", "1100", "1400", "1700", "2000", "2300"] },
            { name: "nx", required: true, samples: [60, 98], note: "Grid X (60 = central Seoul, 98 = Busan)." },
            { name: "ny", required: true, samples: [127, 76] },
          ],
          baseline: { dataType: "JSON", base_date: kstYesterday, base_time: "2300", nx: 55, ny: 127 },
          extra: [{ id: "stale-base", desc: "a base date long gone from the service", params: { base_date: "20231026" }, expect: "reject" }],
        },
        {
          datatype: "typhoon-track",
          endpoint: "https://apis.data.go.kr/1360000/TyphoonInfoService/getTyphoonInfo",
          docs: ["https://www.data.go.kr/data/15043565/openapi.do"],
          note:
            "HydroLang's data.kma.go.kr/typTrack.do is a portal HTML page, not an API (and `typId` is not a parameter anywhere). The API is " +
            "TyphoonInfoService by bulletin time (siblings getTyphoonInfoList, getTyphoonForecastInfo). Baseline: TY Jongdari bulletins, Aug 2024 (unverified, no key).",
          params: [
            { name: "pageNo", example: "1" },
            { name: "numOfRows", example: "10" },
            { name: "dataType", enum: ["XML", "JSON"] },
            { name: "fromTmFc", required: true, note: "YYYYMMDD bulletin date" },
            { name: "toTmFc", required: true, note: "YYYYMMDD" },
          ],
          baseline: { dataType: "JSON", fromTmFc: "20240820", toTmFc: "20240822" },
        },
        {
          datatype: "atmospheric-dust",
          endpoint: "https://apihub.kma.go.kr/api/typ01/url/kma_pm10.php",
          docs: ["https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=243&apiMov=PM10"],
          note:
            "HydroLang's AtmosphericEnvironmentService/getDustData does not exist (live: NO_OPENAPI_SERVICE_ERROR). KMA PM10 is on the KMA API Hub, " +
            "a SEPARATE key system: query param `authKey` (not data.go.kr's serviceKey). Plain-text table response.",
          params: [
            { name: "tm1", required: true, note: "Start, YYYYMMDDHHMI (KST)" },
            { name: "tm2", required: true, note: "End, YYYYMMDDHHMI (KST)" },
          ],
          baseline: { tm1: "202408010000", tm2: "202408010100" },
        },
      ],
    },

    // ---------------------------------------------------------------- TMD (key-gated)
    {
      source: "tmd",
      requiresKey: true,
      find: [
        { variable: "weather forecast", region: "Thailand" },
        { variable: "temperature", region: "Thailand" },
        { variable: "earthquake", region: "Thailand" },
      ],
      endpoints: [
        {
          datatype: "forecast-daily",
          endpoint: "https://data.tmd.go.th/api/WeatherForecastDaily/v2/",
          docs: ["https://data.tmd.go.th/api/index1.php", "https://data.tmd.go.th/api/doc/reference/WeatherForecastDaily_ver2.pdf"],
          note:
            "Credentials are TWO query params, uid + ukey (docs' demo pair uid=demo&ukey=demokey works on the other TMD APIs). " +
            "Vendor-side broken 2026-09-25: the documented v2 URL 302s to an error page, HydroLang's v1 hangs (>60 s).",
          params: [{ name: "format", enum: ["xml", "json"], note: "Default xml." }],
          baseline: { format: "json" },
        },
        {
          datatype: "forecast-7day",
          endpoint: "https://data.tmd.go.th/api/WeatherForecast7Days/v2/",
          docs: ["https://data.tmd.go.th/api/doc/reference/WeatherForecast7Days_ver2.pdf"],
          note: "v2 (HydroLang's V1 hangs). Province filter documented but ignored live with the demo credentials (all 77 provinces returned).",
          params: [
            { name: "format", enum: ["xml", "json"] },
            { name: "Province", example: "Bangkok", note: "Province name (Thai or English)." },
          ],
          baseline: { format: "json" },
        },
        {
          datatype: "weather-today",
          endpoint: "https://data.tmd.go.th/api/WeatherToday/v2/",
          docs: ["https://data.tmd.go.th/api/doc/reference/WeatherToday_ver2.pdf"],
          note: "07:00 observations + 24 h statistics per station. v2 (HydroLang's V1 hangs).",
          params: [{ name: "format", enum: ["xml", "json"] }],
          baseline: { format: "json" },
        },
        {
          datatype: "seismology-daily",
          endpoint: "https://data.tmd.go.th/api/DailySeismicEvent/v1/",
          docs: ["https://data.tmd.go.th/api/index1.php"],
          note: "Bad credentials come back as HTTP 200 text/html 'Authentication Fail'.",
          params: [{ name: "format", enum: ["xml", "json"] }],
          baseline: { format: "json" },
        },
        {
          datatype: "radar-support",
          endpoint: "https://data.tmd.go.th/api/WeatherRadar/v1/",
          docs: ["https://data.tmd.go.th/api/index1.php"],
          status: "retired",
          note: "No such vendor endpoint (HydroLang 'Hypothetical'; live 404 'No HTTP resource was found'). TMD's API list has no radar service.",
          params: [{ name: "format" }],
          baseline: { format: "json" },
        },
      ],
    },

    // ---------------------------------------------------------------- BMKG (discovery-only)
    {
      source: "bmkg",
      find: [
        { variable: "weather forecast", region: "Indonesia" },
        { variable: "earthquake", region: "Indonesia" },
      ],
      hosts: [
        { host: "api.bmkg.go.id", concurrency: 1, minIntervalMs: 1000, basis: "data.bmkg.go.id/prakiraan-cuaca: '60 permintaan per menit per IP'" },
        { host: "data.bmkg.go.id", concurrency: 1, minIntervalMs: 1000, basis: "data.bmkg.go.id/gempabumi: '60 permintaan per menit per IP'" },
      ],
      endpoints: [
        {
          datatype: "forecast-province",
          endpoint: "https://data.bmkg.go.id/DataMKG/MEWS/DigitalForecast/DigitalForecast-{province}.xml",
          docs: ["https://data.bmkg.go.id/prakiraan-cuaca/"],
          status: "retired",
          note: "Province XML files discontinued (301 to the data.bmkg.go.id home page, 2026-09-25); replaced by the adm4 JSON API (forecast-adm4).",
          params: [{ name: "province", required: true }],
          baseline: { province: "DKIJakarta" },
        },
        {
          datatype: "forecast-adm4",
          endpoint: "https://api.bmkg.go.id/publik/prakiraan-cuaca",
          docs: ["https://data.bmkg.go.id/prakiraan-cuaca/"],
          note: "Not in HydroLang: the replacement for the province XML. 3-day, 3-hourly forecast for one village (Kepmendagri level-IV code). Attribution to BMKG required.",
          params: [{ name: "adm4", required: true, samples: ["32.73.01.1001", "35.78.01.1001", "51.71.01.1001"], note: "Level-IV admin code (Bandung, Surabaya, Denpasar)." }],
          baseline: { adm4: "31.71.03.1001" },
          extra: [{ id: "bad-adm4", desc: "nonexistent area code (vendor 404 'Data not found')", params: { adm4: "99.99.99.9999" }, expect: "reject" }],
        },
        {
          datatype: "earthquake-recent",
          endpoint: "https://data.bmkg.go.id/DataMKG/TEWS/gempaterkini.xml",
          docs: ["https://data.bmkg.go.id/gempabumi/"],
          note: "Latest 15 M5.0+ events (JSON twin: gempaterkini.json). Latest single event: autogempa.xml.",
          params: [],
          baseline: {},
        },
        {
          datatype: "tsunami-potential",
          endpoint: "https://data.bmkg.go.id/DataMKG/TEWS/gempadirasakan.xml",
          docs: ["https://data.bmkg.go.id/gempabumi/"],
          note: "Mislabelled by HydroLang: this file is the latest 15 FELT earthquakes. Tsunami potential is the `Potensi` field of autogempa/gempaterkini.",
          params: [],
          baseline: {},
        },
        {
          datatype: "airquality-pm25",
          endpoint: "https://data.bmkg.go.id/DataMKG/MEWS/KelolaProduk/radcu/airquality/pm25.xml",
          docs: ["https://data.bmkg.go.id/"],
          status: "retired",
          note: "No such vendor endpoint (HydroLang 'Hypothetical path'; 404 live). BMKG's open-data portal publishes no air-quality file.",
          params: [],
          baseline: {},
        },
      ],
    },

    // ---------------------------------------------------------------- JMA (discovery-only)
    {
      source: "jma",
      find: [
        { variable: "weather warnings", region: "Japan" },
        { variable: "satellite imagery", region: "Japan" },
        { variable: "weather forecast", region: "Japan" },
      ],
      endpoints: [
        {
          datatype: "feed-regular",
          endpoint: "https://www.data.jma.go.jp/developer/xml/feed/regular.xml",
          docs: ["https://xml.kishou.go.jp/xmlpull.html"],
          note: "Atom feed of scheduled bulletins, updated every minute (≥10 min history; regular_l.xml keeps days). http:// 301s to https. Downloads >10 GB/day get the IP blocked.",
          params: [],
          baseline: {},
        },
        {
          datatype: "feed-extra",
          endpoint: "https://www.data.jma.go.jp/developer/xml/feed/extra.xml",
          docs: ["https://xml.kishou.go.jp/xmlpull.html"],
          note: "Warnings/advisories issued as needed.",
          params: [],
          baseline: {},
        },
        {
          datatype: "tsunami-info",
          endpoint: "https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml",
          docs: ["https://xml.kishou.go.jp/xmlpull.html"],
          note: "Earthquake/volcano/tsunami feed (tsunami bulletins are entries in it).",
          params: [],
          baseline: {},
        },
        {
          datatype: "himawari-image",
          endpoint: "https://www.jma.go.jp/bosai/himawari/data/satimg/{basetime}/{target}/{validtime}/{band}/{product}/{z}/{x}/{y}.jpg",
          docs: ["https://www.jma.go.jp/bosai/himawari/data/satimg/targetTimes_fd.json", "https://www.jma.go.jp/bosai/map.html#contents=himawari"],
          note:
            "HydroLang's path ({target}/{validtime}/{band}/…) 404s: the live path leads with {basetime} and has a {product} segment after band. " +
            "Frames kept ~36 h (list: targetTimes_fd.json / targetTimes_jp.json); fd every 10 min. Tiles are small JPEGs.",
          params: [
            { name: "basetime", required: true, note: "YYYYMMDDHHMMSS UTC; equals validtime for observations." },
            { name: "target", required: true, note: "fd (full disk) | jp (Japan area; its own zoom/tile range, see extra)." },
            { name: "validtime", required: true },
            { name: "band", note: "B13 IR, B03 visible, B08 water vapour, REP true colour, SND sandwich." },
            { name: "product", note: "Tied to band: B13/B08 → TBB, B03 → ALBD, REP/SND → ETC." },
            { name: "z", required: true },
            { name: "x", required: true },
            { name: "y", required: true },
          ],
          baseline: { basetime: himawariTime, target: "fd", validtime: himawariTime, band: "B13", product: "TBB", z: "3", x: "7", y: "3" },
          oneOf: [
            {
              name: "channel",
              alternatives: [
                { band: "B13", product: "TBB" },
                { band: "B03", product: "ALBD" },
                { band: "B08", product: "TBB" },
                { band: "REP", product: "ETC" },
                { band: "SND", product: "ETC" },
              ],
            },
          ],
          extra: [
            { id: "japan-tile", desc: "Japan-area frame at zoom 5", params: { target: "jp", z: "5", x: "28", y: "12" } },
            { id: "bad-band", desc: "nonexistent band", params: { band: "B99" }, expect: "reject" },
          ],
        },
        {
          datatype: "forecast-office",
          endpoint: "https://www.jma.go.jp/bosai/forecast/data/forecast/{office}.json",
          docs: ["https://www.jma.go.jp/bosai/common/const/area.json", "https://www.jma.go.jp/bosai/forecast/"],
          note: "Not in HydroLang: JMA's JSON short-range + weekly forecast per forecast office (the data behind jma.go.jp/bosai/forecast).",
          params: [{ name: "office", required: true, samples: ["270000", "016000", "471000"], note: "Office code from area.json (Osaka, Sapporo, Okinawa)." }],
          baseline: { office: "130000" },
          extra: [{ id: "bad-office", desc: "nonexistent office code (404)", params: { office: "999999" }, expect: "reject" }],
        },
      ],
    },

    // ---------------------------------------------------------------- CPTEC/INPE (discovery-only)
    {
      source: "cptec",
      find: [
        { variable: "weather forecast", region: "Brazil" },
        { variable: "wave height", region: "Brazil" },
      ],
      endpoints: [
        {
          datatype: "city-forecast",
          endpoint: "https://servicos.cptec.inpe.br/XML/cidade/{cityCode}/previsao.xml",
          docs: ["http://servicos.cptec.inpe.br/XML/"],
          note:
            "4-day city forecast (7-day: /XML/cidade/7dias/{cityCode}/previsao.xml; ids via /XML/listaCidades?city=). http:// 301s to https. " +
            "Vendor-side 2026-09-25: every servicos.cptec.inpe.br URL, docs included, answers 403 (CPTEC reports system instability; BrasilAPI's proxy fails too).",
          params: [{ name: "cityCode", required: true, samples: ["241"], note: "CPTEC locality id (241 Rio de Janeiro, 244 São Paulo)." }],
          baseline: { cityCode: "244" },
          extra: [{ id: "bad-city", desc: "nonexistent locality id", params: { cityCode: "9999999" }, expect: "reject" }],
        },
        {
          datatype: "wave-forecast",
          endpoint: "https://servicos.cptec.inpe.br/XML/cidade/{cityCode}/dia/{day}/ondas.xml",
          docs: ["http://servicos.cptec.inpe.br/XML/"],
          note: "Wave forecast for coastal localities only (São Paulo city 244 has none). Same 403 as city-forecast.",
          params: [
            { name: "cityCode", required: true },
            { name: "day", required: true, samples: ["1", "3"], note: "Day offset from today (0 = today)." },
          ],
          baseline: { cityCode: "241", day: "0" },
        },
      ],
    },

    // ---------------------------------------------------------------- SMN Argentina (discovery-only)
    {
      source: "smn_argentina",
      find: [
        { variable: "weather forecast", region: "Argentina" },
        { variable: "temperature", region: "Argentina" },
      ],
      endpoints: [
        {
          datatype: "forecast",
          endpoint: "https://ws.smn.gob.ar/map_items/forecast/{days}",
          docs: ["https://www.smn.gob.ar/", "https://github.com/manucabral/py-smn"],
          note:
            "Undocumented website backend. Vendor-side 2026-09-25: Cloudflare 503 'No server is available' on every ws.smn.gob.ar path; the site " +
            "now uses ws1.smn.gob.ar/v1 (JWT-gated, undocumented).",
          params: [{ name: "days", required: true, enum: ["1", "2", "3", "4"] }],
          baseline: { days: "1" },
        },
        {
          datatype: "current-weather",
          endpoint: "https://ws.smn.gob.ar/map_items/weather",
          docs: ["https://www.smn.gob.ar/", "https://github.com/manucabral/py-smn"],
          note: "Same backend and same 503 as forecast.",
          params: [],
          baseline: {},
        },
        {
          datatype: "hourly-obs",
          endpoint: "https://ssl.smn.gob.ar/dpd/descarga_opendata.php",
          docs: ["https://www.smn.gob.ar/descarga-de-datos"],
          note:
            "Not in HydroLang: SMN's documented open-data download (fixed-width text). A missing file is HTTP 200 text/html 'El archivo no existe.'",
          params: [
            {
              name: "file",
              required: true,
              samples: [`pron5d/pron${smnDay}.txt`],
              note: "observaciones/datohorario{YYYYMMDD}.txt (hourly obs, all stations) or pron5d/pron{YYYYMMDD}.txt (5-day model forecast).",
            },
          ],
          baseline: { file: `observaciones/datohorario${smnDay}.txt` },
          extra: [{ id: "missing-file", desc: "a date with no file", params: { file: "observaciones/datohorario19000101.txt" }, expect: "reject" }],
        },
      ],
    },

    // ---------------------------------------------------------------- IDEAM (discovery-only)
    {
      source: "ideam",
      find: [
        { variable: "temperature", region: "Colombia" },
        { variable: "weather observations", region: "Colombia" },
      ],
      endpoints: [
        {
          datatype: "observations",
          endpoint: "https://wis.ideam.gov.co/oapi/collections/urn:wmo:md:co-ideam:automaticas/items",
          docs: ["https://wis.ideam.gov.co/oapi/collections?f=json", "https://docs.ogc.org/is/17-069r4/17-069r4.html"],
          note:
            "WIS2 pygeoapi. HydroLang's collection id `observations` 404s ('Collection not found'); the automatic-station observations " +
            "collection is urn:wmo:md:co-ideam:automaticas (one feature per station/time/variable). Stations: /collections/stations/items.",
          params: [
            // Spec fix (phase 2): `f=html` is pygeoapi's browser page, not data (the retrieve tool rightly refuses an
            // HTML page as a result), and `f=jsonld` returns only feature ids; json is the one data format.
            { name: "f", enum: ["json"] },
            { name: "limit", example: 5 },
            { name: "offset", example: 10 },
            { name: "bbox", example: "-75,10,-74,12", note: "minLon,minLat,maxLon,maxLat" },
            { name: "datetime", example: "2026-09-20T00:00:00Z/2026-09-21T00:00:00Z", note: "RFC 3339 instant or interval (matches reportTime)." },
            { name: "wigos_station_identifier", example: "0-170-0-15015050" },
            { name: "name", samples: ["air_temperature", "relative_humidity", "non_coordinate_pressure"], note: "Observed variable (queryable)." },
            { name: "sortby", example: "-reportTime" },
          ],
          baseline: { f: "json", limit: 10 },
          extra: [{ id: "bad-bbox", desc: "bbox with miny > maxy (vendor 400)", params: { bbox: "-74,12,-75,10" }, expect: "reject" }],
        },
      ],
    },

    // ---------------------------------------------------------------- SISSA / CRC-SAS (discovery-only, restricted)
    {
      source: "sissa",
      requiresKey: true,
      find: [
        { variable: "drought index", region: "South America" },
        { variable: "SPI", region: "Argentina" },
      ],
      endpoints: [
        {
          datatype: "drought-indices",
          endpoint: "https://api.crc-sas.org/ws-api/indices_sequia_valores/{indice_configuracion_id}/{omm_id}/{fecha_desde}/{fecha_hasta}",
          docs: ["https://github.com/CRC-SAS/web-services-r", "https://sissa.crc-sas.org/"],
          note:
            "HydroLang's api.sissa.crc-sas.org does not resolve (NXDOMAIN). The CRC-SAS API needs HTTP Basic auth (401 live); accounts are for " +
            "CRC-SAS member institutions (request: proyecto.sissa@gmail.com). Index+scale+fit are one config id (/indices_sequia_configuraciones).",
          params: [
            { name: "indice_configuracion_id", required: true, samples: [3, 41], note: "43 = SPI-3 ML fit, 3 = SPI-3 non-parametric, 41 = SPI-1 ML." },
            { name: "omm_id", required: true, samples: [87585], note: "WMO station id (87544 Pehuajó)." },
            { name: "fecha_desde", required: true, note: "ISO 8601 date" },
            { name: "fecha_hasta", required: true, note: "ISO 8601 date" },
          ],
          baseline: { indice_configuracion_id: 43, omm_id: 87544, fecha_desde: "2018-01-01", fecha_hasta: "2018-01-31" },
        },
      ],
    },
  ],
};
