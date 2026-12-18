import type { DomainSpec } from "../lib/spec.ts";

// Several vendors here keep only a rolling window (DWD NWP: latest run per cycle hour;
// DWD radar: ~48 h; FMI observations: 168 h per query), so those baselines are built
// relative to "now". Everything else is a fixed, live-verified value (2026-09-25).
const HOUR = 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const isoZ = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;
const hoursAgo = (h: number) => new Date(Math.floor((Date.now() - h * HOUR) / HOUR) * HOUR);
/** Latest model run at least `lagH` hours old on a `stepH`-hour cycle (DWD publishes ~3-4 h after run time). */
function nwpRun(stepH: number, lagH: number): { date: string; run: string } {
  const t = new Date(Date.now() - lagH * HOUR);
  return { date: ymd(t), run: pad(Math.floor(t.getUTCHours() / stepH) * stepH) };
}
/** For each run hour, the date its latest published run is from: today once today's run
 *  is at least `lagH` hours old, else yesterday (each run dir holds only its latest run).
 *  Observed 2026-09-25 17:45 UTC: ICON global 12Z and ICON-D2 15Z were already up, so
 *  global/EU publish within ~4 h. D2 is faster: on 2026-09-28 its 15Z was up by 16:10 UTC,
 *  replacing the day before's 15Z, so a 2 h lag asked for a run already gone. */
function runDates(runs: string[], lagH: number): Record<string, { date: string }> {
  const t = new Date(Date.now() - lagH * HOUR);
  const yesterday = new Date(t.getTime() - 24 * HOUR);
  return Object.fromEntries(runs.map((r) => [r, { date: ymd(t.getUTCHours() >= Number(r) ? t : yesterday) }]));
}
const iconGlobal = nwpRun(6, 6);
const iconD2 = nwpRun(3, 4);
/** A radar timestamp ~30 min old, on the 5-minute grid. */
const radarTime = isoZ(new Date(Math.floor((Date.now() - 30 * 60_000) / 300_000) * 300_000));
/** A 3-hour window two days back (inside FMI's 168 h and KNMI's recent data). */
const winStart = isoZ(hoursAgo(50));
const winEnd = isoZ(hoursAgo(47));

export const europeNorth: DomainSpec = {
  domain: "europe-north",
  sources: [
    // ---------------------------------------------------------------- DWD (discovery-only)
    {
      source: "dwd",
      find: [
        { variable: "precipitation", region: "Germany" },
        { variable: "weather forecast", region: "Germany" },
        { variable: "radar", region: "Germany" },
      ],
      endpoints: [
        {
          datatype: "icon-global",
          endpoint:
            "https://opendata.dwd.de/weather/nwp/icon/grib/{run}/{parameter}/icon_global_icosahedral_single-level_{date}{run}_{time}_{parameterUpper}.grib2.bz2",
          docs: ["https://opendata.dwd.de/README.txt", "https://www.dwd.de/opendata", "https://opendata.dwd.de/weather/nwp/icon/grib/"],
          note: "File server: each run dir keeps only the latest run for that cycle hour (~24 h). One file is ~3 MB (global icosahedral, bz2).",
          params: [
            {
              name: "run",
              required: true,
              enum: ["00", "06", "12", "18"],
              // 2.75 h: a run starts replacing the previous one about 2.5 h after its time, and step
              // 000 is there by then (at 4 h, 21:10 UTC asked for yesterday's already-replaced 18Z).
              with: runDates(["00", "06", "12", "18"], 2.75),
              note: "Only the latest run per cycle exists; a not-yet-published run 404s.",
            },
            { name: "parameter", required: true, samples: ["tot_prec", "pmsl", "relhum_2m", "u_10m"], note: "Lowercase directory name." },
            { name: "parameterUpper", example: "T_2M", note: "Uppercase filename token; HydroLang derives it from parameter when absent." },
            { name: "time", required: true, samples: ["006", "024", "120"], note: "Forecast hour 000-078 hourly, then 3-hourly to 180." },
            { name: "date", required: true, note: "YYYYMMDD of the run; only the current run is on the server." },
          ],
          baseline: { run: iconGlobal.run, parameter: "t_2m", time: "000", date: iconGlobal.date },
          extra: [{ id: "stale-date", desc: "a run no longer on the server (2023-10-25)", params: { date: "20231025" }, expect: "reject" }],
        },
        {
          datatype: "icon-eu",
          endpoint:
            "https://opendata.dwd.de/weather/nwp/icon-eu/grib/{run}/{parameter}/icon-eu_europe_regular-lat-lon_single-level_{date}{run}_{time}_{parameterUpper}.grib2.bz2",
          docs: ["https://opendata.dwd.de/weather/nwp/icon-eu/grib/", "https://www.dwd.de/opendata"],
          note: "Runs 00/03/.../21 exist on the server; 00/06/12/18 run to +120 h. ~1 MB per file.",
          params: [
            { name: "run", required: true, enum: ["00", "06", "12", "18"], with: runDates(["00", "06", "12", "18"], 2.75) },
            { name: "parameter", required: true, samples: ["tot_prec", "pmsl", "u_10m"] },
            { name: "parameterUpper", example: "T_2M" },
            { name: "time", required: true, samples: ["001", "048"], note: "000-078 hourly, then 3-hourly to 120." },
            { name: "date", required: true },
          ],
          baseline: { run: iconGlobal.run, parameter: "t_2m", time: "000", date: iconGlobal.date },
        },
        {
          datatype: "icon-d2",
          endpoint:
            "https://opendata.dwd.de/weather/nwp/icon-d2/grib/{run}/{parameter}/icon-d2_germany_regular-lat-lon_single-level_{date}{run}_{time}_2d_{parameter}.grib2.bz2",
          docs: ["https://opendata.dwd.de/weather/nwp/icon-d2/grib/", "https://www.dwd.de/opendata"],
          note: "3-hourly runs, +48 h. ~1 MB per file.",
          params: [
            {
              name: "run",
              required: true,
              enum: ["00", "03", "06", "09", "12", "15", "18", "21"],
              with: runDates(["00", "03", "06", "09", "12", "15", "18", "21"], 1.5),
            },
            { name: "parameter", required: true, samples: ["tot_prec", "pmsl"] },
            { name: "time", required: true, samples: ["002", "024"], note: "000-048." },
            { name: "date", required: true },
          ],
          baseline: { run: iconD2.run, parameter: "t_2m", time: "000", date: iconD2.date },
        },
        {
          datatype: "mosmix",
          endpoint: "https://opendata.dwd.de/weather/local_forecasts/mos/MOSMIX_L/single_stations/{station}/kml/MOSMIX_L_LATEST_{station}.kmz",
          docs: ["https://opendata.dwd.de/weather/local_forecasts/mos/", "https://www.dwd.de/EN/ourservices/met_application_mosmix/met_application_mosmix.html"],
          params: [{ name: "station", required: true, samples: ["10865", "10637", "10147"], note: "MOSMIX station id (WMO-style)." }],
          baseline: { station: "10382" },
          extra: [{ id: "bad-station", desc: "nonexistent station", params: { station: "99999" }, expect: "reject" }],
        },
        {
          datatype: "radar-composite",
          endpoint: "https://opendata.dwd.de/weather/radar/composite/{product}/",
          docs: ["https://opendata.dwd.de/weather/radar/composite/"],
          note:
            "~48 h retention, 5-min steps. HydroLang's filename patterns for rv (DE1200_RV...) and pg (PAAH21EDZW...) are stale: " +
            "the server now serves composite_rv_YYYYMMDD_HHMM.tar and raa00-pg_bfr26-YYMMDDHHMM-dwd---bufr.",
          params: [
            { name: "product", required: true, enum: ["wn", "hx", "rs", "rv", "dmax", "hg", "vii", "hymecng", "pg"] },
            { name: "date", required: true, echo: false, note: "ISO time; rewritten into the filename (YYYYMMDD_HHMM)." },
          ],
          baseline: { product: "wn", date: radarTime },
        },
        {
          // Not in HydroLang: the CDC station archive is DWD's main observation product.
          datatype: "cdc-daily-kl",
          endpoint:
            "https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/kl/recent/tageswerte_KL_{station}_akt.zip",
          docs: ["https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/kl/recent/"],
          note: "Added (not in HydroLang): daily climate (KL) station observations, last ~500 days, zipped CSV (~40 KB).",
          params: [{ name: "station", required: true, samples: ["01766", "03379"], note: "5-digit DWD station id." }],
          baseline: { station: "00433" },
          extra: [{ id: "bad-station", desc: "nonexistent station", params: { station: "00000" }, expect: "reject" }],
        },
      ],
    },

    // ---------------------------------------------------------------- KNMI (key-gated, executable)
    {
      source: "knmi",
      requiresKey: true,
      find: [
        { variable: "weather observations", region: "Netherlands" },
        { variable: "earthquake", region: "Netherlands" },
      ],
      hosts: [
        {
          host: "api.dataplatform.knmi.nl",
          concurrency: 1,
          minIntervalMs: 3600,
          basis: "developer.dataplatform.knmi.nl/open-data-api + /edr-api: registered key 200 req/s, quota 1000 req/hour -> 1 per 3.6 s",
        },
      ],
      endpoints: [
        {
          datatype: "dataset-files",
          endpoint: "https://api.dataplatform.knmi.nl/open-data/v1/datasets/{datasetName}/versions/{version}/files",
          docs: ["https://developer.dataplatform.knmi.nl/open-data-api"],
          note: "Header 'Authorization: <key>' (Open Data API key). Lists files only; download is /files/{filename}/url.",
          params: [
            { name: "datasetName", required: true },
            { name: "version", required: true },
            { name: "maxKeys", example: 5, note: "Default 10, server caps at 1000." },
            { name: "orderBy", enum: ["filename", "lastModified", "created"] },
            { name: "sorting", enum: ["asc", "desc"] },
            { name: "begin", example: "KMDS__OPER_P___10M_OBS_L2_202509010000.nc", note: "Filename or timestamp to start at." },
            { name: "end", example: "KMDS__OPER_P___10M_OBS_L2_202509020000.nc" },
            { name: "startAfterFilename", example: "KMDS__OPER_P___10M_OBS_L2_202509010000.nc", note: "Legacy paging param, still honoured." },
          ],
          baseline: { datasetName: "10-minute-in-situ-meteorological-observations", version: "1.0" },
          extra: [
            { id: "hourly", desc: "hourly in-situ observations", params: { datasetName: "hourly-in-situ-meteorological-observations", version: "1.0" } },
            { id: "rd1", desc: "gridded daily precipitation Rd1 v5", params: { datasetName: "Rd1", version: "5" } },
            { id: "radar", desc: "radar reflectivity composites v2.0", params: { datasetName: "radar_reflectivity_composites", version: "2.0" } },
            {
              id: "hydrolang-example",
              desc: "HydroLang's example dataset (Actuele10mindataKNMIstations v2; frozen since 2025-09-29, still listable)",
              params: { datasetName: "Actuele10mindataKNMIstations", version: "2" },
            },
            { id: "bad-dataset", desc: "nonexistent dataset", params: { datasetName: "no-such-dataset", version: "1" }, expect: "reject" },
            { id: "bad-orderBy", desc: "invalid orderBy (vendor 400)", params: { orderBy: "bogus" }, expect: "reject" },
          ],
        },
        {
          // Not in HydroLang: the only way to reach a listed file's bytes.
          datatype: "dataset-file-url",
          endpoint: "https://api.dataplatform.knmi.nl/open-data/v1/datasets/{datasetName}/versions/{version}/files/{filename}/url",
          docs: ["https://developer.dataplatform.knmi.nl/open-data-api"],
          note: "Added (not in HydroLang): returns a temporary S3 download URL for one file.",
          params: [
            { name: "datasetName", required: true },
            { name: "version", required: true },
            { name: "filename", required: true },
          ],
          baseline: {
            datasetName: "10-minute-in-situ-meteorological-observations",
            version: "1.0",
            filename: "KMDS__OPER_P___10M_OBS_L2_201201010000.nc",
          },
        },
        {
          datatype: "edr-query",
          endpoint: "https://api.dataplatform.knmi.nl/edr/v1/collections/{collectionId}/position",
          docs: ["https://developer.dataplatform.knmi.nl/edr-api", "https://api.dataplatform.knmi.nl/edr/v1/openapi.json"],
          note:
            "EDR needs its own key (separate registration from the Open Data API key), read from HYDRO_KEY_KNMI_EDR; an Open Data key " +
            "gets 403 here. Live-verified 2026-09-28. HydroLang's example collection " +
            "harmonie_arome_cy43_p1 is not an EDR collection (only in-situ obs have /position; Tg1/Rd1/... are /cube only).",
          params: [
            {
              name: "collectionId",
              required: true,
              samples: ["hourly-in-situ-meteorological-observations", "daily-in-situ-meteorological-observations"],
              // Daily values are stamped 00:00 UTC: the baseline's few-hour window holds none (404).
              with: { "daily-in-situ-meteorological-observations": { datetime: "2025-09-01T00:00:00Z/2025-09-07T00:00:00Z" } },
            },
            { name: "coords", required: true, note: "WKT, e.g. POINT(5.1797 52.0989) (De Bilt)." },
            { name: "datetime", note: "RFC 3339 instant or interval a/b; '..' for open ends." },
            { name: "parameter-name", example: "ta", note: "Comma list; valid names in the collection metadata." },
            { name: "standard_name", example: "air_temperature" },
            { name: "f", enum: ["CoverageJSON", "netCDF4"] },
          ],
          baseline: {
            collectionId: "10-minute-in-situ-meteorological-observations",
            coords: "POINT(5.1797 52.0989)",
            datetime: `${winStart}/${winEnd}`,
          },
          extra: [
            { id: "hydrolang-collection", desc: "HydroLang's example collection (not an EDR collection)", params: { collectionId: "harmonie_arome_cy43_p1" }, expect: "reject" },
          ],
        },
        {
          datatype: "seismology-event",
          endpoint: "http://rdsa.knmi.nl/fdsnws/event/1/query",
          docs: ["https://rdsa.knmi.nl/fdsnws/event/1/", "https://rdsa.knmi.nl/fdsnws/event/1/application.wadl", "https://www.fdsn.org/webservices/"],
          note: "FDSN event 1.2 (SeisComP); no key needed. No match answers 204 with an empty body.",
          params: [
            { name: "starttime", note: "ISO 8601." },
            { name: "endtime" },
            { name: "minmag", vendorName: "minmagnitude", example: 1.5, note: "FDSN alias minmag accepted." },
            { name: "maxmag", vendorName: "maxmagnitude", example: 3 },
            { name: "format", enum: ["xml", "text"], note: "xml = QuakeML." },
            { name: "minlatitude", example: 50.7 },
            { name: "maxlatitude", example: 53.7 },
            { name: "minlongitude", example: 3.3 },
            { name: "maxlongitude", example: 7.3 },
            { name: "limit", example: 5 },
            { name: "orderby", enum: ["time", "time-asc", "magnitude", "magnitude-asc"] },
            { name: "eventtype", example: "earthquake" },
            // Spec fix (phase 2): the radius extra case below uses these, and the FDSN event
            // WADL documents them; they were missing from the param list. No examples: they
            // only make sense together (the radius case exercises them).
            { name: "latitude", note: "Circle centre, with longitude and maxradius." },
            { name: "longitude" },
            { name: "minradius", note: "Degrees." },
            { name: "maxradius", note: "Degrees." },
          ],
          baseline: { starttime: "2024-06-01", endtime: "2024-06-30" },
          extra: [
            // Spec fix (phase 2): June 2024 has no events within 1 deg of Groningen (vendor 204,
            // checked with curl); January 2024 has several (Luddeweer, Zuidbroek, Wildervank).
            {
              id: "radius",
              desc: "circle around Groningen",
              params: { latitude: 53.3, longitude: 6.8, maxradius: 1, starttime: "2024-01-01", endtime: "2024-01-31" },
            },
            { id: "bad-format", desc: "invalid format (vendor 400)", params: { format: "bogus" }, expect: "reject" },
            { id: "reversed-dates", desc: "starttime after endtime (vendor 204 no data)", params: { starttime: "2024-06-30", endtime: "2024-06-01" }, expect: "reject" },
          ],
        },
        {
          datatype: "seismology-station",
          endpoint: "http://rdsa.knmi.nl/fdsnws/station/1/query",
          docs: ["https://rdsa.knmi.nl/fdsnws/station/1/", "https://rdsa.knmi.nl/fdsnws/station/1/application.wadl"],
          note: "FDSN station 1.1; no key needed. level=response for a whole network is very large, so the baseline names a station.",
          params: [
            { name: "network", note: "NL (Netherlands), NA (Caribbean NL), ..." },
            { name: "station", samples: ["ALK1", "ANDK"], note: "HGN Heimansgroeve (broadband), ALK1/ANDK accelerometers." },
            { name: "level", enum: ["network", "station", "channel", "response"] },
            { name: "format", enum: ["xml", "text"], note: "text is not valid with level=response." },
            { name: "channel", example: "BHZ" },
            { name: "starttime", example: "2020-01-01" },
          ],
          baseline: { network: "NL", station: "HGN" },
          extra: [
            { id: "bad-network", desc: "nonexistent network (vendor 204)", params: { network: "XX" }, expect: "reject" },
            { id: "bad-level", desc: "invalid level (vendor 400)", params: { level: "bogus" }, expect: "reject" },
          ],
        },
      ],
    },

    // ---------------------------------------------------------------- MET Norway (executable)
    {
      source: "metno",
      find: [
        { variable: "temperature forecast", region: "Norway" },
        { variable: "wave height", region: "Norway" },
      ],
      hosts: [
        {
          host: "api.met.no",
          concurrency: 2,
          minIntervalMs: 250,
          basis:
            "api.met.no/doc/TermsOfService: identifying User-Agent required (403 otherwise); 'Anything over 20 requests/second per application (total, not per client) requires special agreement'; truncate coords to 4 decimals",
        },
      ],
      endpoints: [
        {
          datatype: "locationforecast-compact",
          endpoint: "https://api.met.no/weatherapi/locationforecast/2.0/compact",
          docs: ["https://api.met.no/weatherapi/locationforecast/2.0/documentation", "https://api.met.no/doc/TermsOfService"],
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            { name: "altitude", example: 10, note: "Ground height, whole metres." },
          ],
          baseline: { lat: 59.91, lon: 10.75 },
          extra: [{ id: "bad-lat", desc: "latitude out of range (vendor 400)", params: { lat: 99 }, expect: "reject" }],
        },
        {
          datatype: "locationforecast-complete",
          endpoint: "https://api.met.no/weatherapi/locationforecast/2.0/complete",
          docs: ["https://api.met.no/weatherapi/locationforecast/2.0/documentation"],
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            { name: "altitude", example: 10 },
          ],
          baseline: { lat: 59.91, lon: 10.75 },
          extra: [{ id: "bad-lat", desc: "latitude out of range (vendor 400)", params: { lat: 99 }, expect: "reject" }],
        },
        {
          datatype: "oceanforecast",
          endpoint: "https://api.met.no/weatherapi/oceanforecast/2.0/complete",
          docs: ["https://api.met.no/weatherapi/oceanforecast/2.0/documentation"],
          note: "NW-European seas only. Near-coast points snap to the nearest sea point; inland points return 200 with meta.error and no timeseries.",
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
          ],
          baseline: { lat: 60.1, lon: 5 },
          extra: [
            { id: "inland", desc: "HydroLang's example point is inland (200, meta.error 'no data', empty timeseries)", params: { lat: 60.1, lon: 9.58 }, expect: "reject" },
            { id: "outside", desc: "outside the model area (vendor 422)", params: { lat: 40, lon: -100 }, expect: "reject" },
          ],
        },
        {
          datatype: "nowcast",
          endpoint: "https://api.met.no/weatherapi/nowcast/2.0/complete",
          docs: ["https://api.met.no/weatherapi/nowcast/2.0/documentation"],
          note: "Nordic area only (NO/SE/FI/DK); 2 h ahead, 5-min updates.",
          params: [
            { name: "lat", required: true },
            { name: "lon", required: true },
            { name: "altitude", example: 10, note: "Documented by the vendor; HydroLang omits it." },
          ],
          baseline: { lat: 59.91, lon: 10.75 },
          extra: [{ id: "outside", desc: "outside the Nordic area (vendor 422)", params: { lat: 40, lon: -100 }, expect: "reject" }],
        },
      ],
    },

    // ---------------------------------------------------------------- SMHI (discovery-only)
    {
      source: "smhi",
      find: [
        { variable: "discharge", region: "Sweden" },
        { variable: "temperature", region: "Sweden" },
        { variable: "sea level", region: "Sweden" },
      ],
      endpoints: [
        {
          datatype: "met-obs",
          endpoint: "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/{parameter}/station/{station}/period/{period}/data.json",
          docs: ["https://opendata.smhi.se/metobs/introduction", "https://opendata-download-metobs.smhi.se/api/version/1.0.json"],
          note:
            "corrected-archive exists only as data.csv; HydroLang's template hard-codes data.json (404). HydroLang's example station 98210 is inactive.",
          params: [
            { name: "parameter", required: true, samples: ["6", "7", "9"], note: "1 air temp hourly, 6 RH, 7 precip 1 h, 9 pressure; list at /parameter.json." },
            { name: "station", required: true, samples: ["97400", "78400", "52350"] },
            { name: "period", required: true, enum: ["latest-hour", "latest-day", "latest-months", "corrected-archive"] },
          ],
          baseline: { parameter: "1", station: "98230", period: "latest-hour" },
          extra: [
            { id: "bad-station", desc: "nonexistent station (vendor 404)", params: { station: "00000" }, expect: "reject" },
            { id: "bad-period", desc: "invalid period (vendor 404)", params: { period: "bogus" }, expect: "reject" },
          ],
        },
        {
          datatype: "met-forecast",
          endpoint: "https://opendata-download-metfcst.smhi.se/api/category/pmp3g/version/2/geotype/point/lon/{lon}/lat/{lat}/data.json",
          docs: ["https://opendata.smhi.se/metfcst/snow1gv1", "https://github.com/home-assistant/core/issues/166935"],
          status: "retired",
          note: "PMP3g v2 shut down 2026-03-31 (404 since); replaced by SNOW1g v1 (met-forecast-snow1g below).",
          params: [
            { name: "lon", required: true },
            { name: "lat", required: true },
          ],
          baseline: { lon: 16.158, lat: 58.5812 },
        },
        {
          // Replacement for the retired pmp3g datatype.
          datatype: "met-forecast-snow1g",
          endpoint: "https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/{lon}/lat/{lat}/data.json",
          docs: ["https://opendata.smhi.se/metfcst/snow1gv1"],
          note: "Added (not in HydroLang): SNOW1g v1 point forecast; Nordic grid, snaps to the nearest grid point; outside the grid 404s.",
          params: [
            { name: "lon", required: true },
            { name: "lat", required: true },
            { name: "parameters", example: "air_temperature", note: "Comma list filter (live-checked; docs page is JS-only)." },
          ],
          baseline: { lon: 16.158, lat: 58.5812 },
          extra: [{ id: "outside", desc: "outside the forecast grid (vendor 404)", params: { lon: -100, lat: 40 }, expect: "reject" }],
        },
        {
          datatype: "hydro-obs",
          endpoint: "https://opendata-download-hydroobs.smhi.se/api/version/1.0/parameter/{parameter}/station/{station}/period/{period}/data.json",
          docs: ["https://opendata.smhi.se/hydroobs/introduction", "https://opendata-download-hydroobs.smhi.se/api/version/1.0.json"],
          note:
            "Periods offered vary per parameter (1 daily Q: latest-day, corrected-archive; 2 15-min Q: latest-hour, latest-day, corrected-archive ~70 MB). " +
            "HydroLang's example station 2266 does not exist.",
          params: [
            { name: "parameter", required: true, samples: ["1"], note: "1 Q daily, 2 Q 15-min, 3 water level, 4 water temp; list at /version/1.0.json." },
            { name: "station", required: true },
            { name: "period", required: true, samples: ["latest-hour"], note: "latest-hour | latest-day | latest-months | corrected-archive, per parameter." },
          ],
          baseline: { parameter: "2", station: "2357", period: "latest-day" },
          extra: [
            { id: "daily-archive", desc: "daily discharge, corrected archive (~770 KB)", params: { parameter: "1", period: "corrected-archive" } },
            { id: "hydrolang-example", desc: "HydroLang's example station 2266 (does not exist)", params: { parameter: "1", station: "2266" }, expect: "reject" },
          ],
        },
        {
          datatype: "ocean-obs",
          endpoint: "https://opendata-download-ocobs.smhi.se/api/version/1.0/parameter/{parameter}/station/{station}/period/{period}/data.json",
          docs: ["https://opendata.smhi.se/ocobs/introduction", "https://opendata-download-ocobs.smhi.se/api/version/1.0.json"],
          params: [
            // Spec fix (phase 2): parameters 5 and 6 offer only latest-day and corrected-archive
            // (GET /parameter/5/station/35101.json), so as samples on the latest-hour baseline
            // they 404; they are exercised as extra cases with period latest-day instead.
            { name: "parameter", required: true, note: "13 sea level minute, 6 sea level, 5 sea temp; list at /version/1.0.json." },
            { name: "station", required: true, samples: ["35109"] },
            { name: "period", required: true, samples: ["latest-day"], note: "latest-hour | latest-day | corrected-archive, per parameter." },
          ],
          // Arkö (2545): 35101 went quiet on 2026-10-01 and its latest-hour then 404s, though the
          // station list still calls it active.
          baseline: { parameter: "13", station: "2545", period: "latest-hour" },
          extra: [
            { id: "bad-station", desc: "nonexistent station (vendor 404)", params: { station: "00000" }, expect: "reject" },
            { id: "sea-temp", desc: "sea temperature (parameter 5), latest day", params: { parameter: "5", period: "latest-day" } },
            { id: "sea-level-hourly", desc: "sea level (parameter 6), latest day", params: { parameter: "6", period: "latest-day" } },
          ],
        },
      ],
    },

    // ---------------------------------------------------------------- FMI (uncatalogued)
    {
      source: "fmi",
      find: [
        { variable: "temperature", region: "Finland" },
        { variable: "solar radiation", region: "Finland" },
      ],
      hosts: [
        {
          host: "opendata.fmi.fi",
          concurrency: 1,
          minIntervalMs: 600,
          basis: "en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services: download 20000 req/day, download+view 600 req per 5 min (2/s)",
        },
      ],
      endpoints: [
        {
          datatype: "wfs-simple",
          endpoint: "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=GetFeature",
          docs: [
            "https://en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services",
            "https://en.ilmatieteenlaitos.fi/open-data-manual-wfs-examples-and-guidelines",
            "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=DescribeStoredQueries&storedquery_id=fmi::observations::weather::simple",
          ],
          note: "No key. Observation queries allow at most 168 h per request (vendor 400). GML out.",
          params: [
            {
              name: "storedquery_id",
              required: true,
              samples: ["fmi::forecast::edited::weather::scandinavia::point::simple", "fmi::forecast::harmonie::surface::point::simple"],
            },
            { name: "place" },
            { name: "fmisid" },
            { name: "bbox" },
            { name: "wmo" },
            { name: "parameters", example: "temperature", note: "Comma list; unknown names 400." },
            { name: "starttime", example: winStart },
            // Spec fix (phase 2): endtime alone (47 h ago) precedes the default starttime and
            // FMI answers 400; the `window` extra case sends it with starttime.
            { name: "endtime" },
            { name: "timestep", example: 60, note: "Minutes." },
            { name: "maxlocations", example: 1 },
          ],
          baseline: { storedquery_id: "fmi::observations::weather::simple", place: "Helsinki", parameters: "temperature" },
          oneOf: [
            {
              name: "location",
              alternatives: [{ place: "Helsinki" }, { fmisid: 100971 }, { wmo: 2978 }, { bbox: "24.8,60.1,25.1,60.3" }],
            },
          ],
          extra: [
            { id: "window", desc: "explicit 3 h window", params: { starttime: winStart, endtime: winEnd } },
            {
              id: "daily",
              desc: "daily observations stored query",
              params: { storedquery_id: "fmi::observations::weather::daily::simple", place: "Helsinki", starttime: isoZ(hoursAgo(96)), endtime: winEnd },
              replace: true,
            },
            { id: "too-long", desc: "more than 168 h (vendor 400)", params: { starttime: isoZ(hoursAgo(400)), endtime: winEnd }, expect: "reject" },
            { id: "bad-place", desc: "unknown place (vendor 400)", params: { place: "Nowhereville123" }, expect: "reject" },
            { id: "bad-parameter", desc: "unknown parameter (vendor 400)", params: { parameters: "bogusparam" }, expect: "reject" },
          ],
        },
        {
          datatype: "airquality-forecast",
          endpoint: "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=GetFeature&storedquery_id=fmi::forecast::enfuser::airquality::helsinki-metropolitan::grid",
          docs: [
            "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=DescribeStoredQueries&storedquery_id=fmi::forecast::enfuser::airquality::helsinki-metropolitan::grid",
          ],
          note: "ENFUSER grid, Helsinki metropolitan area only.",
          params: [
            { name: "bbox", note: "lon,lat,lon,lat." },
            { name: "parameters", samples: ["AQIndex", "NO2Concentration", "PM25Concentration"] },
            { name: "starttime" },
            { name: "endtime" },
          ],
          baseline: { bbox: "24.5,60.1,25.5,60.3" },
        },
        {
          datatype: "radiation-obs",
          endpoint: "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=GetFeature&storedquery_id=fmi::observations::radiation::multipointcoverage",
          docs: [
            "https://opendata.fmi.fi/wfs?service=WFS&version=2.0.0&request=DescribeStoredQueries&storedquery_id=fmi::observations::radiation::multipointcoverage",
          ],
          note: "This stored query takes fmisid, not place: HydroLang's `place` is silently ignored (returns all 7 stations).",
          params: [
            { name: "fmisid", samples: [101004], note: "101932 Sodankylä Tähtelä, 101004 Helsinki Kumpula." },
            { name: "parameters", samples: ["GLOB_1MIN", "DIFF_1MIN"] },
            { name: "starttime", example: winStart },
            // Spec fix (phase 2): endtime alone (47 h ago) is before the default starttime
            // (now - 12 h), which FMI rejects (400 "start time is later than the end time");
            // it is exercised with starttime in the `window` extra case.
            { name: "endtime" },
            { name: "timestep", example: 10 },
          ],
          baseline: { fmisid: 101932 },
          extra: [{ id: "window", desc: "explicit 3 h window", params: { starttime: winStart, endtime: winEnd } }],
        },
      ],
    },
  ],
};
