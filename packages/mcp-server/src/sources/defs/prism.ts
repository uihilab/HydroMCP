// PRISM Climate Group (Oregon State) gridded climate, via the NACSE download web service
// (no key). Docs: https://prism.oregonstate.edu/documents/PRISM_downloads_web_service.pdf
//   https://services.nacse.org/prism/data/get/{region}/{res}/{element}/{date}[?format=nc|bil]
// returns one whole-CONUS grid as a .zip (COG GeoTIFF by default, ~1-3 MB at 4km); there is
// no point/bbox API, so grid-data, point-data, timeseries-data and dataset-info run on the
// native adapter (retrievers/gridded/prism.ts): it downloads through the gridded cache,
// unzips, and samples or windows the grid with GDAL in the transform container. HydroLang
// built prism.oregonstate.edu/fetchData.php?file=…, which now returns an HTML page.
// POLITENESS: the service blocks a file downloaded twice in one day (Pacific time) for the rest of
// that period (the PDF's sample script also sleeps 2 s between requests) — hence the cache,
// refreshed only when PRISM's releaseDate service says a grid was re-released.
// Errors (bad date, blocked download) come back HTTP 200 as short text, not a zip.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { retrievePrism } from "../../retrievers/gridded/prism.ts";

const WS = "https://services.nacse.org/prism/data/get";
const DOCS = "https://prism.oregonstate.edu/documents/PRISM_downloads_web_service.pdf";

const variable: ParamDef = {
  name: "variable",
  as: "element",
  required: true,
  allowed: ["ppt", "tmin", "tmax", "tmean", "tdmean", "vpdmin", "vpdmax"],
  example: "ppt",
  note: "ppt precipitation (mm), tmin/tmax/tmean temperature (°C), tdmean dew point (°C), vpdmin/vpdmax vapor-pressure deficit (hPa)",
};
const regionReq: ParamDef = { name: "region", required: true, allowed: ["us"], example: "us", note: "us = CONUS (ak/hi/pr are documented but not implemented)" };
const regionOpt: ParamDef = { ...regionReq, required: false, default: "us" };
const resReq: ParamDef = { name: "resolution", as: "res", required: true, allowed: ["4km", "800m"], example: "4km", note: "800m grids are ~10x larger" };
const resOpt: ParamDef = { ...resReq, required: false, default: "4km" };
const DATE_NOTE = "YYYYMMDD daily (1981-), YYYYMM monthly (189501-), YYYY annual (1895-). A day is PRISM's: the 24 hours ending 12:00 UTC on that date (7 am EST), not the calendar day";
const DATE_PATTERN = "^\\d{4}(\\d{2}){0,2}$";

/** releaseDate answers `YYYY-MM-DD …` lines (or a JSON array); anything else is an error. */
const releaseError = (b: unknown): string | null =>
  typeof b === "string" && !/^\s*\d{4}-\d{2}-\d{2}\s/.test(b) ? b.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "empty response" : null;

const gridUrl = `${WS}/{region}/{resolution}/{variable}/{date}`;

// Point and series: the grid(s) downloaded (cached) and sampled at the cell holding lat/lon.
const sampled = (datatype: string, description: string, params: ParamDef[], quirks: string): DatatypeDef => ({
  datatype,
  description,
  url: gridUrl,
  params,
  native: retrievePrism,
  timeoutMs: 180_000,
  doc_url: DOCS,
  quirks,
  spatial_query: "point",
  granularity: "point",
  // Daily is the finest step (monthly and annual too, by the date's form).
  temporal_res: "P1D",
  // Monthly and annual grids from 1895, daily from 1981; the newest day is yesterday's.
  period: { start: "1895-01-01", end: "-P1D" },
  produces: ["timeseries"],
});
const lat: ParamDef = { name: "latitude", required: true, type: "number", example: "41.6611", units: "degrees_north", note: "24.06 to 49.94" };
const lon: ParamDef = { name: "longitude", required: true, type: "number", example: "-91.5302", units: "degrees_east", note: "-125.02 to -66.48" };

export const prism: SourceDef = {
  source: "prism",
  agency: "PRISM Climate Group, Oregon State University",
  description:
    "PRISM — gridded precipitation and temperature (min/max/mean, dew point, vapor-pressure deficit) for the contiguous US " +
    "at 4 km and 800 m, daily since 1981 and monthly/annual since 1895; values at a point, series, bbox windows or whole grids.",
  variables: ["precipitation", "temperature", "minimum temperature", "maximum temperature", "mean temperature", "dew point temperature", "vapor pressure deficit"],
  regions: ["US", "CONUS"],
  quirks: "Each grid may be downloaded only twice per day, Pacific time (any format); repeats are served from the local cache.",
  datatypes: [
    {
      datatype: "grid-data",
      period: { start: "1895-01-01", end: "-P1D" },
      description:
        "One PRISM grid of one variable (precipitation, min/mean/max temperature, dew point, vapor-pressure deficit) for one day, month or year: the whole-CONUS GeoTIFF (or NetCDF / zipped BIL), " +
        "or with bbox a GeoTIFF window of the native cells.",
      url: gridUrl,
      params: [
        variable,
        regionReq,
        resReq,
        { name: "date", required: true, example: "20240601", pattern: DATE_PATTERN, note: DATE_NOTE },
        { name: "format", allowed: ["nc", "bil"], note: "whole grid only: default COG GeoTIFF; nc NetCDF, bil BIL + headers (zipped). asc is documented but refused by the service" },
        { name: "bbox", type: "array", example: "[-92,41,-91,42]", units: "degrees", note: "[W,S,E,N]: a GeoTIFF window of the native cells (the grid is still downloaded whole, then clipped)" },
      ],
      native: retrievePrism,
      timeoutMs: 180_000,
      doc_url: DOCS,
      spatial_query: "bbox",
      granularity: "gridded",
      temporal_res: "P1D",
      produces: ["raster"],
    },
    sampled(
      "point-data",
      "The PRISM value of one variable (precipitation, temperature, dew point, vapor-pressure deficit) at a lat/lon for one day, month or year (the grid cell holding the point).",
      [variable, lat, lon, { name: "date", required: true, example: "20240602", pattern: DATE_PATTERN, note: DATE_NOTE }, resOpt, regionOpt],
      "Downloads the whole-CONUS grid once (then cached) and samples one cell."
    ),
    sampled(
      "timeseries-data",
      "A PRISM series of one variable (precipitation, temperature, dew point, vapor-pressure deficit) at a lat/lon: one value per day, month or year from startDate to endDate (at most 31 grids at 4km, 7 at 800m).",
      [
        variable,
        lat,
        lon,
        { name: "startDate", required: true, example: "20240603", pattern: DATE_PATTERN, note: "first date of the range (YYYYMMDD | YYYYMM | YYYY)" },
        { name: "endDate", required: true, example: "20240605", pattern: DATE_PATTERN, note: "same form as startDate; one whole-grid download per step (31 max at 4km, 7 at 800m)" },
        resOpt,
        regionOpt,
      ],
      "One whole-CONUS grid download per step (cached); use monthly dates (YYYYMM) for spans longer than a month."
    ),
    // Answered locally from PRISM's documented dataset facts (no request).
    {
      datatype: "dataset-info",
      description: "PRISM dataset facts: variables and units, spatial and temporal coverage, and file types (no request).",
      url: "https://prism.oregonstate.edu/documents/PRISM_datasets.pdf",
      params: [{ name: "infoType", required: true, allowed: ["variables", "spatial", "temporal", "dataTypes", "metadata"] }],
      native: retrievePrism,
      doc_url: "https://prism.oregonstate.edu/documents/PRISM_datasets.pdf",
    },
    {
      datatype: "release-date",
      period: { start: "1895-01-01", end: "-P1D" },
      description: "When a PRISM grid (or each grid in a date range) was released and how many times it has been revised.",
      url: `${WS}/releaseDate/{region}/{resolution}/{variable}/{date}/{endDate?}`,
      params: [
        variable,
        regionReq,
        resReq,
        { name: "date", required: true, example: "20240601", note: "YYYYMMDD | YYYYMM (annual grids have no release dates)" },
        { name: "endDate", example: "20240603", note: "YYYYMMDD | YYYYMM: end of a range of grids (release dates for each)" },
        { name: "json", type: "boolean", example: "true", note: "true: a JSON array instead of tab text" },
      ],
      response: { error: releaseError },
      doc_url: DOCS,
    },
  ],
};
