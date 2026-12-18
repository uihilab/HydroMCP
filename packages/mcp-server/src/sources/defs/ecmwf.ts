// ECMWF: three access paths.
//  - Open data (data.ecmwf.int, no key): real-time IFS/AIFS forecast GRIB2 files, latest
//    ~12 runs. One field is picked from the file's .index and fetched with an HTTP Range,
//    then decoded to a GeoTIFF (native adapter, retrievers/gridded/ecmwf.ts).
//  - Copernicus Climate Data Store (cds.climate.copernicus.eu, key HYDRO_KEY_ECMWF sent as
//    PRIVATE-TOKEN): ERA5, seasonal forecasts, CMIP6. An asynchronous OGC API Processes
//    job queue, run natively: submit, poll (bounded; a still-queued job is picked up again
//    by the same request later, not resubmitted), download the result without the token,
//    then reduce it to a point series or a GeoTIFF window. Each dataset's licence must first
//    be accepted on the CDS website (else 403 "required licences not accepted").
//  - ECMWF Web API MARS (api.ecmwf.int) is left out: licensed member-state users only, with
//    its own credentials (X-ECMWF-KEY + X-ECMWF-EMAIL), so HydroLang's mars-data and
//    forecast-grib2 are hidden from the catalog. era5/grid-data and grib2-data cover them.
// Docs: https://cds.climate.copernicus.eu/how-to-api
// https://confluence.ecmwf.int/display/DAC/ECMWF+open+data:+real-time+forecasts+from+IFS+and+AIFS

import type { DatatypeDef, ParamDef, SourceDef, VocabEntry } from "../types.ts";
import { retrieveEcmwfCds, retrieveEcmwfOpenData } from "../../retrievers/gridded/ecmwf.ts";

const CDS = "https://cds.climate.copernicus.eu/api/retrieve/v1";
const CDS_DOCS = "https://cds.climate.copernicus.eu/how-to-api";

/** A CDS request param: goes in the JSON body under `inputs`. */
const input = (p: ParamDef): ParamDef => ({ ...p, in: "body", as: `inputs.${p.as ?? p.name}` });

const cds = (datatype: string, dataset: string, description: string, params: ParamDef[], extra: Partial<DatatypeDef> = {}): DatatypeDef => ({
  datatype,
  description,
  method: "POST",
  url: `${CDS}/processes/${dataset}/execution`,
  body: "json",
  params: params.map(input),
  native: retrieveEcmwfCds,
  // A queued CDS job: retrieve_data dry_run says what it would ask for, without submitting.
  dryRun: "queued",
  timeoutMs: 300_000,
  doc_url: `https://cds.climate.copernicus.eu/datasets/${dataset}`,
  quirks:
    "Accept the dataset's licence on the CDS website first (else 403 'required licences not accepted'). Asynchronous: a job queued longer than " +
    "~4 min fails with its id; the same request later resumes that job (not resubmitted). Results are cached per request.",
  ...extra,
});

// CDS variable names for common variables, checked by the live sweep (each a
// CDS job, cached afterwards). ERA5 single levels:
// https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels
const ERA5_VARS: VocabEntry[] = [
  { variable: "air_temperature", code: "2m_temperature", units: "K", note: "at 2 m" },
  { variable: "dew_point", code: "2m_dewpoint_temperature", units: "K" },
  { variable: "precipitation", code: "total_precipitation", units: "m" },
  { variable: "snowfall", code: "snowfall", units: "m of water equivalent" },
  { variable: "snow_depth", code: "snow_depth", units: "m of water equivalent" },
  { variable: "cloud_cover", code: "total_cloud_cover", units: "0-1" },
  { variable: "wind_gust", code: "10m_wind_gust_since_previous_post_processing", units: "m/s" },
  { variable: "surface_pressure", code: "surface_pressure", units: "Pa" },
  { variable: "solar_radiation", code: "surface_solar_radiation_downwards", units: "J/m²" },
  { variable: "runoff", code: "runoff", units: "m" },
  { variable: "soil_moisture", code: "volumetric_soil_water_layer_1", units: "m³/m³", note: "0-7 cm" },
  // ERA5 single levels calls it "evaporation" ("total_evaporation" is ERA5-Land; CDS refuses it here).
  { variable: "evaporation_rate", code: "evaporation", units: "m of water equivalent" },
];
// The ERA5 point time-series dataset offers a subset.
const ERA5_POINT_VARS: VocabEntry[] = [
  { variable: "air_temperature", code: "2m_temperature", units: "K", note: "at 2 m" },
  { variable: "dew_point", code: "2m_dewpoint_temperature", units: "K" },
  { variable: "precipitation", code: "total_precipitation", units: "m" },
  { variable: "surface_pressure", code: "surface_pressure", units: "Pa" },
  { variable: "wind_gust", code: "10m_wind_gust_since_previous_post_processing", units: "m/s" },
  { variable: "solar_radiation", code: "surface_solar_radiation_downwards", units: "J/m²" },
];

const ERA5: ParamDef[] = [
  { name: "product_type", required: true, allowed: ["reanalysis", "ensemble_mean", "ensemble_members", "ensemble_spread"], example: "reanalysis" },
  { name: "variable", required: true, example: "2m_temperature", note: "One CDS variable name, e.g. 2m_temperature, total_precipitation, runoff, surface_pressure (one per call: the result is one window).", vocabulary: ERA5_VARS },
  { name: "year", required: true, example: "2024" },
  { name: "month", required: true, example: "01" },
  { name: "day", required: true, example: "01" },
  { name: "time", required: true, example: "12:00", note: "HH:MM in UTC (noon in Iowa is 18:00), e.g. 00:00, 12:00; one per call." },
  { name: "area", type: "array", example: "[41,-5,40,-4]", note: "[North, West, South, East] in degrees." },
  { name: "data_format", allowed: ["grib", "netcdf"], note: "The format the CDS job produces (default grib); the window is returned as a GeoTIFF either way." },
  { name: "download_format", allowed: ["unarchived", "zip"], note: "Default unarchived." },
];



const POINT_SERIES: ParamDef[] = [
  { name: "variable", required: true, example: "2m_temperature", note: "e.g. 2m_temperature, total_precipitation.", vocabulary: ERA5_POINT_VARS },
  {
    name: "location",
    required: true,
    type: "object",
    example: '{"longitude":-4.5,"latitude":40.5}',
    note: 'JSON object {"longitude": x, "latitude": y}.',
  },
  { name: "date", required: true, example: "2024-01-01/2024-01-03", note: "YYYY-MM-DD/YYYY-MM-DD, UTC days; hourly values are UTC." },
  { name: "data_format", allowed: ["csv", "netcdf"], note: "Either way the series is stored as a timeseries; the server always fetches the CSV." },
];

export const ecmwf: SourceDef = {
  source: "ecmwf",
  agency: "European Centre for Medium-Range Weather Forecasts (ECMWF) / Copernicus Climate Change Service",
  description:
    "ECMWF — ERA5 global reanalysis (1940-present), seasonal forecasts and CMIP6 climate projections via the Copernicus Climate Data Store, and real-time IFS/AIFS weather forecast fields as open data.",
  variables: [
    "reanalysis",
    "weather",
    "weather forecast",
    "seasonal forecast",
    "climate projections",
    "ERA5",
    "temperature",
    "precipitation",
    "runoff",
    "wind",
    "surface pressure",
  ],
  regions: ["global", "Europe"],
  auth: {
    in: "header",
    name: "PRIVATE-TOKEN",
    hosts: ["cds.climate.copernicus.eu"],
    publicDatatypes: ["available-variables", "grib2-data"],
  },
  quirks: "CDS datatypes need HYDRO_KEY_ECMWF (a CDS personal access token) and the dataset license accepted; open data (grib2-data) needs no key.",
  // One datatype per ERA5 use: era5 (a window of one variable at one time) and point-data
  // (a series at a point). HydroLang's era5-grib2, raw-grib2 and grid-data were the same
  // request as era5, and timeseries-data the same as point-data; they're left out so there
  // is one choice.
  datatypes: [
    {
      datatype: "grib2-data",
      period: { start: "-P3D", end: "+P15D" },
      description:
        "One field (e.g. 2 m temperature, precipitation, wave height) of a recent ECMWF IFS/AIFS global forecast run at 0.25°, as a global GeoTIFF " +
        "(open data, no key, latest ~2-3 days of runs). Only that field is downloaded (~0.5-1 MB), not the run's ~150 MB file.",
      url: "https://data.ecmwf.int/forecasts/{date}/{time}z/{model}/0p25/{stream}/{date}{time}0000-{step}h-{stream}-{type}.grib2",
      params: [
        { name: "date", required: true, example: "20260924", note: "YYYYMMDD, within the last ~3 days." },
        { name: "time", required: true, example: "00", note: "Run hour 00|06|12|18; 00/12 runs reach 360 h (15 days), 06/18 runs 144 h." },
        { name: "step", required: true, example: "24", note: "Forecast hour, e.g. 0, 24, 72, 144 (up to 360 from the 00/12 runs)." },
        { name: "stream", required: true, example: "oper", note: "oper|enfo|wave|waef|scda|scwv; must agree with type and time." },
        { name: "type", required: true, example: "fc", note: "fc (oper/wave), ef|ep (enfo). An ensemble file gives its control forecast, else member 1." },
        { name: "param", example: "2t", note: "Field short name, e.g. 2t, tp, msl, 10u, swh. Needed in practice: without it the adapter lists the file's params." },
        { name: "levelist", example: "850", note: "Pressure level (hPa) for upper-air params (t, gh, u, v, q, r, ...)." },
        { name: "model", allowed: ["ifs", "aifs-single"], note: "Default ifs." },
      ],
      native: retrieveEcmwfOpenData,
      doc_url: "https://confluence.ecmwf.int/display/DAC/ECMWF+open+data:+real-time+forecasts+from+IFS+and+AIFS",
      temporal_res: "hourly",
      coverage: "global, 0.25°, latest ~12 runs",
      granularity: "gridded",
    },
    cds("era5", "reanalysis-era5-single-levels", "ERA5 hourly reanalysis of surface variables (temperature, precipitation, runoff, pressure, wind, ...) for chosen dates and hours, optionally cut to an area (area=[N,W,S,E]); returned as a GeoTIFF window of one variable at one time.", ERA5, {
      temporal_res: "hourly",
      coverage: "global, 0.25°, 1940 to ~5 days ago",
      period: { start: "1940-01-01", end: "-P5D" },
      spatial_query: "bbox",
      granularity: "gridded",
    }),
    cds(
      "seasonal-forecast",
      "seasonal-monthly-single-levels",
      "Monthly-mean seasonal forecasts (1-6 months ahead) of surface variables from ECMWF and other C3S centers, optionally cut to an area; returned as a GeoTIFF window.",
      [
        { name: "originating_centre", required: true, example: "ecmwf", note: "ecmwf, ukmo, meteo_france, dwd, cmcc, ncep, jma, eccc, bom; system depends on it." },
        { name: "system", required: true, example: "51", note: "Model system per center (ecmwf: 51)." },
        { name: "variable", required: true, example: "2m_temperature", note: "e.g. 2m_temperature, total_precipitation, runoff." },
        {
          name: "product_type",
          required: true,
          allowed: ["monthly_mean", "ensemble_mean", "hindcast_climate_mean", "monthly_maximum", "monthly_minimum", "monthly_standard_deviation"],
        },
        { name: "year", required: true, example: "2024" },
        { name: "month", required: true, example: "01", note: "Initialization month." },
        { name: "leadtime_month", required: true, allowed: ["1", "2", "3", "4", "5", "6"] },
        { name: "area", type: "array", example: "[41,-5,40,-4]", note: "[North, West, South, East]." },
        { name: "data_format", allowed: ["grib", "netcdf"], note: "The format the CDS job produces; the window is returned as a GeoTIFF either way." },
      ],
      // Hindcasts from 1981; forecasts reach six months past the initialisation month.
      { temporal_res: "monthly", period: { start: "1981-01-01", end: "+P6M" }, spatial_query: "bbox", granularity: "gridded" }
    ),
    cds(
      "climate-projections",
      "projections-cmip6",
      "CMIP6 climate model projections (historical and SSP scenarios) of variables such as precipitation and runoff, monthly or daily; the vendor's zip of NetCDF is unpacked and returned as a GeoTIFF window of one month.",
      [
        { name: "temporal_resolution", required: true, example: "monthly", note: "monthly|daily|fixed (fixed: no year/month)." },
        { name: "experiment", required: true, example: "historical", note: "historical (to 2014) | ssp1_1_9 ssp1_2_6 ssp2_4_5 ssp3_7_0 ssp4_3_4 ssp4_6_0 ssp5_3_4os ssp5_8_5 (2015+)." },
        { name: "variable", required: true, example: "near_surface_air_temperature", note: "e.g. precipitation, total_runoff, near_surface_air_temperature." },
        { name: "model", required: true, example: "mpi_esm1_2_hr", note: "e.g. cesm2, miroc6. Not every model has every experiment/variable; the reply names the ones that exist." },
        { name: "level", example: "850", note: "Pressure-level variables only (e.g. air_temperature); a surface variable refuses any level." },
        { name: "year", required: true, example: "2000" },
        { name: "month", required: true, example: "01" },
        {
          name: "area",
          type: "array",
          example: "[42,-6,39,-3]",
          note: "[North, West, South, East]. Make it at least a few degrees: model grids are ~1-2.5°, and a box holding no grid cell fails.",
        },
      ],
      // Historical runs from 1850, SSP scenarios to 2100 (a few to 2300).
      { temporal_res: "monthly", period: { start: "1850-01-01", end: "2100-12-31" }, spatial_query: "bbox", granularity: "gridded" }
    ),
    cds(
      "point-data",
      "reanalysis-era5-single-levels-timeseries",
      "ERA5 hourly time series of a surface variable at one lon/lat point over a date range, stored as a timeseries.",
      POINT_SERIES,
      { temporal_res: "hourly", period: { start: "1940-01-01", end: "-P5D" }, spatial_query: "point", granularity: "point" }
    ),
    {
      datatype: "available-variables",
      description: "A CDS dataset's request form: every input (variable, product type, years, ...) with its allowed values (no key).",
      url: `${CDS}/processes/{dataset}`,
      params: [{ name: "dataset", required: true, example: "reanalysis-era5-single-levels", note: "CDS dataset id, e.g. seasonal-monthly-single-levels, projections-cmip6." }],
      doc_url: CDS_DOCS,
    },
  ],
};
