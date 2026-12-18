// NASA NLDAS-3 meteorological forcing (beta): hourly, daily and monthly 0.01-degree grids
// over North America (7-72 N, 169-52 W), 2001-2023, in the public nasa-waterinsight bucket:
//   https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/{hourly|daily}/{YYYYMM}/NLDAS_FOR0010_{H|D}.A{YYYYMMDD}.030.beta.nc
//   https://nasa-waterinsight.s3.amazonaws.com/NLDAS3/forcing/monthly/{YYYY}/NLDAS_FOR0010_M.A{YYYYMM}.030.beta.nc
// READMEs: .../NLDAS3/forcing/{hourly,daily,monthly}/NLDAS_FOR0010.README.txt
// No API and no key. Files are 0.6-13 GB, so the native adapter (retrievers/gridded/
// nldas.ts) reads only the HDF5 chunks a request needs through the transform container:
// kerchunk parquet references for hourly/daily, GDAL HDF5 over /vsicurl for monthly.

import type { ParamDef, SourceDef } from "../types.ts";
import { NLDAS_BASE, NLDAS_VAR_NAMES, retrieveNldas } from "../../retrievers/gridded/nldas.ts";

const DOCS = "https://ldas.gsfc.nasa.gov/nldas/v3";
const FILE_URL = `${NLDAS_BASE}/{hourly|daily}/{YYYYMM}/NLDAS_FOR0010_{H|D}.A{YYYYMMDD}.030.beta.nc`;
const COVERAGE = "2001-01-01 to 2023-12-31; 0.01 degree, 7-72 N, 169-52 W (6500 x 11700 cells)";
const VAR_NOTE =
  "Tair air temperature (K), Qair specific humidity (kg/kg), PSurf pressure (Pa), Wind_E/Wind_N wind (m/s), LWdown/SWdown radiation (W m-2), " +
  "Rainf precipitation total over the step (kg m-2 = mm); Tair_max/Tair_min daily extremes (K, nldas-3-daily only)";

const dataset: ParamDef = {
  name: "dataset",
  required: true,
  allowed: ["nldas-3-hourly", "nldas-3-daily", "nldas-3-monthly"],
  example: "nldas-3-daily",
  note: "hourly steps are hour-beginning (00Z = 00-01Z mean/total); daily 00Z-00Z; monthly the calendar month",
};
const startDate: ParamDef = { name: "startDate", required: true, type: "date", example: "2015-06-01T00:00:00Z", note: "ISO date/time (UTC), inclusive; from 2001-01-01" };
const endDate: ParamDef = { name: "endDate", required: true, type: "date", example: "2015-06-02T00:00:00Z", note: "ISO date/time (UTC), inclusive; to 2023-12-31" };

export const nldas: SourceDef = {
  source: "nldas",
  agency: "NASA GSFC Hydrological Sciences Laboratory",
  description:
    "NASA NLDAS-3 (beta) meteorological forcing — precipitation, air temperature, humidity, pressure, wind and radiation on a 0.01-degree grid over " +
    "North America, hourly, daily and monthly from 2001 to 2023. Point series, several locations and bbox windows, read chunk by chunk from NASA's public bucket.",
  variables: [
    "precipitation",
    "meteorological forcing",
    "air temperature",
    "specific humidity",
    "surface pressure",
    "wind speed",
    "shortwave radiation",
    "longwave radiation",
    "land surface forcing",
  ],
  regions: ["North America", "US", "CONUS", "Canada", "Mexico"],
  quirks:
    "Beta product (NASA may revise it). Coverage 2001-2023, not HydroLang's 1979-2020. A long read has no cap on the chunks or monthly files it reads: one that outlasts the call's wait goes on as a job, followed with check_job. " +
    "A grid window holds 48 bands at most. Cells over water are missing. Monthly reads open each month's NetCDF file remotely (a few seconds each).",
  native: retrieveNldas,
  datatypes: [
    {
      datatype: "point-data",
      dryRun: "large",
      period: { start: "2001-01-01", end: "2023-12-31" },
      description: "NLDAS-3 values of one or more variables at the 0.01-degree cell nearest a lat/lon over a date range (one variable → a timeseries; several → a table).",
      url: FILE_URL,
      params: [
        dataset,
        { name: "variables", required: true, allowed: NLDAS_VAR_NAMES, example: "Rainf", note: `One or more, comma-separated. ${VAR_NOTE}` },
        { name: "latitude", required: true, type: "number", example: "40.7128" },
        { name: "longitude", required: true, type: "number", example: "-74.006" },
        startDate,
        endDate,
        { name: "format", allowed: ["json", "csv", "netcdf"], example: "json", note: "json stores a timeseries/table, csv a CSV table, netcdf the cell as NetCDF (one variable)" },
      ],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      spatial_query: "point",
      granularity: "gridded",
      consumes: ["point"],
    },
    {
      datatype: "grid-data",
      dryRun: "large",
      period: { start: "2001-01-01", end: "2023-12-31" },
      description: "NLDAS-3 over a bbox at native 0.01-degree resolution, one band per step and variable, as a GeoTIFF (or NetCDF for one variable).",
      url: FILE_URL,
      params: [
        dataset,
        { name: "variables", required: true, allowed: NLDAS_VAR_NAMES, example: "Tair", note: `One or more, comma-separated. ${VAR_NOTE}` },
        { name: "bbox", required: true, type: "array", example: "[-75, 40, -74.5, 40.5]", note: "[west, south, east, north] in degrees; at most 25 square degrees" },
        startDate,
        endDate,
        { name: "format", allowed: ["json", "netcdf", "geotiff"], example: "geotiff", note: "geotiff (default; json stores the same) or netcdf (one variable)" },
      ],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      quirks: "At most 48 step x variable bands per call.",
      spatial_query: "bbox",
      granularity: "gridded",
      consumes: ["bbox"],
    },
    {
      datatype: "timeseries-data",
      dryRun: "large",
      period: { start: "2001-01-01", end: "2023-12-31" },
      description: "NLDAS-3 values of one or more variables at several locations (nearest cells) over a date range, as a table.",
      url: `https://nasa-waterinsight.s3.amazonaws.com/virtual/nldas3_{hourly|daily}.parq/`,
      params: [
        dataset,
        { name: "variables", required: true, example: "Rainf,Tair", note: `One or more, comma-separated. ${VAR_NOTE}` },
        { name: "locations", required: true, example: "40.7128,-74.006;34.0522,-118.2437", note: "'lat,lon;lat,lon' (or an array of [lat, lon] pairs)" },
        startDate,
        endDate,
        { name: "format", allowed: ["json", "csv", "netcdf"], example: "csv", note: "json stores a table, csv a CSV table; netcdf (one location and variable) the cell as NetCDF" },
      ],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      spatial_query: "point",
      granularity: "gridded",
      consumes: ["point"],
    },
    {
      datatype: "dataset-info",
      description: "NLDAS-3 dataset facts from the product's own metadata: variables (units, cell methods, chunking), grid, temporal coverage, attributes.",
      url: "https://nasa-waterinsight.s3.amazonaws.com/virtual/nldas3_hourly.parq/.zmetadata",
      params: [dataset, { name: "info", allowed: ["variables", "spatial", "temporal", "metadata"], example: "variables", note: "omitted = all four" }],
      doc_url: DOCS,
      coverage: COVERAGE,
    },
    {
      datatype: "raw-netcdf",
      period: { start: "2001-01-01", end: "2023-12-31" },
      description: "Where the raw NLDAS-3 NetCDF file for a day or month is and how big it is (URL, bytes, date) — a reference, not a download: files are 0.6-13 GB.",
      url: FILE_URL,
      params: [
        dataset,
        { name: "year", required: true, type: "number", example: "2015" },
        { name: "month", required: true, type: "number", example: "01" },
        { name: "day", type: "number", example: "15", note: "hourly/daily files are per day; not used by monthly" },
        { name: "hour", type: "number", example: "12", note: "an hourly file holds all 24 hours of the day; hour only says which step" },
      ],
      doc_url: DOCS,
      coverage: COVERAGE,
      quirks: "Returns the file's URL and size without downloading it; read values with point-data, timeseries-data or grid-data.",
    },
  ],
};
