import type { DomainSpec, EndpointSpec, HostLimit, ParamValue } from "../lib/spec.ts";

// api.weather.gov keeps only ~7 days of station observations (live-checked 2026-09-25:
// a window 7+ days back returns an empty FeatureCollection), and /alerts covers the past
// seven days, so those baselines are relative to the run.
const day = (daysAgo: number, time = "00:00:00") => `${new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10)}T${time}Z`;

// NCEP web services (nomads, mrms): "The usage policy will restrict individual user access
// to 120 hits/minute" — cumulative across ncep.noaa.gov sites, HEAD and GET alike.
const NCEP_BASIS = "120 hits/min per user across NCEP web services (https://www.weather.gov/media/notification/pdf2/scn21-32nomad_changes.pdf)";
const NCEP_HOSTS: HostLimit[] = [
  { host: "nomads.ncep.noaa.gov", concurrency: 2, minIntervalMs: 500, basis: NCEP_BASIS },
  { host: "mrms.ncep.noaa.gov", concurrency: 2, minIntervalMs: 500, basis: NCEP_BASIS },
];

// ---------------------------------------------------------------------------------------
// Gridded products (nwm HydroLang datatypes, hrrr, mrms, nldas, aorc). HydroLang declares
// these with `endpoint: null` and its own abstract params (dataset/variables/bbox/...); the
// vendor side is a file store (S3 Zarr, S3/NOMADS GRIB2, S3 NetCDF). The params below are
// HydroLang's names (what the tool takes), with enums corrected to what actually exists in
// the store. `endpoint` is the real object URL template.

const NWM_DATASETS = [
  "nwm-retrospective-3-0-pds",
  "nwm-retrospective-2-1-zarr-pds",
  "nwm-retrospective-2-1-pds",
  "nwm-retrospective-2-0-pds",
  "nwm-retrospective-1-2-pds",
];
const NWM_DOCS = [
  "https://registry.opendata.aws/nwm-archive/",
  "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/index.html",
  "https://noaa-nwm-retrospective-2-1-zarr-pds.s3.amazonaws.com/index.html",
];
const NWM_ZARR = "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr/{product}.zarr";
const NWM_GEOGRID = "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/geo_em_CONUS.nc";
/** The geogrid's fields on the model's own cells that say what they are (its other variables are on staggered grids,
 *  split by category, or described as "something"). */
const NWM_GEOGRID_FIELDS = [
  "LU_INDEX", "SCT_DOM", "SCB_DOM", "HGT_M", "SOILTEMP", "SLOPECAT", "LANDMASK", "LAKE_DEPTH", "SNOALB", "VAR_SSO",
  "GREENFRAC", "LAI12M", "ALBEDO12M", "XLAT_M", "XLONG_M", "COSALPHA", "SINALPHA",
  // From the model's setup file beside the geogrid, wrfinput_CONUS.nc (NetCDF4), on the same grid.
  "TMN", "SHDMAX",
];
const NWM_ZARR_NOTE =
  "v3.0 CONUS chrtout.zarr: streamflow/velocity/q_lateral/qSfcLatRunoff/qBucket/qBtmVertRunoff, shape [385704 h, 2776734 reaches], " +
  "chunks [672, 30000] int32 zstd; time from 1979-02-01T01Z to 2023-02-01. v2.1 zarr has only streamflow/velocity (to 2020-12-31). " +
  "Smallest access: read feature_id (one 2.7M-element chunk), then the one 672h x 30000-reach chunk holding the reach — no server-side subsetting. " +
  "HydroLang omits v3.0 from its dataset table though its own examples name it.";

const AORC_DOCS = ["https://registry.opendata.aws/noaa-nws-aorc/", "https://hydrology.nws.noaa.gov/aorc-historic/"];
const AORC_VARS = [
  "APCP_surface",
  "DLWRF_surface",
  "DSWRF_surface",
  "PRES_surface",
  "SPFH_2maboveground",
  "TMP_2maboveground",
  "UGRD_10maboveground",
  "VGRD_10maboveground",
];
const AORC_NOTE =
  "One Zarr store per year, 1979.zarr..2025.zarr (HydroLang says 1979-2020). Each var [8784, 4201, 8401] int16 zstd, chunks [144 h, 128, 256]; " +
  "smallest access is one chunk (6 days x ~3.5 x 7 km-cells tile, a few MB) plus the latitude/longitude coordinate chunks.";

const NLDAS_DOCS = [
  "https://ldas.gsfc.nasa.gov/nldas/v3",
  "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/hourly/NLDAS_FOR0010.README.txt",
  "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/daily/NLDAS_FOR0010.README.txt",
];
const NLDAS_VARS = ["Tair", "Qair", "PSurf", "Wind_N", "Wind_E", "LWdown", "SWdown", "Rainf"];
// Spec correction (phase 2b, live 2026-09-25): the daily files do hold Tair_max and Tair_min
// (daily extremes, K). NASA's kerchunk references list them with byte ranges into
// NLDAS_FOR0010_D.A*.030.beta.nc (virtual/nldas3_daily.parq/Tair_max/refs.*.parq), and a read
// of 2015-06-01..03 at New York gives 293.8, 288.0, 292.8 K. The README omits them; the hourly
// and monthly files don't have them.
const NLDAS_DAILY_VARS = [...NLDAS_VARS, "Tair_max", "Tair_min"];
const NLDAS_DAILY_ONLY = { Tair_max: { dataset: "nldas-3-daily" }, Tair_min: { dataset: "nldas-3-daily" } };
const NLDAS_NOTE =
  "NLDAS-3 beta, 2001-01-01..2023-12-31 (HydroLang says 1979-2020). Files: hourly/YYYYMM/NLDAS_FOR0010_H.AYYYYMMDD.030.beta.nc (ONE file per day, " +
  "24 steps, ~13 GB), daily/YYYYMM/..._D.AYYYYMMDD.030.beta.nc (~680 MB), monthly/YYYY/..._M.AYYYYMM.030.beta.nc (~584 MB). " +
  "Every URL HydroLang builds 404s (hour in the name, missing .030, monthly dir YYYYMM). Grid 11700 x 6500 at 0.01 deg, not 7000 x 5300. " +
  "Nothing is small as a file; smallest access is HDF5 chunk byte-ranges ([6 h, 500, 900] float32 zlib) via the kerchunk refs " +
  "virtual/nldas3_hourly.parq or the icechunk store virtual-zarr-store/NLDAS-3-icechunk.";

const HRRR_DOCS = [
  "https://rapidrefresh.noaa.gov/hrrr/",
  "https://registry.opendata.aws/noaa-hrrr-pds/",
  "https://nomads.ncep.noaa.gov/gribfilter.php?ds=hrrr_2d",
];
const HRRR_NOTE =
  "Files hrrr.YYYYMMDD/conus/hrrr.tHHz.wrf{sfc|prs|nat|subh}fFF.grib2 (~140 MB each) with a .idx byte index. NOMADS keeps ~2 days; the archive " +
  "(2014-07-30 on) is AWS noaa-hrrr-bdp-pds, so HydroLang's 'hrrr-analysis' pointing at NOMADS can't reach history. HydroLang maps prs->wrfnat and " +
  "subh->wrfsfc (wrong). Smallest access: read .idx, HTTP Range one GRIB message (~1-2 MB, whole CONUS field); or NOMADS filter_hrrr_2d.pl " +
  "with var_/lev_/subregion= (1 KB for a 1-deg box, recent 2 days only). forecastHour 0-18 hourly, 0-48 at 00/06/12/18Z.";

const MRMS_DOCS = [
  "https://mrms.ncep.noaa.gov/",
  "https://registry.opendata.aws/noaa-mrms-pds/",
  "https://www.nssl.noaa.gov/projects/mrms/operational/tables.php",
];
const MRMS_NOTE =
  "Real-time: https://mrms.ncep.noaa.gov/2D/{product}/MRMS_{product}_00.00_YYYYMMDD-HHMMSS.grib2.gz (~24 h kept; HydroLang's '/data' base " +
  "redirects to the root and its QPE paths lack /2D). Archive: AWS noaa-mrms-pds from 2020-10-14 (HydroLang says 2014). Each step is one " +
  "gzipped whole-CONUS GRIB2 (0.7-1.6 MB) — gzip defeats byte ranges, so one time step = one file is the floor. Radar products are " +
  "stamped at irregular seconds (e.g. -000041), so a URL can't be built from a time; list the day's prefix first. No QPF product exists " +
  "(HydroLang's mrms-qpf); GaugeCorr_QPE_* ended with MRMS v12 (Oct 2020), replaced by MultiSensor_QPE_*_Pass1/Pass2.";

const formatParam = { name: "format", enum: ["json", "csv", "netcdf"], note: "HydroLang output format; the vendor serves only the stored file format." };

function nwmGridded(): EndpointSpec[] {
  const common = { endpoint: NWM_ZARR, docs: NWM_DOCS };
  // Spec correction (phase 2b, live 2026-09-25): s3://noaa-nwm-retrospective-2-0-pds and
  // s3://noaa-nwm-retrospective-1-2-pds answer NoSuchBucket. Per the AWS registry
  // (registry.opendata.aws/nwm-archive) v2.0 is s3://noaa-nwm-retro-v2-zarr-pds (channel output,
  // Zarr) + s3://noaa-nwm-retro-v2-0-pds (NetCDF), and v1.2 is s3://nwm-archive (hourly NetCDF).
  // Both end before the 2020 baselines (v2.0 1993-2018, v1.2 1993-2017), so those two enum
  // values run on an in-coverage date instead of expecting data that can't exist.
  const dataset = {
    name: "dataset",
    required: true,
    enum: NWM_DATASETS,
    note: "HydroLang's names. 2-1-pds is v2.1 as hourly NetCDF; 2-0-pds is really s3://noaa-nwm-retro-v2-zarr-pds, 1-2-pds is s3://nwm-archive (hourly NetCDF).",
  };
  const OLD = { startDate: "2015-06-01T00:00:00Z", endDate: "2015-06-01T05:00:00Z" };
  const dated = { ...dataset, with: { "nwm-retrospective-2-0-pds": OLD, "nwm-retrospective-1-2-pds": OLD } };
  return [
    {
      ...common,
      datatype: "point-data",
      note: NWM_ZARR_NOTE,
      params: [
        dated,
        { name: "variables", required: true, samples: [["streamflow"], ["velocity"], ["q_lateral"]] },
        { name: "comid", note: "NHDPlus v2 COMID (= feature_id)." },
        { name: "latitude" },
        { name: "longitude" },
        { name: "startDate", required: true },
        { name: "endDate", required: true },
        { ...formatParam, example: "csv" },
      ],
      baseline: { dataset: "nwm-retrospective-3-0-pds", variables: ["streamflow"], comid: "4512772", startDate: "2020-06-01T00:00:00Z", endDate: "2020-06-01T23:00:00Z" },
      oneOf: [{ name: "reach", alternatives: [{ comid: "4512772" }, { latitude: 38.9482, longitude: -77.1297 }] }],
      extra: [
        { id: "v21-zarr", desc: "2.1 Zarr store", params: { dataset: "nwm-retrospective-2-1-zarr-pds" } },
        { id: "after-coverage", desc: "after v3.0 coverage (ends 2023-02-01)", params: { startDate: "2024-06-01T00:00:00Z", endDate: "2024-06-02T00:00:00Z" }, expect: "reject" },
      ],
    },
    {
      ...common,
      datatype: "grid-data",
      note: `Reach-based, not a grid: a bbox selects reaches by latitude/longitude. ldasout/rtout (SOIL_M, SNEQV, ...) are the 1 km gridded products. ${NWM_ZARR_NOTE}`,
      params: [
        dated,
        { name: "variables", required: true, samples: [["streamflow"], ["velocity"]] },
        { name: "bbox", required: true },
        { name: "startDate", required: true },
        { name: "endDate", required: true },
        { ...formatParam, example: "netcdf" },
      ],
      baseline: { dataset: "nwm-retrospective-3-0-pds", variables: ["streamflow"], bbox: [-77.3, 38.8, -77.0, 39.0], startDate: "2020-06-01T00:00:00Z", endDate: "2020-06-01T00:00:00Z" },
    },
    {
      ...common,
      datatype: "timeseries-data",
      note: "HydroLang takes locations as an array of [lat, lon] pairs; given here as 'lat,lon;lat,lon' because spec values can't nest.",
      params: [
        dated,
        { name: "variable", required: true, samples: ["streamflow", "velocity"] },
        { name: "locations", required: true },
        { name: "startDate", required: true },
        { name: "endDate", required: true },
        { ...formatParam, example: "csv" },
      ],
      baseline: { dataset: "nwm-retrospective-3-0-pds", variable: "streamflow", locations: "38.9482,-77.1297", startDate: "2020-06-01T00:00:00Z", endDate: "2020-06-01T23:00:00Z" },
    },
    {
      ...common,
      datatype: "dataset-info",
      endpoint: "https://noaa-nwm-retrospective-3-0-pds.s3.amazonaws.com/CONUS/zarr/chrtout.zarr/.zmetadata",
      note: "HydroLang answers from its own table; the vendor's equivalent is the store's consolidated .zmetadata (14 KB).",
      params: [dataset, { name: "info", enum: ["variables", "spatial", "temporal", "metadata"] }],
      baseline: { dataset: "nwm-retrospective-3-0-pds", info: "variables" },
    },
    {
      ...common,
      datatype: "bulk-extraction",
      note: "HydroLang's own example (CONUS, a year, daily) is terabytes of chunks. Kept to one hour over a small box.",
      params: [
        dated,
        { name: "variables", required: true },
        { name: "bbox", required: true },
        { name: "startDate", required: true },
        { name: "endDate", required: true },
        { name: "timeStep", enum: ["1H", "3H", "6H", "12H", "1D"] },
        { name: "spatialStep", example: 2 },
        { ...formatParam, example: "json" },
      ],
      baseline: { dataset: "nwm-retrospective-3-0-pds", variables: ["streamflow"], bbox: [-77.3, 38.8, -77.0, 39.0], startDate: "2020-06-01T00:00:00Z", endDate: "2020-06-01T00:00:00Z" },
    },
    {
      // Not HydroLang's: the operational model's geogrid, the static fields its land model
      // runs on. One 9.6 GB file in NetCDF's 64-bit offset format, in NOAA's code tree; no
      // API in front of it, so the params are ours (a variable list, a place, a month).
      // The variables are the file's own (ncdump -h,); the monthly ones are
      // on a 12-month dimension.
      endpoint: NWM_GEOGRID,
      docs: [NWM_GEOGRID.replace(/[^/]+$/, ""), "https://wrf-hydro.readthedocs.io/en/latest/model-inputs-preproc.html"],
      datatype: "static-fields",
      note: "geo_em_CONUS.nc read in place by byte ranges, and TMN and SHDMAX from wrfinput_CONUS.nc beside it (NetCDF4, read through GDAL's HDF5 driver). A lat/lon gives the 1 km cell there; a bbox a GeoTIFF window on the model's Lambert grid.",
      params: [
        { name: "variables", required: true, enum: NWM_GEOGRID_FIELDS, with: Object.fromEntries(["GREENFRAC", "LAI12M", "ALBEDO12M"].map((v) => [v, { month: 7 }])) },
        { name: "latitude" },
        { name: "longitude" },
        { name: "bbox" },
        { name: "month", note: "1 to 12, for the three monthly fields." },
        { ...formatParam, example: "csv" },
      ],
      baseline: { variables: ["LU_INDEX", "SCT_DOM", "HGT_M"], latitude: 41.66, longitude: -91.54 },
      oneOf: [{ name: "place", alternatives: [{ latitude: 41.66, longitude: -91.54 }, { bbox: [-91.8, 41.5, -91.4, 41.8] }] }],
      extra: [
        { id: "monthly-window", desc: "two monthly fields over a bbox", params: { variables: ["GREENFRAC", "LAI12M"], month: 7, latitude: "", longitude: "", bbox: [-91.8, 41.5, -91.4, 41.8] } },
        { id: "monthly-no-month", desc: "a monthly field needs its month", params: { variables: ["GREENFRAC"] }, expect: "reject" },
        { id: "off-grid", desc: "a point the grid does not reach", params: { latitude: 10, longitude: -91.54 }, expect: "reject" },
        { id: "too-wide", desc: "over 9 square degrees", params: { latitude: "", longitude: "", bbox: [-95, 40, -91, 43] }, expect: "reject" },
        { id: "setup-window", desc: "the setup file's two fields over a bbox", params: { variables: ["TMN", "SHDMAX"], latitude: "", longitude: "", bbox: [-91.8, 41.5, -91.4, 41.8] } },
        { id: "both-files-window", desc: "a setup field and a geogrid field over a bbox", params: { variables: ["TMN", "HGT_M"], latitude: "", longitude: "", bbox: [-91.8, 41.5, -91.4, 41.8] }, expect: "reject" },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------------------

const NWS_DOCS = ["https://www.weather.gov/documentation/services-web-api", "https://api.weather.gov/openapi.json"];
const NWS_OFFICE = {
  name: "office",
  vendorName: "wfo",
  required: true,
  samples: ["BOU", "SEW"],
  note: "Closed set of ~130 WFO ids in the OpenAPI enum; marine-only offices (e.g. OKX, HGX at some cells) 404 'Marine Forecast Not Supported'.",
};
const NWS_GRIDX = { name: "gridX", vendorName: "x", required: true };
const NWS_GRIDY = { name: "gridY", vendorName: "y", required: true };
const NWS_AREA_NOTE = "State/territory or marine area code (~75 values).";
const NWS_ALERT_ENUMS = {
  status: ["actual", "exercise", "system", "test", "draft"],
  message_type: ["alert", "update", "cancel"],
  urgency: ["Immediate", "Expected", "Future", "Past", "Unknown"],
  severity: ["Extreme", "Severe", "Moderate", "Minor", "Unknown"],
  certainty: ["Observed", "Likely", "Possible", "Unlikely", "Unknown"],
};

const NWPS = "https://api.water.noaa.gov/nwps/v1";
const NWPS_DOCS = ["https://api.water.noaa.gov/nwps/v1/docs/", "https://api.water.noaa.gov/nwps/v1/docs/swagger.json"];
const NWPS_NOT_IN_API =
  "Not in the NWPS v1 API: absent from swagger.json and 404 live (checked 2026-09-25). HydroLang invented it; no replacement.";

const CIROH = "https://nwm-api.ciroh.org";
const CIROH_DOCS = ["https://nwm-api.ciroh.org/docs", "https://nwm-api.ciroh.org/openapi.json", "https://hub.ciroh.org/docs/products/data-management/bigquery-api/"];
const CIROH_KEY_NOTE = "Every endpoint answers 401 'UNAUTHENTICATED ... Please use API Key' without a key (live 2026-09-25); baseline unverified.";
const CIROH_REACH: { name: string; alternatives: Record<string, ParamValue>[] } = {
  name: "reach",
  alternatives: [{ comids: "4512772" }, { hydroshare_id: "643dc03878704a30849536e302bdb2c0" }],
};
const CIROH_FORMAT = { name: "output_format", enum: ["json", "csv"] };

export const usModels: DomainSpec = {
  domain: "us-models",
  sources: [
    // ----------------------------------------------------------------------------------- nws
    {
      source: "nws",
      find: [{ variable: "weather forecast", region: "United States" }, { variable: "weather alerts" }],
      hosts: [
        {
          host: "api.weather.gov",
          concurrency: 2,
          minIntervalMs: 500,
          basis: "'The rate limit is not public information, but allows a generous amount for typical use' — retry clears within ~5 s (services-web-api)",
        },
      ],
      endpoints: [
        {
          datatype: "gridpoints",
          endpoint: "https://api.weather.gov/gridpoints/{wfo}/{x},{y}/forecast",
          docs: NWS_DOCS,
          note: "Feature-Flags header (forecast_temperature_qv, forecast_wind_speed_qv) not spec'd: headers aren't tool params.",
          params: [NWS_OFFICE, NWS_GRIDX, NWS_GRIDY, { name: "units", enum: ["us", "si"] }],
          baseline: { office: "LWX", gridX: 97, gridY: 71 },
          extra: [
            { id: "bad-office", desc: "office not in the WFO enum", params: { office: "XXX" }, expect: "reject" },
            { id: "bad-cell", desc: "grid cell outside the office grid", params: { gridX: 9999, gridY: 9999 }, expect: "reject" },
          ],
        },
        {
          datatype: "gridpointData",
          endpoint: "https://api.weather.gov/gridpoints/{wfo}/{x},{y}",
          docs: NWS_DOCS,
          note: "Not in HydroLang. Raw forecast grid layers (quantitativePrecipitation, snowfallAmount, temperature...) — the hydrologically useful form.",
          params: [NWS_OFFICE, NWS_GRIDX, NWS_GRIDY],
          baseline: { office: "LWX", gridX: 97, gridY: 71 },
        },
        {
          datatype: "points",
          endpoint: "https://api.weather.gov/points/{latitude},{longitude}",
          docs: NWS_DOCS,
          params: [
            { name: "latitude", required: true },
            { name: "longitude", required: true },
          ],
          baseline: { latitude: 38.8894, longitude: -77.0352 },
          extra: [{ id: "outside-us", desc: "point outside NWS coverage (404 InvalidPoint)", params: { latitude: 0, longitude: 0 }, expect: "reject" }],
        },
        {
          datatype: "stations",
          endpoint: "https://api.weather.gov/stations",
          docs: NWS_DOCS,
          note: "HydroLang's URL has a trailing slash, which 301s to the canonical one.",
          params: [
            { name: "id", example: "KDCA,KIAD", note: "Comma-separated station ids." },
            { name: "state", samples: ["TX", "CO", "VA,MD"], note: NWS_AREA_NOTE },
            { name: "limit", note: "1-500." },
            { name: "cursor", note: "Opaque pagination cursor from a previous page; no static example." },
          ],
          baseline: { state: "VA", limit: 10 },
          extra: [
            { id: "limit-over-max", desc: "limit above the documented max of 500", params: { limit: 1000 }, expect: "reject" },
            { id: "bad-state", desc: "state not in the enum", params: { state: "ZZ" }, expect: "reject" },
          ],
        },
        {
          datatype: "glossary",
          endpoint: "https://api.weather.gov/glossary",
          docs: NWS_DOCS,
          params: [],
          baseline: {},
        },
        {
          datatype: "stationObservations",
          endpoint: "https://api.weather.gov/stations/{stationId}/observations",
          docs: NWS_DOCS,
          note: "Only ~7 days retained (older windows return an empty collection). HydroLang's `observations` param does not exist in the API. An unknown station returns 200 with no features, not an error.",
          params: [
            { name: "stationId", required: true },
            { name: "start" },
            { name: "end" },
            { name: "limit", example: 5, note: "1-500." },
            { name: "cursor", note: "Opaque pagination cursor; no static example." },
          ],
          baseline: { stationId: "KDCA", start: day(1), end: day(1, "03:00:00") },
          extra: [
            { id: "latest-page", desc: "no window, first page of 5", params: { stationId: "KDCA", limit: 5 }, replace: true },
            { id: "limit-zero", desc: "limit below the documented min of 1", params: { limit: 0 }, expect: "reject" },
          ],
        },
        {
          datatype: "singleStationObs",
          endpoint: "https://api.weather.gov/stations/{stationId}/observations/{time}",
          docs: NWS_DOCS,
          note: "time must equal an observation's timestamp exactly (KDCA's routine METAR is at :52); any other minute 404s.",
          params: [
            { name: "stationId", required: true },
            { name: "time", required: true },
          ],
          baseline: { stationId: "KDCA", time: day(1, "12:52:00") },
          extra: [{ id: "no-such-time", desc: "timestamp outside retention", params: { time: "2020-01-01T12:00:00Z" }, expect: "reject" }],
        },
        {
          datatype: "latestObservation",
          endpoint: "https://api.weather.gov/stations/{stationId}/observations/latest",
          docs: NWS_DOCS,
          note: "Not in HydroLang (its stationObservations comment implies it). The single most common station query.",
          params: [
            { name: "stationId", required: true },
            { name: "require_qc", example: true },
          ],
          baseline: { stationId: "KDCA" },
        },
        {
          datatype: "radarsStations",
          endpoint: "https://api.weather.gov/radar/stations",
          docs: NWS_DOCS,
          note: "reportingHost/host answered 503 for 'rds' at spec time (2026-09-25).",
          params: [
            { name: "stationType", samples: ["WSR-88D", "TDWR"] },
            { name: "reportingHost", example: "rds" },
            { name: "host", example: "rds" },
          ],
          baseline: {},
        },
        {
          datatype: "alerts",
          endpoint: "https://api.weather.gov/alerts",
          docs: NWS_DOCS,
          note: "Past 7 days. Enum values are case-sensitive; a lowercase one 302s to the capitalized form. `active` (true or false!) switches to the active list and ignores limit (~2.6 MB).",
          params: [
            { name: "active", example: true },
            { name: "start", example: day(2) },
            { name: "end", example: day(1) },
            { name: "status", enum: NWS_ALERT_ENUMS.status },
            { name: "message_type", enum: NWS_ALERT_ENUMS.message_type },
            { name: "event", samples: ["Flood Warning", "Flood Watch", "Special Weather Statement"] },
            { name: "code", samples: ["FLW", "FFW", "SPS"] },
            { name: "area", note: NWS_AREA_NOTE },
            { name: "point", note: "lat,lon" },
            { name: "region", enum: ["AL", "AT", "GL", "GM", "PA", "PI"], note: "Marine region." },
            { name: "region_type", enum: ["land", "marine"] },
            { name: "zone", note: "Forecast or county zone id, e.g. TXZ211." },
            { name: "urgency", enum: NWS_ALERT_ENUMS.urgency },
            { name: "severity", enum: NWS_ALERT_ENUMS.severity },
            { name: "certainty", enum: NWS_ALERT_ENUMS.certainty },
            { name: "limit", note: "1-500." },
            { name: "cursor", note: "Opaque pagination cursor; no static example." },
          ],
          baseline: { limit: 5 },
          oneOf: [
            {
              name: "location",
              alternatives: [{ area: "TX" }, { point: "38.8894,-77.0352" }, { region: "GM" }, { region_type: "land" }, { zone: "TXZ211" }],
            },
          ],
          extra: [
            { id: "area+point", desc: "area and point together (documented as incompatible)", params: { area: "TX", point: "38.8894,-77.0352" }, expect: "reject" },
            { id: "bad-severity", desc: "severity outside the enum", params: { severity: "Bogus" }, expect: "reject" },
            // Spec fix: was expect "data". The OpenAPI severity enum above is case-sensitive and
            // closed; 'severe' is outside it (the vendor only 302s it to 'Severe' as a courtesy),
            // so the catalog, whose allowed list is exactly that enum, must refuse it.
            { id: "lowercase-severity", desc: "HydroLang's example casing (not in the enum; vendor redirects to 'Severe')", params: { status: "actual", message_type: "alert", severity: "severe" }, expect: "reject" },
          ],
        },
        {
          datatype: "products",
          endpoint: "https://api.weather.gov/products",
          docs: NWS_DOCS,
          note: "office is the 4-letter ICAO id (KLWX); HydroLang's example 'LWX' fails the documented ^[A-Z]{4}$ pattern.",
          params: [
            { name: "location", example: "LWX" },
            { name: "start", example: day(1) },
            { name: "end", example: day(0) },
            { name: "office", samples: ["KLWX", "KBOU", "KSEW"] },
            { name: "wmoid", example: "FXUS61" },
            { name: "type", samples: ["AFD", "HWO", "RVS"] },
            { name: "limit", note: "1-500." },
          ],
          baseline: { office: "KLWX", limit: 5 },
          extra: [{ id: "three-letter-office", desc: "HydroLang's 3-letter office id", params: { office: "LWX" }, expect: "reject" }],
        },
        {
          datatype: "zones",
          endpoint: "https://api.weather.gov/zones",
          docs: NWS_DOCS,
          params: [
            { name: "id", example: "VAZ054" },
            { name: "area", example: "VA", note: NWS_AREA_NOTE },
            { name: "region", enum: ["AR", "CR", "ER", "PR", "SR", "WR", "AL", "AT", "GL", "GM", "PA", "PI"] },
            { name: "type", enum: ["land", "marine", "forecast", "public", "coastal", "offshore", "fire", "county"] },
            { name: "point", example: "38.8894,-77.0352" },
            { name: "include_geometry", example: false },
            { name: "limit" },
            { name: "effective", example: day(1) },
          ],
          baseline: { limit: 10 },
          extra: [{ id: "bad-type", desc: "zone type outside the enum", params: { type: "bogus" }, expect: "reject" }],
        },
      ],
    },

    // ------------------------------------------------------------------------ nws_prediction
    // HydroLang file nwps.js, registered as nws_prediction.
    {
      source: "nws_prediction",
      find: [{ variable: "river stage forecast", region: "United States" }, { variable: "flood forecast" }],
      endpoints: [
        {
          datatype: "gauges",
          endpoint: `${NWPS}/gauges`,
          docs: NWPS_DOCS,
          note: "HydroLang points this at api.weather.gov/gridpoints/{office}/{gridX},{gridY}/forecast — a different API. Omitting the bbox lists every gauge (MBs).",
          params: [
            { name: "bbox.xmin" },
            { name: "bbox.ymin" },
            { name: "bbox.xmax" },
            { name: "bbox.ymax" },
            { name: "srid", enum: ["SRID_UNSPECIFIED", "EPSG_3857", "EPSG_4326"], note: "EPSG_3857 expects a metre bbox; with this degree bbox it returns nothing." },
            { name: "catfim", example: true, note: "true keeps only CatFIM gauges; may be empty for a small box." },
          ],
          baseline: { "bbox.xmin": -77.2, "bbox.ymin": 38.8, "bbox.xmax": -77.0, "bbox.ymax": 39.0, srid: "EPSG_4326" },
        },
        {
          datatype: "gauge",
          endpoint: `${NWPS}/gauges/{identifier}`,
          docs: NWPS_DOCS,
          note: "identifier is an NWS LID or a bare USGS id; HydroLang's example 'USGS-01646500' 404s.",
          params: [{ name: "identifier", required: true, samples: ["01646500", "ANAW1"] }],
          baseline: { identifier: "BRKM2" },
          extra: [
            { id: "usgs-prefixed", desc: "HydroLang's 'USGS-' prefixed id", params: { identifier: "USGS-01646500" }, expect: "reject" },
            { id: "bad-id", desc: "nonexistent gauge", params: { identifier: "ZZZZZ9" }, expect: "reject" },
          ],
        },
        {
          datatype: "gauge_raitings",
          endpoint: `${NWPS}/gauges/{identifier}/ratings`,
          docs: NWPS_DOCS,
          note: "Datatype key keeps HydroLang's misspelling.",
          params: [
            { name: "identifier", required: true },
            { name: "limit", example: 5, note: "Default 10,000." },
            { name: "sort", enum: ["ASC", "DESC"] },
            { name: "onlyTenths", example: true },
          ],
          baseline: { identifier: "BRKM2" },
        },
        {
          datatype: "gauge_stageflow",
          endpoint: `${NWPS}/gauges/{identifier}/stageflow`,
          docs: NWPS_DOCS,
          params: [{ name: "identifier", required: true }],
          baseline: { identifier: "BRKM2" },
        },
        {
          datatype: "gauge_product",
          endpoint: `${NWPS}/gauges/{identifier}/stageflow/{product}`,
          docs: NWPS_DOCS,
          params: [
            { name: "identifier", required: true },
            { name: "product", required: true, enum: ["observed", "forecast"] },
          ],
          baseline: { identifier: "BRKM2", product: "observed" },
          extra: [{ id: "bad-product", desc: "product outside the enum (400)", params: { product: "bogus" }, expect: "reject" }],
        },
        {
          datatype: "reach",
          endpoint: `${NWPS}/reaches/{reachId}`,
          docs: NWPS_DOCS,
          note: "reachId is the NWM feature id; HydroLang's example 'NWM-12345' answers 503 'Data unavailable'.",
          params: [{ name: "reachId", required: true, samples: ["4512772"] }],
          baseline: { reachId: "23021904" },
        },
        {
          datatype: "reach_streamflow",
          endpoint: `${NWPS}/reaches/{reachId}/streamflow`,
          docs: NWPS_DOCS,
          params: [
            { name: "reachId", required: true },
            { name: "series", enum: ["analysis_assimilation", "short_range", "medium_range", "long_range", "medium_range_blend"] },
          ],
          baseline: { reachId: "4512772" },
        },
        {
          datatype: "reservoirs",
          endpoint: `${NWPS}/reservoirs`,
          docs: NWPS_DOCS,
          status: "retired",
          note: NWPS_NOT_IN_API,
          params: [],
          baseline: { "bbox.xmin": -85, "bbox.ymin": 30, "bbox.xmax": -80, "bbox.ymax": 35, limit: 10 },
        },
        {
          datatype: "reservoir",
          endpoint: `${NWPS}/reservoirs/{reservoirId}`,
          docs: NWPS_DOCS,
          status: "retired",
          note: NWPS_NOT_IN_API,
          params: [],
          baseline: { reservoirId: "USACE-12345" },
        },
        {
          datatype: "basin_analysis",
          endpoint: `${NWPS}/basins/{basinId}/analysis`,
          docs: NWPS_DOCS,
          status: "retired",
          note: NWPS_NOT_IN_API,
          params: [],
          baseline: { basinId: "HUC8-12345678", startDate: "2020-01-01", endDate: "2020-01-31", dataType: "precipitation" },
        },
        {
          datatype: "flood_outlook",
          endpoint: `${NWPS}/flood/outlook`,
          docs: NWPS_DOCS,
          status: "retired",
          note: NWPS_NOT_IN_API,
          params: [],
          baseline: { region: "northeast", date: "2020-01-15", format: "json" },
        },
      ],
    },

    // ----------------------------------------------------------------------------------- nwm
    // Native adapter (src/retrievers/nwm.ts) over CIROH's NWM API for the four CIROH
    // datatypes; HydroLang's own five datatypes describe the S3 retrospective stores.
    {
      source: "nwm",
      requiresKey: true,
      find: [{ variable: "streamflow forecast", region: "United States" }, { variable: "simulated streamflow" }],
      endpoints: [
        {
          datatype: "analysis-assim",
          endpoint: `${CIROH}/analysis-assim`,
          docs: CIROH_DOCS,
          note: `Times default to 2018-09-17..now (a huge query), so the baseline sets both. ${CIROH_KEY_NOTE}`,
          params: [
            { name: "comids", note: "Comma-separated reach ids." },
            { name: "hydroshare_id" },
            { name: "start_time" },
            { name: "end_time" },
            CIROH_FORMAT,
            { name: "run_offset", enum: ["1", "2", "3"] },
          ],
          baseline: { comids: "4512772", start_time: "2024-06-01T00:00:00", end_time: "2024-06-01T06:00:00" },
          oneOf: [CIROH_REACH],
        },
        {
          datatype: "forecast",
          endpoint: `${CIROH}/forecast`,
          docs: CIROH_DOCS,
          note: `ensemble: 0 for short_range, 0-5 medium_range, 0-3 long_range; omitted = mean of members. ${CIROH_KEY_NOTE}`,
          params: [
            { name: "forecast_type", required: true, enum: ["short_range", "medium_range", "long_range"] },
            { name: "reference_time", example: "2024-06-01 00:00:00 UTC", note: "Defaults to the latest cycle." },
            { name: "comids" },
            { name: "hydroshare_id" },
            { name: "ensemble", example: "0" },
            CIROH_FORMAT,
          ],
          baseline: { forecast_type: "short_range", comids: "4512772" },
          oneOf: [CIROH_REACH],
          extra: [
            { id: "medium-members", desc: "two medium_range members", params: { forecast_type: "medium_range", ensemble: "0,1" } },
            { id: "bad-type", desc: "forecast_type outside the enum", params: { forecast_type: "bogus" }, expect: "reject" },
          ],
        },
        {
          datatype: "return-period",
          endpoint: `${CIROH}/return-period`,
          docs: CIROH_DOCS,
          note: CIROH_KEY_NOTE,
          params: [
            { name: "comids" },
            { name: "hydroshare_id" },
            { name: "return_periods", samples: ["2", "10,50,100"], note: "Subset of 2,5,10,25,50,100; omitted = all six." },
            CIROH_FORMAT,
            { name: "order_by_comid", example: true },
          ],
          baseline: { comids: "4512772" },
          oneOf: [CIROH_REACH],
        },
        {
          datatype: "geometry",
          endpoint: `${CIROH}/geometry`,
          docs: CIROH_DOCS,
          note: CIROH_KEY_NOTE,
          params: [{ name: "comids" }, { name: "hydroshare_id" }, { name: "lat" }, { name: "lon" }, CIROH_FORMAT],
          baseline: { lat: 40.5, lon: -111.5 },
          oneOf: [
            {
              name: "selector",
              alternatives: [{ lat: 40.5, lon: -111.5 }, { comids: "4512772" }, { hydroshare_id: "643dc03878704a30849536e302bdb2c0" }],
            },
          ],
        },
        ...nwmGridded(),
      ],
    },

    // ---------------------------------------------------------------------------------- hrrr
    {
      source: "hrrr",
      find: [{ variable: "temperature forecast", region: "United States" }, { variable: "high resolution weather model" }],
      hosts: [NCEP_HOSTS[0]],
      endpoints: [
        ...(["point-data", "grid-data", "timeseries-data"] as const).map(
          (dt): EndpointSpec => ({
            datatype: dt,
            endpoint: "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrf{product}f{FF}.grib2",
            docs: HRRR_DOCS,
            note: HRRR_NOTE,
            // echo: false (spec fix, 2026-09-25): a file store has no query params. dataset,
            // variable and the dates select which object and which byte range are read (the
            // Range header carries offsets, not names), and format is HydroLang's output
            // format, so none can appear verbatim in the upstream request.
            params: [
              { name: "dataset", required: true, enum: ["hrrr-operational", "hrrr-analysis"], echo: false as const, note: "Both read the AWS archive; analysis = forecastHour 0." },
              { name: "product", required: true, enum: ["sfc", "prs", "nat", "subh"], note: "Vendor file types wrfsfc/wrfprs/wrfnat/wrfsubh; HydroLang's 'anl' is sfc at forecastHour 0." },
              { name: "variable", required: true, samples: ["APCP", "UGRD", "REFC", "DPT"], echo: false as const, note: "Picked from the .idx; sent as a byte range." },
              ...(dt === "grid-data" ? [{ name: "bbox", required: true }] : [{ name: "latitude", required: true }, { name: "longitude", required: true }]),
              { name: "startDate", required: true, echo: false as const, note: "Rewritten into the path (hrrr.YYYYMMDD/.../tHHz)." },
              ...(dt === "timeseries-data" ? [{ name: "endDate", required: true, echo: false as const }] : []),
              { name: "forecastHour", samples: [1, 18], note: "0-18; 0-48 for 00/06/12/18Z cycles." },
              { ...formatParam, example: "json", echo: false as const },
            ],
            baseline: {
              dataset: "hrrr-operational",
              product: "sfc",
              variable: "TMP",
              ...(dt === "grid-data" ? { bbox: [-92, 41, -91, 42] } : { latitude: 41.66, longitude: -91.54 }),
              startDate: "2024-06-01T12:00:00Z",
              ...(dt === "timeseries-data" ? { endDate: "2024-06-01T14:00:00Z" } : {}),
              forecastHour: 0,
            },
            extra: [
              { id: "analysis", desc: "hrrr-analysis = sfc at f00 from the archive", params: { dataset: "hrrr-analysis", product: "sfc", forecastHour: 0 } },
              { id: "before-archive", desc: "before the archive starts (2014-07-30)", params: { startDate: "2013-06-01T12:00:00Z" }, expect: "reject" },
            ],
          })
        ),
        {
          datatype: "dataset-info",
          endpoint: "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrfsfcf00.grib2.idx",
          docs: HRRR_DOCS,
          note: "HydroLang answers from its own table; the vendor's per-file inventory is the .idx (~9 KB).",
          // echo: false (spec fix): both pick what is reported from the inventory, not a request param.
          params: [
            { name: "dataset", required: true, enum: ["hrrr-operational", "hrrr-analysis"], echo: false },
            { name: "info", enum: ["variables", "spatial", "temporal", "products", "metadata"], echo: false },
          ],
          baseline: { dataset: "hrrr-operational", info: "variables" },
        },
        {
          datatype: "available-variables",
          endpoint: "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrfsfcf00.grib2.idx",
          docs: HRRR_DOCS,
          note: "HydroLang's variable table (12 vars); a wrfsfc file actually carries ~170 messages, listed in its .idx.",
          params: [],
          baseline: {},
        },
      ],
    },

    // ---------------------------------------------------------------------------------- mrms
    {
      source: "mrms",
      find: [{ variable: "radar precipitation", region: "United States" }, { variable: "radar reflectivity" }],
      hosts: [NCEP_HOSTS[1]],
      endpoints: [
        ...(["point-data", "grid-data", "timeseries-data"] as const).map(
          (dt): EndpointSpec => ({
            datatype: dt,
            // Spec correction (phase 2b): the level isn't always 00.00 — 2D radar products sit at
            // _00.50 (MergedReflectivityQCComposite_00.50, VIL_00.50, EchoTop_18_00.50), 3D ones at
            // 33 levels (bucket listing CONUS/, live 2026-09-25); QPE and PrecipRate are _00.00.
            endpoint: "https://noaa-mrms-pds.s3.amazonaws.com/CONUS/{product}_{level}/{YYYYMMDD}/MRMS_{product}_{level}_{YYYYMMDD}-{HHMMSS}.grib2.gz",
            docs: MRMS_DOCS,
            note: dt === "timeseries-data" ? `A series is one whole-CONUS file per step (24 h hourly ~17 MB); baseline kept to 2 h. ${MRMS_NOTE}` : MRMS_NOTE,
            // Spec correction (phase 2b): only `product` reaches the vendor (in the S3 listing
            // prefix). dataset/variable/format are HydroLang labels with no vendor equivalent,
            // the dates become the YYYYMMDD prefix + file stamp, and lat/lon/bbox are sampled
            // from the downloaded file — so they are exempt from the verbatim-echo check.
            params: [
              { name: "dataset", required: true, enum: ["mrms-radar", "mrms-qpe"], echo: false, note: "HydroLang groupings; mrms-qpf has no vendor product." },
              {
                name: "product",
                required: true,
                samples: ["RadarOnly_QPE_03H", "RadarOnly_QPE_24H", "MultiSensor_QPE_01H_Pass2", "RadarOnly_QPE_15M"],
                note: "~130 2D products (mrms.ncep.noaa.gov/2D/). Samples are QPE products, matching the baseline dataset.",
              },
              { name: "variable", required: true, samples: ["APCP"], echo: false, note: "HydroLang label; each MRMS file holds one field, fixed by product." },
              ...(dt === "grid-data"
                ? [{ name: "bbox", required: true, echo: false as const, note: "clipped from the downloaded file" }]
                : [
                    { name: "latitude", required: true, echo: false as const, note: "sampled from the downloaded file" },
                    { name: "longitude", required: true, echo: false as const, note: "sampled from the downloaded file" },
                  ]),
              { name: "startDate", required: true, echo: false, note: "becomes the YYYYMMDD prefix + nearest file stamp" },
              { name: "endDate", required: true, echo: false },
              { ...formatParam, example: "json", echo: false },
            ],
            baseline: {
              dataset: "mrms-qpe",
              product: "RadarOnly_QPE_01H",
              variable: "APCP",
              ...(dt === "grid-data" ? { bbox: [-98, 35, -97, 36] } : { latitude: 35.4676, longitude: -97.5164 }),
              startDate: "2024-06-01T00:00:00Z",
              endDate: dt === "timeseries-data" ? "2024-06-01T02:00:00Z" : "2024-06-01T00:00:00Z",
            },
            extra: [
              // Spec correction (phase 2b): PrecipRate is a 2-min product, so the 2 h baseline
              // window is 61 whole-CONUS files — over the 48-step cap per call. 30 min = 16 files.
              {
                id: "radar-rate",
                desc: "radar dataset, PrecipRate",
                params: { dataset: "mrms-radar", product: "PrecipRate", variable: "PRATE", ...(dt === "timeseries-data" ? { endDate: "2024-06-01T00:30:00Z" } : {}) },
              },
              { id: "qpf", desc: "HydroLang's mrms-qpf (no such vendor product)", params: { dataset: "mrms-qpf", product: "QPF_01H" }, expect: "reject" },
              { id: "gaugecorr", desc: "GaugeCorr_QPE_01H, ended with MRMS v12 (Oct 2020)", params: { product: "GaugeCorr_QPE_01H" }, expect: "reject" },
            ],
          })
        ),
        {
          datatype: "dataset-info",
          endpoint: "https://mrms.ncep.noaa.gov/2D/",
          docs: MRMS_DOCS,
          note: "HydroLang answers from its own table; the vendor equivalent is the product directory listing.",
          params: [
            { name: "dataset", required: true, enum: ["mrms-radar", "mrms-qpe"] },
            { name: "info", enum: ["variables", "spatial", "temporal", "metadata", "products"] },
          ],
          baseline: { dataset: "mrms-qpe", info: "products" },
        },
        {
          datatype: "available-products",
          endpoint: "https://noaa-mrms-pds.s3.amazonaws.com/?list-type=2&delimiter=/&prefix=CONUS/",
          docs: MRMS_DOCS,
          note: "Vendor equivalent: S3 ListObjectsV2 of CONUS/ (products) and CONUS/{product}/{YYYYMMDD}/ (times on a date).",
          // Spec correction (phase 2b): dataset is a HydroLang grouping (a filter on the listing)
          // and date is sent as the YYYYMMDD prefix, so neither appears verbatim upstream.
          params: [
            { name: "dataset", required: true, enum: ["mrms-radar", "mrms-qpe"], echo: false },
            { name: "date", example: "2024-06-01", echo: false },
          ],
          baseline: { dataset: "mrms-qpe" },
        },
      ],
    },

    // --------------------------------------------------------------------------------- nldas
    {
      source: "nldas",
      find: [{ variable: "meteorological forcing", region: "North America" }, { variable: "precipitation", region: "North America" }],
      endpoints: [
        {
          datatype: "point-data",
          endpoint: "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/{hourly|daily}/{YYYYMM}/NLDAS_FOR0010_{H|D}.A{YYYYMMDD}.030.beta.nc",
          docs: NLDAS_DOCS,
          note: NLDAS_NOTE,
          params: [
            { name: "dataset", required: true, enum: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"] },
            { name: "variables", required: true, enum: NLDAS_DAILY_VARS, with: NLDAS_DAILY_ONLY, note: "Tair_max/Tair_min: nldas-3-daily only." },
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { ...formatParam, example: "json" },
          ],
          baseline: { dataset: "nldas-3-daily", variables: "Rainf", latitude: 40.7128, longitude: -74.006, startDate: "2015-06-01T00:00:00Z", endDate: "2015-06-01T00:00:00Z" },
          extra: [
            { id: "tair-max", desc: "HydroLang's Tair_max (in the daily files, though not in their README)", params: { variables: "Tair_max" } },
            { id: "tair-max-hourly", desc: "Tair_max is not in the hourly files", params: { dataset: "nldas-3-hourly", variables: "Tair_max" }, expect: "reject" },
            { id: "before-coverage", desc: "before NLDAS-3 coverage (starts 2001)", params: { startDate: "1990-06-01T00:00:00Z", endDate: "1990-06-01T00:00:00Z" }, expect: "reject" },
          ],
        },
        {
          datatype: "grid-data",
          endpoint: "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/{hourly|daily}/{YYYYMM}/NLDAS_FOR0010_{H|D}.A{YYYYMMDD}.030.beta.nc",
          docs: NLDAS_DOCS,
          note: NLDAS_NOTE,
          params: [
            { name: "dataset", required: true, enum: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"] },
            { name: "variables", required: true, enum: NLDAS_DAILY_VARS, with: NLDAS_DAILY_ONLY, note: "Tair_max/Tair_min: nldas-3-daily only." },
            { name: "bbox", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { name: "format", enum: ["json", "netcdf", "geotiff"] },
          ],
          baseline: { dataset: "nldas-3-hourly", variables: "Tair", bbox: [-75, 40, -74.5, 40.5], startDate: "2015-01-31T12:00:00Z", endDate: "2015-01-31T12:00:00Z" },
        },
        {
          datatype: "timeseries-data",
          endpoint: "https://nasa-waterinsight.s3.amazonaws.com/virtual/nldas3_hourly.parq/",
          docs: NLDAS_DOCS,
          note: `locations given as 'lat,lon;lat,lon' (spec values can't nest). ${NLDAS_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"] },
            { name: "variables", required: true },
            { name: "locations", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { ...formatParam, example: "csv" },
          ],
          baseline: { dataset: "nldas-3-daily", variables: ["Rainf", "Tair"], locations: "40.7128,-74.006;34.0522,-118.2437", startDate: "2015-06-01T00:00:00Z", endDate: "2015-06-02T00:00:00Z" },
        },
        {
          datatype: "dataset-info",
          endpoint: "https://nasa-waterinsight.s3.amazonaws.com/virtual/nldas3_hourly.parq/.zmetadata",
          docs: NLDAS_DOCS,
          note: "HydroLang answers from its own table; the vendor's metadata is the kerchunk .zmetadata / the GrADS .xdf.",
          params: [
            { name: "dataset", required: true, enum: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"] },
            { name: "info", enum: ["variables", "spatial", "temporal", "metadata"] },
          ],
          baseline: { dataset: "nldas-3-hourly", info: "variables" },
        },
        {
          datatype: "raw-netcdf",
          endpoint: "https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/{hourly|daily}/{YYYYMM}/NLDAS_FOR0010_{H|D}.A{YYYYMMDD}.030.beta.nc",
          docs: NLDAS_DOCS,
          note: `Whole-file download: 13 GB (hourly day) / 680 MB (daily) / 584 MB (monthly, in monthly/{YYYY}/) — cannot be small. There are no per-hour files, so hour does not select a file. ${NLDAS_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"] },
            { name: "year", required: true },
            { name: "month", required: true },
            { name: "day", note: "Not used by monthly." },
            { name: "hour", example: "12", note: "HydroLang puts it in the filename, which 404s." },
          ],
          baseline: { dataset: "nldas-3-monthly", year: "2015", month: "01" },
          timeoutMs: 300_000,
        },
      ],
    },

    // ---------------------------------------------------------------------------------- aorc
    {
      source: "aorc",
      find: [{ variable: "precipitation forcing", region: "United States" }, { variable: "meteorological forcing", region: "United States" }],
      endpoints: [
        {
          datatype: "point-data",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr",
          docs: AORC_DOCS,
          note: AORC_NOTE,
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "variables", required: true, enum: AORC_VARS, note: "Or 'all'." },
            { name: "latitude", required: true },
            { name: "longitude", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { ...formatParam, example: "csv" },
          ],
          baseline: { dataset: "aorc-v1.1", variables: "APCP_surface", latitude: 40.7128, longitude: -74.006, startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" },
          extra: [
            { id: "recent-year", desc: "2024 (HydroLang thinks coverage ends 2020)", params: { startDate: "2024-06-01T00:00:00Z", endDate: "2024-06-01T23:00:00Z" } },
            { id: "before-coverage", desc: "before 1979-02-01", params: { startDate: "1970-01-01T00:00:00Z", endDate: "1970-01-02T00:00:00Z" }, expect: "reject" },
          ],
        },
        {
          datatype: "basin-average",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr",
          docs: AORC_DOCS,
          note:
            "Ours, not HydroLang's and not an endpoint of the vendor's: the mean of the cells in a box, or in a stored polygon named by handle. " +
            `The sweep has no stored layer to name, so it runs the box; the polygon is covered by test/basin-average.test.ts and the service's remote tests. ${AORC_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "variables", required: true, enum: AORC_VARS },
            { name: "bbox" },
            { name: "polygon", note: "A workspace handle (ws://...), which a sweep case cannot hold." },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { name: "format", enum: ["json", "csv"] },
          ],
          baseline: { dataset: "aorc-v1.1", variables: "APCP_surface", bbox: [-75, 40, -74.5, 40.5], startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" },
          extra: [
            { id: "two-variables", desc: "two variables: a table, a column each", params: { variables: "APCP_surface,TMP_2maboveground" } },
            { id: "across-years", desc: "a range across two yearly stores", params: { startDate: "2019-12-31T20:00:00Z", endDate: "2020-01-01T03:00:00Z" } },
            { id: "inside-one-cell", desc: "a box that holds no cell centre: the nearest cell", params: { bbox: [-74.0061, 40.7127, -74.0059, 40.7129] } },
            { id: "no-area", desc: "neither a box nor a polygon", params: { dataset: "aorc-v1.1", variables: "APCP_surface", startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" }, replace: true, expect: "reject" },
            { id: "polygon-not-a-handle", desc: "a polygon given as text, not as a stored layer's handle", params: { dataset: "aorc-v1.1", variables: "APCP_surface", polygon: "POLYGON((-75 40,-74.5 40,-74.5 40.5,-75 40))", startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" }, replace: true, expect: "reject" },
            { id: "before-coverage", desc: "before 1979-02-01", params: { startDate: "1970-01-01T00:00:00Z", endDate: "1970-01-02T00:00:00Z" }, expect: "reject" },
          ],
        },
        {
          datatype: "grid-data",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr",
          docs: AORC_DOCS,
          note: `HydroLang's example (all variables, 2x2 deg, 24 h) is ~ tens of chunks; baseline is one variable, one hour, a 0.5 deg box. ${AORC_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "variables", required: true, samples: ["all", "TMP_2maboveground"] },
            { name: "bbox", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { ...formatParam, example: "netcdf" },
          ],
          baseline: { dataset: "aorc-v1.1", variables: "APCP_surface", bbox: [-75, 40, -74.5, 40.5], startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T00:00:00Z" },
        },
        {
          datatype: "timeseries-data",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr",
          docs: AORC_DOCS,
          note: `locations given as 'lat,lon;lat,lon' (spec values can't nest). ${AORC_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "variable", required: true, samples: ["TMP_2maboveground"] },
            { name: "locations", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { ...formatParam, example: "csv" },
          ],
          baseline: { dataset: "aorc-v1.1", variable: "APCP_surface", locations: "40.7128,-74.006;34.0522,-118.2437", startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" },
        },
        {
          datatype: "dataset-info",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr/.zmetadata",
          docs: AORC_DOCS,
          note: "HydroLang answers from its own table; the vendor's is the per-year consolidated .zmetadata (12 KB).",
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "info", enum: ["variables", "spatial", "temporal", "metadata"] },
          ],
          baseline: { dataset: "aorc-v1.1", info: "variables" },
        },
        {
          datatype: "bulk-extraction",
          endpoint: "https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr",
          docs: AORC_DOCS,
          note: `HydroLang's example (CONUS, 2 vars, a year) is every chunk of two variables (~tens of GB). Baseline: one day over a small box. ${AORC_NOTE}`,
          params: [
            { name: "dataset", required: true, enum: ["aorc-v1.1"] },
            { name: "variables", required: true },
            { name: "bbox", required: true },
            { name: "startDate", required: true },
            { name: "endDate", required: true },
            { name: "timeStep", enum: ["1H", "3H", "6H", "12H", "1D"] },
            { name: "spatialStep", example: 2 },
            { ...formatParam, example: "json" },
          ],
          baseline: { dataset: "aorc-v1.1", variables: ["APCP_surface"], bbox: [-75, 40, -74.5, 40.5], startDate: "2020-01-01T00:00:00Z", endDate: "2020-01-01T23:00:00Z" },
        },
      ],
    },
  ],
};
