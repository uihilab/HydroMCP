// NOAA AORC v1.1 (Analysis of Record for Calibration): hourly 1 km precipitation and
// meteorological forcing for CONUS, 1979-02-01 to 2025, as one public Zarr store per year
// on AWS (https://registry.opendata.aws/noaa-nws-aorc/):
//   https://noaa-nws-aorc-v1-1-1km.s3.amazonaws.com/{year}.zarr
// No API and no key: the native adapter (retrievers/gridded/aorc.ts) has the transform
// container read only the Zarr chunks a request touches (ops/remote.mjs). HydroLang
// declares these datatypes with `endpoint: null`, abstract params and coverage to 2020.

import type { ParamDef, SourceDef } from "../types.ts";
import { AORC_BUCKET, AORC_CAPS, AORC_VARS, retrieveAorc } from "../../retrievers/gridded/aorc.ts";

const DOCS = "https://registry.opendata.aws/noaa-nws-aorc/";
const URL = `${AORC_BUCKET}/{year}.zarr`;
const VARS = Object.keys(AORC_VARS);
const VAR_NOTE =
  "APCP_surface precipitation (mm per hour, hour-ending), TMP_2maboveground air temperature (K), SPFH_2maboveground specific humidity (kg/kg), " +
  "PRES_surface pressure (Pa), UGRD/VGRD_10maboveground wind (m/s), DSWRF/DLWRF_surface short/long-wave radiation (W m-2)";
const COVERAGE = "1979-02-01T00Z to 2025-12-31T23Z, hourly; CONUS 20-55N, 130-60W at 1/120 degree (~1 km)";

const dataset: ParamDef = { name: "dataset", required: true, allowed: ["aorc-v1.1"], example: "aorc-v1.1" };
const startDate: ParamDef = { name: "startDate", required: true, type: "date", example: "2020-01-01T00:00:00Z", note: "ISO date/time (UTC), inclusive; data from 1979-02-01" };
const endDate: ParamDef = { name: "endDate", required: true, type: "date", example: "2020-01-01T23:00:00Z", note: "ISO date/time (UTC), inclusive; data to 2025-12-31T23" };
const bbox: ParamDef = { name: "bbox", required: true, type: "array", example: "[-75, 40, -74.5, 40.5]", note: "[west, south, east, north] in degrees" };
const format = (note: string): ParamDef => ({ name: "format", allowed: ["json", "csv", "netcdf"], example: "json", note });

export const aorc: SourceDef = {
  source: "aorc",
  agency: "NOAA National Weather Service / Office of Water Prediction",
  description:
    "NOAA AORC v1.1 — hourly 1 km precipitation and near-surface meteorological forcing (temperature, humidity, pressure, wind, radiation) " +
    "for the contiguous US from 1979-02-01 to 2025, read in place from NOAA's public Zarr stores on AWS: point series, the mean over a basin, " +
    "several locations, bbox windows (GeoTIFF/NetCDF) and bounded bulk extractions.",
  variables: [
    "precipitation forcing",
    "meteorological forcing",
    "precipitation",
    "air temperature",
    "specific humidity",
    "surface pressure",
    "wind speed",
    "shortwave radiation",
    "longwave radiation",
  ],
  regions: ["US", "CONUS"],
  quirks:
    "Hour-ending UTC timestamps (APCP at 01:00 fell 00:00-01:00). Nearest 1 km cell to a point; cells over the ocean are missing. " +
    "A long read has no cap on the chunks it reads: one that outlasts the call's wait goes on as a job, followed with check_job. " +
    `What one call holds is capped: grid-data ${AORC_CAPS.gridBands} hour-bands, bulk-extraction ${AORC_CAPS.bulkDays} days over ${AORC_CAPS.bulkArea} square degrees; split larger requests.`,
  native: retrieveAorc,
  datatypes: [
    {
      datatype: "point-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2025-12-31" },
      description: "Hourly AORC values of one or more variables at the 1 km cell nearest a lat/lon over a date range (one variable → a timeseries; several → a table).",
      url: URL,
      params: [
        dataset,
        { name: "variables", required: true, allowed: VARS, example: "APCP_surface", note: `One or more, comma-separated. ${VAR_NOTE}` },
        { name: "latitude", required: true, type: "number", example: "40.7128" },
        { name: "longitude", required: true, type: "number", example: "-74.006" },
        startDate,
        endDate,
        format("json (default) stores a timeseries/table; csv a CSV table; netcdf the cell's series as NetCDF (one variable)"),
      ],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      spatial_query: "point",
      granularity: "gridded",
      consumes: ["point"],
    },
    {
      datatype: "basin-average",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2025-12-31" },
      description:
        "Hourly AORC values of one or more variables averaged over a basin or other polygon, or a box: at each hour the mean of the 1 km cells inside it " +
        "(one variable → a timeseries; several → a table). The basin-average forcing a lumped model takes.",
      url: URL,
      params: [
        dataset,
        { name: "variables", required: true, allowed: VARS, example: "APCP_surface", note: `One or more, comma-separated. ${VAR_NOTE}` },
        { name: "bbox", type: "array", example: "[-91.8, 41.5, -91.3, 41.9]", note: "[west, south, east, north] in degrees: the mean over the box" },
        {
          name: "polygon",
          artifact: "vector",
          pattern: "^ws://",
          example: "ws://k3f9x2q",
          note: "the handle of a stored polygon layer in lon/lat, such as a basin from nldi getBasin: the mean over the cells whose center is inside it",
        },
        startDate,
        endDate,
        { name: "format", allowed: ["json", "csv"], example: "json", note: "json (default) stores a timeseries/table; csv a CSV table" },
      ],
      oneOf: [{ name: "area", params: ["bbox", "polygon"], exclusive: true }],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      quirks:
        "Each cell counts by the ground it covers. A cell with no value at an hour (off the data, over the sea) is left out of that hour's mean. " +
        "A year of one variable is about 62 chunks for each block of 128 x 256 cells the area touches: dry_run says what a call would read, and a read that outlasts the call's wait goes on as a job.",
      spatial_query: "bbox",
      granularity: "gridded",
      consumes: ["bbox"],
    },
    {
      datatype: "grid-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2025-12-31" },
      description: "AORC over a bbox at native 1 km resolution, one band per hour and variable, as a GeoTIFF (or NetCDF for one variable).",
      url: URL,
      params: [
        dataset,
        { name: "variables", required: true, example: "TMP_2maboveground", note: `A variable name, several comma-separated, or 'all'. ${VAR_NOTE}` },
        bbox,
        startDate,
        endDate,
        format("json/csv store a GeoTIFF raster (grids aren't tables); netcdf a NetCDF (one variable)"),
      ],
      doc_url: DOCS,
      temporal_res: "PT1H",
      coverage: COVERAGE,
      quirks: `At most ${AORC_CAPS.gridBands} hour x variable bands per call; use bulk-extraction to aggregate longer ranges.`,
      spatial_query: "bbox",
      granularity: "gridded",
      consumes: ["bbox"],
    },
    {
      datatype: "timeseries-data",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2025-12-31" },
      description: "Hourly AORC values of one variable at several locations (nearest 1 km cells) over a date range, as a table.",
      url: URL,
      params: [
        dataset,
        { name: "variable", required: true, example: "TMP_2maboveground", note: VAR_NOTE },
        { name: "locations", required: true, example: "40.7128,-74.006;34.0522,-118.2437", note: "'lat,lon;lat,lon' (or an array of [lat, lon] pairs)" },
        startDate,
        endDate,
        format("json (default) stores a table (one location: a timeseries); csv a CSV table; netcdf one location's cell as NetCDF"),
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
      description: "AORC v1.1 dataset facts from the stores' metadata: variables (units, scaling, chunking), spatial grid, temporal coverage, attributes.",
      url: `${AORC_BUCKET}/{year}.zarr/.zmetadata`,
      params: [dataset, { name: "info", allowed: ["variables", "spatial", "temporal", "metadata"], example: "variables", note: "omitted = all four" }],
      doc_url: DOCS,
      coverage: COVERAGE,
    },
    {
      datatype: "bulk-extraction",
      dryRun: "large",
      period: { start: "1979-02-01", end: "2025-12-31", maxSpan: "P31D" },
      description: "AORC over a small bbox and up to a month, aggregated to a time step (sum for precipitation, mean otherwise) and optionally thinned in space, as a multi-band GeoTIFF.",
      url: URL,
      params: [
        dataset,
        { name: "variables", required: true, example: "APCP_surface", note: `One or more, comma-separated, or 'all'. ${VAR_NOTE}` },
        bbox,
        startDate,
        endDate,
        { name: "timeStep", allowed: ["1H", "3H", "6H", "12H", "1D"], example: "1D", note: "aggregation step (UTC-aligned bins); default 1H" },
        { name: "spatialStep", type: "number", example: "2", note: "keep every n-th cell (default 1 = native 1 km)" },
        format("json/csv store a GeoTIFF raster; netcdf a NetCDF (one variable)"),
      ],
      doc_url: DOCS,
      coverage: COVERAGE,
      quirks: `Capped at ${AORC_CAPS.bulkDays} days and ${AORC_CAPS.bulkArea} square degrees per call.`,
      spatial_query: "bbox",
      granularity: "gridded",
      consumes: ["bbox"],
    },
  ],
};
