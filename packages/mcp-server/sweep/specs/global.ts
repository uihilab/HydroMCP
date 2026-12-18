import type { DomainSpec, EndpointSpec, ParamSpec } from "../lib/spec.ts";

// ECMWF open data keeps only the latest ~12 runs (2-3 days) at data.ecmwf.int, so its
// baseline date has to float: yesterday (UTC), 00z run.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const yesterday = daysAgo(1).replace(/-/g, "");

// --- Meteostat (RapidAPI JSON API) shared params ---
const MS_UNITS: ParamSpec = { name: "units", enum: ["metric", "imperial", "scientific"], note: "Default metric." };
const MS_MODEL: ParamSpec = { name: "model", enum: ["true", "false"], note: "Fill gaps with model data; default true." };
const MS_FREQ: ParamSpec = { name: "freq", example: "W", note: "Custom aggregation, pandas offset alias." };

// --- World Bank Climate Data API v1 (retired) ---
const WB_RETIRED =
  "climatedataapi.worldbank.org no longer resolves (NXDOMAIN, checked 2026-09-25); no retirement notice found. " +
  "Replacement: CCKP API https://cckpapi.worldbank.org/cckp/v1/{dataset}/{geocode} (see worldbank/cckp).";
const wbClimate = (datatype: string, path: string, by: "ISO3" | "basinID"): EndpointSpec => ({
  datatype,
  endpoint: `http://climatedataapi.worldbank.org/climateweb/rest/v1/${path}`,
  docs: ["https://datahelpdesk.worldbank.org/knowledgebase/articles/902061-climate-data-api"],
  status: "retired",
  note: WB_RETIRED,
  params: [
    { name: by, required: true },
    { name: "start", required: true },
    { name: "end", required: true },
    { name: "ext", enum: ["json", "xml", "csv"] },
  ],
  baseline: by === "ISO3" ? { ISO3: "USA", start: 1980, end: 1999 } : { basinID: 123, start: 1980, end: 1999 },
});

// --- ECMWF / Copernicus CDS (new CDS, since 2024-09-26) ---
const CDS_DOCS = ["https://cds.climate.copernicus.eu/how-to-api"];
const CDS_EXEC = (dataset: string) => `https://cds.climate.copernicus.eu/api/retrieve/v1/processes/${dataset}/execution`;
const CDS_NOTE =
  "POST {inputs:{...}} with header PRIVATE-TOKEN; async job (poll, then download). Old CDS /api/v2 answers 404 " +
  "'outdated API endpoint' (retired 2024-09-26). Param list is the process description (GET /processes/{dataset}).";
const ERA5_PARAMS: ParamSpec[] = [
  { name: "product_type", required: true, enum: ["reanalysis", "ensemble_mean", "ensemble_members", "ensemble_spread"] },
  { name: "variable", required: true, samples: ["2m_temperature", "total_precipitation", "runoff", "surface_pressure"] },
  { name: "year", required: true },
  { name: "month", required: true },
  { name: "day", required: true },
  { name: "time", required: true, samples: ["00:00", "12:00"] },
  { name: "area", example: [41, -5, 40, -4], note: "[N, W, S, E]." },
  { name: "data_format", enum: ["grib", "netcdf"], note: "HydroLang calls it `format` (old-CDS name)." },
  { name: "download_format", enum: ["unarchived", "zip"] },
];
const ERA5_BASE = { product_type: "reanalysis", variable: "2m_temperature", year: "2024", month: "01", day: "01", time: "12:00", area: [41, -5, 40, -4] };

const MARS_PARAMS: ParamSpec[] = [
  { name: "class", required: true, samples: ["od"] },
  { name: "date", required: true },
  { name: "expver", required: true, samples: ["1"] },
  { name: "levtype", required: true, enum: ["sfc", "pl", "ml", "pt", "pv"] },
  { name: "param", required: true, samples: ["167.128", "228.128", "151.128"] },
  { name: "step", example: "24" },
  { name: "stream", required: true, samples: ["oper", "enfo", "wave"] },
  { name: "time", required: true, samples: ["00", "12"] },
  { name: "type", required: true, samples: ["an", "fc"] },
  { name: "levelist", example: "850" },
  { name: "area", example: "50/-10/40/10", note: "N/W/S/E." },
  { name: "grid", example: "1/1" },
  { name: "format", enum: ["grib", "netcdf"] },
];
const MARS_NOTE =
  "ECMWF Web API MARS: licensed/member-state users only (403 'Missing access token' without X-ECMWF-KEY + From). " +
  "Public users: ERA5 is on CDS; real-time forecasts are the no-key open data (grib2-data).";

export const globalSources: DomainSpec = {
  domain: "global",
  sources: [
    // ------------------------------------------------------------------ CHIRPS
    {
      source: "chirps",
      find: [{ variable: "rainfall", region: "Africa" }, { variable: "precipitation", region: "global" }],
      endpoints: [
        {
          datatype: "global-daily",
          endpoint: "https://data.chc.ucsb.edu/products/CHIRPS-2.0/global_daily/tifs/{p05|p25}/{year}/chirps-v2.0.{year}.{month}.{day}.tif.gz",
          docs: ["https://data.chc.ucsb.edu/products/CHIRPS-2.0/README-CHIRPS.txt", "https://www.chc.ucsb.edu/data/chirps"],
          note: "v2.0 still updated (to 2026-08-31 at check) but README: 'Users are encouraged to transition to CHIRPS v3'. p05 day = 3.4 MB, p25 = 0.2 MB.",
          params: [
            { name: "year", required: true },
            { name: "month", required: true },
            { name: "day", required: true },
            { name: "resolution", enum: ["0.05", "0.25"], sentAs: { "0.05": "/p05/", "0.25": "/p25/" }, note: "Path dir p05/p25." },
            {
              name: "format",
              samples: ["cog"],
              note: "Vendor dirs tifs (default) | cogs (.cog, 8 MB) | netcdf (one 1.36 GB file per year: not sampled).",
            },
          ],
          baseline: { year: "2024", month: "01", day: "01" },
          extra: [
            { id: "bad-date", desc: "2023-02-30 does not exist", params: { year: "2023", month: "02", day: "30" }, expect: "reject" },
            { id: "pre-record", desc: "before the 1981 start of record", params: { year: "1979" }, expect: "reject" },
            { id: "latest", desc: "recent file (2026-08-31)", params: { year: "2026", month: "08", day: "31" } },
          ],
        },
        {
          datatype: "africa-daily",
          endpoint: "https://data.chc.ucsb.edu/products/CHIRPS-2.0/africa_daily/{tifs|bils}/{p05|p25}/{year}/chirps-v2.0.{year}.{month}.{day}.tif.gz",
          docs: ["https://data.chc.ucsb.edu/products/CHIRPS-2.0/README-CHIRPS.txt"],
          note: "HydroLang declares only year+format; the file needs a full date. p25 day = 50 KB.",
          params: [
            { name: "year", required: true },
            { name: "month", required: true },
            { name: "day", required: true },
            { name: "resolution", enum: ["0.05", "0.25"], sentAs: { "0.05": "/p05/", "0.25": "/p25/" }, note: "Path dir p05/p25." },
            { name: "format", samples: ["bil"], note: "Vendor dirs tifs (default) | bils." },
          ],
          baseline: { year: "2024", month: "01", day: "01", resolution: "0.25" },
          extra: [{ id: "bad-date", desc: "2023-02-30 does not exist", params: { year: "2023", month: "02", day: "30" }, expect: "reject" }],
        },
        {
          datatype: "global-monthly",
          endpoint: "https://data.chc.ucsb.edu/products/CHIRPS-2.0/global_monthly/tifs/chirps-v2.0.{year}.{month}.tif.gz",
          docs: ["https://data.chc.ucsb.edu/products/CHIRPS-2.0/README-CHIRPS.txt"],
          note: "Not a HydroLang datatype key (its dataset table only). 14.5 MB per month; p05 only for tifs.",
          params: [
            { name: "year", required: true },
            { name: "month", required: true },
          ],
          baseline: { year: "2024", month: "01" },
          extra: [{ id: "future", desc: "month not yet produced", params: { year: "2030", month: "01" }, expect: "reject" }],
        },
      ],
    },

    // ------------------------------------------------------------------ TAMSAT
    {
      source: "tamsat",
      find: [{ variable: "rainfall", region: "Africa" }],
      endpoints: [
        {
          datatype: "rainfall-estimate",
          endpoint: "https://gws-access.jasmin.ac.uk/public/tamsat/rfe/data/v3.1/daily/{year}/{month}/rfe{year}_{month}_{day}.v3.1.nc",
          docs: ["https://research.reading.ac.uk/tamsat/data-access/", "https://gws-access.jasmin.ac.uk/public/tamsat/rfe/data/v3.1/"],
          note:
            "HydroLang's www.tamsat.org.uk/public_data/... now 301s to the TAMSAT homepage (HTML, HTTP 200). Files moved to JASMIN. " +
            "One Africa-wide NetCDF per day (1.3 MB). v3.2 dir also exists; pentadal/dekadal/monthly/seasonal siblings.",
          params: [
            { name: "year", required: true },
            { name: "month", required: true },
            { name: "day", required: true },
            { name: "format", enum: ["nc"], note: "NetCDF only." },
          ],
          baseline: { year: "2023", month: "01", day: "01" },
          extra: [
            { id: "bad-date", desc: "2023-02-30 does not exist", params: { year: "2023", month: "02", day: "30" }, expect: "reject" },
            { id: "recent", desc: "recent day (2026-08-31)", params: { year: "2026", month: "08", day: "31" } },
          ],
        },
      ],
    },

    // ------------------------------------------------------------------ ISRIC SoilGrids
    {
      source: "isric",
      find: [{ variable: "soil" }, { variable: "soil organic carbon" }],
      hosts: [
        { host: "rest.isric.org", concurrency: 1, minIntervalMs: 12_500, basis: "rest.isric.org: 'Fair use: 5 API calls per 1 minute period'" },
      ],
      endpoints: [
        {
          datatype: "soil-properties",
          endpoint: "https://maps.isric.org/mapserv?map=/map/{property}.map&SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage",
          docs: ["https://docs.isric.org/globaldata/soilgrids/wcs.html", "https://www.isric.org/explore/soilgrids/faq-soilgrids"],
          note:
            "subset is TWO repeated query params (comma-joining them -> 404 'could not be parsed'). Lat/Long degrees need " +
            "subsettingcrs=EPSG:4326; HydroLang's own example (Lat/Long, no subsettingcrs) -> 400 'out of memory'.",
          params: [
            {
              name: "property",
              required: true,
              note: "Fills map=/map/{property}.map; must match coverageId's prefix. bdod cec cfvo clay nitrogen ocd ocs phh2o sand silt soc wv0010 wv0033 wv1500.",
            },
            { name: "coverageId", required: true, note: "{property}_{depth}_{stat}, stat mean|Q0.05|Q0.5|Q0.95|uncertainty (ocs: 0-30cm only)." },
            { name: "subset", required: true, note: "Array of two axis limits, sent as repeated subset=." },
            { name: "subsettingcrs", example: "http://www.opengis.net/def/crs/EPSG/0/4326", note: "CRS of subset values; default native Homolosine (EPSG:152160, metres)." },
            { name: "outputcrs", example: "http://www.opengis.net/def/crs/EPSG/0/4326" },
            { name: "format", samples: ["image/tiff", "GEOTIFF_INT16", "image/png"], note: "Default GeoTIFF." },
            { name: "map", note: "Set via property." },
            { name: "service", enum: ["WCS"], note: "Protocol constant, preset." },
            { name: "version", enum: ["2.0.1"], note: "Protocol constant, preset." },
            { name: "request", enum: ["GetCoverage"], note: "Protocol constant, preset." },
          ],
          baseline: {
            property: "soc",
            coverageId: "soc_0-5cm_mean",
            subset: ["long(-4.1,-4)", "lat(40,40.1)"],
            subsettingcrs: "http://www.opengis.net/def/crs/EPSG/0/4326",
          },
          oneOf: [
            {
              name: "area",
              alternatives: [
                { subset: ["long(-4.1,-4)", "lat(40,40.1)"], subsettingcrs: "http://www.opengis.net/def/crs/EPSG/0/4326" },
                { subset: ["X(-400000,-390000)", "Y(4400000,4410000)"] },
              ],
            },
          ],
          extra: [
            { id: "clay", desc: "clay 5-15cm mean", params: { property: "clay", coverageId: "clay_5-15cm_mean" } },
            { id: "phh2o-median", desc: "pH 0-5cm median", params: { property: "phh2o", coverageId: "phh2o_0-5cm_Q0.5" } },
            { id: "sand-uncert", desc: "sand 30-60cm uncertainty", params: { property: "sand", coverageId: "sand_30-60cm_uncertainty" } },
            { id: "ocs", desc: "organic carbon stock 0-30cm", params: { property: "ocs", coverageId: "ocs_0-30cm_mean" } },
            { id: "bad-coverage", desc: "nonexistent coverageId", params: { coverageId: "soc_0-9cm_mean" }, expect: "reject" },
          ],
        },
        {
          datatype: "point-query",
          endpoint: "https://rest.isric.org/soilgrids/v2.0/properties/query",
          docs: ["https://rest.isric.org/soilgrids/v2.0/docs", "https://rest.isric.org/soilgrids/v2.0/openapi.json"],
          note: "property/depth/value are arrays sent as repeated params; omitted = all. Beta service.",
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            {
              name: "property",
              enum: ["bdod", "cec", "cfvo", "clay", "nitrogen", "ocd", "ocs", "phh2o", "sand", "silt", "soc", "wv0010", "wv0033", "wv1500"],
            },
            { name: "depth", enum: ["0-5cm", "0-30cm", "5-15cm", "15-30cm", "30-60cm", "60-100cm", "100-200cm"], note: "0-30cm exists only for ocs, and ocs only at 0-30cm (else layers:[])." },
            { name: "value", enum: ["Q0.5", "Q0.05", "Q0.95", "mean", "uncertainty"] },
          ],
          baseline: { lat: 40.5, lon: -4.5, property: "soc", depth: "0-5cm", value: "mean" },
          extra: [
            { id: "multi", desc: "several properties at once", params: { property: ["soc", "clay"] } },
            { id: "bad-lat", desc: "lat out of range", params: { lat: 95 }, expect: "reject" },
          ],
        },
      ],
    },

    // ------------------------------------------------------------------ Open-Meteo
    {
      source: "openmeteo",
      find: [{ variable: "temperature forecast" }, { variable: "precipitation", region: "global" }, { variable: "river discharge", region: "global" }],
      hosts: [
        // Terms: free non-commercial use "less than 10'000 API calls per day, 5'000 per hour and 600 per minute".
        // 1 req/s per host (3 hosts) stays under 600/min; a sweep run is ~100 calls, far under the hour/day caps.
        { host: "api.open-meteo.com", concurrency: 1, minIntervalMs: 1000, basis: "https://open-meteo.com/en/terms: 600/min, 5,000/h, 10,000/day" },
        { host: "archive-api.open-meteo.com", concurrency: 1, minIntervalMs: 1000, basis: "https://open-meteo.com/en/terms: 600/min, 5,000/h, 10,000/day" },
        { host: "flood-api.open-meteo.com", concurrency: 1, minIntervalMs: 1000, basis: "https://open-meteo.com/en/terms: 600/min, 5,000/h, 10,000/day" },
      ],
      endpoints: [
        {
          datatype: "forecast",
          endpoint: "https://api.open-meteo.com/v1/forecast",
          docs: ["https://open-meteo.com/en/docs"],
          params: [
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            {
              name: "hourly",
              samples: ["precipitation", "relative_humidity_2m", "wind_speed_10m", "soil_moisture_0_to_1cm", "et0_fao_evapotranspiration"],
            },
            { name: "daily", example: "precipitation_sum", note: "e.g. temperature_2m_max, precipitation_sum, et0_fao_evapotranspiration." },
            { name: "current", example: "temperature_2m" },
            { name: "models", samples: ["ecmwf_ifs025", "gfs_seamless", "icon_seamless", "bom_access_global", "meteofrance_seamless", "jma_seamless"] },
            { name: "timezone", samples: ["auto", "Europe/Berlin", "GMT"], note: "IANA name or auto; default GMT." },
            { name: "temperature_unit", enum: ["celsius", "fahrenheit"] },
            { name: "wind_speed_unit", enum: ["kmh", "ms", "mph", "kn"] },
            { name: "precipitation_unit", enum: ["mm", "inch"] },
            { name: "timeformat", enum: ["iso8601", "unixtime"] },
            { name: "past_days", note: "0-92." },
            { name: "forecast_days", note: "0-16, default 7." },
            { name: "start_date", note: "With end_date, instead of past/forecast_days." },
            { name: "end_date" },
            { name: "elevation", example: 50 },
            { name: "cell_selection", enum: ["land", "sea", "nearest"] },
          ],
          baseline: { latitude: 52.52, longitude: 13.41, hourly: "temperature_2m" },
          oneOf: [
            {
              name: "period",
              alternatives: [{ forecast_days: 1 }, { past_days: 2 }, { start_date: daysAgo(5), end_date: daysAgo(3) }],
            },
          ],
          extra: [
            { id: "two-vars", desc: "two hourly variables", params: { hourly: "temperature_2m,precipitation" } },
            { id: "bad-var", desc: "unknown hourly variable -> 400", params: { hourly: "bogus_var" }, expect: "reject" },
            { id: "bad-lat", desc: "latitude out of range -> 400", params: { latitude: 95 }, expect: "reject" },
            { id: "bad-model", desc: "unknown model -> 400", params: { models: "bogus" }, expect: "reject" },
          ],
        },
        {
          datatype: "historical",
          endpoint: "https://archive-api.open-meteo.com/v1/archive",
          docs: ["https://open-meteo.com/en/docs/historical-weather-api"],
          note: "Not in HydroLang. ERA5/ERA5-Land reanalysis 1940-present; the observed-weather counterpart to forecast.",
          params: [
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            { name: "start_date", required: true },
            { name: "end_date", required: true },
            { name: "hourly", example: "temperature_2m" },
            { name: "daily", samples: ["precipitation_sum", "temperature_2m_max", "et0_fao_evapotranspiration"] },
            { name: "models", samples: ["era5", "era5_land", "era5_seamless", "ecmwf_ifs", "cerra"] },
            { name: "timezone", example: "Europe/Berlin" },
            { name: "temperature_unit", enum: ["celsius", "fahrenheit"] },
            { name: "precipitation_unit", enum: ["mm", "inch"] },
          ],
          baseline: { latitude: 52.52, longitude: 13.41, start_date: "2024-06-01", end_date: "2024-06-03", daily: "precipitation_sum" },
          extra: [{ id: "reversed", desc: "end before start -> 400", params: { start_date: "2024-06-03", end_date: "2024-06-01" }, expect: "reject" }],
        },
        {
          datatype: "flood",
          endpoint: "https://flood-api.open-meteo.com/v1/flood",
          docs: ["https://open-meteo.com/en/docs/flood-api"],
          note: "Not in HydroLang. GloFAS river discharge (5 km), 1984-present + ~7 month forecast.",
          params: [
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            {
              name: "daily",
              required: true,
              enum: [
                "river_discharge",
                "river_discharge_mean",
                "river_discharge_median",
                "river_discharge_max",
                "river_discharge_min",
                "river_discharge_p25",
                "river_discharge_p75",
              ],
            },
            { name: "start_date" },
            { name: "end_date" },
            { name: "past_days" },
            { name: "forecast_days", note: "Up to 210." },
            { name: "models", enum: ["seamless_v4", "forecast_v4", "consolidated_v4", "seamless_v3", "forecast_v3", "consolidated_v3"] },
            { name: "ensemble", example: true },
            { name: "cell_selection", enum: ["land", "sea", "nearest"] },
          ],
          baseline: { latitude: 59.91, longitude: 10.75, daily: "river_discharge", start_date: "2024-06-01", end_date: "2024-06-03" },
          oneOf: [
            {
              name: "period",
              alternatives: [{ start_date: "2024-06-01", end_date: "2024-06-03" }, { past_days: 3, forecast_days: 0 }, { forecast_days: 3 }],
            },
          ],
        },
      ],
    },

    // ------------------------------------------------------------------ World Bank
    {
      source: "worldbank",
      find: [{ variable: "climate averages by country" }, { variable: "development indicators" }],
      endpoints: [
        wbClimate("monavgs-country", "mavg/pr/{ISO3}/{start}/{end}", "ISO3"),
        wbClimate("annualavgs-country", "annualavg/pr/{ISO3}/{start}/{end}", "ISO3"),
        wbClimate("monavgs-basin", "mavg/pr/basin/{basinID}/{start}/{end}", "basinID"),
        wbClimate("annualavgs-basin", "annualavg/pr/basin/{basinID}/{start}/{end}", "basinID"),
        wbClimate("dailyprec-country", "ensemble/ppt_means/{ISO3}/{start}/{end}", "ISO3"),
        wbClimate("dailyprec-basin", "ensemble/ppt_means/basin/{basinID}/{start}/{end}", "basinID"),
        wbClimate("temperature-country", "mavg/tas/{ISO3}/{start}/{end}", "ISO3"),
        wbClimate("temperature-basin", "mavg/tas/basin/{basinID}/{start}/{end}", "basinID"),
        {
          datatype: "indicators",
          endpoint: "https://api.worldbank.org/v2/indicator",
          docs: [
            "https://datahelpdesk.worldbank.org/knowledgebase/articles/898581-api-basic-call-structures",
            "https://datahelpdesk.worldbank.org/knowledgebase/articles/898599-indicator-api-queries",
          ],
          note: "HydroLang's `topic` query param is silently ignored (returns all 29,544); topics are a path: /v2/topic/{id}/indicator. `source` does filter.",
          params: [
            { name: "format", enum: ["json", "xml"], note: "Default xml." },
            { name: "per_page", example: 5 },
            { name: "page", example: 2 },
            { name: "source", samples: [2, 11], note: "Source id (2 = WDI)." },
          ],
          baseline: { format: "json", per_page: 5 },
        },
        {
          datatype: "country-indicators",
          endpoint: "https://api.worldbank.org/v2/country/{country}/indicator/{indicator}",
          docs: [
            "https://datahelpdesk.worldbank.org/knowledgebase/articles/898581-api-basic-call-structures",
            "https://datahelpdesk.worldbank.org/knowledgebase/articles/898599-indicator-api-queries",
          ],
          note: "Plural /countries/.../indicators/ (HydroLang) also works. Bad country/indicator -> HTTP 200 with a message body.",
          params: [
            { name: "country", required: true, samples: ["KEN", "BRA", "IND"], note: "ISO2/ISO3, ';'-joined list, or 'all'." },
            { name: "indicator", required: true, samples: ["SP.POP.TOTL", "AG.LND.PRCP.MM", "ER.H2O.FWTL.K3"] },
            { name: "date", example: "2019:2020", note: "YYYY or YYYY:YYYY (also M/Q forms)." },
            { name: "format", enum: ["json", "xml", "jsonstat"], note: "Default xml." },
            { name: "per_page", example: 10 },
            { name: "page", example: 1 },
            { name: "mrv", example: 3, note: "Most recent N values." },
            { name: "downloadformat", enum: ["csv", "xml", "excel"], note: "Returns a ZIP." },
          ],
          baseline: { country: "USA", indicator: "NY.GDP.MKTP.CD", date: "2019:2020", format: "json" },
          extra: [
            { id: "bad-country", desc: "unknown country -> 'Invalid value' message", params: { country: "XXX" }, expect: "reject" },
            { id: "bad-indicator", desc: "archived indicator EN.ATM.CO2E.KT", params: { indicator: "EN.ATM.CO2E.KT" }, expect: "reject" },
          ],
        },
        {
          datatype: "cckp",
          endpoint: "https://cckpapi.worldbank.org/cckp/v1/{dataset}/{geocode}?_format=json",
          docs: ["https://climateknowledgeportal.worldbank.org/download-Data", "https://github.com/worldbank/climateknowledgeportal"],
          note:
            "Not in HydroLang: the CCKP API that replaces the retired Climate Data API. dataset = " +
            "{collection}_{type}_{variable}_{product}_{aggregation}_{period}_{percentile}_{scenario}_{model}_{calculation}_{statistic}.",
          params: [
            {
              name: "dataset",
              required: true,
              samples: [
                "era5-x0.25_timeseries_pr_timeseries_monthly_1950-2022_mean_historical_era5_x0.25_mean",
                "cru-x0.5_climatology_tas_climatology_monthly_1991-2020_mean_historical_cru_ts4.08_mean",
                "cmip6-x0.25_climatology_tas_climatology_annual_2040-2059_median_ssp245_ensemble_all_mean",
              ],
            },
            { name: "geocode", required: true, samples: ["KEN", "BRA"], note: "ISO3 or subnational code." },
            { name: "_format", enum: ["json"] },
          ],
          baseline: {
            dataset: "cru-x0.5_climatology_pr_climatology_monthly_1991-2020_mean_historical_cru_ts4.08_mean",
            geocode: "USA",
            _format: "json",
          },
        },
      ],
    },

    // ------------------------------------------------------------------ FAO
    {
      source: "fao",
      find: [{ variable: "fisheries" }, { variable: "fishing areas", region: "global" }],
      endpoints: [
        {
          datatype: "fisheries-wms",
          endpoint: "https://www.fao.org/fishery/geoserver/wms",
          docs: ["https://www.fao.org/fishery/geoserver/wms?service=WMS&version=1.3.0&request=GetCapabilities", "https://www.fao.org/fishery/geoserver/web/"],
          note: "HydroLang's example layer fifao:UN_CONTINENT no longer exists (LayerNotDefined); UN_CONTINENT2 replaces it. WMS 1.3.0 EPSG:4326 bbox is lat,lon order.",
          params: [
            { name: "layers", required: true, samples: ["fifao:UN_CONTINENT2", "fifao:ISO3_COUNTRY", "fifao:EEZ"] },
            { name: "bbox", required: true },
            { name: "crs", required: true, note: "WMS 1.3.0 (srs in 1.1.1). GeoServer tolerates omission." },
            { name: "width", required: true },
            { name: "height", required: true },
            { name: "format", required: true, samples: ["image/jpeg", "image/geotiff", "image/svg+xml", "application/vnd.google-earth.kml+xml"] },
            { name: "styles", example: "", note: "Required by WMS spec; empty = default style." },
            { name: "transparent", enum: ["TRUE", "FALSE"] },
            { name: "service", enum: ["WMS"], note: "Protocol constant, preset." },
            { name: "version", samples: ["1.3.0"], note: "Also 1.1.1/1.1.0 (then srs=, lon/lat bbox)." },
            { name: "request", enum: ["GetMap"], note: "Protocol constant, preset." },
          ],
          baseline: { layers: "fifao:FAO_MAJOR", bbox: "-90,-180,90,180", crs: "EPSG:4326", width: 400, height: 200, format: "image/png" },
          extra: [{ id: "bad-layer", desc: "HydroLang's retired example layer", params: { layers: "fifao:UN_CONTINENT" }, expect: "reject" }],
        },
      ],
    },

    // ------------------------------------------------------------------ ECMWF (uncatalogued)
    {
      source: "ecmwf",
      requiresKey: true,
      find: [{ variable: "reanalysis", region: "global" }, { variable: "weather forecast", region: "Europe" }],
      hosts: [
        { host: "data.ecmwf.int", concurrency: 2, minIntervalMs: 250, basis: "ecmwf.int open-data: 'limited to 500 simultaneous connections'" },
      ],
      endpoints: [
        {
          datatype: "grib2-data",
          endpoint: "https://data.ecmwf.int/forecasts/{date}/{time}z/{model}/0p25/{stream}/{date}{time}0000-{step}h-{stream}-{type}.grib2",
          docs: [
            "https://confluence.ecmwf.int/display/DAC/ECMWF+open+data:+real-time+forecasts+from+IFS+and+AIFS",
            "https://www.ecmwf.int/en/forecasts/datasets/open-data",
          ],
          note:
            "NO KEY: smallest no-key ECMWF path. One global field (~0.65 MB for 2t) via the .index file (JSON lines with _offset/_length) + HTTP Range. " +
            "Only the latest ~12 runs (2-3 days); older via AWS s3://ecmwf-forecasts (was 503 SlowDown at check). No area/grid subsetting. HydroLang `product` = stream.",
          params: [
            { name: "date", required: true, note: "YYYYMMDD, within the last ~3 days." },
            { name: "time", required: true, samples: ["12"], note: "00|06|12|18; 06/18 runs publish stream scda/scwv, not oper/wave." },
            { name: "step", required: true, samples: ["0", "72", "144"] },
            { name: "stream", required: true, note: "oper|enfo|wave|waef|scda|scwv; must agree with type/time." },
            { name: "type", required: true, note: "fc (oper/wave), ef|ep (enfo)." },
            // Spec fixes (2026-09-25): param/levelist select a byte range from the .index, so
            // they never appear in the request URL (echo: false). levelist was an optional
            // example added onto the baseline's 2t, a surface field with no levels; it is
            // now a sample paired with an upper-air param (t).
            { name: "param", samples: ["tp", "msl", "10u"], echo: false, note: "Picks the field from the .index; omitted = whole 140 MB file." },
            { name: "levelist", samples: ["850"], with: { "850": { param: "t" } }, echo: false, note: "Pressure-level params (t, gh...)." },
            { name: "model", enum: ["ifs", "aifs-single"], note: "Path segment." },
          ],
          baseline: { date: yesterday, time: "00", step: "24", stream: "oper", type: "fc", param: "2t" },
          extra: [
            { id: "ensemble", desc: "ensemble stream", params: { stream: "enfo", type: "ef" } },
            { id: "wave", desc: "wave stream, significant wave height", params: { stream: "wave", param: "swh" } },
            { id: "stale", desc: "run older than the rolling window -> 404", params: { date: "20250101" }, expect: "reject" },
          ],
        },
        {
          datatype: "era5",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels"),
          docs: [...CDS_DOCS, "https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels"],
          note: `HydroLang's api.ecmwf.int/v1/services/cds/... path never served CDS (403). ${CDS_NOTE}`,
          params: ERA5_PARAMS,
          baseline: ERA5_BASE,
          timeoutMs: 300_000,
          extra: [{ id: "bad-var", desc: "unknown variable", params: { variable: "bogus_variable" }, expect: "reject" }],
        },
        {
          datatype: "era5-grib2",
          // Hidden 2026-09-28: the same request as era5 (data_format=grib); one datatype per use.
          status: "unsupported",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels"),
          docs: CDS_DOCS,
          note: `Same dataset as era5 in GRIB. HydroLang's cds.climate.copernicus.eu/api/v2 is retired. ${CDS_NOTE}`,
          params: ERA5_PARAMS,
          baseline: { ...ERA5_BASE, data_format: "grib" },
          timeoutMs: 300_000,
        },
        {
          datatype: "raw-grib2",
          // Hidden 2026-09-28: the same request as era5; one datatype per use.
          status: "unsupported",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels"),
          docs: CDS_DOCS,
          note: `HydroLang alias of era5-grib2 with no variable/date (CDS rejects that: variable/year/month/day/time are required). ${CDS_NOTE}`,
          params: ERA5_PARAMS,
          baseline: { ...ERA5_BASE, data_format: "grib" },
          timeoutMs: 300_000,
        },
        {
          datatype: "seasonal-forecast",
          endpoint: CDS_EXEC("seasonal-monthly-single-levels"),
          docs: [...CDS_DOCS, "https://cds.climate.copernicus.eu/datasets/seasonal-monthly-single-levels"],
          note: CDS_NOTE,
          params: [
            { name: "originating_centre", required: true, note: "ecmwf|ukmo|meteo_france|dwd|cmcc|ncep|jma|eccc|bom; system depends on it." },
            { name: "system", required: true, samples: ["51"], note: "Per centre (ecmwf: 51)." },
            { name: "variable", required: true, samples: ["total_precipitation", "runoff"] },
            {
              name: "product_type",
              required: true,
              enum: ["monthly_mean", "ensemble_mean", "hindcast_climate_mean", "monthly_maximum", "monthly_minimum", "monthly_standard_deviation"],
            },
            { name: "year", required: true },
            { name: "month", required: true },
            { name: "leadtime_month", required: true, enum: ["1", "2", "3", "4", "5", "6"] },
            { name: "area", example: [41, -5, 40, -4] },
            { name: "data_format", enum: ["grib", "netcdf"] },
          ],
          baseline: {
            originating_centre: "ecmwf",
            system: "51",
            variable: "2m_temperature",
            product_type: "monthly_mean",
            year: "2024",
            month: "01",
            leadtime_month: "1",
            area: [41, -5, 40, -4],
          },
          timeoutMs: 300_000,
        },
        {
          datatype: "climate-projections",
          endpoint: CDS_EXEC("projections-cmip6"),
          docs: [...CDS_DOCS, "https://cds.climate.copernicus.eu/datasets/projections-cmip6"],
          note: `HydroLang's date:"2000-2010" is old-CDS; new CDS takes year/month lists. Delivered as zip. ${CDS_NOTE}`,
          params: [
            { name: "temporal_resolution", required: true, note: "monthly|daily|fixed (fixed: no year/month)." },
            {
              name: "experiment",
              required: true,
              note: "historical (to 2014) | ssp1_1_9 ssp1_2_6 ssp2_4_5 ssp3_7_0 ssp4_3_4 ssp4_6_0 ssp5_3_4os ssp5_8_5 (2015+).",
            },
            {
              name: "variable",
              required: true,
              samples: ["precipitation", "total_runoff", "air_temperature"],
              // air_temperature is on pressure levels: it needs one (a surface variable refuses any).
              with: { air_temperature: { level: "850" } },
            },
            // ec_earth3 has no historical tas on CDS (constraints, 2026-09-28): see extra.
            { name: "model", required: true, samples: ["cesm2", "miroc6"] },
            { name: "level", note: "Pressure-level variables only (air_temperature at 850 is the variable sample)." },
            { name: "year", required: true },
            { name: "month", required: true },
            // MIROC6's grid is ~1.4°: a 1° box holds no cell and the CDS subsetter fails.
            { name: "area", example: [42, -6, 39, -3] },
          ],
          baseline: {
            temporal_resolution: "monthly",
            experiment: "historical",
            variable: "near_surface_air_temperature",
            model: "mpi_esm1_2_hr",
            year: "2000",
            month: "01",
            area: [42, -6, 39, -3],
          },
          extra: [
            {
              id: "no-historical-run",
              desc: "ec_earth3 has no historical tas on CDS: refused from the constraints, before a job is queued",
              params: { model: "ec_earth3" },
              expect: "reject",
            },
            {
              id: "level-on-surface-variable",
              desc: "a level on a surface variable is refused from the constraints",
              params: { level: "850" },
              expect: "reject",
            },
          ],
          timeoutMs: 300_000,
        },
        {
          datatype: "mars-data",
          status: "unsupported",
          endpoint: "https://api.ecmwf.int/v1/services/mars/requests",
          docs: ["https://confluence.ecmwf.int/display/WEBAPI/Access+MARS", "https://confluence.ecmwf.int/display/UDOC/MARS+user+documentation"],
          note: `${MARS_NOTE} HydroLang's dataset/target are not MARS keys (target is the client-side filename).`,
          params: MARS_PARAMS,
          baseline: { class: "od", date: "20240101", expver: "1", levtype: "sfc", param: "167.128", stream: "oper", time: "00", type: "an", area: "50/-10/40/10", grid: "1/1" },
        },
        {
          datatype: "forecast-grib2",
          status: "unsupported",
          endpoint: "https://api.ecmwf.int/v1/services/mars/requests",
          docs: ["https://confluence.ecmwf.int/display/UDOC/MARS+user+documentation"],
          note: `MARS forecast retrieval (type=fc). ${MARS_NOTE} MARS format is grib (edition by param), not 'grib2'.`,
          params: MARS_PARAMS,
          baseline: { class: "od", date: "20240101", expver: "1", levtype: "sfc", param: "167.128", step: "6", stream: "oper", time: "00", type: "fc", area: "50/-10/40/10", grid: "1/1" },
        },
        {
          datatype: "point-data",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels-timeseries"),
          docs: ["https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels-timeseries"],
          note:
            "HydroLang: endpoint null, a client-side extraction from an ERA5 download (ecmwf-utils). Vendor equivalent: the ERA5 point " +
            `time-series dataset (CSV). ${CDS_NOTE}`,
          params: [
            { name: "variable", required: true, samples: ["total_precipitation", "2m_temperature"] },
            { name: "location", required: true, note: "{longitude, latitude}; HydroLang latitude/longitude." },
            { name: "date", required: true, note: "'YYYY-MM-DD/YYYY-MM-DD'; HydroLang startDate/endDate." },
            { name: "data_format", enum: ["csv", "netcdf"] },
          ],
          baseline: { variable: "2m_temperature", location: "{\"longitude\":-4.5,\"latitude\":40.5}", date: "2024-01-01/2024-01-03", data_format: "csv" },
          timeoutMs: 300_000,
        },
        {
          datatype: "timeseries-data",
          // Hidden 2026-09-28: the same request as point-data; one datatype per use.
          status: "unsupported",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels-timeseries"),
          docs: ["https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels-timeseries"],
          note: "HydroLang: endpoint null, client-side (same as point-data). Vendor equivalent as point-data.",
          params: [
            { name: "variable", required: true, samples: ["total_precipitation"] },
            { name: "location", required: true },
            { name: "date", required: true },
            { name: "data_format", enum: ["csv", "netcdf"] },
          ],
          baseline: { variable: "total_precipitation", location: "{\"longitude\":-4.5,\"latitude\":40.5}", date: "2024-01-01/2024-01-31", data_format: "csv" },
          timeoutMs: 300_000,
        },
        {
          datatype: "grid-data",
          // Hidden 2026-09-28: the same request as era5 (area=[N,W,S,E]); one datatype per use.
          status: "unsupported",
          endpoint: CDS_EXEC("reanalysis-era5-single-levels"),
          docs: CDS_DOCS,
          note: `HydroLang: endpoint null, client-side bbox cut of an ERA5 file. Vendor equivalent: era5 with area=[N,W,S,E]. ${CDS_NOTE}`,
          params: ERA5_PARAMS,
          baseline: { ...ERA5_BASE, data_format: "netcdf" },
          timeoutMs: 300_000,
        },
        {
          datatype: "available-variables",
          endpoint: "https://cds.climate.copernicus.eu/api/retrieve/v1/processes/{dataset}",
          docs: CDS_DOCS,
          note: "NO KEY. HydroLang returns a hard-coded list; the vendor's process description (GET) lists every input's allowed values.",
          params: [{ name: "dataset", required: true, samples: ["seasonal-monthly-single-levels", "projections-cmip6"] }],
          baseline: { dataset: "reanalysis-era5-single-levels" },
        },
      ],
    },

    // ------------------------------------------------------------------ Meteostat
    {
      source: "meteostat",
      requiresKey: true,
      find: [{ variable: "weather station observations" }, { variable: "temperature", region: "Germany" }],
      hosts: [
        {
          host: "meteostat.p.rapidapi.com",
          concurrency: 1,
          minIntervalMs: 1000,
          basis: "Free plan 500 calls/month (X-RateLimit-Requests-Limit: 500); no per-second limit documented. Budget ~60 calls per sweep.",
        },
      ],
      endpoints: [
        {
          datatype: "dailydata-station",
          endpoint: "https://meteostat.p.rapidapi.com/stations/daily",
          docs: ["https://dev.meteostat.net/api/stations/daily.html", "https://dev.meteostat.net/api"],
          note:
            "JSON API is RapidAPI-only: headers x-rapidapi-key + x-rapidapi-host: meteostat.p.rapidapi.com (or ?rapidapi-key=). " +
            "HydroLang's api.meteostat.net/v2 + x-api-key -> 401 with the configured key. Max 10 years per request.",
          params: [
            { name: "station", required: true, samples: ["72502", "03772"] },
            { name: "start", required: true },
            { name: "end", required: true },
            MS_MODEL,
            MS_FREQ,
            MS_UNITS,
          ],
          baseline: { station: "10637", start: "2024-01-01", end: "2024-01-03" },
          extra: [{ id: "bad-station", desc: "unknown station -> 200 with data:[]", params: { station: "00000" }, expect: "reject" }],
        },
        {
          datatype: "hourlydata-stations",
          endpoint: "https://meteostat.p.rapidapi.com/stations/hourly",
          docs: ["https://dev.meteostat.net/api/stations/hourly"],
          note: "Max 30 days per request.",
          params: [
            { name: "station", required: true },
            { name: "start", required: true },
            { name: "end", required: true },
            { name: "tz", example: "Europe/Berlin", note: "Default UTC." },
            MS_MODEL,
            // Spec fix (phase 2): the vendor rejects "6H" (400 "Invalid freq: '6H'"); lowercase "6h" works (curl 2026-09-25).
            { ...MS_FREQ, example: "6h" },
            MS_UNITS,
          ],
          baseline: { station: "10637", start: "2024-01-01", end: "2024-01-01" },
        },
        {
          datatype: "dailydata-point",
          endpoint: "https://meteostat.p.rapidapi.com/point/daily",
          docs: ["https://dev.meteostat.net/api/point/daily.html"],
          note: "Interpolated from nearby stations. Max 10 years per request (HydroLang says 370 days).",
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            { name: "alt", example: 112, note: "Metres; improves interpolation." },
            { name: "start", required: true },
            { name: "end", required: true },
            MS_MODEL,
            MS_FREQ,
            MS_UNITS,
          ],
          baseline: { lat: 50.11, lon: 8.68, start: "2024-01-01", end: "2024-01-03" },
        },
        {
          datatype: "hourlydata-point",
          endpoint: "https://meteostat.p.rapidapi.com/point/hourly",
          docs: ["https://dev.meteostat.net/api/point/hourly"],
          note: "Max 30 days per request (HydroLang says 10).",
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            { name: "alt", example: 112 },
            { name: "start", required: true },
            { name: "end", required: true },
            { name: "tz", example: "Europe/Berlin" },
            MS_MODEL,
            // Spec fix (phase 2): the vendor rejects "6H" (400 "Invalid freq: '6H'"); lowercase "6h" works (curl 2026-09-25).
            { ...MS_FREQ, example: "6h" },
            MS_UNITS,
          ],
          baseline: { lat: 50.11, lon: 8.68, start: "2024-01-01", end: "2024-01-01" },
        },
        {
          datatype: "nearby-stations",
          endpoint: "https://meteostat.p.rapidapi.com/stations/nearby",
          docs: ["https://dev.meteostat.net/api/stations/nearby.html"],
          params: [
            { name: "lat", required: true },
            { name: "long", vendorName: "lon", required: true, note: "Vendor name is lon; sending long= is ignored." },
            { name: "limit", example: 5, note: "Default 10." },
            { name: "radius", example: 50000, note: "Metres (HydroLang says km); default 100000." },
          ],
          baseline: { lat: 50.11, long: 8.68 },
        },
        {
          datatype: "find-stations",
          endpoint: "https://api.meteostat.net/v2/stations/search",
          docs: ["https://dev.meteostat.net/api"],
          status: "retired",
          note:
            "No search endpoint in the current JSON API: RapidAPI /stations/search -> 404 \"Endpoint '/stations/search' does not exist\" (2026-09-25). " +
            "Replacements: /stations/meta (by id|wmo|icao), /stations/nearby, or the bulk list bulk.meteostat.net/v2/stations/lite.json.gz.",
          params: [
            { name: "query", required: true },
            { name: "limit" },
          ],
          baseline: { query: "Frankfurt", limit: 5 },
        },
        {
          datatype: "station-meta",
          endpoint: "https://meteostat.p.rapidapi.com/stations/meta",
          docs: ["https://dev.meteostat.net/api/stations/meta.html"],
          note: "Not in HydroLang: station lookup by id/WMO/ICAO (what find-stations can no longer do by name).",
          params: [
            { name: "id" },
            { name: "wmo" },
            { name: "icao" },
          ],
          baseline: { id: "10637" },
          oneOf: [{ name: "station", alternatives: [{ id: "10637" }, { wmo: "10637" }, { icao: "EDDF" }] }],
        },
        {
          datatype: "bulkdata",
          endpoint: "https://data.meteostat.net/{granularity}/{year}/{station}.csv.gz",
          docs: ["https://dev.meteostat.net/data/timeseries/daily", "https://dev.meteostat.net/data/bulk"],
          note:
            "NO KEY (beta). One gzip CSV per station-year; monthly is one file per station (no year). HydroLang's bulk.meteostat.net " +
            "base alone is not a file; its example bulk.meteostat.net/daily/10382.csv.gz -> 404 (legacy bulk.meteostat.net/v2/daily/{station}.csv.gz still served).",
          params: [
            { name: "station", required: true, samples: ["72502"] },
            {
              name: "granularity",
              required: true,
              enum: ["hourly", "daily", "monthly"],
              note: "Path segment.",
              // The monthly file has no year segment: blank the baseline's year ("" is unsent).
              with: { monthly: { year: "" } },
            },
            { name: "year", note: "Required for hourly and daily, refused for monthly." },
          ],
          baseline: { station: "10637", granularity: "daily", year: "2024" },
          extra: [
            { id: "monthly-with-year", desc: "monthly with a year is refused (no such file)", params: { granularity: "monthly" }, expect: "reject" },
            { id: "daily-without-year", desc: "daily without a year is refused", params: { station: "10637", granularity: "daily" }, replace: true, expect: "reject" },
            { id: "bad-station", desc: "unknown station -> 404", params: { station: "00000" }, expect: "reject" },
          ],
        },
      ],
    },
  ],
};
