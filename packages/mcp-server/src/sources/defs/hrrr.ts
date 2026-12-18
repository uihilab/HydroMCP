// NOAA HRRR (High-Resolution Rapid Refresh, 3 km CONUS weather model) from the AWS
// archive noaa-hrrr-bdp-pds (2014-07-30 on). Run by the native adapter
// (retrievers/gridded/hrrr.ts): it reads a file's wgrib2 .idx, fetches the one GRIB2
// message asked for with an HTTP Range (never the ~100-600 MB file), and has the transform
// container decode it to a point value / series or a GeoTIFF window.
// Docs: https://rapidrefresh.noaa.gov/hrrr/ , https://registry.opendata.aws/noaa-hrrr-pds/
//
// HydroLang's datatypes and params are kept (dataset/product/variable/...), with its URL
// mistakes fixed: history comes from AWS, not NOMADS (~2 days only); prs is wrfprs (not
// wrfnat) and subh is wrfsubh (not wrfsfc); HydroLang's 'anl' product is sfc at
// forecastHour 0.

import type { ParamDef, SourceDef } from "../types.ts";
import { HRRR_BUCKET, MAX_MESSAGES, retrieveHrrr } from "../../retrievers/gridded/hrrr.ts";

const FILE = `${HRRR_BUCKET}/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrf{product}f{FF}.grib2`;
const DOCS = "https://rapidrefresh.noaa.gov/hrrr/";

const dataset: ParamDef = {
  name: "dataset",
  required: true,
  allowed: ["hrrr-operational", "hrrr-analysis"],
  example: "hrrr-operational",
  note: "hrrr-operational: forecasts (forecastHour 0-48); hrrr-analysis: the analysis (forecastHour 0). Both read the AWS archive.",
};
const product: ParamDef = {
  name: "product",
  required: true,
  allowed: ["sfc", "prs", "nat", "subh"],
  example: "sfc",
  note: "File type: sfc (surface, hourly), prs (pressure levels), nat (native levels), subh (surface every 15 min). HydroLang's 'anl' = sfc at forecastHour 0.",
};
const variable: ParamDef = {
  name: "variable",
  required: true,
  example: "TMP",
  note:
    "wgrib2 name: TMP, DPT, RH (2 m), UGRD, VGRD, WIND (10 m), APCP, PRATE, VIS, GUST, PRES (surface), TCDC, REFC (entire atmosphere), " +
    "HGT (500 mb), ... For another level use 'NAME:level' as wgrib2 spells it, e.g. 'TMP:850 mb', 'UGRD:80 m above ground'. " +
    "available-variables lists every field. APCP is the hourly accumulation.",
};
const startDate: ParamDef = { name: "startDate", required: true, type: "date", example: "2024-06-01T12:00:00Z", note: "Model cycle (UTC hour), 2014-07-30 on." };
const forecastHour: ParamDef = {
  name: "forecastHour",
  type: "number",
  example: "0",
  note: "Hours after the cycle, default 0 (analysis): 0-18 every cycle, 0-48 at 00/06/12/18Z (HRRRv4, Dec 2020 on).",
};
const format: ParamDef = {
  name: "format",
  allowed: ["json", "csv", "netcdf"],
  example: "json",
  note: "HydroLang's output format. The result is stored as an artifact (timeseries or GeoTIFF raster) either way; choose the file format when exporting it.",
};
const lat: ParamDef = { name: "latitude", required: true, type: "number", example: "41.66", units: "degrees_north" };
const lon: ParamDef = { name: "longitude", required: true, type: "number", example: "-91.54", units: "degrees_east" };

const GRID = { url: FILE, doc_url: DOCS, coverage: "CONUS, 3 km; 2014-07-30 to present", granularity: "gridded" };

export const hrrr: SourceDef = {
  source: "hrrr",
  agency: "NOAA NCEP",
  description:
    "NOAA HRRR — 3 km hourly-updated High-Resolution Rapid Refresh weather model forecasts (to 48 h) and analyses for the contiguous US, " +
    "2014 to present: temperature, precipitation, wind, humidity, radar reflectivity and ~170 other fields, at a point, as a series, or over a bbox.",
  variables: [
    "weather forecast",
    "high resolution weather model",
    "temperature forecast",
    "temperature",
    "precipitation",
    "precipitation forecast",
    "wind",
    "humidity",
    "radar reflectivity",
    "weather",
    "numerical weather prediction",
  ],
  regions: ["US", "CONUS", "United States"],
  quirks:
    "Reads one GRIB2 message per timestep from the AWS archive by byte range. Series are capped at " +
    `${MAX_MESSAGES} messages (48 hourly cycles, or 12 hours of 15-minute subh slices) per call; values are the model grid cell nearest the point.`,
  native: retrieveHrrr,
  datatypes: [
    {
      datatype: "point-data",
      period: { start: "2014-07-30", end: "+P2D" },
      description: "One HRRR field at a lat/lon for one cycle and forecast hour (four 15-minute values for product subh), stored as a timeseries.",
      params: [dataset, product, variable, lat, lon, startDate, forecastHour, format],
      ...GRID,
      temporal_res: "PT1H",
      spatial_query: "point",
    },
    {
      datatype: "timeseries-data",
      period: { start: "2014-07-30", end: "+P2D" },
      description: `Hourly series of one HRRR field at a lat/lon: consecutive cycles startDate..endDate at one forecast hour (default the analysis), up to ${MAX_MESSAGES} steps per call.`,
      params: [
        dataset,
        product,
        variable,
        lat,
        lon,
        startDate,
        { name: "endDate", required: true, type: "date", example: "2024-06-01T14:00:00Z", note: "Last cycle (UTC hour), inclusive." },
        forecastHour,
        format,
      ],
      ...GRID,
      temporal_res: "PT1H",
      spatial_query: "point",
    },
    {
      datatype: "grid-data",
      period: { start: "2014-07-30", end: "+P2D" },
      description: "One HRRR field over a bbox for one cycle and forecast hour, as a GeoTIFF window (EPSG:4326, ~0.03° cells).",
      params: [
        dataset,
        product,
        variable,
        { name: "bbox", required: true, type: "array", example: "[-92,41,-91,42]", note: "[west, south, east, north] in degrees, within CONUS." },
        startDate,
        forecastHour,
        format,
      ],
      ...GRID,
      temporal_res: "PT1H",
      spatial_query: "bbox",
      produces: ["raster"],
    },
    {
      datatype: "dataset-info",
      description: "What HRRR offers: the field inventory of a recent file (variables), file types (products), grid (spatial), archive/forecast range (temporal) or metadata, as table rows.",
      url: `${HRRR_BUCKET}/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrfsfcf00.grib2.idx`,
      params: [
        dataset,
        { name: "info", allowed: ["variables", "spatial", "temporal", "products", "metadata"], example: "variables", note: "Default variables." },
      ],
      doc_url: DOCS,
    },
    {
      datatype: "available-variables",
      description: "Every field in an HRRR surface file (~170: variable, level, forecast window, units, and the variable= value that requests it), from the vendor's .idx inventory.",
      url: `${HRRR_BUCKET}/hrrr.{YYYYMMDD}/conus/hrrr.t{HH}z.wrfsfcf00.grib2.idx`,
      params: [],
      doc_url: DOCS,
    },
  ],
};
