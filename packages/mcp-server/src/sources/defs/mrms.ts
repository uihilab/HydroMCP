// NOAA MRMS (Multi-Radar Multi-Sensor): 0.01° CONUS radar mosaics and precipitation
// estimates, every 2 min to hourly. Run by the native adapter (retrievers/gridded/mrms.ts):
// the archive is a file store (AWS noaa-mrms-pds, one gzipped whole-CONUS GRIB2 per step,
// from 2020-10-14), radar products are stamped at irregular seconds so files are found by
// listing the day's prefix, and the PNG-packed GRIB2 is decoded by GDAL in the transform
// container — none of which a URL template can express.
// Docs: https://www.nssl.noaa.gov/projects/mrms/operational/tables.php,
//   https://registry.opendata.aws/noaa-mrms-pds/, https://mrms.ncep.noaa.gov/
// HydroLang pointed at mrms.ncep.noaa.gov (~24 h kept, 120 hits/min NCEP-wide) with
// wrong paths, an archive start of 2014 and a nonexistent mrms-qpf dataset.

import type { DatatypeDef, ParamDef, SourceDef } from "../types.ts";
import { retrieveMrms } from "../../retrievers/gridded/mrms.ts";

const FILE = "https://noaa-mrms-pds.s3.amazonaws.com/CONUS/{product}_{level}/{YYYYMMDD}/MRMS_{product}_{level}_{YYYYMMDD}-{HHMMSS}.grib2.gz";
const DOCS = "https://www.nssl.noaa.gov/projects/mrms/operational/tables.php";

const dataset: ParamDef = {
  name: "dataset",
  required: true,
  allowed: ["mrms-radar", "mrms-qpe"],
  example: "mrms-qpe",
  note: "HydroLang grouping: mrms-qpe = precipitation estimates (…_QPE_…), mrms-radar = everything else. It doesn't restrict product.",
};
const product: ParamDef = {
  name: "product",
  required: true,
  example: "RadarOnly_QPE_01H",
  note:
    "Archive product name, e.g. RadarOnly_QPE_01H, MultiSensor_QPE_01H_Pass2, RadarOnly_QPE_15M/_24H, PrecipRate, " +
    "MergedReflectivityQCComposite; a 3D product takes its level (MergedReflectivityQC_01.50). List them with available-products.",
};
const variable: ParamDef = {
  name: "variable",
  required: true,
  example: "APCP",
  note: "HydroLang label (APCP, PRATE, REFC…); each MRMS file holds one field, fixed by product — the label is only recorded.",
};
const start: ParamDef = {
  name: "startDate",
  required: true,
  example: "2024-06-01T00:00:00Z",
  note: "UTC ISO date/time, 2020-10-14 onward. The file nearest this time is used (radar products are stamped at irregular seconds).",
};
const format: ParamDef = {
  name: "format",
  allowed: ["json", "csv", "netcdf"],
  note: "HydroLang output format. No vendor equivalent: a point/series is stored as a timeseries artifact, a window as a GeoTIFF raster.",
};
const lat: ParamDef = { name: "latitude", required: true, type: "number", example: "35.4676", units: "degrees_north", note: "20 to 55" };
const lon: ParamDef = { name: "longitude", required: true, type: "number", example: "-97.5164", units: "degrees_east", note: "-130 to -60" };

const common = { url: FILE, doc_url: DOCS, coverage: "CONUS (20-55°N, 130-60°W), 2020-10-14 to present", timeoutMs: 180_000 };

const datatypes: DatatypeDef[] = [
  {
    datatype: "point-data",
    period: { start: "2020-10-14", end: "now" },
    description: "The MRMS value of one product (precipitation rate or accumulation, reflectivity) at a lat/lon at one time (the nearest file), e.g. 1-hour radar QPE (mm) at a gauge.",
    params: [dataset, product, variable, lat, lon, start, { name: "endDate", required: true, example: "2024-06-01T00:00:00Z", note: "Same as startDate for one value; a later time returns the series like timeseries-data." }, format],
    ...common,
    spatial_query: "point",
    granularity: "point",
    produces: ["timeseries"],
  },
  {
    datatype: "timeseries-data",
    period: { start: "2020-10-14", end: "now" },
    description:
      "An MRMS precipitation or radar series at a lat/lon: accumulation products (…_QPE_01H, _15M, _24H) one value per accumulation window, " +
      "other products every file (PrecipRate: 2 min). At most 48 steps (one ~1 MB file each) per call.",
    params: [dataset, product, variable, lat, lon, start, { name: "endDate", required: true, example: "2024-06-01T02:00:00Z", note: "UTC ISO date/time; ≤ 48 steps" }, format],
    ...common,
    quirks: "One whole-CONUS file per step: keep ranges short (48 steps max: 2 days of hourly QPE, ~1.5 h of a 2-min product).",
    spatial_query: "point",
    granularity: "point",
    produces: ["timeseries"],
  },
  {
    datatype: "grid-data",
    period: { start: "2020-10-14", end: "now" },
    description: "An MRMS product (precipitation, reflectivity) over a bbox at one time, as a GeoTIFF of the native 0.01° cells (EPSG:4326).",
    params: [
      dataset,
      product,
      variable,
      { name: "bbox", required: true, type: "array", example: "[-98,35,-97,36]", units: "degrees", note: "[W, S, E, N]; snapped outward to whole 0.01° cells" },
      start,
      { name: "endDate", required: true, example: "2024-06-01T00:00:00Z", note: "Same as startDate: grid-data returns one time step." },
      format,
    ],
    ...common,
    spatial_query: "bbox",
    granularity: "gridded",
    produces: ["raster"],
  },
  {
    datatype: "dataset-info",
    description: "MRMS dataset facts (products, units, grid, archive span, cadence) from the vendor's product tables; no request.",
    url: "https://mrms.ncep.noaa.gov/2D/",
    params: [dataset, { name: "info", allowed: ["variables", "spatial", "temporal", "metadata", "products"], note: "omit for all of them" }],
    doc_url: DOCS,
  },
  {
    datatype: "available-products",
    description: "The products in the MRMS archive (its own directory listing) for a dataset, and with a date, which have files that day.",
    url: "https://noaa-mrms-pds.s3.amazonaws.com/?list-type=2&delimiter=/&prefix=CONUS/",
    params: [dataset, { name: "date", example: "2024-06-01", note: "YYYY-MM-DD: check each product for files on that day (one small listing per product)" }],
    doc_url: "https://registry.opendata.aws/noaa-mrms-pds/",
    produces: ["table"],
  },
];

export const mrms: SourceDef = {
  source: "mrms",
  agency: "NOAA NSSL / NCEP",
  description:
    "MRMS (Multi-Radar Multi-Sensor) — 1 km (0.01°) CONUS radar mosaics and precipitation: radar-only and gauge-corrected " +
    "QPE (15 min to 72 h accumulations), precipitation rate and type, reflectivity, echo tops, hail and rotation, every 2 min to hourly since 2020-10-14.",
  variables: ["radar precipitation", "precipitation", "quantitative precipitation estimate", "precipitation rate", "radar reflectivity", "hail", "echo top"],
  regions: ["US", "CONUS", "United States"],
  quirks: "Whole-CONUS file per time step (~1 MB); a point series downloads one file per step (48 max per call).",
  native: retrieveMrms,
  datatypes,
};
